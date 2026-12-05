begin;

-- Keep development patterns disabled outside the explicitly enabled integration fixture.
alter table member_private.safety_signal_rules add column message_marker text
  check (message_marker is null or char_length(message_marker) between 4 and 100);
insert into member_private.safety_signal_rules(code,version,threshold,enabled,message_marker) values
  ('message_prohibited_marker',1,1,false,'[z2-fixture-prohibited]'),
  ('message_external_referral',1,3,false,'https://referral.invalid/z2-fixture');

create function member_private.observe_message_content_signal() returns trigger
language plpgsql security definer set search_path='' as $$
declare rule record; observed integer;
begin
  for rule in select code,message_marker from member_private.safety_signal_rules
    where enabled and message_marker is not null
      and strpos(lower(normalize(new.body,NFKC)),message_marker)>0
  loop
    select count(*)::integer into observed from (
      select body from public.messages where sender_id=new.sender_id
        and created_at>=statement_timestamp()-interval '1 minute'
      order by created_at desc limit 100
    ) recent where strpos(lower(normalize(recent.body,NFKC)),rule.message_marker)>0;
    perform member_private.record_safety_signal(rule.code,new.sender_id,observed);
  end loop;
  return new;
end;
$$;
revoke all on function member_private.observe_message_content_signal() from public,anon,authenticated;
create trigger message_content_safety_signals after insert on public.messages
  for each row execute function member_private.observe_message_content_signal();
commit;
