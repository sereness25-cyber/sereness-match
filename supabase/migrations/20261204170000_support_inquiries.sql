begin;
create table member_private.support_inquiries (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.accounts(id) on delete restrict,
  operation_id uuid not null,
  category text not null check(category in ('account','age','identity','payment','points','matching','messages',
    'booking','events','support','abuse','other')),
  subject text not null check(length(subject) between 1 and 100),
  body text not null check(length(body) between 1 and 2000),
  status text not null default 'received' check(status in ('received','reviewing','answered','closed')),
  assignee uuid references public.admins(id),
  created_at timestamptz not null default now(),
  unique(owner_id,operation_id)
);
create index support_inquiries_owner_idx on member_private.support_inquiries(owner_id,created_at desc,id desc);
alter table member_private.support_inquiries enable row level security;
revoke all on member_private.support_inquiries from public,anon,authenticated;

create function public.submit_support_inquiry(p_operation uuid,p_category text,p_subject text,p_body text)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); item member_private.support_inquiries%rowtype;
begin
  perform id from public.accounts where id=actor for update;
  perform member_private.settings_actor();
  perform member_private.lock_activity_session(actor);
  if p_operation is null or p_category is null or p_category not in ('account','age','identity','payment','points',
    'matching','messages','booking','events','support','abuse','other') or length(coalesce(btrim(p_subject),'')) not between 1 and 100
    or length(coalesce(btrim(p_body),'')) not between 1 and 2000 or p_subject ~ '[[:cntrl:]]' then
    raise exception 'invalid inquiry' using errcode='22023';
  end if;
  select * into item from member_private.support_inquiries where owner_id=actor and operation_id=p_operation;
  if found then
    if (item.category,item.subject,item.body) is distinct from (p_category,btrim(p_subject),btrim(p_body)) then
      raise exception 'invalid inquiry operation' using errcode='22023';
    end if;
    return item.id;
  end if;
  if (select count(*) from member_private.support_inquiries
    where owner_id=actor and created_at>clock_timestamp()-interval '1 hour')>=5 then
    raise exception 'inquiry limit reached' using errcode='54000';
  end if;
  insert into member_private.support_inquiries(owner_id,operation_id,category,subject,body)
    values(actor,p_operation,p_category,btrim(p_subject),btrim(p_body)) returning id into item.id;
  return item.id;
end;
$$;


alter table member_private.support_inquiries add column answer text check(length(answer) between 1 and 2000),
  add column answered_at timestamptz;
insert into public.admin_permissions(code,description) values
  ('support.inquiries.list','List support inquiries'),('support.inquiries.answer','Answer support inquiries');

create function member_private.support_operator(permission_code text) returns uuid
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); operator_id uuid;
begin
  perform member_private.lock_activity_session(actor);
  operator_id:=member_private.verification_admin(actor,permission_code);
  if operator_id is null then raise exception 'support operation unavailable' using errcode='42501'; end if;
  return operator_id;
end;
$$;

create function public.list_support_inquiries(p_status text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  perform member_private.support_operator('support.inquiries.list');
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.created_at desc,queue.id desc),'[]') into result
  from (select id,category,subject,body,status,assignee,created_at from member_private.support_inquiries
    where p_status is null or status=p_status order by created_at desc,id desc limit 50) queue;
  return result;
end;
$$;

create function public.answer_support_inquiry(p_id uuid,p_answer text) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.support_operator('support.inquiries.answer');
begin
  if length(coalesce(btrim(p_answer),'')) not between 1 and 2000 then
    raise exception 'invalid reply' using errcode='22023';
  end if;
  update member_private.support_inquiries set answer=btrim(p_answer),answered_at=clock_timestamp(),assignee=actor,status='answered'
    where id=p_id and status in ('received','reviewing') and (assignee is null or assignee=actor);
  if not found then raise exception 'support operation unavailable' using errcode='42501'; end if;
end;
$$;
revoke all on function member_private.support_operator(text),public.list_support_inquiries(text),
  public.answer_support_inquiry(uuid,text) from public,anon,authenticated;
grant execute on function public.list_support_inquiries(text),public.answer_support_inquiry(uuid,text) to authenticated;

create function public.get_my_support_inquiries()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(own) order by own.created_at desc,own.id desc),'[]') into result
  from (select id,category,subject,body,status,answer,answered_at,created_at from member_private.support_inquiries
    where owner_id=actor order by created_at desc,id desc limit 50) own;
  return result;
end;
$$;
revoke all on function public.submit_support_inquiry(uuid,text,text,text),public.get_my_support_inquiries() from public,anon,authenticated;
grant execute on function public.submit_support_inquiry(uuid,text,text,text),public.get_my_support_inquiries() to authenticated;

commit;

