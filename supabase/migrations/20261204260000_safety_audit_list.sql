begin;
insert into public.admin_permissions(code,description) values ('safety.audit.list','Read safety audit events');

create function public.list_safety_audit(p_action text default null,p_admin uuid default null,
  p_from timestamptz default null,p_until timestamptz default null,p_before timestamptz default null,p_before_id uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare output jsonb;
begin
  perform member_private.report_operator('safety.audit.list');
  perform member_private.require_recent_totp(auth.uid());
  if (p_before is null)<>(p_before_id is null) or p_from>p_until then
    raise exception 'invalid audit filter' using errcode='22023';
  end if;
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.created_at desc,queue.id desc),'[]') into output
  from (select id,admin_id,action,report_id,request_key,outcome,reason,created_at
    from public.audit_logs where (action like 'safety_%' or action like 'report_%')
      and (p_action is null or action=p_action) and (p_admin is null or admin_id=p_admin)
      and (p_from is null or created_at>=p_from) and (p_until is null or created_at<p_until)
      and (p_before is null or (created_at,id)<(p_before,p_before_id))
    order by created_at desc,id desc limit 50) queue;
  return output;
end;
$$;
revoke all on function public.list_safety_audit(text,uuid,timestamptz,timestamptz,timestamptz,uuid)
  from public,anon,authenticated;
grant execute on function public.list_safety_audit(text,uuid,timestamptz,timestamptz,timestamptz,uuid) to authenticated;
commit;

