begin;
create index if not exists likes_sent_paging_idx on public.likes(sender_id,created_at desc,id desc);
create index if not exists likes_received_paging_idx on public.likes(receiver_id,created_at desc,id desc);
create index if not exists match_party_a_paging_idx on public.matches(user_a_id,matched_at desc,id desc);
create index if not exists match_party_b_paging_idx on public.matches(user_b_id,matched_at desc,id desc);

create table member_private.like_receipts (
  like_id uuid primary key references public.likes(id) on delete cascade,
  seen_at timestamptz not null default now()
);
alter table member_private.like_receipts enable row level security;

create table member_private.matching_events (
  event_type text not null check(event_type in ('like_received','message_like_received','match_created')),
  entity_id uuid not null,
  recipient_id uuid not null references public.accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key(event_type,entity_id,recipient_id)
);
alter table member_private.matching_events enable row level security;
create function member_private.queue_matching_event() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='likes' then
    insert into member_private.matching_events(event_type,entity_id,recipient_id)
    values(case when new.like_type='message' then 'message_like_received' else 'like_received' end,new.id,new.receiver_id)
    on conflict do nothing;
  else
    insert into member_private.matching_events(event_type,entity_id,recipient_id)
    values('match_created',new.id,new.user_a_id),('match_created',new.id,new.user_b_id)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function member_private.queue_matching_event() from public,anon,authenticated;
create trigger matching_like_queued after insert on public.likes
  for each row execute function member_private.queue_matching_event();
create trigger matching_pair_queued after insert on public.matches
  for each row when (new.status='active') execute function member_private.queue_matching_event();

