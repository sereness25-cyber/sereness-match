begin;
create function public.account_security_summary() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=auth.uid();
begin
  if actor is null or not member_private.active_member(actor)
    or not exists(select 1 from public.accounts where id=actor and registration_completed) then
    raise exception 'account unavailable' using errcode='42501';
  end if;
  return (select jsonb_build_object(
    'has_password',nullif(u.encrypted_password,'') is not null,
    'email_change_pending',nullif(u.email_change,'') is not null
  ) from auth.users u where u.id=actor);
end;
$$;
revoke all on function public.account_security_summary() from public,anon,authenticated;
grant execute on function public.account_security_summary() to authenticated;
commit;
