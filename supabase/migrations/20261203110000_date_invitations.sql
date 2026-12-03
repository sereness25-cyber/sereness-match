begin;
create table member_private.date_invitations (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id),
  sender_id uuid not null references public.accounts(id),
  receiver_id uuid not null references public.accounts(id),
  status text not null default 'pending' check(status in ('pending','held','approved','declined','changing','cancelled','completed')),
  revision integer not null default 1,
  offer jsonb not null,
  confirmed jsonb,
  change_offer jsonb,
  change_actor uuid references public.accounts(id),
  approved_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  check(sender_id<>receiver_id),
  check((change_offer is not null)=(status='changing')),
  check((change_actor is not null)=(status='changing'))
);
create index date_invitation_thread_idx on member_private.date_invitations(conversation_id,created_at desc,id desc);
create index date_invitation_sender_idx on member_private.date_invitations(sender_id,created_at desc,id desc);
create index date_invitation_receiver_idx on member_private.date_invitations(receiver_id,created_at desc,id desc);
alter table member_private.date_invitations enable row level security;

create table member_private.date_invitation_events (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null references member_private.date_invitations(id),
  actor uuid not null references public.accounts(id),
  recipient uuid not null references public.accounts(id),
  request_id uuid not null,
  action text not null,
  request_body jsonb not null,
  snapshot jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  seen_at timestamptz,
  unique(actor,request_id)
);
create index date_event_invitation_idx on member_private.date_invitation_events(invitation_id,created_at desc);
create index date_event_actor_idx on member_private.date_invitation_events(actor,created_at desc);
create index date_event_unread_idx on member_private.date_invitation_events(recipient,invitation_id) where seen_at is null;
alter table member_private.date_invitation_events enable row level security;

alter table member_private.matching_events drop constraint matching_events_event_type_check,
  add constraint matching_events_event_type_check check(event_type in ('like_received','message_like_received','match_created',
    'message_received','date_received','date_approved','date_held','date_declined','date_change_requested',
    'date_change_approved','date_change_declined','date_cancelled'));

alter table public.reports drop constraint reports_target_type_check,
  add constraint reports_target_type_check check(target_type in ('member','message','date_invitation'));
alter table public.report_evidence alter column message_id drop not null,
  add column date_invitation_id uuid references member_private.date_invitations(id),
  drop constraint report_evidence_evidence_type_check,
  add constraint report_evidence_evidence_type_check check(
    (evidence_type='message' and message_id is not null and date_invitation_id is null)
    or (evidence_type='date_invitation' and message_id is null and date_invitation_id is not null));

create function member_private.date_offer(input jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare candidate text; starts timestamptz; converted jsonb:='[]'; place text; note text; other text;
begin
  if jsonb_typeof(input) is distinct from 'object' or pg_column_size(input)>6144
    or input-array['activity','activity_other','place_type','place','note','dates']<>'{}'::jsonb
    or coalesce(input->>'activity','') not in ('cafe','lunch','dinner','film','walk','shopping','drinks','other')
    or coalesce(input->>'place_type','') not in ('sereness','cafe','restaurant','cinema','public','other')
    or jsonb_typeof(input->'dates') is distinct from 'array' then
    raise exception 'invalid date invitation' using errcode='22023';
  end if;
  if jsonb_array_length(input->'dates') not between 1 and 3
    or exists(select 1 from jsonb_array_elements(input->'dates') v(value) where jsonb_typeof(v.value)<>'string') then
    raise exception 'invalid candidates' using errcode='22023';
  end if;
  if exists(select 1 from jsonb_each(input-array['dates']) v where jsonb_typeof(v.value)<>'string') then
    raise exception 'invalid invitation field types' using errcode='22023';
  end if;
  place:=btrim(coalesce(input->>'place','')); note:=btrim(replace(coalesce(input->>'note',''),chr(13)||chr(10),chr(10)));
  other:=btrim(coalesce(input->>'activity_other',''));
  if (input->>'activity'='other' and other='') or not member_private.valid_profile_text(other,50)
    or not member_private.valid_profile_text(place,100) or not member_private.valid_profile_text(note,500,true)
    or (input->>'place_type'<>'sereness' and place='')
    or (input->>'activity'<>'other' and other<>'') then raise exception 'invalid invitation text' using errcode='22023'; end if;
  for candidate in select value from jsonb_array_elements_text(input->'dates') loop
    if candidate !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]$'
      then raise exception 'invalid candidate' using errcode='22023'; end if;
    begin
      starts:=candidate::timestamp at time zone 'Asia/Tokyo';
    exception when datetime_field_overflow or invalid_datetime_format then
      raise exception 'invalid candidate' using errcode='22023';
    end;
    if starts<=statement_timestamp() or starts>statement_timestamp()+interval '365 days'
      or converted @> jsonb_build_array(starts) then raise exception 'invalid or duplicate candidate' using errcode='22023'; end if;
    converted:=converted||jsonb_build_array(starts);
  end loop;
  return jsonb_build_object('activity',input->>'activity','activity_other',other,'place_type',input->>'place_type',
    'place',case when input->>'place_type'='sereness' then 'Café & Bar Sereness' else place end,
    'note',note,'dates',converted);
