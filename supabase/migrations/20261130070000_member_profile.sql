begin;

alter table public.account_private
  add column single_attested_at timestamptz,
  add column profile_details jsonb not null default '{}',
  add column profile_public_fields text[] not null default '{}';
alter table public.profiles add column profile_revision integer not null default 0;

alter function public.complete_onboarding(text,date,text,text,text,text,text,boolean,text,text)
  set schema member_private;
revoke all on function member_private.complete_onboarding(text,date,text,text,text,text,text,boolean,text,text)
  from public,anon,authenticated;

create function member_private.valid_profile_text(value text, max_length integer, multiline boolean default false)
returns boolean language sql immutable set search_path='' as $$
  select value is not null and char_length(value)<=max_length
    and value !~ '[<>]'
    and (case when multiline then replace(value,chr(10),'') else value end) !~ '[[:cntrl:]]'
    and value !~* '(https?://|www\\.|[[:alnum:]_.+-]+@[[:alnum:].-]+\\.[[:alpha:]]{2,})';
$$;

create function member_private.valid_profile_prefecture(value text) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(btrim(value)=any(array['北海道','青森県','岩手県','宮城県','秋田県','山形県','福島県','茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','新潟県','富山県','石川県','福井県','山梨県','長野県','岐阜県','静岡県','愛知県','三重県','滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県','鳥取県','島根県','岡山県','広島県','山口県','徳島県','香川県','愛媛県','高知県','福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県','沖縄県','Tokyo']),false);
$$;

create function public.complete_onboarding(p_nickname text,p_birth_date date,p_gender text,
  p_preferred_gender text,p_prefecture text,p_purpose text,p_marital_history text,
  p_not_high_school boolean,p_terms_version text,p_privacy_version text,p_single boolean default false)
returns text language plpgsql security definer set search_path='' as $$
declare result text;
begin
  if auth.uid() is null then raise exception 'authentication required' using errcode='42501'; end if;
  if p_single is distinct from true
    or not member_private.valid_profile_text(p_nickname,30)
    or not member_private.valid_profile_prefecture(p_prefecture) then
    raise exception 'invalid profile or attestation' using errcode='22023';
  end if;
  result:=member_private.complete_onboarding(p_nickname,p_birth_date,p_gender,p_preferred_gender,p_prefecture,
    p_purpose,p_marital_history,p_not_high_school,p_terms_version,p_privacy_version);
  update public.account_private set single_attested_at=now()
    where user_id=auth.uid() and single_attested_at is null;
  return result;
end;
$$;

create function member_private.profile_field_rules() returns jsonb
language sql immutable set search_path='' as $$
  select '{"hometown":30,"height":"number","body_type":30,"occupation":50,"education":50,"income_range":30,"days_off":40,"drinking":40,"smoking":40,"living_with":40,"has_car":"boolean","has_children":40,"marriage_intention":70,"wants_children":70,"household_values":100,"meeting_preference":70,"personality":100,"hobbies":100,"interests":100,"lifestyle":100,"short_message":50}'::jsonb;
$$;

create function member_private.profile_has_photo(member uuid) returns boolean
language sql stable set search_path='' as $$ select false $$;

create function public.read_member_profile(target uuid, preview boolean default false)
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
    and (actor=target or (p.visibility='public' and member_private.can_see_peer(target)));
  return result;
end;
$$;

create function public.save_member_profile(expected_revision integer, draft jsonb)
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
  if jsonb_array_length(draft->'public_fields')>21 or exists (
    select 1 from jsonb_array_elements(draft->'public_fields') e(value)
    where jsonb_typeof(e.value)<>'string' or not (details ? (e.value #>> '{}'))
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

revoke update (nickname,prefecture,bio,visibility) on public.profiles from authenticated;
revoke all on function public.complete_onboarding(text,date,text,text,text,text,text,boolean,text,text,boolean),
  public.read_member_profile(uuid,boolean),public.save_member_profile(integer,jsonb) from public,anon,authenticated;
grant execute on function public.complete_onboarding(text,date,text,text,text,text,text,boolean,text,text,boolean),
  public.read_member_profile(uuid,boolean),public.save_member_profile(integer,jsonb) to authenticated;
commit;
