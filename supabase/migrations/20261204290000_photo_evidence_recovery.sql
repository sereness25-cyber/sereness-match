begin;
alter table member_private.report_photo_objects
  drop constraint report_photo_objects_state_check,
  add constraint report_photo_objects_state_check
    check(state in ('pending','processing','ready','failed','deletion_pending','deleted')),
  add column lease_id uuid,
  add column lease_until timestamptz,
  add column attempt_count integer not null default 0 check(attempt_count>=0),
  add column last_attempt_at timestamptz,
  add column last_error text check(last_error in ('storage','source_missing','integrity')),
  add constraint report_photo_lease_check check (
    (state='processing' and lease_id is not null and lease_until is not null)
    or (state<>'processing' and lease_id is null and lease_until is null));

create table member_private.report_photo_recovery_events (
  id uuid primary key default gen_random_uuid(),
  evidence_id uuid not null references member_private.report_photo_objects(evidence_id) on delete restrict,
  event text not null check(event in ('claimed','retry','ready','failed')),
  attempt integer not null,
  reason text check(reason in ('storage','source_missing','integrity')),
  created_at timestamptz not null default clock_timestamp()
);
alter table member_private.report_photo_recovery_events enable row level security;
revoke all on member_private.report_photo_recovery_events from public,anon,authenticated;

create function public.claim_photo_evidence(p_evidence uuid,p_actor uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item member_private.report_photo_objects%rowtype; claim uuid:=gen_random_uuid();
begin
  select o.* into item from member_private.report_photo_objects o join public.report_evidence e on e.id=o.evidence_id
    join public.reports r on r.id=e.report_id where o.evidence_id=p_evidence and r.reporter_id=p_actor for update of o;
  if not found or item.state in ('deletion_pending','deleted') then
    raise exception 'photo evidence unavailable' using errcode='42501';
  end if;
  if item.state='ready' then return jsonb_build_object('state','ready'); end if;
  if item.state='processing' and item.lease_until>clock_timestamp() then
    return jsonb_build_object('state','busy');
  end if;
  update member_private.report_photo_objects set state='processing',lease_id=claim,
    lease_until=clock_timestamp()+interval '2 minutes',last_attempt_at=clock_timestamp(),attempt_count=attempt_count+1
    where evidence_id=p_evidence returning * into item;
  insert into member_private.report_photo_recovery_events(evidence_id,event,attempt)
    values(p_evidence,case when item.attempt_count=1 then 'claimed' else 'retry' end,item.attempt_count);
  return jsonb_build_object('state',item.state,'lease',claim,'source',item.source_path,'destination',item.storage_path);
end;
$$;

create function public.finish_photo_evidence(p_evidence uuid,p_lease uuid,p_sha text default null,
  p_bytes integer default null,p_error text default null) returns boolean
language plpgsql security definer set search_path='' as $$
declare item member_private.report_photo_objects%rowtype;
begin
  if (p_error is null and (p_sha is null or p_bytes is null))
    or (p_error is not null and (p_sha is not null or p_bytes is not null)) then
    raise exception 'invalid photo evidence result' using errcode='22023';
  end if;
  select * into item from member_private.report_photo_objects where evidence_id=p_evidence and lease_id=p_lease
    and lease_until>clock_timestamp() and state='processing' for update;
  if not found then return false; end if;
  if p_error is null and not exists(select 1 from storage.objects where bucket_id='report-photo-evidence'
      and name=item.storage_path) then raise exception 'evidence object unavailable' using errcode='42501'; end if;
  update member_private.report_photo_objects set state=case when p_error is null then 'ready' else 'failed' end,
    sha256=p_sha,byte_count=p_bytes,preserved_at=case when p_error is null then clock_timestamp() end,
    last_error=p_error,lease_id=null,lease_until=null where evidence_id=p_evidence;
  insert into member_private.report_photo_recovery_events(evidence_id,event,attempt,reason)
    values(p_evidence,case when p_error is null then 'ready' else 'failed' end,item.attempt_count,p_error);
  return true;
end;
$$;

insert into public.admin_permissions(code,description) values ('reports.evidence.reconcile','View photo evidence recovery dry run');
create function public.inspect_photo_evidence_recovery() returns jsonb
language plpgsql security definer set search_path='' as $$
declare findings jsonb;
begin
  perform member_private.report_operator('reports.evidence.reconcile');
  perform member_private.require_recent_totp(auth.uid());
  with objects as (
    select name from storage.objects where bucket_id='report-photo-evidence'
  ), issues as (
    select o.evidence_id,case when o.evidence_id is null then 'orphan_object'
      when o.state='ready' and s.name is null then 'missing_ready_object'
      when o.state='processing' and o.lease_until<=clock_timestamp() then 'expired_lease'
      when o.state='deletion_pending' and s.name is not null then 'pending_deletion'
      when o.state='failed' then 'retry_available' end as kind,
      coalesce(o.storage_path,s.name) as object_reference,o.attempt_count,o.last_error
    from member_private.report_photo_objects o full join objects s on s.name=o.storage_path
  )
  select coalesce(jsonb_agg(to_jsonb(issue)),'[]') into findings
    from (select * from issues where kind is not null order by kind,object_reference limit 100) issue;
  return findings;
end;
$$;

revoke all on function public.photo_evidence_storage(uuid,uuid,text,integer,boolean),public.claim_photo_evidence(uuid,uuid),
  public.finish_photo_evidence(uuid,uuid,text,integer,text),public.inspect_photo_evidence_recovery()
  from public,anon,authenticated,service_role;
grant execute on function public.claim_photo_evidence(uuid,uuid),public.finish_photo_evidence(uuid,uuid,text,integer,text)
  to service_role;
grant execute on function public.inspect_photo_evidence_recovery() to authenticated;
commit;

