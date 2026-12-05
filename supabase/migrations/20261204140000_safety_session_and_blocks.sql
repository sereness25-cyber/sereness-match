begin;

-- Apply the existing live-session check at the shared actor gate.
-- Account eligibility for the other party is evaluated independently.
create or replace function member_private.active_member(member_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select (member_id is distinct from auth.uid() or member_private.chat_session_valid())
    and exists (
      select 1 from public.accounts a join auth.users u on u.id=a.id
      where a.id=member_id and a.status='active' and u.email_confirmed_at is not null
    );
$$;

create function public.get_my_blocks(p_limit integer default 20,
  p_before timestamptz default null,p_before_user uuid default null)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); result jsonb;
begin
  if p_limit is null or p_limit not between 1 and 50 or (p_before is null)<>(p_before_user is null) then
    raise exception 'invalid page' using errcode='22023';
  end if;
  with page as (
    select b.blocked_id,b.created_at,row_number() over(order by b.created_at desc,b.blocked_id desc) as pos
    from public.blocks b where b.blocker_id=actor
      and (p_before is null or (b.created_at,b.blocked_id)<(p_before,p_before_user))
    order by b.created_at desc,b.blocked_id desc limit p_limit+1
  )
  select jsonb_build_object(
    'items',coalesce(jsonb_agg(jsonb_build_object('user',blocked_id,'at',created_at) order by pos)
      filter(where pos<=p_limit),'[]'),
    'cursor',case when count(*)>p_limit then
      jsonb_agg(jsonb_build_object('user',blocked_id,'at',created_at) order by pos)->(p_limit-1) end)
  into result from page;
  return result;
end;
$$;
revoke all on function public.get_my_blocks(integer,timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.get_my_blocks(integer,timestamptz,uuid) to authenticated;

create or replace function public.get_footprints(p_limit integer default 20,p_before timestamptz default null,p_before_user uuid default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); unlimited boolean; items jsonb; cursor jsonb; permission_time timestamptz;
begin
  if p_limit is null or p_limit not between 1 and 50 or (p_before is null)<>(p_before_user is null) then
    raise exception 'invalid page' using errcode='22023';
  end if;
  perform id from public.entitlements
    where user_id=actor and feature_code='unlimited_footprints'
      and source in ('subscription','gender_policy','admin')
    order by id for share;
  perform member_private.settings_actor();
  permission_time:=clock_timestamp();
  select exists(select 1 from public.entitlements e where e.user_id=actor and e.feature_code='unlimited_footprints'
    and e.source in ('subscription','gender_policy','admin') and e.starts_at<=permission_time
    and (e.expires_at is null or e.expires_at>permission_time)
    and (e.revoked_at is null or e.revoked_at>permission_time)) into unlimited;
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
