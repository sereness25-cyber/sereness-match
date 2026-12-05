begin;
alter table member_private.admin_action_intents drop constraint admin_action_intents_operation_check,
  add constraint admin_action_intents_operation_check check(operation in (
    'verification.view','verification.delete','penalty.correct','attachment.read','storage.orphan.recover'));

create function member_private.start_sensitive_intent(p_admin uuid,p_action text,p_resource uuid)
returns uuid language plpgsql set search_path='' as $$
declare sid uuid:=(auth.jwt()->>'session_id')::uuid; baseline bigint; intent uuid;
begin
  if sid is null then raise exception 'sensitive action unavailable' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(sid::text,19283));
  if (select count(*) from member_private.admin_action_intents
    where session_id=sid and requested_at>clock_timestamp()-interval '5 minutes')>=20 then
    raise exception 'too many authorization requests' using errcode='54000';
  end if;
  select max(floor(extract(epoch from updated_at))::bigint) into baseline
    from auth.mfa_amr_claims where session_id=sid and authentication_method='totp';
  insert into member_private.admin_action_intents(admin_id,session_id,operation,resource_id,baseline_totp)
    values(p_admin,sid,p_action,p_resource,baseline) returning id into intent;
  return intent;
end;
$$;

create function member_private.take_sensitive_intent(p_admin uuid,p_action text,p_resource uuid,p_intent uuid)
returns void language plpgsql set search_path='' as $$
declare sid uuid:=(auth.jwt()->>'session_id')::uuid; proof bigint;
begin
  perform member_private.require_recent_totp(auth.uid());
  select max((entry->>'timestamp')::bigint) into proof from jsonb_array_elements(auth.jwt()->'amr') entry
    where entry->>'method'='totp';
  update member_private.admin_action_intents set used_totp=proof where id=p_intent and admin_id=p_admin
    and operation=p_action and session_id=sid and resource_id=p_resource and used_totp is null
    and requested_at>clock_timestamp()-interval '2 minutes'
    and proof>=floor(extract(epoch from requested_at)) and (baseline_totp is null or proof>baseline_totp);
  if not found then raise exception 'sensitive action unavailable' using errcode='42501'; end if;
exception when unique_violation then raise exception 'sensitive action unavailable' using errcode='42501';
end;
$$;

insert into public.admin_permissions(code,description) values ('safety.storage.recover','Recover verified orphan objects');
create table member_private.safety_orphan_recoveries (
  object_id uuid primary key,
  bucket text not null check(bucket in ('report-photo-evidence','safety-case-attachments')),
  object_name text not null,
  state text not null check(state in ('processing','failed','removed')),
  intent_id uuid not null unique references member_private.admin_action_intents(id),
  operator_id uuid not null references public.admins(id),
  lease_until timestamptz not null,
  unique(bucket,object_name)
);
alter table member_private.safety_orphan_recoveries enable row level security;
revoke all on member_private.safety_orphan_recoveries from public,anon,authenticated;

create function member_private.safety_object_lock(p_bucket text,p_name text) returns void
language sql set search_path='' as $$
  select pg_advisory_xact_lock(hashtextextended(p_bucket||'/'||p_name,424706));
$$;
create function member_private.prevent_recovered_object_reference() returns trigger
language plpgsql security definer set search_path='' as $$
declare bucket_name text; target_name text;
begin
  if tg_table_name='report_photo_objects' then
    bucket_name:='report-photo-evidence'; target_name:=new.storage_path;
  else
    bucket_name:='safety-case-attachments'; target_name:=new.id::text;
  end if;
  perform member_private.safety_object_lock(bucket_name,target_name);
  if exists(select 1 from member_private.safety_orphan_recoveries r where r.bucket=bucket_name
    and r.object_name=target_name) then
    raise exception 'object retired' using errcode='42501';
  end if;
  return new;
end;
$$;
create trigger reject_recovery_photo_reference before insert or update of storage_path
 on member_private.report_photo_objects for each row execute function member_private.prevent_recovered_object_reference();
create trigger reject_recovery_attachment_reference before insert or update of id
 on member_private.safety_case_attachments for each row execute function member_private.prevent_recovered_object_reference();

create function member_private.safety_orphan_unreferenced(p_bucket text,p_name text) returns boolean
language sql stable set search_path='' as $$
  select case p_bucket when 'report-photo-evidence' then p_name ~ '^[0-9a-f-]{36}[.]webp$'
    and not exists(select 1 from member_private.report_photo_objects where storage_path=p_name)
  when 'safety-case-attachments' then p_name ~ '^[0-9a-f-]{36}$'
    and not exists(select 1 from member_private.safety_case_attachments where id::text=p_name)
  else false end;
$$;

create function public.list_safety_orphans() returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform member_private.report_operator('safety.storage.recover');
  perform member_private.require_recent_totp(auth.uid());
  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at,x.id),'[]') into result
  from (select o.id,o.bucket_id,o.created_at from storage.objects o
    where o.bucket_id in ('report-photo-evidence','safety-case-attachments')
      and o.created_at<=clock_timestamp()-interval '24 hours'
      and member_private.safety_orphan_unreferenced(o.bucket_id,o.name)
      and not exists(select 1 from member_private.safety_orphan_recoveries r where r.object_id=o.id)
    union all
    select r.object_id,r.bucket,r.lease_until from member_private.safety_orphan_recoveries r
      where (r.state='failed' or (r.state='processing' and r.lease_until<=clock_timestamp()))
      and member_private.safety_orphan_unreferenced(r.bucket,r.object_name)
    order by created_at,id limit 100) x;
  return result;
