begin;
create table member_private.account_withdrawals(
  user_id uuid primary key references public.accounts(id) on delete restrict,
  requested_at timestamptz not null default clock_timestamp()
);
alter table member_private.account_withdrawals enable row level security;
revoke all on member_private.account_withdrawals from public,anon,authenticated;

create function public.withdraw_my_account(p_confirm boolean) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  if p_confirm is distinct from true then raise exception 'withdrawal confirmation required' using errcode='22023'; end if;
  perform id from public.accounts where id=actor for update;
  if not found or member_private.recent_member_password() is distinct from actor then
    raise exception 'withdrawal unavailable' using errcode='42501';
  end if;
  if exists(select 1 from public.admins where auth_user_id=actor and is_active) then
    raise exception 'withdrawal unavailable' using errcode='42501';
  end if;
  if exists(select 1 from public.entitlements where user_id=actor and source='subscription' and starts_at<=clock_timestamp()
    and (expires_at is null or expires_at>clock_timestamp()) and (revoked_at is null or revoked_at>clock_timestamp())) then
    raise exception 'subscription review required' using errcode='42501';
  end if;
  insert into member_private.account_withdrawals(user_id) values(actor);
  update public.accounts set status='withdrawn' where id=actor;
  update public.profiles set visibility='private' where user_id=actor;
  delete from auth.sessions where user_id=actor;
end;
$$;
revoke all on function public.withdraw_my_account(boolean) from public,anon,authenticated;
grant execute on function public.withdraw_my_account(boolean) to authenticated;
create or replace function member_private.enforce_penalty_feature() returns trigger
language plpgsql security definer set search_path='' as $$
declare actor uuid; action text:=tg_argv[0];
begin
  if action in ('profile','photo') then
    actor:=new.user_id;
    if action='profile' and (auth.uid() is distinct from actor or (to_jsonb(new)->>'visibility'='private' and
      exists (select 1 from public.accounts where id=actor and status='withdrawn'))) then return new; end if;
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
commit;

