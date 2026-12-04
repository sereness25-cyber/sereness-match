begin;
create function member_private.require_recent_totp(actor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare claims jsonb:=auth.jwt(); verified_at timestamptz; current_time_at_db timestamptz:=clock_timestamp();
begin
  if claims->>'aal' is distinct from 'aal2' or actor is distinct from auth.uid() then
    raise exception 'recent authenticator verification required' using errcode='42501';
  end if;
  perform member_private.lock_activity_session(actor);
  perform 1 from auth.sessions s join auth.mfa_factors f on f.id=s.factor_id
    where s.id=(claims->>'session_id')::uuid and s.user_id=actor and s.aal='aal2'
      and f.user_id=actor and f.status='verified' and f.factor_type='totp' for share of f;
  if not found then raise exception 'recent authenticator verification required' using errcode='42501'; end if;
  select max(to_timestamp((entry->>'timestamp')::double precision)) into verified_at
    from jsonb_array_elements(coalesce(claims->'amr','[]'::jsonb)) entry
    where entry->>'method'='totp';
  if verified_at is null or verified_at>current_time_at_db
    or verified_at<=current_time_at_db-interval '5 minutes' then
    raise exception 'recent authenticator verification required' using errcode='42501';
  end if;
end;
$$;
revoke all on function member_private.require_recent_totp(uuid) from public,anon,authenticated;

create or replace function public.read_report_evidence(p_report uuid,p_reason text)
returns table (evidence_id uuid, message_id uuid, snapshot jsonb)
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); reviewer uuid;
begin
  if p_reason is null or p_reason !~ '[^[:space:]]' or char_length(btrim(p_reason))>500 then
    raise exception 'review reason required' using errcode='22023';
  end if;
  perform id from public.accounts where id=actor for share;
  if not member_private.active_member(actor) then raise exception 'evidence unavailable' using errcode='42501'; end if;
  select a.id into reviewer from public.admins a
    join public.admin_role_permissions rp on rp.role_id=a.role_id
    join public.admin_permissions ap on ap.id=rp.permission_id and ap.code='reports.evidence.read'
    join public.reports r on r.assigned_admin_id=a.id and r.id=p_report
    where a.auth_user_id=actor and a.is_active
    for share of a,r,rp,ap;
  if not found then raise exception 'evidence unavailable' using errcode='42501'; end if;
  perform member_private.require_recent_totp(actor);
  insert into public.audit_logs(admin_id,report_id,action,reason)
    values(reviewer,p_report,'report_evidence_read',btrim(p_reason));
  return query select e.id,e.message_id,e.snapshot from public.report_evidence e
    where e.report_id=p_report and (e.expires_at is null or e.expires_at>now());
end;
$$;
commit;
