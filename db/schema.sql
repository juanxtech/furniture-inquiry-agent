-- Every step that must not half-happen is one function, so it runs in one transaction.

create table if not exists inquiries (
  id               bigint generated always as identity primary key,
  contact          text not null,
  channel          text not null,
  name             text not null default '',
  status           text not null default 'new' check (status in
                     ('new', 'waiting_approval', 'waiting_customer', 'ready_to_quote', 'with_person', 'closed')),
  facts            jsonb,
  followups        int not null default 0,
  last_inbound_at  timestamptz not null default now(),
  last_outbound_at timestamptz,
  created_at       timestamptz not null default now()
);
-- One open inquiry per customer: a second message continues the first conversation.
create unique index if not exists one_open_inquiry on inquiries (contact) where status <> 'closed';

create table if not exists messages (
  id          bigint generated always as identity primary key,
  inquiry_id  bigint not null references inquiries,
  direction   text not null check (direction in ('in', 'out')),
  external_id text unique,
  body        text not null,
  created_at  timestamptz not null default now()
);

create table if not exists drafts (
  id         uuid primary key default gen_random_uuid(),
  inquiry_id bigint not null references inquiries,
  kind       text not null check (kind in ('ask', 'quote', 'followup')),
  body       text not null,
  status     text not null default 'pending' check (status in
               ('pending', 'approved', 'sent', 'send_failed', 'rejected', 'superseded')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create unique index if not exists one_pending_draft on drafts (inquiry_id) where status = 'pending';

-- Audit trail: why each inquiry ended up where it is.
create table if not exists events (
  id         bigint generated always as identity primary key,
  inquiry_id bigint not null references inquiries,
  type       text not null,
  detail     jsonb not null default '{}',
  created_at timestamptz not null default now()
);

-- Saves an incoming message. The same message_id delivered twice is stored once.
create or replace function record_inbound(p jsonb)
returns table (inquiry_id bigint, message_row bigint, duplicate boolean, name text, conversation jsonb)
language plpgsql as $$
#variable_conflict use_column
declare
  v_inquiry bigint;
  v_message bigint;
begin
  -- Two messages from the same customer at the same time wait for each other.
  perform pg_advisory_xact_lock(hashtext(p->>'contact'));

  if exists (select 1 from messages m where m.external_id = p->>'message_id') then
    return query select null::bigint, null::bigint, true, ''::text, '[]'::jsonb;
    return;
  end if;

  select i.id into v_inquiry from inquiries i where i.contact = p->>'contact' and i.status <> 'closed';
  if v_inquiry is null then
    insert into inquiries (contact, channel, name)
    values (p->>'contact', p->>'channel', coalesce(p->>'name', '')) returning id into v_inquiry;
  else
    update inquiries i set status = 'new', last_inbound_at = now(), followups = 0,
      name = coalesce(nullif(p->>'name', ''), i.name) where i.id = v_inquiry;
  end if;

  insert into messages (inquiry_id, direction, external_id, body)
  values (v_inquiry, 'in', p->>'message_id', p->>'text') returning id into v_message;

  return query
    select v_inquiry, v_message, false, i.name,
           (select jsonb_agg(m.body order by m.id) from messages m where m.inquiry_id = v_inquiry and m.direction = 'in')
    from inquiries i where i.id = v_inquiry;
end $$;

-- Applies what the rules decided. If a newer message arrived while the model was reading,
-- this result is stale and is dropped: the newer run has the whole conversation.
create or replace function save_decision(p jsonb)
returns table (stale boolean, draft_id uuid, status text)
language plpgsql as $$
#variable_conflict use_column
declare
  v_inquiry bigint := (p->>'inquiry_id')::bigint;
  v_draft   uuid;
  v_status  text;
begin
  perform 1 from inquiries i where i.id = v_inquiry for update;

  if exists (select 1 from messages m where m.inquiry_id = v_inquiry and m.direction = 'in'
             and m.id > (p->>'message_row')::bigint) then
    insert into events (inquiry_id, type, detail) values (v_inquiry, 'stale_decision', p);
    return query select true, null::uuid, null::text;
    return;
  end if;

  update drafts d set status = 'superseded', decided_at = now() where d.inquiry_id = v_inquiry and d.status = 'pending';

  if p->>'draft' is not null then
    insert into drafts (inquiry_id, kind, body) values (v_inquiry, p->>'route', p->>'draft') returning id into v_draft;
    v_status := 'waiting_approval';
  else
    v_status := 'with_person';
  end if;

  update inquiries i set status = v_status, facts = nullif(p->'facts', 'null'::jsonb) where i.id = v_inquiry;
  insert into events (inquiry_id, type, detail) values (v_inquiry, 'decision', p);
  return query select false, v_draft, v_status;
end $$;

create or replace function get_draft(p_id uuid)
returns table (draft_id uuid, status text, body text, name text, contact text, conversation jsonb)
language sql stable as $$
  select d.id, d.status, d.body, i.name, i.contact,
         (select jsonb_agg(m.body order by m.id) from messages m where m.inquiry_id = i.id and m.direction = 'in')
  from drafts d join inquiries i on i.id = d.inquiry_id where d.id = p_id
$$;

-- Only a pending draft can be decided, so a double click sends one message.
create or replace function decide_draft(p jsonb)
returns table (outcome text, draft_id uuid, channel text, contact text, body text)
language plpgsql as $$
#variable_conflict use_column
declare
  v_draft drafts;
  v_approve boolean := p->>'decision' = 'approve';
begin
  update drafts d set status = case when v_approve then 'approved' else 'rejected' end, decided_at = now(),
                      body = case when v_approve then p->>'text' else d.body end
  where d.id = (p->>'draft_id')::uuid and d.status = 'pending' returning d.* into v_draft;

  if v_draft.id is null then
    return query select 'already_decided'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  if not v_approve then
    update inquiries i set status = 'with_person' where i.id = v_draft.inquiry_id;
  end if;
  insert into events (inquiry_id, type, detail)
  values (v_draft.inquiry_id, case when v_approve then 'approved' else 'rejected' end, jsonb_build_object('draft_id', v_draft.id));

  return query select case when v_approve then 'send' else 'rejected' end, v_draft.id, i.channel, i.contact, v_draft.body
    from inquiries i where i.id = v_draft.inquiry_id;
end $$;

create or replace function record_delivery(p jsonb)
returns table (delivered boolean)
language plpgsql as $$
#variable_conflict use_column
declare
  v_ok    boolean := (p->>'ok')::boolean;
  v_draft drafts;
begin
  update drafts d set status = case when v_ok then 'sent' else 'send_failed' end
  where d.id = (p->>'draft_id')::uuid and d.status = 'approved' returning d.* into v_draft;
  if v_draft.id is null then return query select false; return; end if;

  if v_ok then
    insert into messages (inquiry_id, direction, body) values (v_draft.inquiry_id, 'out', v_draft.body);
    update inquiries i set last_outbound_at = now(),
      status = case when v_draft.kind = 'quote' then 'ready_to_quote' else 'waiting_customer' end,
      followups = i.followups + case when v_draft.kind = 'followup' then 1 else 0 end
    where i.id = v_draft.inquiry_id;
  else
    update inquiries i set status = 'with_person' where i.id = v_draft.inquiry_id;
  end if;
  insert into events (inquiry_id, type, detail)
  values (v_draft.inquiry_id, case when v_ok then 'sent' else 'send_failed' end, jsonb_build_object('draft_id', v_draft.id));
  return query select v_ok;
end $$;

-- Customers who were asked something and went quiet.
create or replace function due_followups(p_hours numeric, p_max int)
returns table (inquiry_id bigint, name text, followups int)
language sql stable as $$
  select i.id, i.name, i.followups from inquiries i
  where i.status = 'waiting_customer' and i.followups < p_max
    and i.last_outbound_at < now() - make_interval(secs => p_hours * 3600)
    and i.last_inbound_at < i.last_outbound_at
$$;

create or replace function save_followup(p_inquiry bigint, p_body text)
returns table (draft_id uuid)
language plpgsql as $$
#variable_conflict use_column
declare v_draft uuid;
begin
  -- The status check makes a second run at the same time do nothing.
  update inquiries i set status = 'waiting_approval' where i.id = p_inquiry and i.status = 'waiting_customer';
  if not found then return; end if;
  insert into drafts (inquiry_id, kind, body) values (p_inquiry, 'followup', p_body) returning id into v_draft;
  insert into events (inquiry_id, type, detail) values (p_inquiry, 'followup_drafted', jsonb_build_object('draft_id', v_draft));
  return query select v_draft;
end $$;

-- Safety net: an inquiry nobody finished reading (a crash, a restart) goes to a person.
create or replace function rescue_stuck(p_minutes numeric)
returns table (inquiry_id bigint, contact text)
language plpgsql as $$
#variable_conflict use_column
begin
  return query
    with stuck as (
      update inquiries i set status = 'with_person'
      where i.status = 'new' and i.last_inbound_at < now() - make_interval(secs => p_minutes * 60)
      returning i.id, i.contact
    ), logged as (
      insert into events (inquiry_id, type) select s.id, 'rescued' from stuck s
    )
    select s.id, s.contact from stuck s;
end $$;
