begin;

create function member_private.discovery_ready(member uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select member_private.active_member(member) and exists(
    select 1 from public.accounts where id=member and registration_completed);
$$;
revoke all on function member_private.discovery_ready(uuid) from public,anon,authenticated;
grant execute on function member_private.discovery_ready(uuid) to authenticated;

alter policy profiles_read on public.profiles using (
  (select member_private.active_member(auth.uid())) and
  (user_id=(select auth.uid()) or (visibility='public' and (select member_private.discovery_ready(auth.uid()))
    and member_private.discovery_ready(user_id) and member_private.can_see_peer(user_id)))
);
create or replace function public.read_member_profile(target uuid, preview boolean default false)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=auth.uid(); result jsonb;
begin
  if not member_private.active_member(actor) then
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

create or replace function public.save_member_profile(expected_revision integer, draft jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); item record; rules jsonb:=member_private.profile_field_rules();
  kind jsonb; public_fields text[]; details jsonb; next_visibility text; value text;
begin
  perform 1 from public.accounts where id=actor for update;
  if not member_private.active_member(actor) then
    raise exception 'profile unavailable' using errcode='42501';
  end if;
  if jsonb_typeof(draft) is distinct from 'object'
    or draft - array['nickname','prefecture','bio','visibility','details','public_fields'] <> '{}'::jsonb
    or jsonb_typeof(draft->'nickname') is distinct from 'string'
    or jsonb_typeof(draft->'prefecture') is distinct from 'string'
    or jsonb_typeof(draft->'bio') is distinct from 'string'
    or jsonb_typeof(draft->'visibility') is distinct from 'string'
    or jsonb_typeof(draft->'details') is distinct from 'object'
    or jsonb_typeof(draft->'public_fields') is distinct from 'array' then
    raise exception 'invalid profile fields' using errcode='22023';
  end if;
  next_visibility:=draft->>'visibility';
  if next_visibility not in ('public','private')
    or btrim(draft->>'nickname')=''
    or btrim(draft->>'prefecture')=''
    or not member_private.valid_profile_text(draft->>'nickname',30)
    or not member_private.valid_profile_prefecture(draft->>'prefecture')
    or not member_private.valid_profile_text(draft->>'bio',500,true) then
    raise exception 'invalid profile fields' using errcode='22023';
  end if;
  details:=draft->'details';
  for item in select * from jsonb_each(details) loop
    kind:=rules->item.key;
    value:=item.value #>> '{}';
    if kind is null then
      raise exception 'invalid optional field' using errcode='22023';
    elsif jsonb_typeof(kind)='number' then
      if jsonb_typeof(item.value)<>'string' or btrim(value)='' or
          not member_private.valid_profile_text(value,(kind #>> '{}')::integer) then
        raise exception 'invalid optional text' using errcode='22023';
      end if;
    elsif item.key='height' then
      if jsonb_typeof(item.value)<>'number' or value !~ '^[0-9]{3}$' or value::integer not between 100 and 250 then
        raise exception 'invalid height' using errcode='22023';
      end if;
    elsif jsonb_typeof(item.value)<>'boolean' then
      raise exception 'invalid optional value' using errcode='22023';
    end if;
  end loop;
  if jsonb_array_length(draft->'public_fields')>24 or exists (
    select 1 from jsonb_array_elements(draft->'public_fields') e(value)
    where jsonb_typeof(e.value)<>'string' or (not (details ? (e.value #>> '{}')) and (e.value #>> '{}') not in ('gender','purpose','marital_history'))
  ) then raise exception 'invalid visibility fields' using errcode='22023'; end if;
  select coalesce(array_agg(distinct entry),'{}') into public_fields
    from jsonb_array_elements_text(draft->'public_fields') e(entry);
  update public.profiles p set nickname=btrim(draft->>'nickname'),prefecture=btrim(draft->>'prefecture'),
    bio=btrim(draft->>'bio'),visibility=next_visibility,profile_revision=p.profile_revision+1
    where p.user_id=actor and p.profile_revision=expected_revision;
  if not found then raise exception 'profile has changed' using errcode='40001'; end if;
  insert into public.account_private(user_id,profile_details,profile_public_fields)
    values(actor,details,public_fields)
    on conflict(user_id) do update set profile_details=excluded.profile_details,
      profile_public_fields=excluded.profile_public_fields,updated_at=now();
  return public.read_member_profile(actor);
end;
$$;
create or replace function public.profile_photo_action(actor uuid, action text, photo uuid default null,
  target uuid default null, photo_order uuid[] default null, replace_photo uuid default null,
  expected_order uuid[] default null, peer_view boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare item public.profile_photos%rowtype; replaced public.profile_photos%rowtype;
  total integer; result jsonb; path text;
begin
  if action in ('list','download','reserve','finalize','retire','reorder') then
    perform 1 from public.accounts where id=actor for update;
    if not member_private.active_member(actor) then return null; end if;
  end if;
  if action='list' then
    if not exists(select 1 from public.profiles p where p.user_id=target
      and member_private.active_member(target)
      and (target=actor or (member_private.discovery_ready(actor) and member_private.discovery_ready(target) and p.visibility='public' and not member_private.is_blocked(actor,target)))) then return null; end if;
    select coalesce(jsonb_agg(id order by sort_order),'[]') into result
      from public.profile_photos where user_id=target and state='ready'
        and ((actor=target and not peer_view) or moderation_status='approved');
    return result;
  elsif action='download' then
    select pp.storage_path into path from public.profile_photos pp join public.profiles p on p.user_id=pp.user_id
      where pp.id=photo and pp.state='ready' and member_private.active_member(pp.user_id)
        and (pp.user_id=actor or (member_private.discovery_ready(actor) and member_private.discovery_ready(pp.user_id) and p.visibility='public' and pp.moderation_status='approved'
          and not member_private.is_blocked(actor,pp.user_id)));
    return to_jsonb(path);
  elsif action='reserve' then
    if not exists(select 1 from public.profiles where user_id=actor) then return null; end if;
    if replace_photo is not null and not exists(select 1 from public.profile_photos
        where id=replace_photo and user_id=actor and state='ready') then return null; end if;
    if exists(select 1 from public.profile_photos where user_id=actor and state='uploading') then return null; end if;
    if replace_photo is null and (select count(*) from public.profile_photos where user_id=actor and state='ready')>=6 then return null; end if;
    path:=actor::text||'/'||photo::text||'.webp';
    insert into public.profile_photos(id,user_id,storage_path) values(photo,actor,path);
    return to_jsonb(path);
  elsif action='finalize' then
    select * into item from public.profile_photos where id=photo and user_id=actor and state='uploading' for update;
    if not found then return null; end if;
    if replace_photo is not null then
      select * into replaced from public.profile_photos where id=replace_photo and user_id=actor and state='ready' for update;
      if not found then return null; end if;
      total:=replaced.sort_order;
      update public.profile_photos set state='retiring',sort_order=null where id=replaced.id;
    else
      select coalesce(max(sort_order),0)+1 into total from public.profile_photos where user_id=actor and state='ready';
      if total>6 then return null; end if;
    end if;
    update public.profile_photos set state='ready',sort_order=total where id=item.id;
    return jsonb_build_object('id',item.id,'retired',replaced.storage_path);
  elsif action='cancel' then
    update public.profile_photos set state='retiring' where id=photo and user_id=actor and state='uploading'
      returning storage_path into path;
    return to_jsonb(path);
  elsif action='retire' then
    update public.profile_photos set state='retiring',sort_order=null where id=photo and user_id=actor and state='ready'
      returning storage_path into path;
    if not found then return null; end if;
    with ordered as (select id,row_number() over(order by sort_order) position from public.profile_photos
      where user_id=actor and state='ready')
    update public.profile_photos p set sort_order=o.position from ordered o where p.id=o.id;
    return to_jsonb(path);
  elsif action='reorder' then
    select count(*) into total from public.profile_photos where user_id=actor and state='ready';
    if expected_order is distinct from (select array_agg(id order by sort_order)
        from public.profile_photos where user_id=actor and state='ready')
      or photo_order is null or cardinality(photo_order)<>total or total=0 or
      (select count(distinct x) from unnest(photo_order) x)<>total or
      (select count(*) from public.profile_photos where user_id=actor and state='ready' and id=any(photo_order))<>total
      then return null; end if;
    update public.profile_photos set sort_order=array_position(photo_order,id)
      where user_id=actor and state='ready';
    return to_jsonb(true);
  elsif action='cleanup' then
    delete from public.profile_photos where user_id=actor and id=photo and state='retiring';
    return to_jsonb(found);
  end if;
  return null;
end;
$$;

commit;