end;
$$;

create function member_private.date_projection(d member_private.date_invitations, viewer uuid) returns jsonb
language sql stable set search_path='' as $$
select jsonb_build_object('id',d.id,'thread',d.conversation_id,'mine',d.sender_id=viewer,'status',d.status,
  'revision',d.revision,'offer',d.offer,'confirmed',d.confirmed,'change_offer',d.change_offer,
  'change_mine',coalesce(d.change_actor=viewer,false),'approved_at',d.approved_at,'created_at',d.created_at,
  'peer',member_private.like_peer_card(viewer,case when viewer=d.sender_id then d.receiver_id else d.sender_id end),
  'unread',(select count(*) from member_private.date_invitation_events e where e.invitation_id=d.id and e.recipient=viewer and e.seen_at is null));
$$;
revoke all on function member_private.date_offer(jsonb),member_private.date_projection(member_private.date_invitations,uuid)
  from public,anon,authenticated;

create function public.date_invitation_list(p_thread uuid default null,p_scope text default 'all',p_after uuid default null,p_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); anchor timestamptz; items jsonb; next_cursor uuid;
begin
  if not member_private.discovery_ready(me) or not member_private.chat_session_valid()
    then raise exception 'date invitation unavailable' using errcode='42501'; end if;
  if p_thread is not null and not member_private.can_read_conversation(p_thread)
    then raise exception 'date invitation unavailable' using errcode='42501'; end if;
  if p_scope is null or p_scope not in ('all','received','sent','open','approved','changing','history')
    then raise exception 'invalid date filter' using errcode='22023'; end if;
  if p_after is not null then
    select d.created_at into anchor from member_private.date_invitations d where d.id=p_after
      and me in (d.sender_id,d.receiver_id) and member_private.can_read_conversation(d.conversation_id)
      and (p_thread is null or d.conversation_id=p_thread);
    if not found then raise exception 'invalid date cursor' using errcode='22023'; end if;
  end if;
  with allowed_threads as materialized (
    select cm.conversation_id from public.conversation_members cm
    where cm.user_id=me and (p_thread is null or cm.conversation_id=p_thread)
      and member_private.can_read_conversation(cm.conversation_id)
  ), page as (select d from member_private.date_invitations d
    join allowed_threads allowed on allowed.conversation_id=d.conversation_id
    where me in (d.sender_id,d.receiver_id)
      and (p_thread is null or d.conversation_id=p_thread) and (p_id is null or d.id=p_id)
      and (p_after is null or (d.created_at,d.id)<(anchor,p_after))
      and case p_scope when 'received' then d.receiver_id=me when 'sent' then d.sender_id=me
        when 'open' then d.status in ('pending','held') when 'approved' then d.status='approved'
        when 'changing' then d.status='changing' when 'history' then d.status in ('declined','cancelled','completed') else true end
    order by d.created_at desc,d.id desc limit 21
  ), numbered as (select page.d,row_number() over(order by (page.d).created_at desc,(page.d).id desc) pos from page)
  select coalesce(jsonb_agg(member_private.date_projection(d,me) order by pos) filter(where pos<=20),'[]'),
    case when count(*)>20 then (array_agg((d).id order by pos))[20] end into items,next_cursor from numbered;
  return jsonb_build_object('items',items,'next_cursor',next_cursor);
end;
$$;

create function public.date_invitation_action(p_thread uuid,p_kind text,p_request uuid,p_id uuid default null,
  p_revision integer default null,p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); peer uuid; invitation member_private.date_invitations%rowtype;
  previous member_private.date_invitation_events%rowtype; body jsonb; selected_offer jsonb; chosen timestamptz;
  key uuid; notification text; protected_input jsonb;
