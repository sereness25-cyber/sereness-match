begin;

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('verification-documents','verification-documents',false,10485760,array['image/jpeg','image/png']);

-- Restrictive policies also deny access if a future permissive policy targets all buckets.
create policy verification_objects_deny on storage.objects as restrictive
  for all to anon, authenticated using (bucket_id <> 'verification-documents')
  with check (bucket_id <> 'verification-documents');
create policy verification_bucket_deny on storage.buckets as restrictive
  for all to anon, authenticated using (id <> 'verification-documents')
  with check (id <> 'verification-documents');

alter table public.verification_requests
  drop constraint verification_requests_status_check,
  add constraint verification_requests_status_check
    check (status in ('pending','under_review','approved','rejected','resubmit_required')),
  add column assigned_admin_id uuid references public.admins(id) on delete restrict;
drop index public.verification_one_pending_idx;
create unique index verification_one_pending_idx
  on public.verification_requests(user_id,verification_type) where status in ('pending','under_review');

create table public.verification_documents (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.verification_requests(id) on delete restrict,
  storage_path text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg','image/png')),
  byte_size integer not null check (byte_size > 0),
  status text not null default 'uploading' check (status in ('uploading','ready','delete_pending','deleted')),
  created_at timestamptz not null default now(),
  submitted_at timestamptz,
  delete_after timestamptz,
  deleted_at timestamptz
);
create index verification_documents_request_idx on public.verification_documents(request_id);
create unique index verification_one_upload_idx on public.verification_documents(request_id)
  where status in ('uploading','ready');
alter table public.verification_documents enable row level security;
revoke all on public.verification_documents from public, anon, authenticated;

