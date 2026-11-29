-- Only loaded after a loopback assertion by the disposable browser test.
create schema sms_delivery_fixture;
create table sms_delivery_fixture.messages (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  otp text not null,
  created_at timestamptz not null default clock_timestamp()
);
revoke all on schema sms_delivery_fixture from public,anon,authenticated;
revoke all on sms_delivery_fixture.messages from public,anon,authenticated;
create function sms_delivery_fixture.capture(event jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=(event->'user'->>'id')::uuid;
  phone text:=coalesce(event->'sms'->>'phone',event->'user'->>'phone');
  code text:=event->'sms'->>'otp';
begin
  if actor is null or phone is null or phone !~ '^\+?81[0-9]{10}$' or code is null or code !~ '^[0-9]{6}$' then
    return jsonb_build_object('error',jsonb_build_object('http_code',400,'message','Unsupported fixture'));
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('sereness.sms_fixture:'||phone,0));
  if (select count(*) from sms_delivery_fixture.messages m where m.user_id=actor
      and m.created_at >= now()-interval '24 hours') >= 5 then
    return jsonb_build_object('error',jsonb_build_object('http_code',429,'message','Fixture send limit'));
  end if;
  insert into sms_delivery_fixture.messages(user_id,otp) values(actor,code);
  return '{}'::jsonb;
end;
$$;
revoke all on function sms_delivery_fixture.capture(jsonb) from public,anon,authenticated;
grant usage on schema sms_delivery_fixture to supabase_auth_admin;
grant execute on function sms_delivery_fixture.capture(jsonb) to supabase_auth_admin;
