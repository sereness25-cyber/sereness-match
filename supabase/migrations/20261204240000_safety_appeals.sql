begin;
insert into public.admin_permissions(code,description) values
  ('safety.appeals.review','Review safety appeals');

create table member_private.safety_appeals(
  id uuid primary key default gen_random_uuid(),
  penalty_id uuid not null unique references member_private.safety_penalties(id) on delete restrict,
  member_id uuid not null references public.accounts(id) on delete restrict,
  submission text not null check(length(submission) between 1 and 2000),
  state text not null default 'received' check(state in ('received','reviewing','awaiting_details','accepted','denied','closed')),
  reviewer uuid references public.admins(id) on delete restrict,
  member_message text,
  supplemental_answer text,
  revised_at timestamptz not null default clock_timestamp()
);
alter table member_private.safety_appeals enable row level security;
revoke all on member_private.safety_appeals from public,anon,authenticated;

create function member_private.recent_member_password() returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); verified_at timestamptz; at_db timestamptz:=clock_timestamp();
begin
  if actor is null or auth.jwt()->>'session_id' is null then
    raise exception 'recent account sign-in required' using errcode='42501';
  end if;
  select max(to_timestamp((entry->>'timestamp')::double precision)) into verified_at
    from jsonb_array_elements(coalesce(auth.jwt()->'amr','[]'::jsonb)) entry where entry->>'method'='password';
  if verified_at is null or verified_at>at_db or verified_at<=at_db-interval '5 minutes' then
    raise exception 'recent account sign-in required' using errcode='42501';
  end if;
  perform 1 from public.accounts a join auth.users u on u.id=a.id
    where a.id=actor and a.status in ('active','suspended','banned') and a.registration_completed and u.email_confirmed_at is not null
    for share of a;
  if not found then raise exception 'recent account sign-in required' using errcode='42501'; end if;
  perform member_private.lock_activity_session(actor);
  return actor;
end;
$$;
revoke all on function member_private.recent_member_password() from public,anon,authenticated;

create function public.get_my_appeal_cases() returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recent_member_password(); result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(own) order by own.created_at desc),'[]') into result
  from (select p.id,p.kind,p.member_reason,p.created_at,a.id as appeal_id,a.state,a.member_message,a.supplemental_answer
    from member_private.safety_penalties p left join member_private.safety_appeals a on a.penalty_id=p.id
    where p.member_id=actor order by p.created_at desc limit 50) own;
  return result;
end;
$$;

create function public.submit_safety_appeal(p_penalty uuid,p_body text) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recent_member_password(); candidate uuid; prior member_private.safety_appeals%rowtype;
begin
  if length(coalesce(btrim(p_body),'')) not between 1 and 2000 then
    raise exception 'invalid appeal' using errcode='22023';
  end if;
  perform 1 from member_private.safety_penalties where id=p_penalty and member_id=actor for share;
  if not found then raise exception 'appeal unavailable' using errcode='42501'; end if;
  insert into member_private.safety_appeals(penalty_id,member_id,submission) values(p_penalty,actor,btrim(p_body))
   on conflict(penalty_id) do nothing returning id into candidate;
  if candidate is not null then return candidate; end if;
  select * into strict prior from member_private.safety_appeals where penalty_id=p_penalty and member_id=actor;
  if prior.submission is distinct from btrim(p_body) then raise exception 'appeal already received' using errcode='22023'; end if;
  return prior.id;
end;
$$;

create function public.reply_to_safety_appeal(p_appeal uuid,p_body text) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recent_member_password();
begin
  if length(coalesce(btrim(p_body),'')) not between 1 and 2000 then raise exception 'invalid appeal reply' using errcode='22023'; end if;
  update member_private.safety_appeals set supplemental_answer=btrim(p_body),state='reviewing',revised_at=clock_timestamp()
    where id=p_appeal and member_id=actor and state='awaiting_details' and supplemental_answer is null;
  if not found then raise exception 'appeal unavailable' using errcode='42501'; end if;
end;
$$;

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
    or (action in ('safety_penalty_issue','safety_penalty_revoke','safety_appeal_review') and admin_id is not null and request_key is not null
      and verification_request_id is null and verification_document_id is null));

create function public.review_safety_appeal(p_id uuid,p_expected timestamptz,p_state text,p_message text,p_audit_reason text)
returns timestamptz language plpgsql security definer set search_path='' as $$
declare reviewing_admin uuid:=member_private.report_operator('safety.appeals.review'); appeal member_private.safety_appeals%rowtype;
  moment timestamptz;
begin
  perform member_private.require_recent_totp(auth.uid());
  if length(coalesce(btrim(p_message),'')) not between 1 and 400 or
    length(coalesce(btrim(p_audit_reason),'')) not between 1 and 400 then raise exception 'invalid review' using errcode='22023'; end if;
  select a.* into appeal from member_private.safety_appeals a join member_private.safety_penalties p on p.id=a.penalty_id
    where a.id=p_id and p.admin_id<>reviewing_admin and (a.reviewer is null or a.reviewer=reviewing_admin) for update of a;
  if not found then raise exception 'appeal unavailable' using errcode='42501'; end if;
  if appeal.revised_at is distinct from p_expected then raise exception 'appeal changed' using errcode='40001'; end if;
  if p_state is null or not ((appeal.state='received' and p_state='reviewing') or
      (appeal.state='reviewing' and p_state in ('awaiting_details','accepted','denied') and
        (p_state<>'awaiting_details' or appeal.supplemental_answer is null)) or
      (appeal.state in ('accepted','denied') and p_state='closed')) then
    raise exception 'invalid appeal transition' using errcode='22023';
  end if;
  moment:=greatest(clock_timestamp(),p_expected+interval '1 microsecond');
  update member_private.safety_appeals set state=p_state,reviewer=reviewing_admin,member_message=btrim(p_message),revised_at=moment where id=p_id;
  insert into public.audit_logs(admin_id,action,reason,request_key)
    values(reviewing_admin,'safety_appeal_review',appeal.state||' -> '||p_state||' | '||btrim(p_audit_reason),p_id);
  return moment;
end;
$$;
revoke all on function public.get_my_appeal_cases(),public.submit_safety_appeal(uuid,text),
 public.reply_to_safety_appeal(uuid,text),public.review_safety_appeal(uuid,timestamptz,text,text,text)
 from public,anon,authenticated;
grant execute on function public.get_my_appeal_cases(),public.submit_safety_appeal(uuid,text),
 public.reply_to_safety_appeal(uuid,text),public.review_safety_appeal(uuid,timestamptz,text,text,text)
 to authenticated;

create function public.list_safety_appeals() returns jsonb
language plpgsql security definer set search_path='' as $$
declare operator_id uuid:=member_private.report_operator('safety.appeals.review'); result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.revised_at desc,queue.id desc),'[]') into result
  from (select a.id,a.state,a.submission,a.supplemental_answer,a.revised_at,a.penalty_id,p.kind
    from member_private.safety_appeals a join member_private.safety_penalties p on p.id=a.penalty_id
    where p.admin_id<>operator_id and (a.reviewer is null or a.reviewer=operator_id)
    order by a.revised_at desc,a.id desc limit 50) queue;
  return result;
end;
$$;
revoke all on function public.list_safety_appeals() from public,anon,authenticated;
grant execute on function public.list_safety_appeals() to authenticated;

commit;