end;
$$;

create function public.begin_safety_orphan_recovery(p_object uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare operator_id uuid:=member_private.report_operator('safety.storage.recover');
begin
  if not exists(select 1 from storage.objects o where o.id=p_object and o.created_at<=clock_timestamp()-interval '24 hours'
      and member_private.safety_orphan_unreferenced(o.bucket_id,o.name))
    and not exists(select 1 from member_private.safety_orphan_recoveries where object_id=p_object and state<>'removed') then
    raise exception 'object recovery unavailable' using errcode='42501';
  end if;
  return member_private.start_sensitive_intent(operator_id,'storage.orphan.recover',p_object);
end;
$$;

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
    or (action in ('safety_penalty_issue','safety_penalty_revoke','safety_appeal_review','safety_signal_assign',
      'safety_signal_review','safety_attachment_read','safety_orphan_claim','safety_orphan_result')
      and admin_id is not null and request_key is not null and verification_request_id is null and verification_document_id is null));

create function public.claim_safety_orphan(p_object uuid,p_intent uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare operator_uuid uuid:=member_private.report_operator('safety.storage.recover'); prior member_private.safety_orphan_recoveries%rowtype;
  obj storage.objects%rowtype; bucket_name text; file_name text;
begin
  perform member_private.take_sensitive_intent(operator_uuid,'storage.orphan.recover',p_object,p_intent);
  select * into prior from member_private.safety_orphan_recoveries where object_id=p_object;
  select * into obj from storage.objects where id=p_object;
  bucket_name:=coalesce(prior.bucket,obj.bucket_id); file_name:=coalesce(prior.object_name,obj.name);
  if file_name is null then raise exception 'object recovery unavailable' using errcode='42501'; end if;
  perform member_private.safety_object_lock(bucket_name,file_name);
  select * into prior from member_private.safety_orphan_recoveries where object_id=p_object for update;
  if not member_private.safety_orphan_unreferenced(bucket_name,file_name)
    or (prior.state='processing' and prior.lease_until>clock_timestamp()) or prior.state='removed'
    or exists(select 1 from storage.objects where bucket_id=bucket_name and name=file_name and id<>p_object)
    or (prior.object_id is null and not exists(select 1 from storage.objects where id=p_object and bucket_id=bucket_name
      and name=file_name and created_at<=clock_timestamp()-interval '24 hours')) then
    raise exception 'object recovery unavailable' using errcode='42501';
  end if;
  insert into member_private.safety_orphan_recoveries(object_id,bucket,object_name,state,intent_id,operator_id,lease_until)
    values(p_object,bucket_name,file_name,'processing',p_intent,operator_uuid,clock_timestamp()+interval '2 minutes')
    on conflict(object_id) do update set state='processing',intent_id=p_intent,operator_id=operator_uuid,
      lease_until=clock_timestamp()+interval '2 minutes';
  insert into public.audit_logs(admin_id,action,reason,request_key) values(operator_uuid,'safety_orphan_claim','orphan_confirmed',p_intent);
  return jsonb_build_object('bucket',bucket_name,'name',file_name,
    'exists',exists(select 1 from storage.objects where id=p_object));
end;
$$;

create function public.finish_safety_orphan(p_intent uuid) returns boolean
language plpgsql security definer set search_path='' as $$
declare item member_private.safety_orphan_recoveries%rowtype; removed boolean;
begin
  select * into item from member_private.safety_orphan_recoveries where intent_id=p_intent for update;
  if not found or item.state<>'processing' then return false; end if;
  removed:=not exists(select 1 from storage.objects where bucket_id=item.bucket and name=item.object_name);
  update member_private.safety_orphan_recoveries set state=case when removed then 'removed' else 'failed' end
    where intent_id=p_intent;
  insert into public.audit_logs(admin_id,action,reason,request_key,outcome)
    values(item.operator_id,'safety_orphan_result','storage_checked',p_intent,case when removed then 'success' else 'failed' end);
  return removed;
end;
$$;

revoke all on function member_private.start_sensitive_intent(uuid,text,uuid),member_private.take_sensitive_intent(uuid,text,uuid,uuid),
 member_private.safety_object_lock(text,text),member_private.prevent_recovered_object_reference(),
 member_private.safety_orphan_unreferenced(text,text),public.list_safety_orphans(),
 public.begin_safety_orphan_recovery(uuid),public.claim_safety_orphan(uuid,uuid),public.finish_safety_orphan(uuid)
 from public,anon,authenticated;
grant execute on function public.list_safety_orphans(),public.begin_safety_orphan_recovery(uuid),public.claim_safety_orphan(uuid,uuid) to authenticated;
grant execute on function public.finish_safety_orphan(uuid) to service_role;
commit;

