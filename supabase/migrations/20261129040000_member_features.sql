begin;

create table public.user_settings (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  show_last_active boolean not null default true,
  leave_footprints boolean not null default true,
  introduction_opt_in boolean not null default false,
  updated_at timestamptz not null default now()
);
create table public.notification_settings (
  user_id uuid primary key references public.accounts(id) on delete cascade,
  like_enabled boolean not null default true,
  match_enabled boolean not null default true,
  message_enabled boolean not null default true,
  like_push_enabled boolean not null default false,
  match_push_enabled boolean not null default false,
  message_push_enabled boolean not null default false,
  show_message_preview boolean not null default false,
  updated_at timestamptz not null default now()
);
create table public.footprints (
  viewer_id uuid references public.accounts(id) on delete cascade,
  target_user_id uuid references public.accounts(id) on delete cascade,
  last_viewed_at timestamptz not null default clock_timestamp(),
  view_count bigint not null default 1 check (view_count > 0),
  hidden_by_block boolean not null default false,
  primary key (viewer_id,target_user_id),
  check (viewer_id<>target_user_id)
);
create index footprints_received_idx on public.footprints(target_user_id,last_viewed_at desc,viewer_id desc);
create table public.favorites (
  user_id uuid references public.accounts(id) on delete cascade,
  target_user_id uuid references public.accounts(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  hidden_by_block boolean not null default false,
  primary key (user_id,target_user_id),
  check (user_id<>target_user_id)
);
create index favorites_owner_order_idx on public.favorites(user_id,created_at desc,target_user_id desc);
alter table public.user_settings enable row level security;
alter table public.notification_settings enable row level security;
alter table public.footprints enable row level security;
alter table public.favorites enable row level security;
revoke all on public.user_settings,public.notification_settings,public.footprints,public.favorites from public,anon,authenticated;

create function member_private.settings_actor() returns uuid
language plpgsql set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  if not member_private.active_member(actor) then
    raise exception 'account unavailable' using errcode='42501';
  end if;
  return actor;
end;
$$;
create function member_private.validate_settings(patch jsonb, boolean_keys text[], allow_visibility boolean)
returns void language plpgsql immutable set search_path='' as $$
begin
  if jsonb_typeof(patch) is distinct from 'object' then
    raise exception 'invalid settings' using errcode='22023';
  end if;
  if exists (select 1 from jsonb_each(patch) e
    where not ((e.key=any(boolean_keys) and jsonb_typeof(e.value)='boolean')
      or (allow_visibility and e.key='visibility' and e.value in ('"public"'::jsonb,'"private"'::jsonb)))) then
    raise exception 'invalid settings' using errcode='22023';
  end if;
end;
$$;

create function public.get_user_settings() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
begin
  return (select jsonb_build_object(
    'visibility',coalesce(p.visibility,'private'),
    'show_last_active',coalesce(s.show_last_active,true),
    'leave_footprints',coalesce(s.leave_footprints,true),
    'introduction_opt_in',coalesce(s.introduction_opt_in,false))
    from (select actor id) a
    left join public.user_settings s on s.user_id=a.id
    left join public.profiles p on p.user_id=a.id);
end;
$$;
create function public.update_user_settings(p_patch jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  perform member_private.validate_settings(p_patch,array['show_last_active','leave_footprints','introduction_opt_in'],true);
  perform id from public.accounts where id=actor for update;
  perform member_private.settings_actor();
  insert into public.user_settings(user_id) values(actor) on conflict do nothing;
  update public.user_settings s set
    show_last_active=coalesce((p_patch->>'show_last_active')::boolean,s.show_last_active),
    leave_footprints=coalesce((p_patch->>'leave_footprints')::boolean,s.leave_footprints),
    introduction_opt_in=coalesce((p_patch->>'introduction_opt_in')::boolean,s.introduction_opt_in),
    updated_at=now() where s.user_id=actor;
  if p_patch ? 'visibility' then
    update public.profiles set visibility=p_patch->>'visibility' where user_id=actor;
    if not found then raise exception 'profile unavailable' using errcode='42501'; end if;
  end if;
  return public.get_user_settings();
end;
$$;

create function public.get_notification_settings() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
begin
  return (select jsonb_build_object(
    'like_enabled',coalesce(s.like_enabled,true),
    'match_enabled',coalesce(s.match_enabled,true),
    'message_enabled',coalesce(s.message_enabled,true),
    'like_push_enabled',coalesce(s.like_push_enabled,false),
    'match_push_enabled',coalesce(s.match_push_enabled,false),
    'message_push_enabled',coalesce(s.message_push_enabled,false),
    'show_message_preview',coalesce(s.show_message_preview,false))
    from (select actor id) a left join public.notification_settings s on s.user_id=a.id);
end;
$$;
create function public.update_notification_settings(p_patch jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  perform member_private.validate_settings(p_patch,array[
    'like_enabled','match_enabled','message_enabled','like_push_enabled','match_push_enabled',
    'message_push_enabled','show_message_preview'],false);
  perform id from public.accounts where id=actor for update;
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

-- The same predicate powers existing browse RLS and the transactional detail read.
-- Keep RLS on the row's own visibility for list queries, without a second profile lookup.
create function member_private.public_profile_peer(peer uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select member_private.active_member(peer) and not member_private.is_blocked(auth.uid(),peer);
$$;
create function member_private.can_browse_profile(peer uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select member_private.active_member(auth.uid()) and exists (
    select 1 from public.profiles p where p.user_id=peer and
      (p.user_id=auth.uid() or (p.visibility='public' and member_private.public_profile_peer(p.user_id)))
  );
$$;
alter policy profiles_read on public.profiles using (
  (select member_private.active_member(auth.uid())) and
  (user_id=(select auth.uid()) or (visibility='public' and member_private.public_profile_peer(user_id)))
);

create function public.get_member_profile(p_target uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); profile public.profiles%rowtype; last_active timestamptz;
begin
  if p_target is null then raise exception 'invalid member' using errcode='22023'; end if;
  if actor<>p_target then
    perform member_private.lock_exchange(actor,p_target);
  end if;
  select * into profile from public.profiles where user_id=p_target for share;
  if not member_private.can_browse_profile(p_target) then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
  if actor<>p_target and coalesce((select leave_footprints from public.user_settings where user_id=actor),true) then
    insert into public.footprints(viewer_id,target_user_id) values(actor,p_target)
      on conflict(viewer_id,target_user_id) do update set
        last_viewed_at=greatest(footprints.last_viewed_at,excluded.last_viewed_at),
        view_count=case when footprints.hidden_by_block then 1 else footprints.view_count+1 end,
        hidden_by_block=false;
  end if;
  if coalesce((select show_last_active from public.user_settings where user_id=p_target),true) then
    select last_active_at into last_active from public.accounts where id=p_target;
  end if;
  return jsonb_build_object('user_id',profile.user_id,'nickname',profile.nickname,
    'prefecture',profile.prefecture,'bio',profile.bio,'visibility',profile.visibility,'last_active_at',last_active);
end;
$$;

create function public.get_footprints(p_limit integer default 20,p_before timestamptz default null,p_before_user uuid default null)
returns table (viewer_id uuid,last_viewed_at timestamptz,view_count bigint)
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); unlimited boolean;
begin
  if p_limit is null or p_limit not between 1 and 50 or (p_before is null)<>(p_before_user is null) then
    raise exception 'invalid page' using errcode='22023';
  end if;
  select exists (select 1 from public.entitlements e where e.user_id=actor and e.feature_code='unlimited_footprints'
    and e.source in ('subscription','gender_policy','admin')
    and e.starts_at<=now() and (e.expires_at is null or e.expires_at>now())
    and (e.revoked_at is null or e.revoked_at>now())) into unlimited;
  return query with visible as (
    select f.viewer_id,f.last_viewed_at,f.view_count from public.footprints f
      where f.target_user_id=actor and not f.hidden_by_block and member_private.can_browse_profile(f.viewer_id)
        and (not unlimited or p_before is null or (f.last_viewed_at,f.viewer_id)<(p_before,p_before_user))
      order by f.last_viewed_at desc,f.viewer_id desc
      limit case when unlimited then null else 5 end
  )
    select v.viewer_id,v.last_viewed_at,v.view_count from visible v
    where p_before is null or (v.last_viewed_at,v.viewer_id)<(p_before,p_before_user)
    order by v.last_viewed_at desc,v.viewer_id desc limit p_limit;
end;
$$;

create function public.add_favorite(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
begin
  perform member_private.lock_exchange(actor,p_target);
  perform user_id from public.profiles where user_id=p_target for share;
  if not member_private.can_browse_profile(p_target) then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
  insert into public.favorites as f(user_id,target_user_id) values(actor,p_target)
    on conflict (user_id,target_user_id) do update set hidden_by_block=false,created_at=excluded.created_at
    where f.hidden_by_block;
end;
$$;
create function public.remove_favorite(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
begin
  perform member_private.lock_exchange(actor,p_target);
  perform member_private.settings_actor();
  delete from public.favorites where user_id=actor and target_user_id=p_target;
end;
$$;
create function public.get_favorites(p_limit integer default 20,p_before timestamptz default null,p_before_user uuid default null)
returns table (target_user_id uuid,created_at timestamptz)
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor();
begin
  if p_limit is null or p_limit not between 1 and 50 or (p_before is null)<>(p_before_user is null) then
    raise exception 'invalid page' using errcode='22023';
  end if;
  return query select f.target_user_id,f.created_at from public.favorites f
    where f.user_id=actor and not f.hidden_by_block and member_private.can_browse_profile(f.target_user_id)
      and (p_before is null or (f.created_at,f.target_user_id)<(p_before,p_before_user))
    order by f.created_at desc,f.target_user_id desc limit p_limit;
end;
$$;

-- Clear only this pair's derived activity on block so that unblock cannot revive it.
create function member_private.clear_blocked_activity() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  update public.footprints f set hidden_by_block=true where (f.viewer_id,f.target_user_id) in
    ((new.blocker_id,new.blocked_id),(new.blocked_id,new.blocker_id));
  update public.favorites f set hidden_by_block=true where (f.user_id,f.target_user_id) in
    ((new.blocker_id,new.blocked_id),(new.blocked_id,new.blocker_id));
  return new;
end;
$$;
create trigger clear_blocked_activity after insert on public.blocks
  for each row execute function member_private.clear_blocked_activity();

revoke all on function member_private.settings_actor(),member_private.validate_settings(jsonb,text[],boolean),
  member_private.can_browse_profile(uuid),member_private.public_profile_peer(uuid),
  member_private.clear_blocked_activity() from public,anon,authenticated;
grant execute on function member_private.public_profile_peer(uuid) to authenticated;
revoke all on function public.get_user_settings(),public.update_user_settings(jsonb),
  public.get_notification_settings(),public.update_notification_settings(jsonb),public.get_member_profile(uuid),
  public.get_footprints(integer,timestamptz,uuid),public.add_favorite(uuid),public.remove_favorite(uuid),
  public.get_favorites(integer,timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.get_user_settings(),public.update_user_settings(jsonb),
  public.get_notification_settings(),public.update_notification_settings(jsonb),public.get_member_profile(uuid),
  public.get_footprints(integer,timestamptz,uuid),public.add_favorite(uuid),public.remove_favorite(uuid),
  public.get_favorites(integer,timestamptz,uuid) to authenticated;

commit;
