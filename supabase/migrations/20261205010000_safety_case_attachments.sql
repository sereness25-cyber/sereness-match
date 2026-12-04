begin;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
 values('safety-case-attachments','safety-case-attachments',false,2097152,array['image/jpeg','image/png']);
create policy safety_case_attachments_deny on storage.objects as restrictive for all to anon,authenticated
 using(bucket_id<>'safety-case-attachments') with check(bucket_id<>'safety-case-attachments');

create table member_private.safety_case_attachments (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.accounts(id) on delete restrict,
  inquiry_id uuid references member_private.support_inquiries(id) on delete restrict,
  reply_id uuid references member_private.support_inquiry_replies(id) on delete restrict,
  appeal_id uuid references member_private.safety_appeals(id) on delete restrict,
  operation_id uuid not null,
  mime text not null check(mime in ('image/jpeg','image/png')),
  sha256 text not null check(sha256 ~ '^[0-9a-f]{64}$'),
  bytes integer not null check(bytes between 1 and 2097152),
  state text not null default 'pending' check(state in ('pending','ready')),
  created_at timestamptz not null default clock_timestamp(),
  check((inquiry_id is null)<>(appeal_id is null)),
  check(reply_id is null or inquiry_id is not null),
  unique(owner_id,operation_id)
);
alter table member_private.safety_case_attachments enable row level security;
revoke all on member_private.safety_case_attachments from public,anon,authenticated;
create index safety_attachments_owner_idx on member_private.safety_case_attachments(owner_id,inquiry_id,appeal_id);

create function member_private.attachment_owner(p_kind text,p_case uuid,p_reply uuid,p_write boolean)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid;
begin
  if p_kind='inquiry' then
    actor:=member_private.settings_actor();
    perform 1 from member_private.support_inquiries where id=p_case and owner_id=actor
      and (not p_write or status<>'closed') for share;
    if not found then raise exception 'attachment unavailable' using errcode='42501'; end if;
    if p_reply is not null and not exists(select 1 from member_private.support_inquiry_replies
        where id=p_reply and inquiry_id=p_case and account_actor=actor and admin_actor is null) then
      raise exception 'attachment unavailable' using errcode='42501';
    end if;
  elsif p_kind='appeal' and p_reply is null then
    actor:=member_private.recent_member_password();
    perform 1 from member_private.safety_appeals where id=p_case and member_id=actor
      and (not p_write or state in ('received','reviewing','awaiting_details')) for share;
    if not found then raise exception 'attachment unavailable' using errcode='42501'; end if;
  else raise exception 'attachment unavailable' using errcode='42501';
  end if;
  perform member_private.lock_activity_session(actor);
  return actor;
end;
$$;

create function public.prepare_safety_attachment(p_kind text,p_case uuid,p_operation uuid,p_mime text,p_sha text,p_bytes integer,
  p_reply uuid default null) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.attachment_owner(p_kind,p_case,p_reply,true);
  prior member_private.safety_case_attachments%rowtype; output uuid;
  inquiry uuid:=case when p_kind='inquiry' then p_case end; appeal uuid:=case when p_kind='appeal' then p_case end;
begin
  perform pg_advisory_xact_lock(hashtextextended(actor::text,42698));
  select * into prior from member_private.safety_case_attachments where owner_id=actor and operation_id=p_operation;
  if found then
    if (prior.inquiry_id,prior.appeal_id,prior.reply_id,prior.mime,prior.sha256,prior.bytes)
      is distinct from (inquiry,appeal,p_reply,p_mime,p_sha,p_bytes) then
      raise exception 'attachment operation changed' using errcode='22023';
    end if;
    return prior.id;
  end if;
  if (select count(*) from member_private.safety_case_attachments where owner_id=actor
    and ((inquiry is not null and inquiry_id=inquiry) or (appeal is not null and appeal_id=appeal)))>=3 then
    raise exception 'attachment limit reached' using errcode='54000';
  end if;
  insert into member_private.safety_case_attachments(owner_id,inquiry_id,appeal_id,reply_id,operation_id,mime,sha256,bytes)
    values(actor,inquiry,appeal,p_reply,p_operation,p_mime,p_sha,p_bytes) returning id into output;
  return output;
end;
$$;

