begin;

create table member_private.admin_action_intents (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references public.admins(id),
  session_id uuid not null,
  operation text not null check(operation in ('verification.view','verification.delete')),
  resource_id uuid not null,
  requested_at timestamptz not null default clock_timestamp(),
  baseline_totp bigint,
  used_totp bigint,
  unique(session_id,used_totp)
);
alter table member_private.admin_action_intents enable row level security;
revoke all on member_private.admin_action_intents from public,anon,authenticated;
create index admin_action_intents_recent_idx on member_private.admin_action_intents(session_id,requested_at desc);

create function member_private.verification_operation_admin(p_operation text,p_document uuid,p_request uuid default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); operator_id uuid;
begin
  if actor is null or auth.jwt()->>'session_id' is null or not member_private.active_member(actor) then
    raise exception 'document action unavailable' using errcode='42501';
  end if;
  perform member_private.lock_activity_session(actor);
  operator_id:=member_private.verification_admin(actor,
    case p_operation when 'verification.view' then 'verification.document.read'
      when 'verification.delete' then 'verification.document.delete' end);
  if operator_id is null then raise exception 'document action unavailable' using errcode='42501'; end if;
  perform 1 from public.verification_documents d join public.verification_requests r on r.id=d.request_id
    where d.id=p_document and (p_request is null or r.id=p_request) and r.user_id<>actor
      and (p_operation='verification.delete' or (d.status='ready' and r.assigned_admin_id=operator_id))
    for share of d,r;
  if not found then raise exception 'document action unavailable' using errcode='42501'; end if;
  return operator_id;
end;
$$;

create function public.begin_verification_step_up(p_operation text,p_document uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare operator_id uuid; sid uuid:=(auth.jwt()->>'session_id')::uuid; challenged uuid; latest bigint;
begin
  if p_operation is null or p_operation not in ('verification.view','verification.delete') then
    raise exception 'unsupported action' using errcode='22023';
  end if;
  operator_id:=member_private.verification_operation_admin(p_operation,p_document);
  perform pg_advisory_xact_lock(hashtextextended(sid::text,19283));
  if (select count(*) from member_private.admin_action_intents
    where session_id=sid and requested_at>clock_timestamp()-interval '5 minutes')>=20 then
    raise exception 'too many authorization requests' using errcode='54000';
  end if;
  select max(floor(extract(epoch from updated_at))::bigint) into latest
    from auth.mfa_amr_claims where session_id=sid and authentication_method='totp';
  insert into member_private.admin_action_intents(admin_id,session_id,operation,resource_id,baseline_totp)
    values(operator_id,sid,p_operation,p_document,latest) returning id into challenged;
  return challenged;
end;
$$;

create function public.consume_verification_step_up(p_intent uuid,p_operation text,p_document uuid,p_request uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare operator_id uuid; sid uuid:=(auth.jwt()->>'session_id')::uuid; proof bigint; used uuid;
begin
  if p_request is null then raise exception 'document action unavailable' using errcode='42501'; end if;
  operator_id:=member_private.verification_operation_admin(p_operation,p_document,p_request);
  perform member_private.require_recent_totp(auth.uid());
  select max((entry->>'timestamp')::bigint) into proof
    from jsonb_array_elements(auth.jwt()->'amr') entry where entry->>'method'='totp';
  update member_private.admin_action_intents
     set used_totp=proof
    where id=p_intent and admin_id=operator_id and session_id=sid
      and operation=p_operation and resource_id=p_document and used_totp is null
      and requested_at>clock_timestamp()-interval '2 minutes'
      and proof>=floor(extract(epoch from requested_at))
      and (baseline_totp is null or proof>baseline_totp)
    returning id into used;
  if used is null then raise exception 'document action unavailable' using errcode='42501'; end if;
  return true;
exception when unique_violation then
  raise exception 'document action unavailable' using errcode='42501';
end;
$$;

create function public.check_verification_view(p_document uuid,p_request uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  if p_request is null then raise exception 'document action unavailable' using errcode='42501'; end if;
  perform member_private.verification_operation_admin('verification.view',p_document,p_request);
  perform member_private.require_recent_totp(auth.uid());
  return true;
end;
$$;

revoke all on function member_private.verification_operation_admin(text,uuid,uuid),
  public.begin_verification_step_up(text,uuid),public.consume_verification_step_up(uuid,text,uuid,uuid),
  public.check_verification_view(uuid,uuid) from public,anon,authenticated;
grant execute on function public.begin_verification_step_up(text,uuid),
  public.consume_verification_step_up(uuid,text,uuid,uuid),public.check_verification_view(uuid,uuid) to authenticated;
commit;

