begin;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('report-photo-evidence','report-photo-evidence',false,5242880,array['image/webp']);

alter table public.reports drop constraint reports_target_type_check,
  add constraint reports_target_type_check check(target_type in ('member','message','date_invitation','profile','profile_photo'));
alter table public.report_evidence drop constraint report_evidence_evidence_type_check,
  add constraint report_evidence_evidence_type_check check(
    (evidence_type='message' and message_id is not null and date_invitation_id is null)
    or (evidence_type='date_invitation' and message_id is null and date_invitation_id is not null)
    or (evidence_type in ('profile','profile_photo') and message_id is null and date_invitation_id is null));

create table member_private.report_photo_objects (
  evidence_id uuid primary key references public.report_evidence(id) on delete restrict,
  photo_id uuid not null,
  version_at timestamptz not null,
  source_path text not null,
  storage_path text not null unique,
  state text not null default 'pending' check(state in ('pending','ready','failed','deletion_pending','deleted')),
  preserved_at timestamptz,
  sha256 text check(sha256 ~ '^[0-9a-f]{64}$'),
  byte_count integer check(byte_count between 1 and 5242880),
  mime_type text not null default 'image/webp' check(mime_type='image/webp'),
  check(state<>'ready' or (sha256 is not null and byte_count is not null and preserved_at is not null))
);
alter table member_private.report_photo_objects enable row level security;
revoke all on member_private.report_photo_objects from public,anon,authenticated;

create function public.begin_photo_report(p_photo uuid,p_operation uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); prior public.reports%rowtype; item public.profile_photos%rowtype;
  target uuid; report_id uuid; evidence_id uuid; current_state text;
begin
  if p_operation is null then raise exception 'invalid report' using errcode='22023'; end if;
  select * into prior from public.reports where reporter_id=actor and operation_id=p_operation;
  if found then
    if prior.target_type<>'profile_photo' or prior.target_id<>p_photo then
      raise exception 'invalid report operation' using errcode='22023';
    end if;
    select o.evidence_id,o.state into strict evidence_id,current_state from member_private.report_photo_objects o
      join public.report_evidence e on e.id=o.evidence_id where e.report_id=prior.id;
    return jsonb_build_object('evidence',evidence_id,'state',current_state);
  end if;
  select user_id into target from public.profile_photos where id=p_photo;
  if target is null or target=actor then raise exception 'photo unavailable' using errcode='42501'; end if;
  perform member_private.lock_exchange(actor,target);
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  perform 1 from public.profiles where user_id=target for share;
  if not member_private.exchange_profile_visible(actor,target) then
    raise exception 'photo unavailable' using errcode='42501';
  end if;
  select * into item from public.profile_photos where id=p_photo and user_id=target and state='ready'
    and moderation_status='approved' for share;
  if not found then raise exception 'photo unavailable' using errcode='42501'; end if;
  insert into public.reports(reporter_id,reported_user_id,target_type,target_id,reason,reason_code,operation_id)
    values(actor,target,'profile_photo',p_photo,'inappropriate_image','inappropriate_image',p_operation)
    on conflict(reporter_id,operation_id) do nothing returning id into report_id;
  if report_id is null then
    select * into strict prior from public.reports where reporter_id=actor and operation_id=p_operation;
    if prior.target_type<>'profile_photo' or prior.target_id<>p_photo then
      raise exception 'invalid report operation' using errcode='22023';
    end if;
    select o.evidence_id,o.state into strict evidence_id,current_state from member_private.report_photo_objects o
      join public.report_evidence e on e.id=o.evidence_id where e.report_id=prior.id;
    return jsonb_build_object('evidence',evidence_id,'state',current_state);
  end if;
  insert into public.report_evidence(report_id,evidence_type,snapshot) values(report_id,'profile_photo',
    jsonb_build_object('photo_id',p_photo,'version_at',item.created_at)) returning id into evidence_id;
  insert into member_private.report_photo_objects(evidence_id,photo_id,version_at,source_path,storage_path)
    values(evidence_id,p_photo,item.created_at,item.storage_path,evidence_id::text||'.webp');
  return jsonb_build_object('evidence',evidence_id,'state','pending');
end;
$$;

create function public.photo_evidence_storage(p_evidence uuid,p_actor uuid,p_sha text default null,
  p_bytes integer default null,p_failed boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare item member_private.report_photo_objects%rowtype;
begin
  select o.* into item from member_private.report_photo_objects o join public.report_evidence e on e.id=o.evidence_id
    join public.reports r on r.id=e.report_id where o.evidence_id=p_evidence and r.reporter_id=p_actor for update of o;
  if not found or item.state in ('deletion_pending','deleted') then
    raise exception 'photo evidence unavailable' using errcode='42501';
  end if;
  if p_sha is not null and item.state<>'ready' then
    update member_private.report_photo_objects set state='ready',sha256=p_sha,byte_count=p_bytes,
      preserved_at=clock_timestamp() where evidence_id=p_evidence returning * into item;
  elsif p_failed and item.state<>'ready' then
    update member_private.report_photo_objects set state='failed' where evidence_id=p_evidence returning * into item;
  end if;
  return jsonb_build_object('source',item.source_path,'destination',item.storage_path,'state',item.state);
end;
$$;

revoke all on function public.begin_photo_report(uuid,uuid),public.photo_evidence_storage(uuid,uuid,text,integer,boolean)
  from public,anon,authenticated;
grant execute on function public.begin_photo_report(uuid,uuid) to authenticated;
grant execute on function public.photo_evidence_storage(uuid,uuid,text,integer,boolean) to service_role;

create function public.authorize_photo_evidence(p_report uuid,p_reason text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  select jsonb_build_object('path',o.storage_path,'sha256',o.sha256,'bytes',o.byte_count) into result
    from public.read_report_evidence(p_report,p_reason) e
    join member_private.report_photo_objects o on o.evidence_id=e.evidence_id
    where o.state='ready';
  return result;
end;
$$;
revoke all on function public.authorize_photo_evidence(uuid,text) from public,anon,authenticated;
grant execute on function public.authorize_photo_evidence(uuid,text) to authenticated;

commit;

