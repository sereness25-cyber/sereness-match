begin;
create table member_private.admin_mfa_recovery_sessions(
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references member_private.admin_mfa_recoveries(id),
  applicant uuid not null references public.admins(id),
  auth_session uuid not null,
  digest bytea not null unique,
  scope text not null check(scope in ('manage_request','reenroll')),
  issued_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoke_reason text
);
create index admin_mfa_recovery_session_case_idx on member_private.admin_mfa_recovery_sessions(request_id);
alter table member_private.admin_mfa_recovery_sessions enable row level security;
revoke all on member_private.admin_mfa_recovery_sessions from public,anon,authenticated,service_role;

create function member_private.revoke_recovery_sessions_on_admin_stop() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.is_active and not new.is_active then
    update member_private.admin_mfa_recovery_sessions set revoked_at=clock_timestamp(),revoke_reason='admin_stopped'
      where applicant=new.id and revoked_at is null;
  end if;
  return new;
end;
$$;
revoke all on function member_private.revoke_recovery_sessions_on_admin_stop() from public,anon,authenticated,service_role;
create trigger revoke_recovery_sessions_on_admin_stop after update of is_active on public.admins
 for each row execute function member_private.revoke_recovery_sessions_on_admin_stop();

alter function public.admin_mfa_recovery_status(uuid,text) set schema member_private;
revoke all on function member_private.admin_mfa_recovery_status(uuid,text) from public,anon,authenticated,service_role;

create function public.issue_admin_mfa_recovery_session(p_request uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recovery_actor(); token uuid:=gen_random_uuid();
  sid uuid:=(auth.jwt()->>'session_id')::uuid; item member_private.admin_mfa_recoveries%rowtype;
begin
  select * into item from member_private.admin_mfa_recoveries where applicant=actor and id=p_request for update;
  if sid is null or not found or item.state in ('cancelled','denied','completed') or
    (item.state in ('identity_pending','reviewed','approved') and item.expires_at<=clock_timestamp())
    or (item.state='reenroll' and not exists(select 1 from auth.sessions where id=sid and created_at>=item.reenroll_at)) then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  update member_private.admin_mfa_recovery_sessions set revoked_at=clock_timestamp(),revoke_reason='reissued'
    where request_id=p_request and auth_session=sid and revoked_at is null;
  insert into member_private.admin_mfa_recovery_sessions(request_id,applicant,auth_session,digest,scope,expires_at)
    values(p_request,actor,sid,sha256(convert_to(token::text,'UTF8')),
      case when item.state='reenroll' then 'reenroll' else 'manage_request' end,clock_timestamp()+interval '5 minutes');
  return token;
end;
$$;

create function public.admin_mfa_recovery_status(p_request uuid,p_action text,p_recovery_token uuid) returns text
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.recovery_actor(); item member_private.admin_mfa_recoveries%rowtype;
  grant_row member_private.admin_mfa_recovery_sessions%rowtype; result text;
begin
  select * into item from member_private.admin_mfa_recoveries where applicant=actor and id=p_request for update;
  if not found or item.state in ('cancelled','denied','completed') or
    (item.state in ('identity_pending','reviewed','approved') and item.expires_at<=clock_timestamp()) then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  select * into grant_row from member_private.admin_mfa_recovery_sessions where
    digest=sha256(convert_to(p_recovery_token::text,'UTF8')) and request_id=p_request and applicant=actor
    and auth_session=(auth.jwt()->>'session_id')::uuid and revoked_at is null for update;
  if not found or grant_row.expires_at<=clock_timestamp() or
    grant_row.scope is distinct from (case when item.state='reenroll' then 'reenroll' else 'manage_request' end)
    or p_action is null or p_action not in ('status','cancel','complete')
    or (p_action='complete' and grant_row.scope<>'reenroll') then
    raise exception 'recovery unavailable' using errcode='42501';
  end if;
  result:=member_private.admin_mfa_recovery_status(p_request,p_action);
  update member_private.admin_mfa_recovery_sessions set last_used_at=clock_timestamp() where id=grant_row.id;
  if result in ('cancelled','completed') then
    update member_private.admin_mfa_recovery_sessions set revoked_at=clock_timestamp(),revoke_reason=result
      where request_id=p_request and revoked_at is null;
  end if;
  return result;
end;
$$;
revoke all on function public.issue_admin_mfa_recovery_session(uuid),public.admin_mfa_recovery_status(uuid,text,uuid)
 from public,anon,authenticated,service_role;
grant execute on function public.issue_admin_mfa_recovery_session(uuid),public.admin_mfa_recovery_status(uuid,text,uuid)
 to authenticated;
commit;
