begin;

create table public.verification_review_events (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.verification_requests(id),
  admin_id uuid not null references public.admins(id),
  before_status text not null,
  after_status text not null,
  member_reason text,
  internal_code text,
  created_at timestamptz not null default now()
);
create index verification_review_events_request_idx on public.verification_review_events(request_id,created_at desc);
alter table public.verification_review_events enable row level security;
revoke all on public.verification_review_events from public,anon,authenticated;
revoke select on public.verification_requests from authenticated;
grant select(id,user_id,verification_type,status,document_type,submitted_at,reviewed_at,rejection_reason,created_at)
  on public.verification_requests to authenticated;

create function public.verification_workspace(actor uuid, operation text, target uuid default null,
  document uuid default null, args jsonb default '{}', request_key uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare reviewer uuid; req public.verification_requests%rowtype; permission text; response jsonb;
  next_status text; reason text:=args->>'member_reason'; note text:=args->>'internal_code'; previous_admin uuid;
begin
  if not member_private.active_member(actor) then return null; end if;
  if operation='status' then
    return (select jsonb_build_object('age_verified',a.age_verified_at is not null,'identity_verified',a.identity_verified_at is not null,
      'requests',(select coalesce(jsonb_agg(to_jsonb(r)),'[]') from (
        select distinct on (verification_type) id,verification_type,status,submitted_at,reviewed_at,rejection_reason
        from public.verification_requests where user_id=actor and submitted_at is not null
        order by verification_type,submitted_at desc,id) r))
      from public.accounts a where a.id=actor);
  end if;
  permission:=case operation when 'queue' then 'verification.list' when 'reviewers' then 'verification.assign'
    when 'detail' then 'verification.document.read' when 'read_result' then 'verification.document.read'
    when 'unassign' then 'verification.assign' when 'decision' then
      case when args->>'status'='resubmit_required' then 'verification.resubmit' else 'verification.decide' end end;
  if permission is null then return null; end if;
  if operation in ('unassign','decision') then
    perform id from public.accounts where id in (actor,(select user_id from public.verification_requests where id=target))
      order by id for update;
  end if;
  reviewer:=member_private.verification_admin(actor,permission);
  if reviewer is null then return null; end if;
  if operation='queue' then
    return jsonb_build_object('reviewer',reviewer,'can_assign',member_private.verification_admin(actor,'verification.assign') is not null,
      'counts',(select jsonb_build_object(
        'age',count(*) filter(where verification_type='age' and status='pending'),
        'identity',count(*) filter(where verification_type='identity' and status='pending'),
        'review',count(*) filter(where status='under_review'),
        'resubmit',count(*) filter(where status='resubmit_required'),
        'unassigned',count(*) filter(where status='pending' and assigned_admin_id is null))
        from public.verification_requests where submitted_at is not null)
      || (select jsonb_build_object(
        'approved_today',count(*) filter(where after_status='approved'),
        'rejected_today',count(*) filter(where after_status='rejected'))
        from public.verification_review_events where timezone('Asia/Tokyo',created_at)::date=timezone('Asia/Tokyo',now())::date),
      'requests',(select coalesce(jsonb_agg(to_jsonb(r)),'[]') from (
        select v.id,v.user_id,v.verification_type,v.document_type,v.status,v.assigned_admin_id,v.submitted_at,
          greatest(v.submitted_at,v.reviewed_at,v.assignment_updated_at) as updated_at,p.nickname
        from public.verification_requests v left join public.profiles p on p.user_id=v.user_id
        where v.submitted_at is not null
          and (nullif(args->>'type','') is null or v.verification_type=args->>'type')
          and (nullif(args->>'status','') is null or v.status=args->>'status')
          and (nullif(args->>'assignee','') is null or v.assigned_admin_id::text=args->>'assignee'
            or (args->>'assignee'='mine' and v.assigned_admin_id=reviewer)
            or (args->>'assignee'='unassigned' and v.assigned_admin_id is null))
          and (nullif(args->>'member','') is null or v.user_id::text=args->>'member')
          and (nullif(args->>'from','') is null or timezone('Asia/Tokyo',v.submitted_at)::date>=nullif(args->>'from','')::date)
          and (nullif(args->>'to','') is null or timezone('Asia/Tokyo',v.submitted_at)::date<=nullif(args->>'to','')::date)
        order by v.submitted_at desc,v.id limit 100) r));
  elsif operation='reviewers' then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'name',a.display_name) order by a.display_name,a.id),'[]')
      from public.admins a where a.is_active and member_private.active_member(a.auth_user_id)
        and exists(select 1 from public.admin_role_permissions rp join public.admin_permissions p on p.id=rp.permission_id
          where rp.role_id=a.role_id and p.code='verification.document.read'));
  end if;

  select * into req from public.verification_requests where id=target for update;
  if req.id is null or req.submitted_at is null then return null; end if;
  if operation='unassign' and req.status='under_review' then
    previous_admin:=req.assigned_admin_id;
    update public.verification_requests set assigned_admin_id=null,status='pending' where id=target;
    insert into public.audit_logs(admin_id,verification_request_id,action,reason,outcome,request_key)
      values(reviewer,target,'verification_assign','queue_assignment','success',request_key);
    insert into public.verification_review_events(request_id,admin_id,before_status,after_status,internal_code)
      values(target,reviewer,req.status,'pending','unassigned:'||previous_admin::text);
    return '{}'::jsonb;
  end if;
  if req.assigned_admin_id is distinct from reviewer or req.user_id=actor then return null; end if;
  if operation='detail' then
    return jsonb_build_object('id',req.id,'user_id',req.user_id,'type',req.verification_type,
      'status',req.status,'submitted_at',req.submitted_at,'document_type',req.document_type,
      'birth_date',(select birth_date from public.account_private where user_id=req.user_id),
      'documents',(select coalesce(jsonb_agg(id),'[]') from public.verification_documents where request_id=target and status='ready'),
      'deletable',case when member_private.verification_admin(actor,'verification.document.delete') is not null then
        (select coalesce(jsonb_agg(id),'[]') from public.verification_documents
          where request_id=target and (status='delete_pending' or
            (status='ready' and req.status in ('approved','rejected','resubmit_required'))))
        else '[]'::jsonb end,
      'history',(select coalesce(jsonb_agg(to_jsonb(e) order by created_at desc),'[]')
        from public.verification_review_events e where request_id=target));
  elsif operation='read_result' then
    if not exists(select 1 from public.verification_documents where id=document and request_id=target and status='ready') then return null; end if;
    insert into public.audit_logs(admin_id,verification_request_id,verification_document_id,action,reason,outcome,request_key)
      values(reviewer,target,document,'verification_read','case_review',
        case when args->>'outcome'='success' then 'success' else 'failed' end,request_key);
    return '{}'::jsonb;
  elsif operation='decision' then
    next_status:=args->>'status';
    if next_status not in ('approved','rejected','resubmit_required') or next_status is null
      or (next_status='approved' and (args->'checks') is distinct from 'true'::jsonb)
      or (next_status<>'approved' and coalesce(reason,'') not in ('unreadable','missing','unsupported','expired','mismatch','age','identity','side','other'))
      or (note is not null and note not in ('document_checked','manual_followup')) then return null; end if;
    if next_status='approved' and req.verification_type='age' and not exists(
      select 1 from public.account_private where user_id=req.user_id and birth_date<=
        (timezone('Asia/Tokyo',now())::date-interval '18 years')::date) then return null; end if;
    response:=public.verification_action(actor,case when next_status='resubmit_required' then 'resubmit' else 'decide' end,
      target,null,jsonb_build_object('status',next_status,'reason',
        case when next_status='resubmit_required' then 'resubmission' else 'decision' end),request_key);
    if response is null then return null; end if;
    update public.verification_requests set rejection_reason=case when next_status='approved' then null else reason end where id=target;
    insert into public.verification_review_events(request_id,admin_id,before_status,after_status,member_reason,internal_code)
      values(target,reviewer,req.status,next_status,case when next_status='approved' then null else reason end,note);
    return response;
  end if;
  return null;
end;
$$;

alter table public.verification_requests add column assignment_updated_at timestamptz;
create function member_private.touch_verification_assignment() returns trigger
language plpgsql set search_path='' as $$
begin
  if old.status='resubmit_required' and new.status='pending' and old.submitted_at is distinct from new.submitted_at then
    new.assigned_admin_id:=null;
  end if;
  if old.assigned_admin_id is distinct from new.assigned_admin_id then new.assignment_updated_at:=now(); end if;
  return new;
end;
$$;
create trigger verification_assignment_timestamp before update on public.verification_requests
  for each row execute function member_private.touch_verification_assignment();

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action='report_evidence_read' and report_id is not null and admin_id is not null
      and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null)
  );
revoke all on function public.verification_workspace(uuid,text,uuid,uuid,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.verification_workspace(uuid,text,uuid,uuid,jsonb,uuid) to service_role;

create function public.member_verification_badges(target uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('age_verified',a.age_verified_at is not null,
    'identity_verified',a.identity_verified_at is not null)
  from public.accounts a where a.id=target and public.read_member_profile(target) is not null;
$$;
revoke all on function public.member_verification_badges(uuid) from public,anon,authenticated;
grant execute on function public.member_verification_badges(uuid) to authenticated;
commit;
