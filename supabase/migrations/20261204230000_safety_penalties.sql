begin;
insert into public.admin_permissions(code,description) values
 ('safety.penalties.notice','Issue caution or warning'),('safety.penalties.limit','Apply feature limits'),
 ('safety.penalties.suspend','Temporarily suspend an account'),('safety.penalties.ban','Permanently suspend an account'),
 ('safety.penalties.revoke','Revoke a penalty');

create table member_private.safety_penalties(
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.accounts(id) on delete restrict,
  admin_id uuid not null references public.admins(id) on delete restrict,
  related_report uuid references public.reports(id) on delete restrict,
  kind text not null check(kind in ('caution','warning','limit','suspend','ban')),
  feature text,
  member_reason text not null check(length(member_reason) between 1 and 400),
  internal_reason text not null check(length(internal_reason) between 1 and 400),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references public.admins(id) on delete restrict,
  check ((kind='limit' and feature in ('like','message_like','message','date','profile','photo')) or (kind<>'limit' and feature is null)),
  check (expires_at is null or expires_at>created_at),
  check ((revoked_at is null)=(revoked_by is null))
);
create index safety_penalties_member_idx on member_private.safety_penalties(member_id,created_at desc) where revoked_at is null;
alter table member_private.safety_penalties enable row level security;
revoke all on member_private.safety_penalties from public,anon,authenticated;

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
    or (action in ('safety_penalty_issue','safety_penalty_revoke') and admin_id is not null and request_key is not null
      and verification_request_id is null and verification_document_id is null));