alter table public.audit_logs
  alter column admin_id drop not null,
  alter column report_id drop not null,
  drop constraint audit_logs_action_check,
  add column verification_request_id uuid references public.verification_requests(id) on delete restrict,
  add column verification_document_id uuid references public.verification_documents(id) on delete restrict,
  add column outcome text not null default 'success' check(outcome in ('success','denied','failed')),
  add column request_key uuid,
  add constraint audit_context_check check (
    (action='report_evidence_read' and report_id is not null and admin_id is not null
      and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete') and report_id is null and request_key is not null)
  );
create index audit_verification_request_idx on public.audit_logs(verification_request_id);

insert into public.admin_permissions(code,description) values
  ('verification.list','List verification requests'),
  ('verification.assign','Assign verification reviewers'),
  ('verification.document.read','Read assigned verification documents'),
  ('verification.decide','Decide assigned verification requests'),
  ('verification.resubmit','Request another verification submission'),
  ('verification.document.delete','Delete verification documents'),
  ('verification.audit.read','Read verification audit logs');

create function member_private.verification_admin(actor uuid, permission_code text) returns uuid
language plpgsql set search_path='' as $$
declare result uuid;
begin
  select a.id into result from public.admins a
    join public.admin_role_permissions rp on rp.role_id=a.role_id
    join public.admin_permissions p on p.id=rp.permission_id
    where a.auth_user_id=actor and a.is_active and p.code=permission_code
    for share of a,rp,p;
  return result;
end;
$$;
revoke all on function member_private.verification_admin(uuid,text) from public,anon,authenticated;

-- Only the verification server can supply an actor; it authenticates the token with Auth first.
create function public.verification_action(p_actor uuid,p_action text,p_request uuid default null,
  p_document uuid default null,p_data jsonb default '{}',p_key uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  req public.verification_requests%rowtype;
  doc public.verification_documents%rowtype;
  reviewer uuid;
  audit_admin uuid;
  assignee uuid;
  file_id uuid;
  code text;
  next_status text;
  reason text;
  outcome text;
  active boolean;
  subject uuid;
begin
  select user_id into subject from public.verification_requests where id=p_request;
  perform id from public.accounts where id in (p_actor,subject) order by id for update;
  select exists(select 1 from public.accounts where id=p_actor and status='active') into active;
  select * into req from public.verification_requests where id=p_request for update;
  select * into doc from public.verification_documents where id=p_document and request_id=req.id for update;
  if p_action='check_upload' then
    if active and (p_request is null or req.user_id=p_actor) then return '{}'::jsonb; end if;
    return null;
  elsif p_action='reserve' then
    if not active or (p_request is not null and (req.id is null or req.user_id<>p_actor)) then return null; end if;
    if coalesce(p_data->>'type',req.verification_type,'') not in ('age','identity')
       or p_data->>'kind' not in ('government_id','passport','driver_license','other')
       or not exists(select 1 from storage.buckets b where b.id='verification-documents' and not b.public
         and p_data->>'mime'=any(b.allowed_mime_types)
         and (p_data->>'size')::integer between 1 and b.file_size_limit) then return null; end if;
    if req.id is null then
      select * into req from public.verification_requests where user_id=p_actor
        and verification_type=p_data->>'type' and status='pending' and submitted_at is null for update;
      if req.id is null and exists(select 1 from public.verification_requests where user_id=p_actor
        and verification_type=p_data->>'type' and status in ('pending','under_review','resubmit_required')) then
        return null;
      end if;
      if req.id is null then
        insert into public.verification_requests(user_id,verification_type,document_type)
          values(p_actor,p_data->>'type',p_data->>'kind') returning * into req;
      end if;
    elsif req.status not in ('pending','resubmit_required') or
      (req.status='pending' and req.submitted_at is not null) then return null;
    end if;
    if exists(select 1 from public.verification_documents where request_id=req.id and status in ('uploading','ready')) then
      return null;
    end if;
    file_id:=gen_random_uuid();
    insert into public.verification_documents(id,request_id,storage_path,mime_type,byte_size)
      values(file_id,req.id,p_actor::text||'/'||req.id::text||'/'||file_id::text,p_data->>'mime',(p_data->>'size')::integer)
      returning * into doc;
    return jsonb_build_object('request',req.id,'document',doc.id,'path',doc.storage_path);
  elsif p_action in ('finalize','cancel') then
    if req.user_id is distinct from p_actor or doc.status is distinct from 'uploading' then return null; end if;
    if p_action='cancel' then
      update public.verification_documents set status='delete_pending' where id=doc.id;
    elsif active and exists(select 1 from storage.objects
        where bucket_id='verification-documents' and name=doc.storage_path) then
      update public.verification_documents set status='ready',submitted_at=now() where id=doc.id;
      update public.verification_requests set status='pending',submitted_at=now(),
        reviewed_by=null,reviewed_at=null,rejection_reason=null,document_type=p_data->>'kind'
        where id=req.id;
    else return null;
    end if;
    return jsonb_build_object('request',req.id,'document',doc.id);
  elsif p_action='cancel_done' then
    if req.user_id is distinct from p_actor or doc.status is distinct from 'delete_pending' or doc.submitted_at is not null
        or exists(select 1 from storage.objects where bucket_id='verification-documents' and name=doc.storage_path)
        then return null; end if;
    update public.verification_documents set status='deleted',deleted_at=now() where id=doc.id;
    return '{}'::jsonb;
  end if;

  code:=case p_action
    when 'list' then 'verification.list' when 'assign' then 'verification.assign'
    when 'authorize_sign' then 'verification.document.read'
    when 'sign_result' then 'verification.document.read'
    when 'decide' then 'verification.decide' when 'resubmit' then 'verification.resubmit'
    when 'delete' then 'verification.document.delete'
    when 'delete_result' then 'verification.document.delete'
    when 'audit' then 'verification.audit.read' end;
  if code is null then return null; end if;
  reviewer:=member_private.verification_admin(p_actor,code);
  select id into audit_admin from public.admins where auth_user_id=p_actor;
  if p_action='list' and active and reviewer is not null then
    return (select coalesce(jsonb_agg(to_jsonb(r)),'[]') from
      (select r.id,r.user_id,r.verification_type,r.status,r.assigned_admin_id,r.submitted_at,
        (select coalesce(jsonb_agg(d.id order by d.created_at), '[]') from public.verification_documents d
          where d.request_id=r.id and d.status in ('ready','delete_pending')) as document_ids
        from public.verification_requests r where r.submitted_at is not null
        order by r.submitted_at desc,r.id limit 100) r);
  elsif p_action='audit' and active and reviewer is not null then
    return (select coalesce(jsonb_agg(to_jsonb(a)),'[]') from
      (select * from public.audit_logs where action like 'verification_%'
        and (p_request is null or verification_request_id=p_request) order by created_at desc,id limit 100) a);
  elsif p_action in ('list','audit') or p_key is null then return null;
  end if;
  reason:=btrim(coalesce(p_data->>'reason',''));
  -- Audit fixed operation codes rather than free text which could contain credentials or PII.
  if reason not in ('case_review','queue_assignment','decision','resubmission','retention','user_request') then
    reason:='invalid_reason';
  end if;
  if not active or reviewer is null or req.id is null or reason='invalid_reason'
    or (p_action in ('authorize_sign','sign_result','decide','resubmit') and
      (req.assigned_admin_id is distinct from reviewer or req.user_id=p_actor))
    or (p_action='decide' and p_data->>'status'='approved' and
      not exists(select 1 from public.accounts where id=req.user_id and status='active'))
    or (p_action in ('authorize_sign','delete','delete_result','sign_result') and doc.id is null) then
    insert into public.audit_logs(admin_id,verification_request_id,verification_document_id,action,reason,outcome,request_key)
      values(audit_admin,req.id,doc.id,case when p_action in ('authorize_sign','sign_result') then 'verification_sign'
        when p_action in ('delete','delete_result') then 'verification_delete' else 'verification_'||p_action end,
        reason,'denied',p_key);
    return null;
  end if;

  if p_action='authorize_sign' and doc.status='ready' then
    return jsonb_build_object('path',doc.storage_path);
  elsif p_action='sign_result' then
    outcome:='failed';
    if doc.status='ready' and req.assigned_admin_id=reviewer and p_data->>'outcome'='success' then outcome:='success'; end if;
    insert into public.audit_logs(admin_id,verification_request_id,verification_document_id,action,reason,outcome,request_key)
      values(reviewer,req.id,doc.id,'verification_sign',reason,outcome,p_key);
    if outcome='success' then return '{}'::jsonb; end if;
    return null;
  elsif p_action='assign' and req.status in ('pending','under_review') and req.submitted_at is not null then
    select auth_user_id into assignee from public.admins where id=(p_data->>'admin')::uuid and is_active;
    if assignee is null or assignee=req.user_id or member_private.verification_admin(assignee,'verification.document.read') is null then
      insert into public.audit_logs(admin_id,verification_request_id,action,reason,outcome,request_key)
        values(reviewer,req.id,'verification_assign',reason,'denied',p_key);
      return null;
    end if;
    update public.verification_requests set assigned_admin_id=(p_data->>'admin')::uuid,status='under_review' where id=req.id;
  elsif p_action in ('decide','resubmit') and req.status='under_review' then
    next_status:=case when p_action='resubmit' then 'resubmit_required' else p_data->>'status' end;
    if next_status is null or next_status not in ('approved','rejected','resubmit_required') or
      (p_action='decide' and next_status='resubmit_required') then return null; end if;
    if not exists(select 1 from public.verification_documents where request_id=req.id and status='ready') then return null; end if;
    update public.verification_requests set status=next_status,reviewed_by=reviewer,reviewed_at=now()
      where id=req.id;
    if next_status='approved' then
      update public.accounts set
        age_verified_at=case when req.verification_type='age' then coalesce(age_verified_at,now()) else age_verified_at end,
        identity_verified_at=case when req.verification_type='identity' then coalesce(identity_verified_at,now()) else identity_verified_at end
        where id=req.user_id and status='active';
      if not found then raise exception 'subject unavailable' using errcode='42501'; end if;
    elsif next_status='resubmit_required' then
      update public.verification_documents set status='delete_pending' where request_id=req.id and status='ready';
    end if;
  elsif p_action='delete' and doc.status in ('ready','delete_pending')
      and (doc.status='delete_pending' or req.status in ('approved','rejected','resubmit_required')) then
    update public.verification_documents set status='delete_pending' where id=doc.id;
    return jsonb_build_object('path',doc.storage_path);
  elsif p_action='delete_result' and doc.status='delete_pending' then
    outcome:='failed';
    if not exists(select 1 from storage.objects where bucket_id='verification-documents' and name=doc.storage_path) then
      update public.verification_documents set status='deleted',deleted_at=now() where id=doc.id;
      outcome:='success';
    end if;
    insert into public.audit_logs(admin_id,verification_request_id,verification_document_id,action,reason,outcome,request_key)
      values(reviewer,req.id,doc.id,'verification_delete',reason,outcome,p_key);
    if outcome='success' then return '{}'::jsonb; end if;
    return null;
  else
    insert into public.audit_logs(admin_id,verification_request_id,verification_document_id,action,reason,outcome,request_key)
      values(reviewer,req.id,doc.id,case when p_action='authorize_sign' then 'verification_sign'
        when p_action='delete' then 'verification_delete' else 'verification_'||p_action end,reason,'denied',p_key);
    return null;
  end if;
  insert into public.audit_logs(admin_id,verification_request_id,verification_document_id,action,reason,request_key)
    values(reviewer,req.id,doc.id,'verification_'||p_action,reason,p_key);
  return '{}'::jsonb;
end;
$$;
revoke all on function public.verification_action(uuid,text,uuid,uuid,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.verification_action(uuid,text,uuid,uuid,jsonb,uuid) to service_role;

commit;