begin
  if me is null or not member_private.chat_session_valid() then raise exception 'date invitation unavailable' using errcode='42501'; end if;
  if p_kind is null or p_kind not in ('create','hold','approve','decline','change','accept_change','reject_change','cancel')
    or p_request is null or jsonb_typeof(p_payload) is distinct from 'object' or pg_column_size(p_payload)>6144 then
    raise exception 'invalid date operation' using errcode='22023'; end if;
  select case when m.user_a_id=me then m.user_b_id else m.user_a_id end into peer
    from public.conversations c join public.matches m on m.id=c.match_id
    where c.id=p_thread and me in (m.user_a_id,m.user_b_id);
  if peer is null then raise exception 'date invitation unavailable' using errcode='42501'; end if;
  perform member_private.lock_exchange(me,peer);
  if not member_private.can_read_conversation(p_thread) then raise exception 'date invitation unavailable' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('sereness.date:'||me::text,0));
  protected_input:=jsonb_build_array(p_thread,p_kind,p_id,p_revision,p_payload);
  select * into previous from member_private.date_invitation_events where actor=me and request_id=p_request;
  if found then
    if previous.request_body<>protected_input then raise exception 'request id reused' using errcode='22023'; end if;
    select * into invitation from member_private.date_invitations where id=previous.invitation_id;
    return member_private.date_projection(invitation,me);
  end if;
  if (select count(*) from member_private.date_invitation_events where actor=me and created_at>clock_timestamp()-interval '1 minute')>=10
    then raise exception 'date rate limit' using errcode='P0001'; end if;

  if p_kind='create' then
    if p_id is not null or p_revision is not null then raise exception 'invalid create' using errcode='22023'; end if;
    if exists(select 1 from member_private.date_invitations where conversation_id=p_thread and status in ('pending','held'))
      or (select count(*) from member_private.date_invitations where sender_id=me and created_at>clock_timestamp()-interval '1 day')>=5
      or exists(select 1 from member_private.date_invitations where conversation_id=p_thread and sender_id=me
        and status='declined' and updated_at>clock_timestamp()-interval '1 day')
      then raise exception 'another invitation or limit' using errcode='P0001'; end if;
    body:=member_private.date_offer(p_payload);
    insert into member_private.date_invitations(conversation_id,sender_id,receiver_id,offer)
      values(p_thread,me,peer,body) returning * into invitation;
    notification:='date_received';
  else
    select * into invitation from member_private.date_invitations where id=p_id and conversation_id=p_thread for update;
    if not found or me not in (invitation.sender_id,invitation.receiver_id) then
      raise exception 'date invitation unavailable' using errcode='42501'; end if;
    if invitation.revision is distinct from p_revision then raise exception 'stale date version' using errcode='40001'; end if;
    if p_kind in ('hold','approve','decline') then
      if me<>invitation.receiver_id or invitation.status not in ('pending','held')
        or (p_kind='hold' and invitation.status='held') then raise exception 'response unavailable' using errcode='42501'; end if;
      if p_kind='approve' then selected_offer:=invitation.offer; end if;
    elsif p_kind='change' then
      if invitation.status<>'approved' then raise exception 'change unavailable' using errcode='42501'; end if;
      body:=member_private.date_offer(p_payload);
    elsif p_kind in ('accept_change','reject_change') then
      if invitation.status<>'changing' or invitation.change_actor=me then
        raise exception 'change response unavailable' using errcode='42501'; end if;
      if p_kind='accept_change' then selected_offer:=invitation.change_offer; end if;
    elsif p_kind='cancel' then
      if not (invitation.status in ('approved','changing') or
        (invitation.sender_id=me and invitation.status in ('pending','held'))) then
        raise exception 'cancellation unavailable' using errcode='42501'; end if;
    end if;

    if selected_offer is not null then
      if p_payload-array['at']<>'{}'::jsonb or jsonb_typeof(p_payload->'at') is distinct from 'string'
        or not (selected_offer->'dates' @> jsonb_build_array(p_payload->>'at')) then
        raise exception 'candidate unavailable' using errcode='22023'; end if;
      chosen:=(p_payload->>'at')::timestamptz;
      if chosen<=clock_timestamp() then raise exception 'candidate expired' using errcode='22023'; end if;
    elsif p_kind<>'change' and p_payload<>'{}'::jsonb then
      raise exception 'invalid response payload' using errcode='22023';
    end if;
    update member_private.date_invitations set revision=revision+1,updated_at=clock_timestamp(),
      status=case p_kind when 'hold' then 'held' when 'decline' then 'declined' when 'change' then 'changing'
        when 'cancel' then 'cancelled' else 'approved' end,
      confirmed=case when chosen is not null then selected_offer||jsonb_build_object('at',chosen) else confirmed end,
      approved_at=case when chosen is not null then clock_timestamp() else approved_at end,
      change_offer=case when p_kind='change' then body end,change_actor=case when p_kind='change' then me end
      where id=p_id returning * into invitation;
    notification:=case p_kind when 'hold' then 'date_held' when 'approve' then 'date_approved'
      when 'decline' then 'date_declined' when 'change' then 'date_change_requested'
      when 'accept_change' then 'date_change_approved' when 'reject_change' then 'date_change_declined'
      else 'date_cancelled' end;
  end if;
  insert into member_private.date_invitation_events(invitation_id,actor,recipient,request_id,action,request_body,snapshot)
    values(invitation.id,me,peer,p_request,p_kind,protected_input,to_jsonb(invitation)) returning id into key;
  insert into member_private.matching_events(event_type,entity_id,recipient_id) values(notification,key,peer);
  return member_private.date_projection(invitation,me);
