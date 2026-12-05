begin;

-- Empty on every deployment. Only isolated test setup may provision this gate.
create table member_private.admin_mfa_recovery_gate(enabled boolean primary key check(enabled));
create table member_private.admin_mfa_recoveries(
  id uuid primary key default gen_random_uuid(),
  applicant uuid not null references public.admins(id),
  state text not null default 'identity_pending' check(state in
    ('identity_pending','reviewed','approved','executing','retry_pending','reenroll','completed','denied','cancelled')),
  reviewer uuid references public.admins(id),
  approver uuid references public.admins(id),
  executor uuid references public.admins(id),
  execution_intent uuid references member_private.admin_action_intents(id),
  expires_at timestamptz not null default clock_timestamp()+interval '30 minutes',
  reenroll_at timestamptz,
  lease_until timestamptz,
  attempts integer not null default 0
);
create unique index admin_mfa_recovery_open on member_private.admin_mfa_recoveries(applicant)
 where state not in ('completed','denied','cancelled');
create table member_private.admin_mfa_recovery_events(
  id bigint generated always as identity primary key,
  request_id uuid not null references member_private.admin_mfa_recoveries(id),
  admin_id uuid not null references public.admins(id),
  event text not null,
  created_at timestamptz not null default clock_timestamp()
);
alter table member_private.admin_mfa_recovery_gate enable row level security;
alter table member_private.admin_mfa_recoveries enable row level security;
alter table member_private.admin_mfa_recovery_events enable row level security;
revoke all on member_private.admin_mfa_recovery_gate,member_private.admin_mfa_recoveries,
 member_private.admin_mfa_recovery_events from public,anon,authenticated,service_role;

insert into public.admin_permissions(code,description) values
 ('admin.mfa.recovery.review','Review isolated MFA recovery identity'),
 ('admin.mfa.recovery.approve','Approve isolated MFA recovery'),
 ('admin.mfa.recovery.execute','Execute isolated MFA recovery');
alter table member_private.admin_action_intents drop constraint admin_action_intents_operation_check,
 add constraint admin_action_intents_operation_check check(operation in(
  'verification.view','verification.delete','penalty.correct','attachment.read','storage.orphan.recover',
  'verification.assign','verification.unassign','verification.decision','admin.mfa.remove',
  'admin.mfa.recovery.review','admin.mfa.recovery.approve','admin.mfa.recovery.execute','admin.mfa.recovery.deny'));

create function member_private.recovery_actor() returns uuid
language plpgsql set search_path='' as $$
declare actor uuid:=auth.uid(); operator_id uuid;
begin
  if not exists(select 1 from member_private.admin_mfa_recovery_gate where enabled)
    or actor is null or not member_private.active_member(actor) then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  perform member_private.lock_activity_session(actor);
  select id into operator_id from public.admins where auth_user_id=actor and is_active for share;
  if operator_id is null then raise exception 'recovery unavailable' using errcode='42501'; end if;
  return operator_id;
end;
$$;

create function member_private.recovery_blocks_admin(p_actor uuid) returns boolean
language sql stable set search_path='' as $$
 select exists(select 1 from member_private.admin_mfa_recoveries r join public.admins a on a.id=r.applicant
 where a.auth_user_id=p_actor and r.state not in ('completed','denied','cancelled')
 and (r.state in ('executing','retry_pending','reenroll') or r.expires_at>statement_timestamp()));
$$;

