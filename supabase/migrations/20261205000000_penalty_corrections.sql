begin;
alter table member_private.admin_action_intents drop constraint admin_action_intents_operation_check,
  add constraint admin_action_intents_operation_check check(operation in ('verification.view','verification.delete','penalty.correct'));
insert into public.admin_permissions(code,description) values ('safety.penalties.correct','Correct an existing penalty');

alter table member_private.matching_events drop constraint matching_events_event_type_check,
  add constraint matching_events_event_type_check check(event_type in ('like_received','message_like_received','match_created',
    'message_received','date_received','date_approved','date_held','date_declined','date_change_requested',
    'date_change_approved','date_change_declined','date_cancelled','safety_penalty_issued','safety_penalty_revoked',
    'safety_penalty_corrected','safety_appeal_details','safety_appeal_result'));

create table member_private.safety_penalty_corrections (
  prior_id uuid primary key references member_private.safety_penalties(id),
  replacement_id uuid not null unique references member_private.safety_penalties(id),
  admin_id uuid not null references public.admins(id),
  created_at timestamptz not null default clock_timestamp()
);
alter table member_private.safety_penalty_corrections enable row level security;
revoke all on member_private.safety_penalty_corrections from public,anon,authenticated;

create function member_private.queue_safety_event() returns trigger
language plpgsql security definer set search_path='' as $$
declare kind text;
begin
  if tg_table_name='safety_penalties' then
    if tg_op='INSERT' then kind:='safety_penalty_issued';
    elsif old.revoked_at is null and new.revoked_at is not null then kind:='safety_penalty_revoked';
    end if;
  elsif old.state is distinct from new.state then
    kind:=case when new.state='awaiting_details' then 'safety_appeal_details'
      when new.state in ('accepted','denied') then 'safety_appeal_result' end;
  end if;
  if kind is not null then
    insert into member_private.matching_events(event_type,entity_id,recipient_id)
      values(kind,new.id,new.member_id) on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function member_private.queue_safety_event() from public,anon,authenticated;
create trigger safety_penalty_events after insert or update of revoked_at on member_private.safety_penalties
for each row execute function member_private.queue_safety_event();
create trigger safety_appeal_events after update of state on member_private.safety_appeals
for each row execute function member_private.queue_safety_event();

create function public.begin_penalty_correction(p_penalty uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.report_operator('safety.penalties.correct');
  sid uuid:=(auth.jwt()->>'session_id')::uuid; latest bigint; challenged uuid;
begin
  if sid is null or not exists(select 1 from member_private.safety_penalties where id=p_penalty and revoked_at is null) then
    raise exception 'penalty correction unavailable' using errcode='42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(sid::text,19283));
  if (select count(*) from member_private.admin_action_intents
    where session_id=sid and requested_at>clock_timestamp()-interval '5 minutes')>=20 then
    raise exception 'too many authorization requests' using errcode='54000';
  end if;
  select max(floor(extract(epoch from updated_at))::bigint) into latest
    from auth.mfa_amr_claims where session_id=sid and authentication_method='totp';
  insert into member_private.admin_action_intents(admin_id,session_id,operation,resource_id,baseline_totp)
    values(reviewer,sid,'penalty.correct',p_penalty,latest) returning id into challenged;
  return challenged;
end;
$$;

create function public.correct_safety_penalty(p_penalty uuid,p_intent uuid,p_kind text,p_member_reason text,
  p_internal_reason text,p_correction_reason text,p_feature text default null,p_until timestamptz default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.report_operator('safety.penalties.correct');
  sid uuid:=(auth.jwt()->>'session_id')::uuid; proof bigint; consumed uuid;
  prior member_private.safety_penalties%rowtype; target uuid; replacement uuid;
begin
  if length(coalesce(btrim(p_correction_reason),'')) not between 1 and 400 then
    raise exception 'invalid correction reason' using errcode='22023';
  end if;
  perform member_private.require_recent_totp(auth.uid());
  select max((entry->>'timestamp')::bigint) into proof from jsonb_array_elements(auth.jwt()->'amr') entry
    where entry->>'method'='totp';
  update member_private.admin_action_intents set used_totp=proof where id=p_intent and admin_id=reviewer
    and session_id=sid and operation='penalty.correct' and resource_id=p_penalty and used_totp is null
    and requested_at>clock_timestamp()-interval '2 minutes'
    and proof>=floor(extract(epoch from requested_at)) and (baseline_totp is null or proof>baseline_totp)
    returning id into consumed;
  if consumed is null then raise exception 'penalty correction unavailable' using errcode='42501'; end if;
  select member_id into target from member_private.safety_penalties where id=p_penalty;
  perform 1 from public.accounts where id=target for update;
  select * into prior from member_private.safety_penalties where id=p_penalty and revoked_at is null for update;
  if not found then raise exception 'penalty changed' using errcode='40001'; end if;
  replacement:=public.issue_safety_penalty(target,p_kind,p_member_reason,p_internal_reason,true,p_feature,p_until,prior.related_report);
  perform public.revoke_safety_penalty(prior.id,p_correction_reason,true);
  insert into member_private.safety_penalty_corrections(prior_id,replacement_id,admin_id)
    values(prior.id,replacement,reviewer);
  delete from member_private.matching_events where recipient_id=target and
    ((event_type='safety_penalty_issued' and entity_id=replacement) or
     (event_type='safety_penalty_revoked' and entity_id=prior.id));
  insert into member_private.matching_events(event_type,entity_id,recipient_id)
    values('safety_penalty_corrected',replacement,target) on conflict do nothing;
  return replacement;
exception when unique_violation then
  raise exception 'penalty correction unavailable' using errcode='42501';
end;
$$;
revoke all on function public.begin_penalty_correction(uuid),
  public.correct_safety_penalty(uuid,uuid,text,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.begin_penalty_correction(uuid),
  public.correct_safety_penalty(uuid,uuid,text,text,text,text,text,timestamptz) to authenticated;
commit;

