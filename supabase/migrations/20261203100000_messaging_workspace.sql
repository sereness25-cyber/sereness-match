begin;
create index chat_sender_recent_idx on public.messages(sender_id,created_at desc);
create table member_private.chat_receipts (
  user_id uuid not null references public.accounts(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  seen_at timestamptz not null default now(),
  primary key(user_id,message_id)
);
alter table member_private.chat_receipts enable row level security;

create function member_private.chat_session_valid() returns boolean
language sql stable security definer set search_path='' as $$
  select case when nullif(current_setting('request.jwt.claims',true),'') is null then auth.uid() is not null
    else exists(select 1 from auth.sessions s where s.user_id=auth.uid()
      and s.id=(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'session_id')::uuid
      and (s.not_after is null or s.not_after>now())) end;
$$;
revoke all on function member_private.chat_session_valid() from public,anon,authenticated;
grant execute on function member_private.chat_session_valid() to authenticated;

create or replace function member_private.can_read_conversation(thread uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select member_private.chat_session_valid() and exists (
    select 1 from public.conversations c
    join public.matches m on m.id=c.match_id
    join public.conversation_members cm on cm.conversation_id=c.id and cm.user_id=auth.uid()
    where c.id=thread and c.status='active' and m.status='active'
      and auth.uid() in (m.user_a_id,m.user_b_id)
      and member_private.exchange_eligible(m.user_a_id,m.user_b_id)
  );
$$;
alter policy conversations_party_read on public.conversations using (member_private.can_read_conversation(id));

create function member_private.chat_unread(viewer uuid, thread uuid) returns integer
language sql stable set search_path='' as $$
  select count(*)::integer from public.messages m
  where m.conversation_id=thread and m.sender_id<>viewer and not exists(
    select 1 from member_private.chat_receipts r where r.user_id=viewer and r.message_id=m.id);
$$;
revoke all on function member_private.chat_unread(uuid,uuid) from public,anon,authenticated;

create function public.chat_threads(after_thread uuid default null, page_size integer default 20) returns jsonb
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); anchor timestamptz; items jsonb; next_cursor uuid;
begin
  if not member_private.discovery_ready(me) or not member_private.chat_session_valid()
    then raise exception 'chat unavailable' using errcode='42501'; end if;
  if page_size is null or page_size not between 1 and 24 then raise exception 'invalid page' using errcode='22023'; end if;
  if after_thread is not null then
    select coalesce(c.last_message_at,c.created_at) into anchor from public.conversations c
      where c.id=after_thread and member_private.can_read_conversation(c.id);
    if not found then raise exception 'invalid cursor' using errcode='22023'; end if;
  end if;
  with page as (
    select c.id,coalesce(c.last_message_at,c.created_at) at,
      case when m.user_a_id=me then m.user_b_id else m.user_a_id end peer
    from public.conversation_members cm join public.conversations c on c.id=cm.conversation_id
    join public.matches m on m.id=c.match_id where cm.user_id=me and member_private.can_read_conversation(c.id)
      and (after_thread is null or (coalesce(c.last_message_at,c.created_at),c.id)<(anchor,after_thread))
    order by coalesce(c.last_message_at,c.created_at) desc,c.id desc limit page_size+1
  ), numbered as (select *,row_number() over(order by at desc,id desc) pos from page)
  select coalesce(jsonb_agg(jsonb_build_object('id',n.id,'at',n.at,
    'peer',member_private.like_peer_card(me,n.peer),'unread',member_private.chat_unread(me,n.id),
    'preview',(select left(body,80) from public.messages where conversation_id=n.id order by created_at desc,id desc limit 1))
    order by pos) filter(where pos<=page_size),'[]'),
    case when count(*)>page_size then (array_agg(n.id order by pos))[page_size] end
  into items,next_cursor from numbered n;
  return jsonb_build_object('items',items,'next_cursor',next_cursor);
end;
$$;

create function public.chat_unread_total() returns integer
language plpgsql stable security definer set search_path='' as $$
declare me uuid:=auth.uid();
begin
  if not member_private.discovery_ready(me) or not member_private.chat_session_valid()
    then raise exception 'chat unavailable' using errcode='42501'; end if;
  return (select coalesce(sum(member_private.chat_unread(me,c.conversation_id)),0)::integer
    from public.conversation_members c where c.user_id=me and member_private.can_read_conversation(c.conversation_id));
end;
$$;

create function public.chat_history(thread uuid, before_message uuid default null, page_size integer default 30) returns jsonb
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); anchor timestamptz; rows jsonb; next_cursor uuid; peer uuid; matched uuid;
begin
  if not member_private.can_read_conversation(thread) then raise exception 'chat unavailable' using errcode='42501'; end if;
  if page_size is null or page_size not between 1 and 50 then raise exception 'invalid page' using errcode='22023'; end if;
  if before_message is not null then
    select created_at into anchor from public.messages where id=before_message and conversation_id=thread;
    if not found then raise exception 'invalid cursor' using errcode='22023'; end if;
  end if;
  select case when m.user_a_id=me then m.user_b_id else m.user_a_id end,m.id into peer,matched
    from public.conversations c join public.matches m on m.id=c.match_id where c.id=thread;
  with page as (
    select id,sender_id,body,created_at from public.messages where conversation_id=thread
      and (before_message is null or (created_at,id)<(anchor,before_message))
    order by created_at desc,id desc limit page_size+1
  ), numbered as (select *,row_number() over(order by created_at desc,id desc) pos from page)
  select coalesce(jsonb_agg(jsonb_build_object('id',n.id,'mine',n.sender_id=me,'body',n.body,'at',n.created_at)
    order by pos desc) filter(where pos<=page_size),'[]'),
    case when count(*)>page_size then (array_agg(n.id order by pos))[page_size] end
  into rows,next_cursor from numbered n;
  return jsonb_build_object('items',rows,'next_cursor',next_cursor,'peer_id',peer,'match_id',matched,
    'peer',member_private.like_peer_card(me,peer));
