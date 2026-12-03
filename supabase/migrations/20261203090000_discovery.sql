begin;
create index discovery_public_idx on public.profiles(prefecture,user_id) where visibility='public';
create index discovery_active_idx on public.accounts(created_at desc,id) where status='active' and registration_completed;
create index discovery_entitlement_idx on public.entitlements(user_id,feature_code) where revoked_at is null;
create index if not exists blocks_reverse_discovery_idx on public.blocks(blocked_id,blocker_id);

create table member_private.discovery_state (
  actor uuid primary key references public.accounts(id) on delete cascade,
  window_start timestamptz not null,
  calls integer not null,
  cursors jsonb not null default '{}'
);
alter table member_private.discovery_state enable row level security;

create function public.discover_members(filters jsonb default '{}', ordering text default 'recommended',
  collection text default 'all', page_size integer default 12, cursor_token uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
<<discovery>>
declare actor uuid:=auth.uid(); advanced boolean; filter_key text; filter_value jsonb;
  access_state member_private.discovery_state%rowtype; fingerprint jsonb;
  cursor_data jsonb; seek_score integer; seek_time timestamptz; seek_user uuid;
  rows jsonb; tail jsonb; next_cursor uuid; own_region text; own_details jsonb; own_public text[];
  own_preference text; today date:=timezone('Asia/Tokyo',now())::date;
  new_days constant integer:=7; region_weight constant integer:=2;
  hobby_weight constant integer:=3; gender_weight constant integer:=1; purpose_weight constant integer:=2;
begin
  if not member_private.active_member(actor) or not exists(select 1 from public.accounts where id=actor and registration_completed)
    then raise exception 'discovery unavailable' using errcode='42501'; end if;
  select exists(select 1 from public.entitlements where user_id=actor and feature_code='unlock_advanced_search'
    and source in ('base_plan','subscription','gender_policy','admin') and revoked_at is null and starts_at<=now()
    and (expires_at is null or expires_at>now())) into advanced;
  if jsonb_typeof(filters) is distinct from 'object' or pg_column_size(filters)>4096 or
     ordering is null or ordering not in ('recommended','newest','region') or collection is null or
     collection not in ('all','new','region','hobbies','dating','marriage','remarriage','verified') or
     page_size is null or page_size not between 1 and 24 then
    raise exception 'invalid discovery query' using errcode='22023';
  end if;
  for filter_key,filter_value in select key,value from jsonb_each(filters) loop
    if filter_key in ('height_min','height_max','body_type','occupation','income_range','days_off','drinking',
      'smoking','has_children','marriage_intention','has_car') then
      if not advanced then raise exception 'advanced search unavailable' using errcode='42501'; end if;
    elsif filter_key not in ('age_min','age_max','prefecture','purpose','hobbies','marital_history','verified') then
      raise exception 'invalid discovery filter' using errcode='22023';
    end if;
    if filter_key in ('age_min','age_max','height_min','height_max') then
      if jsonb_typeof(filter_value)<>'number' or filter_value::text !~ '^[0-9]{2,3}$' then
        raise exception 'invalid discovery range' using errcode='22023'; end if;
      if (filter_key like 'age_%' and filter_value::text::integer not between 18 and 130)
        or (filter_key like 'height_%' and filter_value::text::integer not between 100 and 250) then
        raise exception 'invalid discovery range' using errcode='22023'; end if;
    elsif filter_key in ('verified','has_car') then
      if jsonb_typeof(filter_value)<>'boolean' then raise exception 'invalid flag' using errcode='22023'; end if;
    elsif jsonb_typeof(filter_value)<>'string' or length(btrim(filter_value #>> '{}')) not between 1 and 100
        or (filter_key='prefecture' and not member_private.valid_profile_prefecture(filter_value #>> '{}'))
        or (filter_key='purpose' and (filter_value #>> '{}') not in ('dating','marriage','remarriage'))
        or (filter_key='marital_history' and (filter_value #>> '{}') not in ('never','divorced','widowed','undisclosed')) then
      raise exception 'invalid discovery value' using errcode='22023';
    end if;
  end loop;
  if (filters->>'age_min')::integer>(filters->>'age_max')::integer
    or (filters->>'height_min')::integer>(filters->>'height_max')::integer then
    raise exception 'invalid discovery range' using errcode='22023'; end if;

  insert into member_private.discovery_state(actor,window_start,calls) values(actor,clock_timestamp(),1)
  on conflict on constraint discovery_state_pkey do update set
    calls=case when discovery_state.window_start<clock_timestamp()-interval '1 minute' then 1 else discovery_state.calls+1 end,
    window_start=case when discovery_state.window_start<clock_timestamp()-interval '1 minute' then clock_timestamp() else discovery_state.window_start end
  returning * into access_state;
  if access_state.calls>60 then raise exception 'discovery rate limited' using errcode='P0001'; end if;
  fingerprint:=jsonb_build_array(filters,ordering,collection,page_size,today);
  if cursor_token is not null then
    cursor_data:=access_state.cursors->cursor_token::text;
    if cursor_data is null or cursor_data->'query' is distinct from fingerprint
      or (cursor_data->>'expires')::timestamptz<now() then
      raise exception 'invalid discovery cursor' using errcode='22023'; end if;
    seek_score:=(cursor_data->>'score')::integer;
    seek_time:=(cursor_data->>'created')::timestamptz;
    seek_user:=(cursor_data->>'user_id')::uuid;
  end if;
  select p.prefecture,d.profile_details,d.profile_public_fields,d.preferred_gender
    into own_region,own_details,own_public,own_preference from public.profiles p
    left join public.account_private d on d.user_id=p.user_id where p.user_id=actor;

  with visible as (
    select p.user_id,p.nickname,p.prefecture,a.created_at,
      extract(year from age(today,d.birth_date))::integer as age,
      a.identity_verified_at is not null as verified,
      today-timezone('Asia/Tokyo',a.created_at)::date<new_days as is_new,
      coalesce(p.prefecture=own_region,false) as same_region,
      case when 'purpose'=any(d.profile_public_fields) then d.relationship_purpose end as purpose,
      case when 'marital_history'=any(d.profile_public_fields) then d.marital_history end as marital_history,
      case when 'gender'=any(d.profile_public_fields) then d.signup_gender end as gender,
      coalesce((select jsonb_object_agg(k,v) from jsonb_each(d.profile_details) e(k,v)
        where k=any(d.profile_public_fields)),'{}') as details
    from public.profiles p join public.accounts a on a.id=p.user_id
    join auth.users u on u.id=a.id and u.email_confirmed_at is not null
    left join public.account_private d on d.user_id=p.user_id
    where p.user_id<>actor and p.visibility='public' and a.status='active' and a.registration_completed
      and not member_private.is_blocked(actor,p.user_id)
  ), scored as (
    select v.*,coalesce('hobbies'=any(own_public) and
      lower(btrim(own_details->>'hobbies'))=lower(btrim(v.details->>'hobbies')),false) as common_hobby
    from visible v
  ), matched as (
    select s.*,case ordering when 'newest' then 0 when 'region' then s.same_region::integer else
      s.same_region::integer*region_weight+s.common_hobby::integer*hobby_weight
      + coalesce((own_preference=s.gender)::integer,0)*gender_weight
      + coalesce(('purpose'=any(own_public) and s.purpose=(select relationship_purpose
        from public.account_private where user_id=actor))::integer,0)*purpose_weight end as score
    from scored s
    where (case collection when 'new' then is_new when 'region' then same_region when 'hobbies' then common_hobby
      when 'verified' then verified when 'all' then true else purpose=collection end)
      and (not filters ? 'age_min' or age>=(filters->>'age_min')::integer)
      and (not filters ? 'age_max' or age<=(filters->>'age_max')::integer)
      and (not filters ? 'prefecture' or prefecture=filters->>'prefecture')
      and (not filters ? 'purpose' or purpose=filters->>'purpose')
      and (not filters ? 'marital_history' or marital_history=filters->>'marital_history')
      and (not filters ? 'verified' or verified=(filters->>'verified')::boolean)
      and (not filters ? 'hobbies' or lower(btrim(details->>'hobbies'))=lower(btrim(filters->>'hobbies')))
      and (not filters ? 'height_min' or (details->>'height')::integer>=(filters->>'height_min')::integer)
      and (not filters ? 'height_max' or (details->>'height')::integer<=(filters->>'height_max')::integer)
      and details @> (filters - array['age_min','age_max','prefecture','purpose','hobbies','marital_history','verified','height_min','height_max'])
  ), page as (
    select *,row_number() over(order by score desc,created_at desc,user_id desc) as pos
    from matched
    where seek_user is null or (score,created_at,user_id)<(seek_score,seek_time,seek_user)
    order by score desc,created_at desc,user_id desc limit page_size+1
  )
  select coalesce(jsonb_agg(jsonb_build_object('user_id',p.user_id,'nickname',p.nickname,'prefecture',p.prefecture,
    'age',p.age,'identity_verified',p.verified,'is_new',p.is_new,'purpose',p.purpose,
    'common_hobby',case when p.common_hobby then p.details->>'hobbies' end,
    'photo_id',(select ph.id from public.profile_photos ph where ph.user_id=p.user_id
      and ph.state='ready' and ph.moderation_status='approved' and ph.sort_order=1)
    ) order by p.pos) filter(where p.pos<=page_size),'[]'),
    case when count(*)>page_size then jsonb_agg(jsonb_build_object('score',p.score,'created',p.created_at,'user_id',p.user_id)
      order by p.pos)->(page_size-1) end
  into rows,tail from page p;
  if tail is not null then
    next_cursor:=gen_random_uuid();
    update member_private.discovery_state ds set cursors=coalesce((select jsonb_object_agg(key,value) from
      (select key,value from jsonb_each(ds.cursors) where (value->>'expires')::timestamptz>=now()
        order by (value->>'expires')::timestamptz desc limit 63) retained),'{}') ||
      jsonb_build_object(next_cursor::text,tail||jsonb_build_object('query',fingerprint,'expires',now()+interval '15 minutes'))
    where ds.actor=discovery.actor;
  end if;
  return jsonb_build_object('items',rows,'next_cursor',next_cursor,'advanced',advanced);
end;
$$;
revoke all on function public.discover_members(jsonb,text,text,integer,uuid) from public,anon,authenticated;
grant execute on function public.discover_members(jsonb,text,text,integer,uuid) to authenticated;
commit;
