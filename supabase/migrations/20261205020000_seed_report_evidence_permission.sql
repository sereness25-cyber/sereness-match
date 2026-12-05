begin;
insert into public.admin_permissions(code,description)
  values('reports.evidence.read','Read evidence for an assigned report')
on conflict(code) do nothing;
commit;
