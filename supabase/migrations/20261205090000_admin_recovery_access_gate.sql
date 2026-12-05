begin;

-- Service-role workspace calls pass the actor explicitly and have no user JWT.
-- Check the authoritative recovery state in both invocation modes.
create or replace function member_private.verification_admin(actor uuid,permission_code text) returns uuid
language plpgsql set search_path='' as $$
declare result uuid;
begin
  if member_private.recovery_blocks_admin(actor)
    or (auth.uid()=actor and not public.admin_mfa_session_ready()) then return null; end if;
  select a.id into result from public.admins a
  join public.admin_role_permissions rp on rp.role_id=a.role_id
  join public.admin_permissions p on p.id=rp.permission_id
  where a.auth_user_id=actor and a.is_active and p.code=permission_code for share of a,rp,p;
  return result;
end;
$$;

create or replace function member_private.admin_mfa_removal_operator(p_factor uuid) returns uuid
language plpgsql set search_path='' as $$
declare actor uuid:=auth.uid(); operator_id uuid;
begin
  perform id from public.accounts where id=actor for share;
  if not member_private.active_member(actor) or member_private.recovery_blocks_admin(actor) then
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
commit;
