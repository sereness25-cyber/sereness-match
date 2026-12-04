begin;

create policy report_photo_evidence_private on storage.objects as restrictive for all to anon,authenticated
using (bucket_id<>'report-photo-evidence') with check (bucket_id<>'report-photo-evidence');

create function public.current_member_session_live() returns boolean
language sql stable security definer set search_path='' as $$
  select auth.uid() is not null and auth.jwt()->>'session_id' is not null
    and member_private.chat_session_valid();
$$;
revoke all on function public.current_member_session_live() from public,anon,authenticated;
grant execute on function public.current_member_session_live() to authenticated;

commit;

