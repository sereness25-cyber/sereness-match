begin;
insert into member_private.safety_signal_rules(code,version,threshold) values
  ('profile_detail_volume',1,35),('search_volume',1,25),('likes_volume',1,8);
create table member_private.safety_action_buckets (
  user_id uuid not null references public.accounts(id) on delete cascade,
  rule_code text not null references member_private.safety_signal_rules(code),
  minute_start timestamptz not null,
  count integer not null check(count>0),
  primary key(user_id,rule_code,minute_start)
);
alter table member_private.safety_action_buckets enable row level security;
revoke all on member_private.safety_action_buckets from public,anon,authenticated;
create function member_private.count_safety_action(p_rule text,p_actor uuid) returns void
language plpgsql set search_path='' as $$
declare observed integer;
begin
  if not exists(select 1 from member_private.safety_signal_rules where code=p_rule and enabled) then return; end if;
  delete from member_private.safety_action_buckets where user_id=p_actor and rule_code=p_rule
    and minute_start<date_trunc('minute',statement_timestamp(),'UTC')-interval '10 minutes';
  insert into member_private.safety_action_buckets as b(user_id,rule_code,minute_start,count)
    values(p_actor,p_rule,date_trunc('minute',statement_timestamp(),'UTC'),1)
    on conflict(user_id,rule_code,minute_start) do update set count=b.count+1 returning count into observed;
  perform member_private.record_safety_signal(p_rule,p_actor,observed);
end;
$$;
create function member_private.observe_like_volume() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform member_private.count_safety_action('likes_volume',new.sender_id);
  return new;
end;
$$;
revoke all on function member_private.count_safety_action(text,uuid),member_private.observe_like_volume()
  from public,anon,authenticated;
create trigger like_volume_signal after insert on public.likes
  for each row execute function member_private.observe_like_volume();

create or replace function public.discover_members(filters jsonb default '{}', ordering text default 'recommended',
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
  perform member_private.count_safety_action('search_volume',actor);
  return jsonb_build_object('items',rows,'next_cursor',next_cursor,'advanced',advanced);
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
  perform member_private.count_safety_action('profile_detail_volume',actor);
  if coalesce((select leave_footprints from public.user_settings where user_id=actor),true) then
    insert into public.footprints(viewer_id,target_user_id) values(actor,p_target)
    on conflict(viewer_id,target_user_id) do update set
      last_viewed_at=greatest(footprints.last_viewed_at,excluded.last_viewed_at),hidden_by_block=false;
  end if;
end;
$$;

insert into public.admin_permissions(code,description) values
  ('safety.signals.assign','Assign safety signal reviewers'),('safety.signals.review','Review assigned safety signals');

alter table member_private.safety_signals add column id uuid not null default gen_random_uuid() unique,
  add column state text not null default 'pending' check(state in ('pending','reviewing','awaiting_details','resolved','false_positive','dismissed')),
  add column reviewer_id uuid references public.admins(id),
  add column related_report uuid references public.reports(id),
  add column revised_at timestamptz;
alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
    or (action in ('safety_penalty_issue','safety_penalty_revoke','safety_appeal_review','safety_signal_assign','safety_signal_review')
      and admin_id is not null and request_key is not null and verification_request_id is null and verification_document_id is null));

create function public.list_signal_reviews(p_rule text default null,p_state text default null,p_since timestamptz default null,
  p_before timestamptz default null,p_cursor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare payload jsonb;
begin
  perform member_private.report_operator('safety.signals.list');
  if (p_before is null)<>(p_cursor is null) then raise exception 'invalid cursor' using errcode='22023'; end if;
  select coalesce(jsonb_agg(to_jsonb(item) order by item.detected_at desc,item.id desc),'[]') into payload
  from (select id,rule_code,rule_version,user_id,hit_count,detected_at,state,reviewer_id,related_report,
      coalesce(revised_at,detected_at) as revision
    from member_private.safety_signals
    where (p_rule is null or rule_code=p_rule) and (p_state is null or state=p_state)
      and (p_since is null or detected_at>=p_since) and (p_before is null or (detected_at,id)<(p_before,p_cursor))
    order by detected_at desc,id desc limit 50) item;
  return payload;
end;
$$;

create function public.manage_signal_review(p_id uuid,p_expected timestamptz,p_action text,p_reason text,
  p_reviewer uuid default null,p_state text default null,p_report uuid default null) returns void
language plpgsql security definer set search_path='' as $$
declare reviewer uuid; item member_private.safety_signals%rowtype;
begin
  if p_action is null or p_action not in ('assign','review')
    or length(coalesce(btrim(p_reason),'')) not between 1 and 350 then
    raise exception 'invalid signal action' using errcode='22023';
  end if;
  reviewer:=member_private.report_operator(case p_action when 'assign' then 'safety.signals.assign' else 'safety.signals.review' end);
  if p_action='assign' and p_reviewer is not null then
    perform 1 from public.admins where id=p_reviewer and is_active for share;
    if not found then raise exception 'reviewer unavailable' using errcode='22023'; end if;
  end if;
  select * into item from member_private.safety_signals where id=p_id for update;
  if not found or (p_action='review' and item.reviewer_id is distinct from reviewer) then
    raise exception 'signal unavailable' using errcode='42501';
  end if;
  if coalesce(item.revised_at,item.detected_at) is distinct from p_expected then
    raise exception 'signal changed' using errcode='40001';
  end if;
  if p_report is not null and not exists(select 1 from public.reports where id=p_report and reported_user_id=item.user_id) then
    raise exception 'report unavailable' using errcode='42501';
  end if;
  if p_action='assign' then
    update member_private.safety_signals set reviewer_id=p_reviewer,related_report=coalesce(p_report,related_report),
      revised_at=greatest(clock_timestamp(),p_expected+interval '1 microsecond') where id=p_id;
  else
    if p_state is null or not ((item.state='pending' and p_state='reviewing')
        or (item.state='reviewing' and p_state in ('awaiting_details','resolved','false_positive','dismissed'))
        or (item.state='awaiting_details' and p_state in ('reviewing','dismissed'))) then
      raise exception 'invalid signal state' using errcode='22023';
    end if;
    update member_private.safety_signals set state=p_state,related_report=coalesce(p_report,related_report),
      revised_at=greatest(clock_timestamp(),p_expected+interval '1 microsecond') where id=p_id;
  end if;
  insert into public.audit_logs(admin_id,report_id,request_key,action,reason)
    values(reviewer,coalesce(p_report,item.related_report),p_id,case p_action when 'assign' then 'safety_signal_assign'
      else 'safety_signal_review' end,btrim(p_reason));
end;
$$;
revoke all on function public.list_signal_reviews(text,text,timestamptz,timestamptz,uuid),
  public.manage_signal_review(uuid,timestamptz,text,text,uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.list_signal_reviews(text,text,timestamptz,timestamptz,uuid),
  public.manage_signal_review(uuid,timestamptz,text,text,uuid,text,uuid) to authenticated;

commit;
