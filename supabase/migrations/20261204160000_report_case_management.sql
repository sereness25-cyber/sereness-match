begin;
insert into public.admin_permissions(code,description) values
  ('reports.list','List report metadata'),('reports.assign','Change report assignee'),
  ('reports.status','Update assigned report status');

alter table public.audit_logs drop constraint audit_context_check,
  add constraint audit_context_check check (
    (action in ('report_evidence_read','report_assignment','report_status') and report_id is not null
      and admin_id is not null and verification_request_id is null and verification_document_id is null)
    or (action in ('verification_assign','verification_decide','verification_resubmit',
      'verification_sign','verification_delete','verification_read') and report_id is null and request_key is not null));

alter table public.reports add column updated_at timestamptz;
create index reports_case_queue_idx on public.reports(created_at desc,id desc);

create function member_private.report_operator(permission_code text) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); operator_id uuid;
begin
  perform member_private.lock_activity_session(actor);
  operator_id:=member_private.verification_admin(actor,permission_code);
  if operator_id is null then raise exception 'report operation unavailable' using errcode='42501'; end if;
  return operator_id;
end;
$$;
revoke all on function member_private.report_operator(text) from public,anon,authenticated;

create function public.list_report_cases(p_status text default null,p_type text default null,
  p_assignee uuid default null,p_before timestamptz default null,p_before_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform member_private.report_operator('reports.list');
  if (p_before is null)<>(p_before_id is null) then raise exception 'invalid cursor' using errcode='22023'; end if;
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.created_at desc,queue.id desc),'[]') into result
  from (select id,target_type,reason_code,status,assigned_admin_id,created_at,updated_at from public.reports
    where (p_status is null or status=p_status) and (p_type is null or target_type=p_type)
      and (p_assignee is null or assigned_admin_id=p_assignee)
      and (p_before is null or (created_at,id)<(p_before,p_before_id))
    order by created_at desc,id desc limit 50) queue;
  return result;
end;
$$;

create function public.manage_report_case(p_id uuid,p_action text,p_expected timestamptz,
  p_reason text,p_assignee uuid default null,p_status text default null)
returns timestamptz language plpgsql security definer set search_path='' as $$
declare reviewer uuid; item public.reports%rowtype; moment timestamptz; event_name text; summary text;
begin
  if p_action is null or p_action not in ('assign','status') or length(coalesce(btrim(p_reason),'')) not between 1 and 350
    or p_reason ~ '[[:cntrl:]]' then raise exception 'invalid report operation' using errcode='22023'; end if;
  reviewer:=member_private.report_operator(case p_action when 'assign' then 'reports.assign' else 'reports.status' end);
  if p_action='assign' and p_assignee is not null then
    perform 1 from public.admins where id=p_assignee and is_active for share;
    if not found then raise exception 'assignee unavailable' using errcode='22023'; end if;
  end if;
  select * into item from public.reports where id=p_id for update;
  if not found or (p_action='status' and item.assigned_admin_id is distinct from reviewer) then
    raise exception 'report operation unavailable' using errcode='42501';
  end if;
  if coalesce(item.updated_at,item.created_at) is distinct from p_expected then
    raise exception 'report has changed' using errcode='40001';
  end if;
  moment:=greatest(clock_timestamp(),p_expected+interval '1 microsecond');
  if p_action='assign' then
    update public.reports set assigned_admin_id=p_assignee,updated_at=moment where id=p_id;
    event_name:='report_assignment';
    summary:=coalesce(item.assigned_admin_id::text,'none')||' -> '||coalesce(p_assignee::text,'none');
  else
    if p_status is null or not (
      (item.status='pending' and p_status in ('reviewing','dismissed'))
      or (item.status='reviewing' and p_status in ('awaiting_details','resolved','dismissed'))
      or (item.status='awaiting_details' and p_status in ('reviewing','dismissed'))) then
      raise exception 'invalid report status' using errcode='22023';
    end if;
    update public.reports set status=p_status,updated_at=moment where id=p_id;
    event_name:='report_status';
    summary:=item.status||' -> '||p_status;
  end if;
  insert into public.audit_logs(admin_id,report_id,action,reason) values(reviewer,p_id,event_name,summary||' | '||btrim(p_reason));
  return moment;
end;
$$;
revoke all on function public.list_report_cases(text,text,uuid,timestamptz,uuid),
  public.manage_report_case(uuid,text,timestamptz,text,uuid,text) from public,anon,authenticated;
grant execute on function public.list_report_cases(text,text,uuid,timestamptz,uuid),
  public.manage_report_case(uuid,text,timestamptz,text,uuid,text) to authenticated;
commit;