end;
$$;

create function public.mark_date_invitation_seen(p_id uuid,p_revision integer) returns void
language plpgsql security definer set search_path='' as $$
declare d member_private.date_invitations%rowtype;
begin
  select * into d from member_private.date_invitations where id=p_id;
  if not found or not member_private.can_read_conversation(d.conversation_id)
    then raise exception 'date invitation unavailable' using errcode='42501'; end if;
  if d.revision is distinct from p_revision then return; end if;
  update member_private.date_invitation_events set seen_at=now()
    where invitation_id=p_id and recipient=auth.uid() and seen_at is null
      and (snapshot->>'revision')::integer<=p_revision;
end;
$$;

create function public.report_date_invitation(p_id uuid,p_reason text) returns uuid
language plpgsql security definer set search_path='' as $$
declare me uuid:=auth.uid(); d member_private.date_invitations%rowtype; peer uuid; report uuid;
begin
  if not member_private.discovery_ready(me) or not member_private.chat_session_valid()
    then raise exception 'report unavailable' using errcode='42501'; end if;
  if not member_private.valid_profile_text(btrim(p_reason),500) or btrim(p_reason)=''
    then raise exception 'report reason required' using errcode='22023'; end if;
  select * into d from member_private.date_invitations where id=p_id;
  if not found or me not in (d.sender_id,d.receiver_id) then raise exception 'report unavailable' using errcode='42501'; end if;
  peer:=case when me=d.sender_id then d.receiver_id else d.sender_id end;
  perform member_private.lock_exchange(me,peer);
  if not member_private.discovery_ready(me) or not member_private.chat_session_valid()
    then raise exception 'report unavailable' using errcode='42501'; end if;
  select * into d from member_private.date_invitations where id=p_id for share;
  select id into report from public.reports where reporter_id=me and target_type='date_invitation' and target_id=p_id limit 1;
  if report is not null then return report; end if;
  insert into public.reports(reporter_id,reported_user_id,target_type,target_id,reason)
    values(me,peer,'date_invitation',p_id,btrim(p_reason)) returning id into report;
  insert into public.report_evidence(report_id,evidence_type,date_invitation_id,snapshot)
    values(report,'date_invitation',p_id,jsonb_build_object('invitation',to_jsonb(d),'history',
      (select jsonb_agg(jsonb_build_object('action',action,'at',created_at,'state',snapshot) order by created_at)
        from member_private.date_invitation_events where invitation_id=p_id)));
  return report;
end;
$$;

create or replace function member_private.chat_unread(viewer uuid, thread uuid) returns integer
language sql stable set search_path='' as $$
  select (
    (select count(*) from public.messages m where m.conversation_id=thread and m.sender_id<>viewer and not exists(
      select 1 from member_private.chat_receipts r where r.user_id=viewer and r.message_id=m.id))
    + (select count(*) from member_private.date_invitation_events e join member_private.date_invitations d on d.id=e.invitation_id
      where d.conversation_id=thread and e.recipient=viewer and e.seen_at is null)
  )::integer;
$$;
revoke all on function public.date_invitation_list(uuid,text,uuid,uuid),
  public.date_invitation_action(uuid,text,uuid,uuid,integer,jsonb), public.mark_date_invitation_seen(uuid,integer),
  public.report_date_invitation(uuid,text) from public,anon,authenticated;
grant execute on function public.date_invitation_list(uuid,text,uuid,uuid),
  public.date_invitation_action(uuid,text,uuid,uuid,integer,jsonb), public.mark_date_invitation_seen(uuid,integer),
  public.report_date_invitation(uuid,text) to authenticated;
commit;
