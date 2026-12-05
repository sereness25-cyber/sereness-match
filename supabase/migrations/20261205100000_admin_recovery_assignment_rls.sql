begin;
create policy admin_assignment_current_session
 on public.admins as restrictive for select to authenticated
 using ((select public.current_member_session_live()) and (select public.admin_mfa_session_ready()));
commit;
