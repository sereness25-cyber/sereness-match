begin;

create table member_private.support_inquiry_replies (
  id uuid primary key default gen_random_uuid(),
  inquiry_id uuid not null references member_private.support_inquiries(id) on delete restrict,
  account_actor uuid not null references auth.users(id) on delete restrict,
  admin_actor uuid references public.admins(id) on delete restrict,
  operation_id uuid not null,
  body text not null check(length(body) between 1 and 2000),
  created_at timestamptz not null default clock_timestamp(),
  unique (inquiry_id,account_actor,operation_id)
);
alter table member_private.support_inquiry_replies enable row level security;
revoke all on member_private.support_inquiry_replies from public,anon,authenticated;
create index support_reply_timeline_idx on member_private.support_inquiry_replies(inquiry_id,created_at,id);

insert into member_private.support_inquiry_replies(inquiry_id,account_actor,admin_actor,operation_id,body,created_at)
select i.id,a.auth_user_id,a.id,gen_random_uuid(),i.answer,coalesce(i.answered_at,i.created_at)
from member_private.support_inquiries i join public.admins a on a.id=i.assignee where i.answer is not null;

create function member_private.capture_first_support_answer() returns trigger
language plpgsql set search_path='' as $$
begin
  if old.answer is null and new.answer is not null then
    insert into member_private.support_inquiry_replies(inquiry_id,account_actor,admin_actor,operation_id,body,created_at)
    select new.id,a.auth_user_id,a.id,gen_random_uuid(),new.answer,new.answered_at from public.admins a where a.id=new.assignee;
  end if;
  return new;
end;
$$;
revoke all on function member_private.capture_first_support_answer() from public,anon,authenticated;
create trigger support_first_answer after update of answer on member_private.support_inquiries
for each row execute function member_private.capture_first_support_answer();

create function public.reply_to_support_inquiry(p_inquiry uuid,p_operation uuid,p_body text,p_as_admin boolean default false)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); moderator uuid; request member_private.support_inquiries%rowtype;
  prior member_private.support_inquiry_replies%rowtype; result uuid; content text:=btrim(p_body);
begin
  if p_operation is null or p_as_admin is null or length(coalesce(content,'')) not between 1 and 2000 then
    raise exception 'invalid support reply' using errcode='22023';
  end if;
  if p_as_admin then moderator:=member_private.support_operator('support.inquiries.answer'); end if;
  perform member_private.lock_activity_session(actor);
  select * into request from member_private.support_inquiries where id=p_inquiry for update;
  if not found or (p_as_admin and request.assignee is distinct from moderator)
    or (not p_as_admin and request.owner_id is distinct from actor) then
    raise exception 'support reply unavailable' using errcode='42501';
  end if;
  select * into prior from member_private.support_inquiry_replies
    where inquiry_id=p_inquiry and account_actor=actor and operation_id=p_operation;
  if found then
    if prior.body is distinct from content or prior.admin_actor is distinct from moderator then
      raise exception 'invalid support reply operation' using errcode='22023';
    end if;
    return prior.id;
  end if;
  if (p_as_admin and request.status<>'reviewing') or (not p_as_admin and request.status<>'answered') then
    raise exception 'support reply unavailable' using errcode='42501';
  end if;
  insert into member_private.support_inquiry_replies(inquiry_id,account_actor,admin_actor,operation_id,body)
    values(p_inquiry,actor,moderator,p_operation,content) returning id into result;
  update member_private.support_inquiries set status=case when p_as_admin then 'answered' else 'reviewing' end
    where id=p_inquiry;
  return result;
end;
$$;

create or replace function public.get_my_support_inquiries()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=member_private.settings_actor(); result jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(own) order by own.created_at desc,own.id desc),'[]') into result
  from (select i.id,i.category,i.subject,i.body,i.status,i.answer,i.answered_at,i.created_at,
    coalesce((select jsonb_agg(jsonb_build_object('body',r.body,'at',r.created_at,'staff',r.admin_actor is not null)
      order by r.created_at,r.id) from member_private.support_inquiry_replies r where r.inquiry_id=i.id),'[]') as replies
    from member_private.support_inquiries i where i.owner_id=actor order by i.created_at desc,i.id desc limit 50) own;
  return result;
end;
$$;
revoke all on function public.reply_to_support_inquiry(uuid,uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.reply_to_support_inquiry(uuid,uuid,text,boolean) to authenticated;

create or replace function public.answer_support_inquiry(p_id uuid,p_answer text) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid:=member_private.support_operator('support.inquiries.answer');
begin
  if length(coalesce(btrim(p_answer),'')) not between 1 and 2000 then
    raise exception 'invalid reply' using errcode='22023';
  end if;
  update member_private.support_inquiries set answer=btrim(p_answer),answered_at=clock_timestamp(),assignee=actor,status='answered'
    where id=p_id and answer is null and status in ('received','reviewing') and (assignee is null or assignee=actor);
  if not found then raise exception 'support operation unavailable' using errcode='42501'; end if;
end;
$$;

create function public.close_support_inquiry(p_inquiry uuid) returns void
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.support_operator('support.inquiries.answer');
begin
  update member_private.support_inquiries set status='closed' where id=p_inquiry
    and assignee=reviewer and status='answered';
  if not found then raise exception 'support operation unavailable' using errcode='42501'; end if;
end;
$$;
revoke all on function public.close_support_inquiry(uuid) from public,anon,authenticated;
grant execute on function public.close_support_inquiry(uuid) to authenticated;



create function public.read_support_inquiry(p_inquiry uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare reviewer uuid:=member_private.support_operator('support.inquiries.answer'); result jsonb;
begin
  select jsonb_build_object('subject',i.subject,'body',i.body,'status',i.status,
    'replies',coalesce((select jsonb_agg(jsonb_build_object('body',r.body,'at',r.created_at,'staff',r.admin_actor is not null)
      order by r.created_at,r.id) from member_private.support_inquiry_replies r where r.inquiry_id=i.id),'[]'))
    into result from member_private.support_inquiries i where i.id=p_inquiry
      and (i.assignee=reviewer or i.assignee is null);
  if result is null then raise exception 'support operation unavailable' using errcode='42501'; end if;
  return result;
end;
$$;
revoke all on function public.read_support_inquiry(uuid) from public,anon,authenticated;
grant execute on function public.read_support_inquiry(uuid) to authenticated;


commit;