alter function member_private.require_recent_totp(uuid) rename to require_recent_totp_before_recovery;
create function member_private.require_recent_totp(actor uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  if member_private.recovery_blocks_admin(actor) then
    raise exception 'administration unavailable during recovery' using errcode='42501';
  end if;
  perform member_private.require_recent_totp_before_recovery(actor);
end;
$$;
revoke all on function member_private.require_recent_totp(uuid) from public,anon,authenticated,service_role;

alter function public.admin_mfa_session_ready() rename to admin_mfa_session_ready_before_recovery;
revoke all on function public.admin_mfa_session_ready_before_recovery() from public,anon,authenticated,service_role;
create function public.admin_mfa_session_ready() returns boolean
language sql security definer set search_path='' as $$
 select not member_private.recovery_blocks_admin(auth.uid()) and public.admin_mfa_session_ready_before_recovery()
 and (not exists(select 1 from member_private.admin_mfa_recoveries r join public.admins a on a.id=r.applicant
   where a.auth_user_id=auth.uid() and r.state='completed') or (auth.jwt()->>'aal'='aal2' and exists(
   select 1 from auth.sessions s join auth.mfa_factors f on f.id=s.factor_id
   where s.id=(auth.jwt()->>'session_id')::uuid and s.user_id=auth.uid() and s.aal='aal2'
    and f.user_id=auth.uid() and f.status='verified' and f.factor_type='totp')));
$$;
revoke all on function public.admin_mfa_session_ready() from public,anon,authenticated;
grant execute on function public.admin_mfa_session_ready() to authenticated;

-- Rebind the existing internal permission gate to the new readiness function.
create or replace function member_private.verification_admin(actor uuid,permission_code text) returns uuid
language plpgsql set search_path='' as $$
declare result uuid;
begin
  if auth.uid()=actor and not public.admin_mfa_session_ready() then return null; end if;
  select a.id into result from public.admins a
  join public.admin_role_permissions rp on rp.role_id=a.role_id
  join public.admin_permissions p on p.id=rp.permission_id
  where a.auth_user_id=actor and a.is_active and p.code=permission_code for share of a,rp,p;
  return result;
end;
$$;

create function public.request_admin_mfa_recovery() returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recovery_actor(); req uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(actor::text,6120507));
  update member_private.admin_mfa_recoveries set state='cancelled'
   where applicant=actor and state in ('identity_pending','reviewed','approved') and expires_at<=clock_timestamp();
  select id into req from member_private.admin_mfa_recoveries
   where applicant=actor and state not in ('completed','denied','cancelled');
  if req is not null then return req; end if;
  insert into member_private.admin_mfa_recoveries(applicant) values(actor) returning id into req;
  insert into member_private.admin_mfa_recovery_events(request_id,admin_id,event) values(req,actor,'requested');
  return req;
end;
$$;

create function member_private.recovery_operator(p_action text,p_request uuid) returns uuid
language plpgsql set search_path='' as $$
declare operator_id uuid:=member_private.recovery_actor(); item member_private.admin_mfa_recoveries%rowtype;
  scope text:=case when p_action='deny' then 'approve' else p_action end;
begin
  if scope not in ('review','approve','execute') or scope is null
    or member_private.verification_admin(auth.uid(),'admin.mfa.recovery.'||scope) is distinct from operator_id then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  select * into item from member_private.admin_mfa_recoveries where id=p_request for update;
  if not found or item.applicant=operator_id or
    (item.expires_at<=clock_timestamp() and item.state not in ('executing','retry_pending')) then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  if not (case p_action when 'review' then item.state='identity_pending'
      when 'approve' then item.state='reviewed' and item.reviewer<>operator_id
      when 'deny' then item.state in ('identity_pending','reviewed','approved')
      when 'execute' then (item.state in ('approved','retry_pending')
        or (item.state='executing' and item.lease_until<=clock_timestamp())) and item.approver<>operator_id
      else false end) then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  return operator_id;
end;
$$;

create function public.begin_admin_mfa_recovery_step(p_action text,p_request uuid) returns uuid
language plpgsql security definer set search_path='' as $$
begin
  return member_private.start_sensitive_intent(member_private.recovery_operator(p_action,p_request),
    'admin.mfa.recovery.'||p_action,p_request);
end;
$$;

create function public.apply_admin_mfa_recovery_step(p_action text,p_request uuid,p_intent uuid) returns text
language plpgsql security definer set search_path='' as $$
declare operator_id uuid:=member_private.recovery_operator(p_action,p_request); next_state text;
begin
  perform member_private.take_sensitive_intent(operator_id,'admin.mfa.recovery.'||p_action,p_request,p_intent);
  next_state:=case p_action when 'review' then 'reviewed' when 'approve' then 'approved'
    when 'deny' then 'denied' else 'executing' end;
  update member_private.admin_mfa_recoveries set state=next_state,
    reviewer=case when p_action='review' then operator_id else reviewer end,
    approver=case when p_action='approve' then operator_id else approver end,
    executor=case when p_action='execute' then operator_id else executor end,
    execution_intent=case when p_action='execute' then p_intent else execution_intent end,
    lease_until=case when p_action='execute' then clock_timestamp()+interval '2 minutes' else lease_until end,
    attempts=attempts+case when p_action='execute' then 1 else 0 end
   where id=p_request;
  insert into member_private.admin_mfa_recovery_events(request_id,admin_id,event) values(p_request,operator_id,next_state);
  return next_state;
end;
$$;