create function public.issue_safety_penalty(p_member uuid,p_kind text,p_member_reason text,p_internal_reason text,
  p_confirm boolean,p_feature text default null,p_until timestamptz default null,p_report uuid default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare reviewer uuid; member_status text; result uuid;
begin
  if p_kind is null or p_kind not in ('caution','warning','limit','suspend','ban') or p_confirm is distinct from true
    or p_member is null or p_member=auth.uid() or length(coalesce(btrim(p_member_reason),'')) not between 1 and 400
    or length(coalesce(btrim(p_internal_reason),'')) not between 1 and 400
    or (p_kind='suspend' and p_until is null) or (p_kind='ban' and p_until is not null)
    or (p_until is not null and p_until<=clock_timestamp())
    or (p_kind='limit' and (p_feature is null or p_feature not in ('like','message_like','message','date','profile','photo')))
    or (p_kind<>'limit' and p_feature is not null) then raise exception 'invalid penalty' using errcode='22023'; end if;
  reviewer:=member_private.report_operator(case p_kind when 'suspend' then 'safety.penalties.suspend'
    when 'ban' then 'safety.penalties.ban' when 'limit' then 'safety.penalties.limit' else 'safety.penalties.notice' end);
  perform member_private.require_recent_totp(auth.uid());
  select status into member_status from public.accounts where id=p_member for update;
  if member_status is distinct from 'active' and not (member_status in ('suspended','banned') and exists(
    select 1 from member_private.safety_penalties where member_id=p_member and kind in ('suspend','ban') and revoked_at is null
  )) then raise exception 'penalty target unavailable' using errcode='42501'; end if;
  if exists(select 1 from public.admins where auth_user_id=p_member and is_active) then
    raise exception 'penalty target unavailable' using errcode='42501';
  end if;
  if p_report is not null and not exists(select 1 from public.reports where id=p_report and reported_user_id=p_member) then
    raise exception 'penalty target unavailable' using errcode='42501';
  end if;
  insert into member_private.safety_penalties(member_id,admin_id,related_report,kind,feature,member_reason,internal_reason,expires_at)
    values(p_member,reviewer,p_report,p_kind,p_feature,btrim(p_member_reason),btrim(p_internal_reason),p_until)
    returning id into result;
  if p_kind in ('suspend','ban') then
    update public.accounts set status=case when p_kind='ban' or status='banned' then 'banned' else 'suspended' end where id=p_member;
    delete from auth.sessions where user_id=p_member;
  end if;
  insert into public.audit_logs(admin_id,report_id,action,reason,request_key)
    values(reviewer,p_report,'safety_penalty_issue',btrim(p_internal_reason),result);
  return result;
end;
$$;

create function public.revoke_safety_penalty(p_id uuid,p_reason text,p_confirm boolean)
returns void language plpgsql security definer set search_path='' as $$
declare reviewer uuid; target uuid; item member_private.safety_penalties%rowtype;
begin
  if p_confirm is distinct from true or length(coalesce(btrim(p_reason),'')) not between 1 and 400 then
    raise exception 'invalid penalty operation' using errcode='22023';
  end if;
  reviewer:=member_private.report_operator('safety.penalties.revoke');
  perform member_private.require_recent_totp(auth.uid());
  select member_id into target from member_private.safety_penalties where id=p_id;
  perform 1 from public.accounts where id=target for update;
  update member_private.safety_penalties set revoked_at=clock_timestamp(),revoked_by=reviewer
    where id=p_id and revoked_at is null returning * into item;
  if not found then raise exception 'penalty operation unavailable' using errcode='42501'; end if;
  if item.kind in ('suspend','ban') then
    update public.accounts set status=case
      when exists(select 1 from member_private.safety_penalties where member_id=target and kind='ban' and revoked_at is null) then 'banned'
      when exists(select 1 from member_private.safety_penalties where member_id=target and kind='suspend' and revoked_at is null) then 'suspended'
      else 'active' end
      where id=target and status in ('suspended','banned');
  end if;
  insert into public.audit_logs(admin_id,report_id,action,reason,request_key)
    values(reviewer,item.related_report,'safety_penalty_revoke',btrim(p_reason),p_id);
end;
$$;
revoke all on function public.issue_safety_penalty(uuid,text,text,text,boolean,text,timestamptz,uuid),
 public.revoke_safety_penalty(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.issue_safety_penalty(uuid,text,text,text,boolean,text,timestamptz,uuid),
 public.revoke_safety_penalty(uuid,text,boolean) to authenticated;

create function member_private.enforce_penalty_feature() returns trigger
language plpgsql security definer set search_path='' as $$
declare actor uuid; action text:=tg_argv[0];
begin
  if action in ('profile','photo') then
    actor:=new.user_id;
    if action='profile' and auth.uid() is distinct from actor then return new; end if;
    if action='photo' and (to_jsonb(new)->>'state'<>'ready' or to_jsonb(old)->>'state'='ready') then return new; end if;
  else
    actor:=new.sender_id;
  end if;
  perform id from public.accounts where id=actor for share;
  if exists(select 1 from member_private.safety_penalties
    where member_id=actor and kind='limit' and revoked_at is null
      and (feature=action or (action='like' and feature='message_like' and to_jsonb(new)->>'like_type'='message'))
      and (expires_at is null or expires_at>clock_timestamp())) then
    raise exception 'feature unavailable' using errcode='42501';
  end if;
  return new;
end;
$$;
revoke all on function member_private.enforce_penalty_feature() from public,anon,authenticated;
create trigger safety_limit_likes before insert on public.likes
  for each row execute function member_private.enforce_penalty_feature('like');
create trigger safety_limit_messages before insert on public.messages
  for each row execute function member_private.enforce_penalty_feature('message');
create trigger safety_limit_date before insert on member_private.date_invitations
  for each row execute function member_private.enforce_penalty_feature('date');
create trigger safety_limit_profile before update on public.profiles
  for each row execute function member_private.enforce_penalty_feature('profile');
create trigger safety_limit_photo before update of state on public.profile_photos
  for each row execute function member_private.enforce_penalty_feature('photo');

create function public.get_my_safety_notices() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(own) order by own.created_at desc),'[]') into result
  from (select id,kind,feature,member_reason,created_at,expires_at from member_private.safety_penalties
    where member_id=actor and revoked_at is null order by created_at desc limit 50) own;
  return result;
end;
$$;
revoke all on function public.get_my_safety_notices() from public,anon,authenticated;
grant execute on function public.get_my_safety_notices() to authenticated;


commit;

