begin;
alter table member_private.admin_action_intents
  drop constraint admin_action_intents_operation_check,
  add constraint admin_action_intents_operation_check check(operation in (
    'verification.view','verification.delete','penalty.correct','attachment.read','storage.orphan.recover',
    'verification.assign','verification.unassign','verification.decision','admin.mfa.remove'));

create table member_private.admin_mfa_removals(
  id uuid primary key references member_private.admin_action_intents(id),
  admin_id uuid not null references public.admins(id),
  actor_id uuid not null,
  factor_id uuid not null,
  completed_at timestamptz
);
alter table member_private.admin_mfa_removals enable row level security;
revoke all on member_private.admin_mfa_removals from public,anon,authenticated;
create index admin_mfa_removals_actor_idx on member_private.admin_mfa_removals(actor_id);

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
    or (action in ('safety_penalty_issue','safety_penalty_revoke','safety_appeal_review','safety_signal_assign',
      'safety_signal_review','safety_attachment_read','safety_orphan_claim','safety_orphan_result',
      'safety_mfa_removal_requested','safety_mfa_removed')
      and admin_id is not null and request_key is not null and verification_request_id is null and verification_document_id is null));

create function member_private.admin_mfa_removal_operator(p_factor uuid) returns uuid
language plpgsql set search_path='' as $$
declare actor uuid:=auth.uid(); operator_id uuid;
begin
  perform id from public.accounts where id=actor for share;
  if not member_private.active_member(actor) then
    raise exception 'factor unavailable' using errcode='42501';
  end if;
  perform member_private.lock_activity_session(actor);
  select id into operator_id from public.admins where auth_user_id=actor and is_active for share;
  if operator_id is null or not exists(select 1 from auth.mfa_factors
    where id=p_factor and user_id=actor and factor_type='totp' and status='verified') then
    raise exception 'factor unavailable' using errcode='42501';
  end if;
  return operator_id;
end;
$$;

create function public.begin_admin_mfa_removal(p_factor uuid) returns uuid
language plpgsql security definer set search_path='' as $$
begin
  return member_private.start_sensitive_intent(
    member_private.admin_mfa_removal_operator(p_factor),'admin.mfa.remove',p_factor);
end;
$$;

create function public.authorize_admin_mfa_removal(p_factor uuid,p_intent uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare operator_id uuid:=member_private.admin_mfa_removal_operator(p_factor);
begin
  perform member_private.take_sensitive_intent(operator_id,'admin.mfa.remove',p_factor,p_intent);
  if not exists(select 1 from auth.sessions where id=(auth.jwt()->>'session_id')::uuid and factor_id=p_factor) then
    raise exception 'factor unavailable' using errcode='42501';
  end if;
  insert into member_private.admin_mfa_removals(id,admin_id,actor_id,factor_id)
    values(p_intent,operator_id,auth.uid(),p_factor);
  insert into public.audit_logs(admin_id,action,reason,request_key)
    values(operator_id,'safety_mfa_removal_requested','self_service',p_intent);
  return true;
end;
$$;

create function public.complete_admin_mfa_removal(p_actor uuid,p_factor uuid,p_intent uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare item member_private.admin_mfa_removals%rowtype;
begin
  select * into item from member_private.admin_mfa_removals
    where id=p_intent and actor_id=p_actor and factor_id=p_factor for update;
  if not found then return false; end if;
  if item.completed_at is not null then return true; end if;
  if exists(select 1 from auth.mfa_factors where id=item.factor_id and user_id=p_actor) then return false; end if;
  delete from auth.sessions where user_id=p_actor;
  update member_private.admin_mfa_removals set completed_at=clock_timestamp() where id=item.id;
  insert into public.audit_logs(admin_id,action,reason,request_key)
    values(item.admin_id,'safety_mfa_removed','self_service',p_intent);
  return true;
end;
$$;

create function public.admin_mfa_session_ready() returns boolean
language sql security definer set search_path='' as $$
  select auth.uid() is not null and (
    not exists(select 1 from member_private.admin_mfa_removals where actor_id=auth.uid())
    or (auth.jwt()->>'aal'='aal2' and exists(
    select 1 from auth.sessions s join auth.mfa_factors f on f.id=s.factor_id
    where s.id=nullif(auth.jwt()->>'session_id','')::uuid and s.user_id=auth.uid() and s.aal='aal2'
      and f.user_id=auth.uid() and f.status='verified' and f.factor_type='totp'
      and f.id not in (select factor_id from member_private.admin_mfa_removals where actor_id=auth.uid()))));
$$;

create or replace function member_private.verification_admin(actor uuid,permission_code text) returns uuid
language plpgsql set search_path='' as $$
declare result uuid;
begin
  if auth.uid()=actor and not public.admin_mfa_session_ready() then return null; end if;
  select a.id into result from public.admins a
    join public.admin_role_permissions rp on rp.role_id=a.role_id
    join public.admin_permissions p on p.id=rp.permission_id
    where a.auth_user_id=actor and a.is_active and p.code=permission_code
    for share of a,rp,p;
  return result;
end;
$$;

revoke all on function member_private.admin_mfa_removal_operator(uuid),public.begin_admin_mfa_removal(uuid),
  public.authorize_admin_mfa_removal(uuid,uuid),public.complete_admin_mfa_removal(uuid,uuid,uuid),public.admin_mfa_session_ready()
  from public,anon,authenticated;
grant execute on function public.begin_admin_mfa_removal(uuid),public.authorize_admin_mfa_removal(uuid,uuid),public.admin_mfa_session_ready()
  to authenticated;
grant execute on function public.complete_admin_mfa_removal(uuid,uuid,uuid) to service_role;
commit;