create function public.admin_mfa_recovery_auth_work(p_request uuid,p_intent uuid,p_executor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item member_private.admin_mfa_recoveries%rowtype; target uuid; execution_session uuid;
begin
 select * into item from member_private.admin_mfa_recoveries where id=p_request and state='executing'
   and execution_intent=p_intent and lease_until>clock_timestamp() for update;
 if not found or not exists(select 1 from member_private.admin_mfa_recovery_gate where enabled)
   or member_private.verification_admin(p_executor,'admin.mfa.recovery.execute') is distinct from item.executor then
   return null;
 end if;
 select session_id into execution_session from member_private.admin_action_intents where id=p_intent;
 if not exists(select 1 from auth.sessions s join auth.mfa_factors f on f.id=s.factor_id
     where s.id=execution_session and s.user_id=p_executor and s.aal='aal2'
     and (s.not_after is null or s.not_after>clock_timestamp())
     and f.user_id=p_executor and f.status='verified' and f.factor_type='totp') then return null; end if;
 select auth_user_id into target from public.admins where id=item.applicant and is_active for share;
 if target is null or not member_private.active_member(target) or not exists(
    select 1 from public.admins a where a.id=item.approver and a.is_active
      and member_private.active_member(a.auth_user_id)
      and member_private.verification_admin(a.auth_user_id,'admin.mfa.recovery.approve')=a.id) then return null; end if;
 return jsonb_build_object('actor',target,'factors',
   (select coalesce(jsonb_agg(id),'[]') from auth.mfa_factors where user_id=target));
end;
$$;

create function public.finish_admin_mfa_recovery_work(p_request uuid,p_intent uuid,p_executor uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare item member_private.admin_mfa_recoveries%rowtype; target uuid; success boolean;
begin
 select * into item from member_private.admin_mfa_recoveries where id=p_request and state='executing'
   and execution_intent=p_intent and executor in (select id from public.admins where auth_user_id=p_executor) for update;
 if not found then return false; end if;
 select auth_user_id into target from public.admins where id=item.applicant for share;
 success:=not exists(select 1 from auth.mfa_factors where user_id=target);
 if success then
   delete from auth.sessions where user_id=target;
   update member_private.admin_action_intents set requested_at='-infinity'
    where admin_id=item.applicant and used_totp is null;
 end if;
 update member_private.admin_mfa_recoveries set state=case when success then 'reenroll' else 'retry_pending' end,
   reenroll_at=case when success then clock_timestamp() end where id=p_request;
 insert into member_private.admin_mfa_recovery_events(request_id,admin_id,event)
   values(p_request,item.executor,case when success then 'reenrollment_required' else 'execution_incomplete' end);
 return success;
end;
$$;

create function public.admin_mfa_recovery_status(p_request uuid,p_action text default 'status') returns text
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recovery_actor(); item member_private.admin_mfa_recoveries%rowtype;
begin
 select * into item from member_private.admin_mfa_recoveries where applicant=actor and id=p_request for update;
 if not found then raise exception 'recovery unavailable' using errcode='42501'; end if;
 if p_action='cancel' and item.state in ('identity_pending','reviewed','approved') then
   update member_private.admin_mfa_recoveries set state='cancelled' where id=item.id;
   insert into member_private.admin_mfa_recovery_events(request_id,admin_id,event) values(item.id,actor,'cancelled');
   return 'cancelled';
 elsif p_action='complete' and item.state='reenroll' then
   perform member_private.require_recent_totp_before_recovery(auth.uid());
   if not exists(select 1 from auth.sessions s join auth.mfa_factors f on f.id=s.factor_id
      where s.id=(auth.jwt()->>'session_id')::uuid and s.created_at>=item.reenroll_at
       and f.created_at>=item.reenroll_at and f.user_id=auth.uid()) then
     raise exception 'recovery unavailable' using errcode='42501';
   end if;
   update member_private.admin_mfa_recoveries set state='completed' where id=item.id;
   insert into member_private.admin_mfa_recovery_events(request_id,admin_id,event) values(item.id,actor,'completed');
   return 'completed';
 elsif p_action<>'status' then
   raise exception 'recovery unavailable' using errcode='42501';
 end if;
 if item.state in ('identity_pending','reviewed','approved') and item.expires_at<=clock_timestamp() then return 'expired'; end if;
 return item.state;
end;
$$;

revoke all on function member_private.recovery_actor(),member_private.recovery_blocks_admin(uuid),
 member_private.recovery_operator(text,uuid),public.request_admin_mfa_recovery(),
 public.begin_admin_mfa_recovery_step(text,uuid),public.apply_admin_mfa_recovery_step(text,uuid,uuid),
 public.admin_mfa_recovery_auth_work(uuid,uuid,uuid),public.finish_admin_mfa_recovery_work(uuid,uuid,uuid),
 public.admin_mfa_recovery_status(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.request_admin_mfa_recovery(),public.begin_admin_mfa_recovery_step(text,uuid),
 public.apply_admin_mfa_recovery_step(text,uuid,uuid),public.admin_mfa_recovery_status(uuid,text) to authenticated;
grant execute on function public.admin_mfa_recovery_auth_work(uuid,uuid,uuid),
 public.finish_admin_mfa_recovery_work(uuid,uuid,uuid) to service_role;
commit;
