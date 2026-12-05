begin;
create table member_private.safety_signal_rules (
  code text primary key,
  version integer not null check(version>0),
  threshold integer not null check(threshold>0),
  enabled boolean not null default true
);
insert into member_private.safety_signal_rules(code,version,threshold) values
  ('reports_volume',1,8),('messages_volume',1,25),('messages_repeated',1,6);

create table member_private.safety_signals (
  rule_code text not null references member_private.safety_signal_rules(code),
  rule_version integer not null,
  user_id uuid not null references public.accounts(id) on delete restrict,
  hour_start timestamptz not null,
  hit_count integer not null check(hit_count>0),
  detected_at timestamptz not null default now(),
  primary key(rule_code,rule_version,user_id,hour_start)
);
alter table member_private.safety_signal_rules enable row level security;
alter table member_private.safety_signals enable row level security;
revoke all on member_private.safety_signal_rules,member_private.safety_signals from public,anon,authenticated;
create index reports_recent_owner_idx on public.reports(reporter_id,created_at desc);
create index safety_signals_recent_idx on member_private.safety_signals(detected_at desc);

create function member_private.record_safety_signal(code text,actor uuid,observed integer) returns void
language sql set search_path='' as $$
  insert into member_private.safety_signals as signals(rule_code,rule_version,user_id,hour_start,hit_count)
    select r.code,r.version,actor,date_trunc('hour',statement_timestamp(),'UTC'),observed
    from member_private.safety_signal_rules r where r.code=record_safety_signal.code and r.enabled and observed>=r.threshold
    on conflict(rule_code,rule_version,user_id,hour_start)
    do update set hit_count=greatest(signals.hit_count,excluded.hit_count);
$$;

create function member_private.observe_safety_activity() returns trigger
language plpgsql security definer set search_path='' as $$
declare recent_count integer; repeated_count integer;
begin
  if tg_table_name='reports' then
    select count(*)::integer into recent_count from (
      select 1 from public.reports where reporter_id=new.reporter_id
        and created_at>=statement_timestamp()-interval '10 minutes' limit 100
    ) recent;
    perform member_private.record_safety_signal('reports_volume',new.reporter_id,recent_count);
  else
    select count(*)::integer,count(*) filter(where sampled.body=new.body)::integer
      into recent_count,repeated_count from (
        select body from public.messages where sender_id=new.sender_id
          and created_at>=statement_timestamp()-interval '1 minute' order by created_at desc limit 100
      ) sampled;
    perform member_private.record_safety_signal('messages_volume',new.sender_id,recent_count);
    perform member_private.record_safety_signal('messages_repeated',new.sender_id,repeated_count);
  end if;
  return new;
end;
$$;

create trigger report_safety_signals after insert on public.reports
for each row execute function member_private.observe_safety_activity();
create trigger message_safety_signals after insert on public.messages
for each row execute function member_private.observe_safety_activity();
revoke all on function member_private.record_safety_signal(text,uuid,integer),
  member_private.observe_safety_activity() from public,anon,authenticated;

insert into public.admin_permissions(code,description) values ('safety.signals.list','List passive safety signals');
create function public.list_safety_signals() returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform member_private.report_operator('safety.signals.list');
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.detected_at desc,queue.rule_code,queue.user_id),'[]')
    into result from (select rule_code,rule_version,user_id,hit_count,detected_at
      from member_private.safety_signals order by detected_at desc,rule_code,user_id limit 50) queue;
  return result;
end;
$$;
revoke all on function public.list_safety_signals() from public,anon,authenticated;
grant execute on function public.list_safety_signals() to authenticated;
commit;

