begin;

alter table public.reports add column operation_id uuid,
  add column reason_code text check (reason_code in ('impersonation','solicitation','investment_fraud',
    'romance_fraud','inappropriate_image','inappropriate_message','harassment','married','age_fraud','other')),
  add unique (reporter_id,operation_id),
  drop constraint reports_target_type_check,
  add constraint reports_target_type_check check (target_type in ('member','message','date_invitation','profile'));
alter table public.report_evidence drop constraint report_evidence_evidence_type_check,
  add constraint report_evidence_evidence_type_check check (
    (evidence_type='message' and message_id is not null and date_invitation_id is null)
    or (evidence_type='date_invitation' and date_invitation_id is not null and message_id is null)
    or (evidence_type='profile' and message_id is null and date_invitation_id is null));

create function public.submit_profile_report(p_target uuid,p_operation uuid,p_code text,p_details text)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); prior public.reports%rowtype;
  result uuid; snapshot jsonb; details text:=coalesce(btrim(p_details),'');
begin
  if p_operation is null or p_code is null or p_code not in ('impersonation','solicitation','investment_fraud',
    'romance_fraud','inappropriate_image','inappropriate_message','harassment','married','age_fraud','other')
    or length(details)>500 or details ~ '[[:cntrl:]]' then
    raise exception 'invalid report' using errcode='22023';
  end if;
  perform member_private.lock_exchange(actor,p_target);
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  select * into prior from public.reports where reporter_id=actor and operation_id=p_operation;
  if found then
    if prior.target_id=p_target and prior.reason_code=p_code and prior.reason=coalesce(nullif(details,''),p_code) then
      return prior.id;
    end if;
    raise exception 'invalid report operation' using errcode='22023';
  end if;
  perform 1 from public.profiles where user_id=p_target for share;
  if not member_private.exchange_profile_visible(actor,p_target) then
    raise exception 'report target unavailable' using errcode='42501';
  end if;
  select jsonb_build_object('nickname',nickname,'bio',bio,'revision',profile_revision)
    into strict snapshot from public.profiles where user_id=p_target;
  insert into public.reports(reporter_id,reported_user_id,target_type,target_id,reason,reason_code,operation_id)
    values(actor,p_target,'profile',p_target,coalesce(nullif(details,''),p_code),p_code,p_operation)
    on conflict(reporter_id,operation_id) do nothing returning id into result;
  if result is null then
    raise exception 'invalid report operation' using errcode='22023';
  end if;
  insert into public.report_evidence(report_id,evidence_type,snapshot) values(result,'profile',snapshot);
  return result;
end;
$$;

create function public.get_my_report_history()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); result jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('at',created_at,'category',reason_code,'type',target_type,'status',status)
    order by created_at desc,id desc),'[]') into result
  from (select id,created_at,reason_code,target_type,status from public.reports
    where reporter_id=actor order by created_at desc,id desc limit 50) own_reports;
  return result;
end;
$$;
revoke all on function public.submit_profile_report(uuid,uuid,text,text),public.get_my_report_history()
  from public,anon,authenticated;
grant execute on function public.submit_profile_report(uuid,uuid,text,text),public.get_my_report_history()
  to authenticated;

commit;

