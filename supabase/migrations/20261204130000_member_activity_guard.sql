
begin;

create table member_private.activity_block_boundaries (
  first_user uuid not null references public.accounts(id) on delete cascade,
  second_user uuid not null references public.accounts(id) on delete cascade,
  changed_at timestamptz not null,
  primary key (first_user, second_user)
);
alter table member_private.activity_block_boundaries enable row level security;
revoke all on member_private.activity_block_boundaries from public, anon, authenticated;

create function member_private.mark_activity_block_boundary() returns trigger
language plpgsql security definer set search_path='' as $$
declare entry public.blocks;
begin
  entry := case when tg_op='DELETE' then old else new end;
  insert into member_private.activity_block_boundaries as boundary values (
    least(entry.blocker_id,entry.blocked_id),greatest(entry.blocker_id,entry.blocked_id),clock_timestamp())
  on conflict (first_user,second_user) do update
    set changed_at=greatest(boundary.changed_at,excluded.changed_at);
  return null;
end;
$$;
revoke all on function member_private.mark_activity_block_boundary() from public, anon, authenticated;
create trigger activity_block_boundary after insert or delete on public.blocks
for each row execute function member_private.mark_activity_block_boundary();

create function member_private.lock_activity_session(actor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare claims jsonb:=nullif(current_setting('request.jwt.claims',true),'')::jsonb;
begin
  if claims is not null then
    perform 1 from auth.sessions where user_id=actor and id=(claims->>'session_id')::uuid
      and (not_after is null or not_after>clock_timestamp()) for share;
    if not found then
      raise exception 'account unavailable' using errcode='42501';
    end if;
  end if;
end;
$$;

create function member_private.activity_block_boundary(actor uuid, target uuid) returns timestamptz
language sql stable set search_path='' as $$
  select changed_at from member_private.activity_block_boundaries
  where first_user=least(actor,target) and second_user=greatest(actor,target);
$$;

create function member_private.assert_activity_block_boundary(actor uuid, target uuid, initial_boundary timestamptz) returns void
language plpgsql set search_path='' as $$
begin
  if member_private.activity_block_boundary(actor,target) is distinct from initial_boundary then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
end;
$$;
revoke all on function member_private.lock_activity_session(uuid),
  member_private.activity_block_boundary(uuid,uuid),
  member_private.assert_activity_block_boundary(uuid,uuid,timestamptz) from public, anon, authenticated;

create policy profiles_active_session on public.profiles as restrictive for select to authenticated
using ((select member_private.chat_session_valid()));


create or replace function public.read_member_profile(target uuid, preview boolean default false)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=auth.uid(); result jsonb;
begin
  if not member_private.active_member(actor) or not member_private.chat_session_valid() then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
  select jsonb_build_object(
    'user_id',p.user_id,'nickname',p.nickname,'prefecture',p.prefecture,'bio',p.bio,
    'age',extract(year from age(timezone('Asia/Tokyo',now())::date,d.birth_date))::integer,
    'identity_verified',a.identity_verified_at is not null,
    'purpose',case when 'purpose'=any(d.profile_public_fields) then d.relationship_purpose end,
    'marital_history',case when 'marital_history'=any(d.profile_public_fields) then d.marital_history end,
    'gender',case when 'gender'=any(d.profile_public_fields) then d.signup_gender end,
    'details',case when actor=target and not preview then coalesce(d.profile_details,'{}') else
      coalesce((select jsonb_object_agg(e.key,e.value) from jsonb_each(d.profile_details) e
        where e.key=any(d.profile_public_fields)),'{}') end
  ) || case when actor=target then jsonb_build_object(
    'visibility',p.visibility,'revision',p.profile_revision,
    'public_fields',coalesce(d.profile_public_fields,'{}'),
    'completion',round(100.0 * ((case when length(trim(p.bio))>0 then 1 else 0 end)
      + (case when member_private.profile_has_photo(p.user_id) then 1 else 0 end)
      + (case when a.registration_completed then 7 else 0 end)
      + (select count(*) from jsonb_object_keys(coalesce(d.profile_details,'{}')))) /
      (9+(select count(*) from jsonb_object_keys(member_private.profile_field_rules())))),
    'has_photo',member_private.profile_has_photo(p.user_id),
    'signup',case when not preview then jsonb_build_object('gender',d.signup_gender,
      'preferred_gender',d.preferred_gender,'purpose',d.relationship_purpose,'marital_history',d.marital_history) end
  ) else '{}'::jsonb end
  into result
  from public.profiles p join public.accounts a on a.id=p.user_id
  left join public.account_private d on d.user_id=p.user_id
  where p.user_id=target and member_private.active_member(target)
    and (actor=target or (p.visibility='public' and member_private.discovery_ready(actor)
      and member_private.discovery_ready(target) and member_private.can_see_peer(target)));
  return result;
end;
$$;

create or replace function public.record_footprint(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
  initial_boundary timestamptz:=member_private.activity_block_boundary(actor,p_target);
begin
  if p_target=actor then return; end if;
  perform member_private.lock_exchange(actor,p_target);
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  perform member_private.assert_activity_block_boundary(actor,p_target,initial_boundary);
  perform user_id from public.profiles where user_id=p_target for share;
  if not member_private.exchange_profile_visible(actor,p_target) then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
  if coalesce((select leave_footprints from public.user_settings where user_id=actor),true) then
    insert into public.footprints(viewer_id,target_user_id) values(actor,p_target)
    on conflict(viewer_id,target_user_id) do update set
      last_viewed_at=greatest(footprints.last_viewed_at,excluded.last_viewed_at),hidden_by_block=false;
  end if;
end;
$$;

create or replace function public.add_favorite(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
  initial_boundary timestamptz:=member_private.activity_block_boundary(actor,p_target);
begin
  perform member_private.lock_exchange(actor,p_target);
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  perform member_private.assert_activity_block_boundary(actor,p_target,initial_boundary);
  perform user_id from public.profiles where user_id=p_target for share;
  if not member_private.exchange_profile_visible(actor,p_target) then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
  insert into public.favorites as f(user_id,target_user_id) values(actor,p_target)
    on conflict (user_id,target_user_id) do update set hidden_by_block=false,created_at=excluded.created_at
    where f.hidden_by_block;
end;
$$;

create or replace function public.remove_favorite(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
  initial_boundary timestamptz:=member_private.activity_block_boundary(actor,p_target);
begin
  perform member_private.lock_exchange(actor,p_target);
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  perform member_private.assert_activity_block_boundary(actor,p_target,initial_boundary);
  delete from public.favorites where user_id=actor and target_user_id=p_target;
end;
$$;

create or replace function public.update_user_settings(p_patch jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  perform member_private.validate_settings(p_patch,array['show_last_active','leave_footprints','introduction_opt_in'],false);
  perform id from public.accounts where id=actor for update;
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  perform member_private.settings_actor();
  insert into public.user_settings(user_id) values(actor) on conflict do nothing;
  update public.user_settings s set
    show_last_active=coalesce((p_patch->>'show_last_active')::boolean,s.show_last_active),
    leave_footprints=coalesce((p_patch->>'leave_footprints')::boolean,s.leave_footprints),
    introduction_opt_in=coalesce((p_patch->>'introduction_opt_in')::boolean,s.introduction_opt_in),
    updated_at=now() where s.user_id=actor;
  return public.get_user_settings();
end;
$$;

create or replace function public.update_notification_settings(p_patch jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  perform member_private.validate_settings(p_patch,array[
    'like_enabled','match_enabled','message_enabled','like_push_enabled','match_push_enabled',
    'message_push_enabled','show_message_preview'],false);
  perform id from public.accounts where id=actor for update;
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  perform member_private.settings_actor();
  insert into public.notification_settings(user_id) values(actor) on conflict do nothing;
  update public.notification_settings s set
    like_enabled=coalesce((p_patch->>'like_enabled')::boolean,s.like_enabled),
    match_enabled=coalesce((p_patch->>'match_enabled')::boolean,s.match_enabled),
    message_enabled=coalesce((p_patch->>'message_enabled')::boolean,s.message_enabled),
    like_push_enabled=coalesce((p_patch->>'like_push_enabled')::boolean,s.like_push_enabled),
    match_push_enabled=coalesce((p_patch->>'match_push_enabled')::boolean,s.match_push_enabled),
    message_push_enabled=coalesce((p_patch->>'message_push_enabled')::boolean,s.message_push_enabled),
    show_message_preview=coalesce((p_patch->>'show_message_preview')::boolean,s.show_message_preview),
    updated_at=now() where s.user_id=actor;
  return public.get_notification_settings();
end;
$$;

create or replace function public.get_footprints(p_limit integer default 20,p_before timestamptz default null,p_before_user uuid default null)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); unlimited boolean; items jsonb; cursor jsonb;
begin
  if p_limit is null or p_limit not between 1 and 50 or (p_before is null)<>(p_before_user is null) then
    raise exception 'invalid page' using errcode='22023';
  end if;
  select exists(select 1 from public.entitlements e where e.user_id=actor and e.feature_code='unlimited_footprints'
    and e.source in ('subscription','gender_policy','admin') and e.starts_at<=statement_timestamp()
    and (e.expires_at is null or e.expires_at>statement_timestamp()) and (e.revoked_at is null or e.revoked_at>statement_timestamp())) into unlimited;
  with visible as materialized (
    select f.viewer_id,f.last_viewed_at from public.footprints f
    where f.target_user_id=actor and not f.hidden_by_block and member_private.exchange_profile_visible(actor,f.viewer_id)
      and (not unlimited or p_before is null or (f.last_viewed_at,f.viewer_id)<(p_before,p_before_user))
    order by f.last_viewed_at desc,f.viewer_id desc limit case when unlimited then p_limit+1 else 5 end
  ), page as (
    select *,row_number() over(order by last_viewed_at desc,viewer_id desc) pos from visible
    where p_before is null or (last_viewed_at,viewer_id)<(p_before,p_before_user)
    order by last_viewed_at desc,viewer_id desc limit p_limit+1
  )
  select coalesce(jsonb_agg(jsonb_build_object('peer',member_private.like_peer_card(actor,viewer_id),'at',last_viewed_at)
    order by pos) filter(where pos<=p_limit),'[]'),
    case when count(*)>p_limit then jsonb_agg(jsonb_build_object('at',last_viewed_at,'user',viewer_id) order by pos)->(p_limit-1) end
    into items,cursor from page;
  return jsonb_build_object('items',items,'cursor',cursor,'unlimited',unlimited);
end;
$$;
commit;
