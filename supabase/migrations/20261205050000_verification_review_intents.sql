begin;
alter table member_private.admin_action_intents
  drop constraint admin_action_intents_operation_check,
  add constraint admin_action_intents_operation_check check(operation in (
    'verification.view','verification.delete','penalty.correct','attachment.read','storage.orphan.recover',
    'verification.assign','verification.unassign','verification.decision')),
  add column payload_digest bytea;

create function member_private.verification_mutation_operator(p_action text,p_request uuid,p_payload jsonb)
returns uuid language plpgsql set search_path='' as $$
declare actor uuid:=auth.uid(); request_owner uuid; operator_id uuid; permission_code text;
begin
  permission_code:=case p_action
    when 'assign' then 'verification.assign'
    when 'unassign' then 'verification.assign'
    when 'decision' then case when p_payload->>'status'='resubmit_required'
      then 'verification.resubmit' else 'verification.decide' end end;
  if permission_code is null or jsonb_typeof(p_payload) is distinct from 'object'
    or octet_length(p_payload::text)>4096 then
    raise exception 'review authorization unavailable' using errcode='42501';
  end if;
  select user_id into request_owner from public.verification_requests where id=p_request;
  if request_owner is null or actor is null or request_owner=actor then
    raise exception 'review authorization unavailable' using errcode='42501';
  end if;
  -- Keep the same account order as the existing review mutation.
  perform id from public.accounts where id in(actor,request_owner) order by id for update;
  if not member_private.active_member(actor) then
    raise exception 'review authorization unavailable' using errcode='42501';
  end if;
  perform member_private.lock_activity_session(actor);
  operator_id:=member_private.verification_admin(actor,permission_code);
  if operator_id is null then
    raise exception 'review authorization unavailable' using errcode='42501';
  end if;
  return operator_id;
end;
$$;

create function public.begin_verification_mutation(p_action text,p_request uuid,p_payload jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
declare operator_id uuid; intent uuid;
begin
  operator_id:=member_private.verification_mutation_operator(p_action,p_request,p_payload);
  intent:=member_private.start_sensitive_intent(operator_id,'verification.'||p_action,p_request);
  update member_private.admin_action_intents set payload_digest=sha256(convert_to(p_payload::text,'UTF8'))
    where id=intent;
  return intent;
end;
$$;

create function public.execute_verification_mutation(p_action text,p_request uuid,p_payload jsonb,p_intent uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare operator_id uuid; result jsonb;
begin
  operator_id:=member_private.verification_mutation_operator(p_action,p_request,p_payload);
  if not exists(select 1 from member_private.admin_action_intents where id=p_intent
    and payload_digest=sha256(convert_to(p_payload::text,'UTF8'))) then
    raise exception 'review authorization unavailable' using errcode='42501';
  end if;
  perform member_private.take_sensitive_intent(operator_id,'verification.'||p_action,p_request,p_intent);
  if p_action='assign' then
    result:=public.verification_action(auth.uid(),'assign',p_request,null,p_payload,p_intent);
  else
    result:=public.verification_workspace(auth.uid(),p_action,p_request,null,p_payload,p_intent);
  end if;
  if result is null then
    raise exception 'review authorization unavailable' using errcode='42501';
  end if;
  return result;
end;
$$;

revoke all on function member_private.verification_mutation_operator(text,uuid,jsonb),
  public.begin_verification_mutation(text,uuid,jsonb),public.execute_verification_mutation(text,uuid,jsonb,uuid)
  from public,anon,authenticated;
grant execute on function public.begin_verification_mutation(text,uuid,jsonb),
  public.execute_verification_mutation(text,uuid,jsonb,uuid) to authenticated;
commit;