create function member_private.exchange_profile_visible(viewer uuid, peer uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select member_private.discovery_ready(viewer) and member_private.discovery_ready(peer)
    and not member_private.is_blocked(viewer,peer)
    and exists(select 1 from public.profiles where user_id=peer and visibility='public');
$$;
revoke all on function member_private.exchange_profile_visible(uuid,uuid) from public,anon,authenticated;

create or replace function member_private.exchange_eligible(a uuid,b uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select a is not null and b is not null and a<>b
    and member_private.discovery_ready(a) and member_private.discovery_ready(b)
    and (select count(*)=2 from public.accounts where id in (a,b) and age_verified_at is not null)
    and not member_private.is_blocked(a,b);
$$;

create function member_private.like_peer_card(viewer uuid, peer uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('user_id',p.user_id,'nickname',p.nickname,'prefecture',p.prefecture,
    'age',extract(year from age(timezone('Asia/Tokyo',now())::date,d.birth_date))::int,
    'identity_verified',a.identity_verified_at is not null,
    'purpose',case when 'purpose'=any(d.profile_public_fields) then d.relationship_purpose end,
    'photo_id',(select id from public.profile_photos where user_id=peer and sort_order=1
      and moderation_status='approved' and state='ready'))
  from public.profiles p join public.accounts a on a.id=p.user_id
  left join public.account_private d on d.user_id=p.user_id
  where p.user_id=peer and member_private.exchange_profile_visible(viewer,peer);
$$;
revoke all on function member_private.like_peer_card(uuid,uuid) from public,anon,authenticated;

create function public.like_overview(peer uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); balance jsonb; inbound uuid; outbound boolean; pair record; eligible boolean;
  unread integer; age_verified boolean;
begin
  if not member_private.discovery_ready(me) then raise exception 'account unavailable' using errcode='42501'; end if;
  select to_jsonb(b) into balance from public.get_daily_like_balance() b;
  select a.age_verified_at is not null into age_verified from public.accounts a where a.id=me;
  select count(*) into unread from public.likes l
    where l.receiver_id=me and l.status='pending' and member_private.exchange_eligible(me,l.sender_id)
      and member_private.exchange_profile_visible(me,l.sender_id)
      and not exists(select 1 from member_private.like_receipts r where r.like_id=l.id)
      and not exists(select 1 from public.skips s where s.user_id=me and s.target_user_id=l.sender_id);
  if peer is not null then
    eligible:=member_private.exchange_eligible(me,peer) and member_private.exchange_profile_visible(me,peer);
    if eligible then
      select id into inbound from public.likes where receiver_id=me and sender_id=peer and status='pending';
      select exists(select 1 from public.likes where sender_id=me and receiver_id=peer) into outbound;
      select m.id,m.status,c.id as conversation_id into pair from public.matches m
        left join public.conversations c on c.match_id=m.id and c.status='active'
        where m.user_a_id=least(me,peer) and m.user_b_id=greatest(me,peer);
      if found and pair.status='active' then
        return jsonb_build_object('balance',balance,'unread',unread,'age_verified',age_verified,
          'relationship','matched','match_id',pair.id,'conversation_id',pair.conversation_id);
      elsif found then
        eligible:=false;
      end if;
    end if;
  end if;
  return jsonb_build_object('balance',balance,'unread',unread,'age_verified',age_verified,
    'relationship',case when not coalesce(eligible,false) then 'unavailable' when inbound is not null then 'received'
      when outbound then 'sent' else 'available' end,'inbound',inbound);
end;
$$;

create function member_private.like_list_rows(viewer uuid, tab text)
returns table(item_id uuid, happened timestamptz, peer_id uuid, kind text, note text, state text, room uuid)
language sql stable security definer set search_path='' as $$
  select l.id,l.created_at,case when tab='received' then l.sender_id else l.receiver_id end,
    l.like_type,l.message,l.status,null::uuid
  from public.likes l where
    (tab='received' and l.receiver_id=viewer and l.status='pending' and not exists(
      select 1 from public.skips s where s.user_id=viewer and s.target_user_id=l.sender_id))
    or (tab='sent' and l.sender_id=viewer and l.status in ('pending','accepted','skipped'))
  union all
  select m.id,m.matched_at,case when m.user_a_id=viewer then m.user_b_id else m.user_a_id end,
    null,null,m.status,c.id
  from public.matches m join public.conversations c on c.match_id=m.id and c.status='active'
  where tab='matched' and viewer in (m.user_a_id,m.user_b_id) and m.status='active';
$$;
revoke all on function member_private.like_list_rows(uuid,text) from public,anon,authenticated;

create function public.list_member_likes(tab text, after_item uuid default null, page_size integer default 12) returns jsonb
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); anchor_time timestamptz; items jsonb; next_item uuid;
begin
  if not member_private.discovery_ready(me) then raise exception 'account unavailable' using errcode='42501'; end if;
  if tab is null or tab not in ('received','sent','matched') or page_size is null or page_size not between 1 and 24
    then raise exception 'invalid like query' using errcode='22023'; end if;
  if after_item is not null then
    select r.happened into anchor_time from member_private.like_list_rows(me,tab) r where r.item_id=after_item
      and member_private.exchange_eligible(me,r.peer_id) and member_private.exchange_profile_visible(me,r.peer_id);
    if not found then raise exception 'invalid like cursor' using errcode='22023'; end if;
  end if;
  with page as (
    select r.* from member_private.like_list_rows(me,tab) r
    where member_private.exchange_eligible(me,r.peer_id) and member_private.exchange_profile_visible(me,r.peer_id)
      and (after_item is null or (r.happened,r.item_id)<(anchor_time,after_item))
    order by r.happened desc,r.item_id desc limit page_size+1
  ), numbered as (
    select page.*,row_number() over(order by happened desc,item_id desc) pos from page
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',item_id,'at',happened,
    'peer',member_private.like_peer_card(me,peer_id),'type',kind,'message',note,
    'state',case when tab='sent' then
      case when exists(select 1 from public.matches m where m.user_a_id=least(me,peer_id)
        and m.user_b_id=greatest(me,peer_id) and m.status='active') then 'matched' else 'sent' end
      else state end,'conversation_id',room) order by pos) filter(where pos<=page_size),'[]'),
    case when count(*)>page_size then (array_agg(item_id order by pos))[page_size] end
  into items,next_item from numbered;
  return jsonb_build_object('items',items,'next_cursor',next_item);
end;
$$;

create function public.mark_received_likes_seen(like_ids uuid[]) returns void
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid();
begin
  if not member_private.discovery_ready(me) then raise exception 'account unavailable' using errcode='42501'; end if;
  if like_ids is null or cardinality(like_ids)>24 then raise exception 'invalid receipts' using errcode='22023'; end if;
  insert into member_private.like_receipts(like_id)
  select l.id from public.likes l where l.id=any(like_ids) and l.receiver_id=me and l.status='pending'
    and member_private.exchange_eligible(me,l.sender_id) and member_private.exchange_profile_visible(me,l.sender_id)
  on conflict do nothing;
end;
$$;
revoke all on function public.like_overview(uuid),public.list_member_likes(text,uuid,integer),
  public.mark_received_likes_seen(uuid[]) from public,anon,authenticated;
grant execute on function public.like_overview(uuid),public.list_member_likes(text,uuid,integer),
  public.mark_received_likes_seen(uuid[]) to authenticated;
