begin;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('profile-photos','profile-photos',false,5242880,array['image/webp']);

create table public.profile_photos (
  id uuid primary key,
  user_id uuid not null references public.profiles(user_id) on delete cascade,
  storage_path text not null unique,
  state text not null default 'uploading' check (state in ('uploading','ready','retiring')),
  moderation_status text not null default 'pending' check (moderation_status in ('pending','approved','rejected')),
  sort_order integer check (sort_order between 1 and 6),
  created_at timestamptz not null default now(),
  unique (user_id,sort_order) deferrable initially deferred,
  check ((state='ready')=(sort_order is not null))
);
alter table public.profile_photos enable row level security;
revoke all on public.profile_photos from public,anon,authenticated;
create index profile_photos_owner_idx on public.profile_photos(user_id,state);

create or replace function member_private.profile_has_photo(member uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from public.profile_photos where user_id=member and state='ready');
$$;

create function public.profile_photo_action(actor uuid, action text, photo uuid default null,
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
      and (target=actor or (p.visibility='public' and not member_private.is_blocked(actor,target)))) then return null; end if;
    select coalesce(jsonb_agg(id order by sort_order),'[]') into result
      from public.profile_photos where user_id=target and state='ready'
        and ((actor=target and not peer_view) or moderation_status='approved');
    return result;
  elsif action='download' then
    select pp.storage_path into path from public.profile_photos pp join public.profiles p on p.user_id=pp.user_id
      where pp.id=photo and pp.state='ready' and member_private.active_member(pp.user_id)
        and (pp.user_id=actor or (p.visibility='public' and pp.moderation_status='approved'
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
revoke all on function public.profile_photo_action(uuid,text,uuid,uuid,uuid[],uuid,uuid[],boolean) from public,anon,authenticated;
grant execute on function public.profile_photo_action(uuid,text,uuid,uuid,uuid[],uuid,uuid[],boolean) to service_role;
commit;
