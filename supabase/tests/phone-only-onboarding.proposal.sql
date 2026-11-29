-- Proposal A. This file is intentionally outside supabase/migrations.
-- Apply only to the disposable loopback database in Phase 3-E tests.
begin;
create function member_private.has_verified_account_identity(member_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from auth.users u where u.id=member_id and (
      u.email_confirmed_at is not null
      or (nullif(u.email,'') is null and u.phone_confirmed_at is not null
        and u.phone ~ '^\+?81[0-9]{10}$'
        and exists(select 1 from auth.identities i where i.user_id=u.id and i.provider='phone'))
    )
  );
$$;
revoke all on function member_private.has_verified_account_identity(uuid) from public,anon,authenticated;

create or replace function member_private.active_member(member_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.accounts a join auth.users u on u.id=a.id
    where a.id=member_id and a.status='active' and
      (u.email_confirmed_at is not null or (a.registration_completed and member_private.has_verified_account_identity(a.id))));
$$;

create or replace function public.onboarding_status() returns text
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=auth.uid(); account public.accounts%rowtype;
begin
  if actor is null then raise exception 'authentication required' using errcode='42501'; end if;
  select * into account from public.accounts where id=actor;
  if account.status in ('suspended','banned') then return 'suspended'; end if;
  if account.status in ('withdrawing','withdrawn') then return 'withdrawn'; end if;
  if not member_private.has_verified_account_identity(actor) then
    return 'unconfirmed';
  end if;
  if account.status='active' and account.registration_completed then
    return case when account.age_verified_at is null then 'home_unverified' else 'home' end;
  end if;
  return 'onboarding';
end;
$$;

create or replace function public.complete_onboarding(p_nickname text,p_birth_date date,p_gender text,
  p_preferred_gender text,p_prefecture text,p_purpose text,p_marital_history text,
  p_not_high_school boolean,p_terms_version text,p_privacy_version text) returns text
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); verified_at timestamptz; current_status text;
begin
  if actor is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('sereness.onboarding:'||actor::text,0));
  perform id from public.accounts where id=actor for update;
  current_status:=public.onboarding_status();
  if current_status in ('home','home_unverified') then return current_status; end if;
  if current_status<>'onboarding' then raise exception 'account unavailable' using errcode='42501'; end if;
  select email_confirmed_at into strict verified_at from auth.users where id=actor;
  if p_birth_date is null or not isfinite(p_birth_date) or
    p_birth_date>((timezone('Asia/Tokyo',now())::date - interval '18 years')::date)
    or p_not_high_school is distinct from true
    or p_terms_version is distinct from 'local-v1' or p_privacy_version is distinct from 'local-v1'
    or p_nickname is null or char_length(btrim(p_nickname)) not between 1 and 30
    or p_prefecture is null or char_length(btrim(p_prefecture)) not between 1 and 30
    or coalesce(p_gender,'') not in ('male','female','other','undisclosed')
    or coalesce(p_preferred_gender,'') not in ('male','female','any')
    or coalesce(p_purpose,'') not in ('dating','marriage','remarriage')
    or coalesce(p_marital_history,'') not in ('never','divorced','widowed','undisclosed') then
    raise exception 'invalid profile' using errcode='22023';
  end if;
  insert into public.accounts(id,status,email_verified_at,terms_version,terms_accepted_at,
      privacy_version,privacy_accepted_at,registration_completed)
    values(actor,'active',verified_at,p_terms_version,now(),p_privacy_version,now(),true)
    on conflict(id) do update set status='active',registration_completed=true,email_verified_at=excluded.email_verified_at,
      terms_version=excluded.terms_version,terms_accepted_at=excluded.terms_accepted_at,
      privacy_version=excluded.privacy_version,privacy_accepted_at=excluded.privacy_accepted_at,updated_at=now();
  insert into public.account_private(user_id,birth_date,signup_gender,preferred_gender,relationship_purpose,
      marital_history,not_high_school_attested_at)
    values(actor,p_birth_date,p_gender,p_preferred_gender,p_purpose,p_marital_history,now())
    on conflict(user_id) do update set birth_date=excluded.birth_date,signup_gender=excluded.signup_gender,
      preferred_gender=excluded.preferred_gender,relationship_purpose=excluded.relationship_purpose,
      marital_history=excluded.marital_history,not_high_school_attested_at=excluded.not_high_school_attested_at,updated_at=now();
  insert into public.profiles(user_id,nickname,prefecture)
    values(actor,btrim(p_nickname),btrim(p_prefecture))
    on conflict(user_id) do update set nickname=excluded.nickname,prefecture=excluded.prefecture;
  return public.onboarding_status();
end;
$$;
commit;