create or replace function public.send_like(p_target uuid,p_kind text,p_body text,p_request uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid(); previous public.likes%rowtype; new_id uuid;
  body text:=btrim(replace(p_body,chr(13)||chr(10),chr(10))); debit integer; allowance integer;
  current_time_at_db timestamptz; today date;
begin
  if actor is null then raise exception 'authentication required' using errcode='42501'; end if;
  if p_request is null or p_kind is null or p_kind not in ('normal','message')
    or (p_kind='normal' and p_body is not null)
    or (p_kind='message' and (body is null or body !~ '[^[:space:]]' or char_length(body)>100 or body ~ '[<>]' or replace(body,chr(10),'') ~ '[[:cntrl:]]')) then
    raise exception 'invalid like' using errcode='22023';
  end if;
  perform member_private.lock_exchange(actor,p_target);
  if not member_private.exchange_eligible(actor,p_target)
    or not member_private.exchange_profile_visible(actor,p_target) then raise exception 'recipient unavailable' using errcode='42501'; end if;
  select * into previous from public.likes where sender_id=actor and client_request_id=p_request;
  if found then
    if previous.receiver_id is distinct from p_target or previous.like_type is distinct from p_kind
      or previous.message is distinct from body then raise exception 'request id reused' using errcode='22023'; end if;
    return previous.id;
  end if;
  if exists(select 1 from public.likes where sender_id=actor and receiver_id=p_target) then
    raise exception 'duplicate like' using errcode='23505';
  end if;
  if exists(select 1 from public.matches
    where user_a_id=least(actor,p_target) and user_b_id=greatest(actor,p_target)) then
    raise exception 'pair already matched' using errcode='42501';
  end if;
  current_time_at_db:=pg_catalog.clock_timestamp();
  today:=member_private.jst_date(current_time_at_db);
  allowance:=member_private.like_allowance(actor,current_time_at_db);
  debit:=case when p_kind='normal' then 1 else 3 end;
  insert into public.daily_like_balances(user_id,target_date,granted_count)
    values(actor,today,allowance) on conflict (user_id,target_date) do nothing;
  update public.daily_like_balances
    set granted_count=allowance,used_count=used_count+debit,updated_at=current_time_at_db
    where user_id=actor and target_date=today and used_count+debit<=allowance;
  if not found then raise exception 'daily likes exhausted' using errcode='P0001'; end if;
  insert into public.likes(sender_id,receiver_id,like_type,message,cost,client_request_id)
    values(actor,p_target,p_kind,body,debit,p_request) returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.thank_like(p_like uuid)
returns table (match_id uuid,conversation_id uuid)
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); sent public.likes%rowtype; matched public.matches%rowtype; thread uuid;
begin
  select * into sent from public.likes where id=p_like and receiver_id=actor;
  if not found then raise exception 'like unavailable' using errcode='42501'; end if;
  perform member_private.lock_exchange(actor,sent.sender_id);
  if not member_private.exchange_eligible(actor,sent.sender_id)
    or not member_private.exchange_profile_visible(actor,sent.sender_id) then raise exception 'like unavailable' using errcode='42501'; end if;
  select * into sent from public.likes where id=p_like;
  if sent.status not in ('pending','accepted') then raise exception 'like unavailable' using errcode='42501'; end if;
  select * into matched from public.matches
    where user_a_id=least(actor,sent.sender_id) and user_b_id=greatest(actor,sent.sender_id);
  if found then
    if matched.status<>'active' then raise exception 'match is closed' using errcode='42501'; end if;
    select c.id into strict thread from public.conversations c where c.match_id=matched.id;
  else
    insert into public.matches(user_a_id,user_b_id,source_id)
      values(least(actor,sent.sender_id),greatest(actor,sent.sender_id),p_like) returning * into matched;
    insert into public.conversations(match_id) values(matched.id) returning id into thread;
    insert into public.conversation_members(conversation_id,user_id) values(thread,actor),(thread,sent.sender_id);
  end if;
  update public.likes set status='accepted',responded_at=now() where id=p_like and status='pending';
  return query select matched.id,thread;
end;
$$;

create or replace function public.skip_member(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  if actor is null then raise exception 'authentication required' using errcode='42501'; end if;
  perform member_private.lock_exchange(actor,p_target);
  if not member_private.exchange_eligible(actor,p_target) or not member_private.exchange_profile_visible(actor,p_target)
    then raise exception 'recipient unavailable' using errcode='42501'; end if;
  insert into public.skips(user_id,target_user_id) values(actor,p_target) on conflict do nothing;
end;
$$;

grant execute on function member_private.exchange_profile_visible(uuid,uuid) to authenticated;
alter policy likes_party_read on public.likes using (
  status<>'cancelled' and (
    (sender_id=(select auth.uid()) and member_private.can_exchange_with(receiver_id)
      and member_private.exchange_profile_visible(auth.uid(),receiver_id))
    or (receiver_id=(select auth.uid()) and member_private.can_exchange_with(sender_id)
      and member_private.exchange_profile_visible(auth.uid(),sender_id))
  )
);
commit;
