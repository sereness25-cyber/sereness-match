select jsonb_build_object(
 'schemas',(select jsonb_agg(jsonb_build_object('name',nspname,'acl',nspacl::text,
   'anon_usage',has_schema_privilege('anon',oid,'USAGE'),
   'authenticated_usage',has_schema_privilege('authenticated',oid,'USAGE')) order by nspname)
   from pg_namespace where nspname in ('public','member_private','storage')),
 'functions',(select jsonb_agg(to_jsonb(f) order by f.schema,f.name,f.arguments) from (
   select n.nspname as schema,p.proname as name,pg_get_function_identity_arguments(p.oid) as arguments,
     p.prosecdef as definer,p.proconfig as settings,p.proacl::text as acl,
     has_function_privilege('anon',p.oid,'EXECUTE') as anon,
     has_function_privilege('authenticated',p.oid,'EXECUTE') as authenticated,
     has_function_privilege('service_role',p.oid,'EXECUTE') as service_role
   from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname in ('public','member_private') and p.prokind='f' and not exists(
     select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e')
 ) f),
 'relations',(select jsonb_agg(to_jsonb(t) order by t.schema,t.name) from (
   select n.nspname as schema,c.relname as name,c.relkind,c.relrowsecurity,c.relforcerowsecurity,c.relacl::text as acl,
    (select jsonb_agg(jsonb_build_object('name',a.attname,'acl',a.attacl::text)
      order by a.attnum) from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped) as columns,
    (select jsonb_object_agg(op,jsonb_build_object('anon',has_table_privilege('anon',c.oid,op),
      'authenticated',has_table_privilege('authenticated',c.oid,op),
      'anon_columns',case when op in ('SELECT','INSERT','UPDATE')
        then has_any_column_privilege('anon',c.oid,op) else null end,
      'authenticated_columns',case when op in ('SELECT','INSERT','UPDATE')
        then has_any_column_privilege('authenticated',c.oid,op) else null end))
     from unnest(array['SELECT','INSERT','UPDATE','DELETE']) op) as operations
   from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname in ('public','member_private') and c.relkind in ('r','p','v','m')
 ) t),
 'policies',(select jsonb_agg(to_jsonb(p) order by schemaname,tablename,policyname) from pg_policies p
    where schemaname in ('public','member_private','storage')),
 'storage_rls',(select jsonb_object_agg(c.relname,c.relrowsecurity)
   from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='storage' and c.relname in ('buckets','objects')),
 'buckets',(select jsonb_agg(jsonb_build_object('id',id,'public',public,'mime',allowed_mime_types,'limit',file_size_limit)
    order by id) from storage.buckets),
 'recovery_constraints',(select jsonb_agg(pg_get_constraintdef(oid) order by conname) from pg_constraint
   where conrelid in ('member_private.admin_mfa_recoveries'::regclass,'member_private.admin_mfa_recovery_sessions'::regclass)),
 'role_members',(select jsonb_agg(jsonb_build_object('role',r.rolname,'member',m.rolname) order by r.rolname,m.rolname)
    from pg_auth_members a join pg_roles r on r.oid=a.roleid join pg_roles m on m.oid=a.member
    where r.rolname in ('anon','authenticated','service_role') or m.rolname in ('anon','authenticated','service_role'))
);