create function public.finish_safety_attachment(p_id uuid,p_owner uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare item member_private.safety_case_attachments%rowtype;
begin
  select * into item from member_private.safety_case_attachments where id=p_id and owner_id=p_owner for update;
  if not found or not exists(select 1 from storage.objects where bucket_id='safety-case-attachments' and name=p_id::text) then
    return false;
  end if;
  if item.state='pending' then
    update member_private.safety_case_attachments set state='ready' where id=p_id;
  end if;
  return true;
end;
$$;

create function public.list_my_safety_attachments(p_kind text,p_case uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.attachment_owner(p_kind,p_case,null,false); items jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'mime',mime,'bytes',bytes,'reply',reply_id,'at',created_at)
    order by created_at,id),'[]') into items from member_private.safety_case_attachments
    where owner_id=actor and state='ready' and ((p_kind='inquiry' and inquiry_id=p_case) or (p_kind='appeal' and appeal_id=p_case));
  return items;
end;
$$;

create function public.read_my_safety_attachment(p_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item member_private.safety_case_attachments%rowtype; actor uuid;
begin
  select * into item from member_private.safety_case_attachments where id=p_id and owner_id=auth.uid() and state='ready';
  if not found then raise exception 'attachment unavailable' using errcode='42501'; end if;
  actor:=member_private.attachment_owner(case when item.inquiry_id is null then 'appeal' else 'inquiry' end,
    coalesce(item.inquiry_id,item.appeal_id),item.reply_id,false);
  if item.owner_id is distinct from actor then raise exception 'attachment unavailable' using errcode='42501'; end if;
  return jsonb_build_object('mime',item.mime,'bytes',item.bytes,'sha256',item.sha256);
end;
$$;

revoke all on function member_private.attachment_owner(text,uuid,uuid,boolean),
  public.prepare_safety_attachment(text,uuid,uuid,text,text,integer,uuid),public.finish_safety_attachment(uuid,uuid),
  public.list_my_safety_attachments(text,uuid),public.read_my_safety_attachment(uuid) from public,anon,authenticated;
grant execute on function public.prepare_safety_attachment(text,uuid,uuid,text,text,integer,uuid),
  public.list_my_safety_attachments(text,uuid),public.read_my_safety_attachment(uuid) to authenticated;
grant execute on function public.finish_safety_attachment(uuid,uuid) to service_role;

alter table member_private.admin_action_intents drop constraint admin_action_intents_operation_check,
  add constraint admin_action_intents_operation_check check(operation in
    ('verification.view','verification.delete','penalty.correct','attachment.read'));
insert into public.admin_permissions(code,description) values ('safety.attachments.read','Read assigned case attachments');

create function member_private.attachment_reviewer(p_id uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.report_operator('safety.attachments.read');
  item member_private.safety_case_attachments%rowtype;
begin
  select * into item from member_private.safety_case_attachments where id=p_id and state='ready' for share;
  if not found then raise exception 'attachment unavailable' using errcode='42501'; end if;
  if item.inquiry_id is not null then
    perform 1 from member_private.support_inquiries where id=item.inquiry_id and assignee=reviewer for share;
  else
    perform 1 from member_private.safety_appeals where id=item.appeal_id and reviewer=attachment_reviewer.reviewer for share;
  end if;
  if not found then raise exception 'attachment unavailable' using errcode='42501'; end if;
  return reviewer;
end;
$$;

create function public.begin_attachment_read(p_id uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.attachment_reviewer(p_id);
  sid uuid:=(auth.jwt()->>'session_id')::uuid; stamp bigint; intent uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended(sid::text,19283));
  if (select count(*) from member_private.admin_action_intents
    where session_id=sid and requested_at>clock_timestamp()-interval '5 minutes')>=20 then
    raise exception 'too many authorization requests' using errcode='54000';
  end if;
  select max(floor(extract(epoch from updated_at))::bigint) into stamp
    from auth.mfa_amr_claims where session_id=sid and authentication_method='totp';
  insert into member_private.admin_action_intents(admin_id,session_id,operation,resource_id,baseline_totp)
    values(reviewer,sid,'attachment.read',p_id,stamp) returning id into intent;
  return intent;
end;
$$;

create function public.authorize_attachment_read(p_id uuid,p_intent uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.attachment_reviewer(p_id);
  sid uuid:=(auth.jwt()->>'session_id')::uuid; proof bigint; used uuid; result jsonb;
begin
  perform member_private.require_recent_totp(auth.uid());
  select max((e->>'timestamp')::bigint) into proof from jsonb_array_elements(auth.jwt()->'amr') e
    where e->>'method'='totp';
  update member_private.admin_action_intents set used_totp=proof where id=p_intent
    and admin_id=reviewer and session_id=sid and operation='attachment.read' and resource_id=p_id
    and requested_at>clock_timestamp()-interval '2 minutes' and used_totp is null
    and proof>=floor(extract(epoch from requested_at)) and (baseline_totp is null or proof>baseline_totp)
    returning id into used;
  if used is null then raise exception 'attachment unavailable' using errcode='42501'; end if;
  select jsonb_build_object('mime',mime,'bytes',bytes,'sha256',sha256) into result
    from member_private.safety_case_attachments where id=p_id;
  return result;
exception when unique_violation then raise exception 'attachment unavailable' using errcode='42501';
end;
$$;

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
    or (action in ('safety_penalty_issue','safety_penalty_revoke','safety_appeal_review','safety_signal_assign','safety_signal_review','safety_attachment_read')
      and admin_id is not null and request_key is not null and verification_request_id is null and verification_document_id is null));

create function public.complete_attachment_read(p_id uuid,p_intent uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.attachment_reviewer(p_id);
begin
  perform member_private.require_recent_totp(auth.uid());
  if not exists(select 1 from member_private.admin_action_intents where id=p_intent and admin_id=reviewer
    and session_id=(auth.jwt()->>'session_id')::uuid and operation='attachment.read' and resource_id=p_id
    and used_totp is not null and requested_at>clock_timestamp()-interval '2 minutes') then
    raise exception 'attachment unavailable' using errcode='42501';
  end if;

  return true;
end;
$$;
revoke all on function member_private.attachment_reviewer(uuid),public.begin_attachment_read(uuid),
 public.authorize_attachment_read(uuid,uuid),public.complete_attachment_read(uuid,uuid) from public,anon,authenticated;
grant execute on function public.begin_attachment_read(uuid),public.authorize_attachment_read(uuid,uuid),
 public.complete_attachment_read(uuid,uuid) to authenticated;


create unique index safety_attachment_audit_once on public.audit_logs(request_key)
  where action='safety_attachment_read';
create function public.record_safety_attachment_download(p_id uuid,p_intent uuid,p_actor uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  insert into public.audit_logs(admin_id,action,reason,request_key)
    select i.admin_id,'safety_attachment_read','assigned_case_download',i.id
    from member_private.admin_action_intents i join public.admins a on a.id=i.admin_id
    where i.id=p_intent and i.operation='attachment.read' and i.resource_id=p_id and i.used_totp is not null
      and a.auth_user_id=p_actor
    on conflict(request_key) where action='safety_attachment_read' do nothing;
end;
$$;
revoke all on function public.record_safety_attachment_download(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.record_safety_attachment_download(uuid,uuid,uuid) to service_role;


create function public.list_assigned_safety_attachments(p_kind text,p_case uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare operator_id uuid:=member_private.report_operator('safety.attachments.read'); output jsonb;
begin
  if p_kind='inquiry' then
    perform 1 from member_private.support_inquiries where id=p_case and assignee=operator_id for share;
  elsif p_kind='appeal' then
    perform 1 from member_private.safety_appeals where id=p_case and reviewer=operator_id for share;
  else raise exception 'attachment unavailable' using errcode='42501';
  end if;
  if not found then raise exception 'attachment unavailable' using errcode='42501'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'mime',mime,'bytes',bytes,'at',created_at) order by created_at,id),'[]')
    into output from member_private.safety_case_attachments where state='ready'
      and ((p_kind='inquiry' and inquiry_id=p_case) or (p_kind='appeal' and appeal_id=p_case));
  return output;
end;
$$;
revoke all on function public.list_assigned_safety_attachments(text,uuid) from public,anon,authenticated;
grant execute on function public.list_assigned_safety_attachments(text,uuid) to authenticated;

commit;