end;
$$;

create function public.mark_chat_seen(thread uuid, message_ids uuid[]) returns void
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid();
begin
  if not member_private.can_read_conversation(thread) then raise exception 'chat unavailable' using errcode='42501'; end if;
  if message_ids is null or cardinality(message_ids)>50 then raise exception 'invalid receipts' using errcode='22023'; end if;
  insert into member_private.chat_receipts(user_id,message_id)
  select me,m.id from public.messages m where m.conversation_id=thread and m.id=any(message_ids) and m.sender_id<>me
  on conflict do nothing;
end;
$$;

alter table member_private.matching_events drop constraint matching_events_event_type_check,
  add constraint matching_events_event_type_check check(event_type in
    ('like_received','message_like_received','match_created','message_received'));
create function member_private.queue_chat_event() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into member_private.matching_events(event_type,entity_id,recipient_id)
  select 'message_received',new.id,user_id from public.conversation_members
  where conversation_id=new.conversation_id and user_id<>new.sender_id on conflict do nothing;
  return new;
end;
$$;
revoke all on function member_private.queue_chat_event() from public,anon,authenticated;
create trigger chat_message_queued after insert on public.messages
  for each row execute function member_private.queue_chat_event();

create or replace function public.send_text_message(p_thread uuid,p_body text,p_request uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); peer uuid; body_text text:=btrim(replace(p_body,chr(13)||chr(10),chr(10))); previous public.messages%rowtype; new_id uuid;
begin
  if p_request is null or body_text is null or body_text !~ '[^[:space:]]' or char_length(body_text)>1000
    or body_text ~ '[<>]' or replace(body_text,chr(10),'') ~ '[[:cntrl:]]' then
    raise exception 'invalid message' using errcode='22023';
  end if;
  select case when m.user_a_id=actor then m.user_b_id else m.user_a_id end into peer
    from public.conversations c join public.matches m on m.id=c.match_id
    where c.id=p_thread and actor in (m.user_a_id,m.user_b_id);
  if not found then raise exception 'conversation unavailable' using errcode='42501'; end if;
  perform member_private.lock_exchange(actor,peer);
  if not member_private.can_read_conversation(p_thread) then raise exception 'conversation unavailable' using errcode='42501'; end if;
  select * into previous from public.messages where sender_id=actor and client_request_id=p_request;
  if found then
    if previous.conversation_id is distinct from p_thread or previous.body is distinct from body_text then
      raise exception 'request id reused' using errcode='22023';
    end if;
    return previous.id;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('sereness.chat.send:'||actor::text,0));
  if (select count(*) from public.messages where sender_id=actor and created_at>=clock_timestamp()-interval '1 minute')>=30
    then raise exception 'message rate limited' using errcode='P0001'; end if;
  insert into public.messages(conversation_id,sender_id,body,client_request_id)
    values(p_thread,actor,body_text,p_request) returning id into new_id;
  update public.conversations set last_message_at=pg_catalog.clock_timestamp() where id=p_thread;
  return new_id;
end;
$$;

revoke all on function public.chat_threads(uuid,integer),public.chat_unread_total(),
 public.chat_history(uuid,uuid,integer),public.mark_chat_seen(uuid,uuid[]) from public,anon,authenticated;
grant execute on function public.chat_threads(uuid,integer),public.chat_unread_total(),
 public.chat_history(uuid,uuid,integer),public.mark_chat_seen(uuid,uuid[]) to authenticated;
commit;
