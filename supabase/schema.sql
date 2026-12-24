-- =====================================================================
--  Ichi Live Requests: Supabase database setup
--  Paste this whole file into Supabase → SQL Editor → New query → Run.
--  It is safe to run again: it only creates what is missing and
--  replaces functions and policies.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Helper: normalise a song title so near-duplicates merge
--    "Tum Hi Ho (From "Aashiqui 2")"  ->  "tum hi ho"
--    "TUM HI HO!!"                    ->  "tum hi ho"
--    (js/common.js has the same rule as normalizeTitle())
-- ---------------------------------------------------------------------
create or replace function public.normalize_song(p_title text)
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    nullif(
      btrim(regexp_replace(
        regexp_replace(lower(coalesce(p_title, '')), '\s*[\(\[][^\)\]]*[\)\]]', '', 'g'),
        '[^a-z0-9\u00c0-\u024f\u0900-\u097f]+', ' ', 'g')),
      ''),
    btrim(lower(coalesce(p_title, '')))
  );
$$;

-- ---------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------

-- One row of event settings, edited from the manager dashboard
create table if not exists public.event_settings (
  id                     int primary key default 1 check (id = 1),
  event_name               text not null default 'Perennial Live Sessions',
  artist_name              text not null default '',
  requests_open            boolean not null default true,
  max_requests_per_guest   int not null default 0,     -- 0 = no total limit
  request_cooldown_seconds int not null default 60,    -- one new request per guest per N seconds
  show_setlist             boolean not null default true,  -- guests can browse the song list
  setlist_only             boolean not null default false, -- guests may only request songs from the list
  updated_at               timestamptz not null default now()
);
insert into public.event_settings (id) values (1) on conflict (id) do nothing;

alter table public.event_settings drop constraint if exists event_settings_max_requests_per_guest_check;
alter table public.event_settings add constraint event_settings_max_requests_per_guest_check
  check (max_requests_per_guest between 0 and 100);

-- Upgrade databases created with the first version of this file (runs once)
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'event_settings'
                    and column_name = 'request_cooldown_seconds') then
    alter table public.event_settings add column request_cooldown_seconds int not null default 60;
    update public.event_settings set max_requests_per_guest = 0 where max_requests_per_guest = 5;
    update public.event_settings set event_name = 'Perennial Live Sessions' where event_name = 'Ichi Live Sessions';
  end if;
end $$;
alter table public.event_settings add column if not exists show_setlist boolean not null default true;
alter table public.event_settings add column if not exists setlist_only boolean not null default false;
alter table public.event_settings alter column event_name set default 'Perennial Live Sessions';
alter table public.event_settings alter column max_requests_per_guest set default 0;
alter table public.event_settings drop constraint if exists event_settings_request_cooldown_seconds_check;
alter table public.event_settings add constraint event_settings_request_cooldown_seconds_check
  check (request_cooldown_seconds between 0 and 3600);

-- Songs the singer knows (loaded by the manager before the event)
create table if not exists public.setlist (
  id         bigint generated always as identity primary key,
  title      text not null check (char_length(title) between 1 and 120),
  artist     text check (char_length(artist) <= 120),
  song_key   text generated always as (public.normalize_song(title)) stored unique,
  created_at timestamptz not null default now()
);

-- Every requested song, one row per song, with its vote count
create table if not exists public.requests (
  id                uuid primary key default gen_random_uuid(),
  title             text not null check (char_length(title) between 1 and 120),
  artist            text check (char_length(artist) <= 120),
  artwork_url       text check (artwork_url is null or (artwork_url like 'https://%' and char_length(artwork_url) <= 500)),
  song_key          text generated always as (public.normalize_song(title)) stored unique,
  source            text not null default 'custom' check (source in ('setlist', 'catalog', 'custom', 'manager')),
  on_setlist        boolean not null default false,
  votes             int not null default 0,
  status            text not null default 'pending' check (status in ('pending', 'approved', 'playing', 'played', 'skipped')),
  created_at        timestamptz not null default now(),
  status_changed_at timestamptz not null default now()
);
create index if not exists requests_status_votes_idx on public.requests (status, votes desc, created_at);

-- When each song last changed: phones fetch only what changed since their last check
alter table public.requests add column if not exists updated_at timestamptz not null default now();
create index if not exists requests_updated_at_idx on public.requests (updated_at);

-- Bumped whenever songs are deleted (single delete or reset): phones then reload everything
alter table public.event_settings add column if not exists reset_at timestamptz not null default now();

-- One row per guest per song. Guests never read this table directly.
create table if not exists public.votes (
  request_id uuid not null references public.requests (id) on delete cascade,
  guest_id   uuid not null,
  is_request boolean not null default false,  -- true = this guest first requested the song
  created_at timestamptz not null default now(),
  primary key (request_id, guest_id)
);
create index if not exists votes_guest_idx on public.votes (guest_id);

-- Staff logins. role 'manager' runs the dashboard; role 'organizer' can only
-- send and read organizer messages.
create table if not exists public.managers (
  email text primary key
);
alter table public.managers add column if not exists role text not null default 'manager';
alter table public.managers drop constraint if exists managers_role_check;
alter table public.managers add constraint managers_role_check check (role in ('manager', 'organizer'));

-- ---------------------------------------------------------------------
-- 3. Keep "on_setlist" correct
-- ---------------------------------------------------------------------
create or replace function public.requests_set_on_setlist()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.on_setlist := exists (select 1 from setlist s where s.song_key = normalize_song(new.title));
  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    new.status_changed_at := now();
  end if;
  return new;
end;
$$;

-- Stamp every change so phones can ask "what changed since …?"
create or replace function public.requests_touch()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists requests_touch on public.requests;
create trigger requests_touch
  before update on public.requests
  for each row execute function public.requests_touch();

-- Deleting songs (one, or all on reset) tells every phone to reload
create or replace function public.requests_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update event_settings set reset_at = now() where id = 1;
  return null;
end;
$$;

drop trigger if exists requests_deleted on public.requests;
create trigger requests_deleted
  after delete on public.requests
  for each statement execute function public.requests_deleted();

drop trigger if exists requests_on_setlist on public.requests;
create trigger requests_on_setlist
  before insert or update of title, status on public.requests
  for each row execute function public.requests_set_on_setlist();

create or replace function public.setlist_sync_requests()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op in ('INSERT', 'UPDATE') then
    update requests set on_setlist = true where song_key = new.song_key and not on_setlist;
  end if;
  if tg_op in ('DELETE', 'UPDATE') then
    update requests r set on_setlist = false
     where r.song_key = old.song_key
       and not exists (select 1 from setlist s where s.song_key = r.song_key);
  end if;
  return null;
end;
$$;

drop trigger if exists setlist_sync on public.setlist;
create trigger setlist_sync
  after insert or update or delete on public.setlist
  for each row execute function public.setlist_sync_requests();

-- ---------------------------------------------------------------------
-- 4. Who is a manager?
-- ---------------------------------------------------------------------
create or replace function public.is_manager()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false
     and exists (
       select 1 from managers m
        where lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
          and m.role = 'manager'
     );
$$;

-- Any staff login: the manager or an organizer
create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false
     and exists (
       select 1 from managers m
        where lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', ''))
     );
$$;

-- ---------------------------------------------------------------------
-- 5. Guest actions (called from the crowd page)
--    Guests are identified by a random ID stored on their phone.
-- ---------------------------------------------------------------------
create or replace function public._recount(p_request uuid)
returns void
language sql
security definer
set search_path = public
as $$
  update requests
     set votes = (select count(*) from votes v where v.request_id = p_request)
   where id = p_request;
$$;
revoke all on function public._recount(uuid) from public, anon, authenticated;

-- Request a song (or vote for it if someone already requested it)
-- Returns {"result": "...", "request": {...}}
--   result = added | voted | already_voted | playing | played | skipped | closed
--            | cooldown (+ "wait" seconds) | limit | not_on_list | invalid
-- A guest can add one NEW song every request_cooldown_seconds. Asking for a
-- song that is already on the list counts as a vote and is never limited.
create or replace function public.request_song(
  p_guest   uuid,
  p_title   text,
  p_artist  text default null,
  p_artwork text default null,
  p_source  text default 'custom'
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_settings event_settings;
  v_title    text := left(btrim(regexp_replace(coalesce(p_title, ''), '\s+', ' ', 'g')), 120);
  v_artist   text := nullif(left(btrim(regexp_replace(coalesce(p_artist, ''), '\s+', ' ', 'g')), 120), '');
  v_artwork  text := case when p_artwork like 'https://%' and char_length(p_artwork) <= 500 then p_artwork end;
  v_source   text := case when p_source in ('setlist', 'catalog', 'custom') then p_source else 'custom' end;
  v_key      text;
  v_req      requests;
  v_count    int;
  v_last     timestamptz;
  v_wait     int;
  v_inserted int;
begin
  if p_guest is null or char_length(v_title) < 1 then
    return json_build_object('result', 'invalid');
  end if;

  select * into v_settings from event_settings where id = 1;
  if not coalesce(v_settings.requests_open, false) then
    return json_build_object('result', 'closed');
  end if;

  v_key := normalize_song(v_title);

  -- One request at a time per guest (stops double taps slipping past the cooldown)
  perform pg_advisory_xact_lock(hashtext('guest:' || p_guest::text));

  for attempt in 1..2 loop
    select * into v_req from requests where song_key = v_key for update;

    if found then
      if v_req.status in ('playing', 'played', 'skipped') then
        return json_build_object('result', v_req.status, 'request', row_to_json(v_req));
      end if;
      insert into votes (request_id, guest_id) values (v_req.id, p_guest)
        on conflict do nothing;
      get diagnostics v_inserted = row_count;
      if v_inserted = 0 then
        return json_build_object('result', 'already_voted', 'request', row_to_json(v_req));
      end if;
      perform _recount(v_req.id);
      select * into v_req from requests where id = v_req.id;
      return json_build_object('result', 'voted', 'request', row_to_json(v_req));
    end if;

    -- A new song. Only songs from the list, if the manager chose that
    if v_settings.setlist_only and not exists (select 1 from setlist s where s.song_key = v_key) then
      return json_build_object('result', 'not_on_list');
    end if;

    -- One new request per guest every request_cooldown_seconds
    select max(created_at), count(*) into v_last, v_count
      from votes where guest_id = p_guest and is_request;
    v_wait := ceil(extract(epoch from (v_last + make_interval(secs => v_settings.request_cooldown_seconds) - now())))::int;
    if v_last is not null and v_wait > 0 then
      return json_build_object('result', 'cooldown', 'wait', v_wait);
    end if;

    -- Optional total limit per guest (0 = no limit)
    if v_settings.max_requests_per_guest > 0 and v_count >= v_settings.max_requests_per_guest then
      return json_build_object('result', 'limit', 'limit', v_settings.max_requests_per_guest);
    end if;

    -- Insert with the requester's vote already counted: one live message, not two
    insert into requests (title, artist, artwork_url, source, votes)
      values (v_title, v_artist, v_artwork, v_source, 1)
      on conflict (song_key) do nothing
      returning * into v_req;

    if v_req.id is not null then
      insert into votes (request_id, guest_id, is_request) values (v_req.id, p_guest, true);
      return json_build_object('result', 'added', 'request', row_to_json(v_req),
                               'wait', v_settings.request_cooldown_seconds);
    end if;
    -- Someone else added the same song at the same moment: loop and vote instead
  end loop;

  return json_build_object('result', 'invalid');
end;
$$;

-- Vote for a song already on the list
create or replace function public.vote(p_guest uuid, p_request uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req      requests;
  v_inserted int;
begin
  if not coalesce((select requests_open from event_settings where id = 1), false) then
    return json_build_object('result', 'closed');
  end if;
  select * into v_req from requests where id = p_request for update;
  if not found or p_guest is null then
    return json_build_object('result', 'invalid');
  end if;
  if v_req.status not in ('pending', 'approved') then
    return json_build_object('result', v_req.status, 'request', row_to_json(v_req));
  end if;
  insert into votes (request_id, guest_id) values (p_request, p_guest) on conflict do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then
    return json_build_object('result', 'already_voted', 'request', row_to_json(v_req));
  end if;
  perform _recount(p_request);
  select * into v_req from requests where id = p_request;
  return json_build_object('result', 'voted', 'request', row_to_json(v_req));
end;
$$;

-- Take back a vote (a guest cannot take back the vote on a song they requested)
create or replace function public.unvote(p_guest uuid, p_request uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted int;
  v_req     requests;
begin
  delete from votes
   where request_id = p_request and guest_id = p_guest and not is_request
     and exists (select 1 from requests r where r.id = p_request and r.status in ('pending', 'approved'));
  get diagnostics v_deleted = row_count;
  if v_deleted > 0 then
    perform _recount(p_request);
  end if;
  select * into v_req from requests where id = p_request;
  return json_build_object('result', case when v_deleted > 0 then 'unvoted' else 'invalid' end,
                           'request', row_to_json(v_req));
end;
$$;

-- Seconds until this guest may add another new song (0 = now)
create or replace function public.guest_status(p_guest uuid)
returns json
language sql
stable
security definer
set search_path = public
as $$
  select json_build_object(
    'wait', greatest(0, coalesce(ceil(extract(epoch from (
              max(v.created_at) + make_interval(secs => (select request_cooldown_seconds from event_settings where id = 1)) - now()
            )))::int, 0)),
    'requests', count(*)
  )
  from votes v where v.guest_id = p_guest and v.is_request;
$$;

-- Which songs has this guest voted for / requested?
create or replace function public.my_votes(p_guest uuid)
returns table (request_id uuid, is_request boolean)
language sql
stable
security definer
set search_path = public
as $$
  select v.request_id, v.is_request from votes v where v.guest_id = p_guest;
$$;

-- ---------------------------------------------------------------------
-- 6. Manager actions (dashboard). Each one checks is_manager().
-- ---------------------------------------------------------------------
create or replace function public.am_i_manager()
returns boolean
language sql
stable
security definer
set search_path = public
as $$ select public.is_manager(); $$;

create or replace function public.am_i_staff()
returns boolean
language sql
stable
security definer
set search_path = public
as $$ select public.is_staff(); $$;

-- Change a song's status. Only one song can be "playing" at a time.
create or replace function public.set_request_status(p_request uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_manager() then
    raise exception 'Only managers can do this' using errcode = '42501';
  end if;
  if p_status not in ('pending', 'approved', 'playing', 'played', 'skipped') then
    raise exception 'Unknown status %', p_status;
  end if;
  if p_status = 'playing' then
    update requests set status = 'played' where status = 'playing' and id <> p_request;
  end if;
  update requests set status = p_status where id = p_request;
end;
$$;

-- Numbers for the dashboard header
create or replace function public.event_stats()
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not is_manager() then
    raise exception 'Only managers can do this' using errcode = '42501';
  end if;
  return json_build_object(
    'songs',  (select count(*) from requests),
    'votes',  (select count(*) from votes),
    'guests', (select count(distinct guest_id) from votes)
  );
end;
$$;

-- Clear all requests and votes (keeps the setlist and settings)
create or replace function public.reset_event()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_manager() then
    raise exception 'Only managers can do this' using errcode = '42501';
  end if;
  delete from votes where true;
  delete from requests where true;
end;
$$;

-- ---------------------------------------------------------------------
-- 7. Row level security: everyone can read, only managers can change
-- ---------------------------------------------------------------------
alter table public.event_settings enable row level security;
alter table public.setlist        enable row level security;
alter table public.requests       enable row level security;
alter table public.votes          enable row level security;  -- no policies: functions only
alter table public.managers       enable row level security;  -- no policies: SQL editor only

drop policy if exists "read settings"    on public.event_settings;
drop policy if exists "manage settings"  on public.event_settings;
create policy "read settings"   on public.event_settings for select using (true);
create policy "manage settings" on public.event_settings for update to authenticated
  using (public.is_manager()) with check (public.is_manager());

drop policy if exists "read setlist"   on public.setlist;
drop policy if exists "manage setlist" on public.setlist;
create policy "read setlist"   on public.setlist for select using (
  public.is_manager()
  or exists (select 1 from public.event_settings e where e.id = 1 and (e.show_setlist or e.setlist_only))
);
create policy "manage setlist" on public.setlist for all to authenticated
  using (public.is_manager()) with check (public.is_manager());

drop policy if exists "read requests"   on public.requests;
drop policy if exists "manage requests" on public.requests;
create policy "read requests"   on public.requests for select using (true);
create policy "manage requests" on public.requests for all to authenticated
  using (public.is_manager()) with check (public.is_manager());

-- Explicit grants (new Supabase projects may not grant these by default)
grant usage on schema public to anon, authenticated;
grant select on public.event_settings, public.setlist, public.requests to anon, authenticated;
grant update on public.event_settings to authenticated;
grant insert, update, delete on public.setlist, public.requests to authenticated;
revoke all on public.votes, public.managers from anon, authenticated;

grant execute on function public.request_song(uuid, text, text, text, text) to anon, authenticated;
grant execute on function public.vote(uuid, uuid)                          to anon, authenticated;
grant execute on function public.unvote(uuid, uuid)                        to anon, authenticated;
grant execute on function public.my_votes(uuid)                            to anon, authenticated;
grant execute on function public.guest_status(uuid)                        to anon, authenticated;
grant execute on function public.am_i_manager()                            to anon, authenticated;
grant execute on function public.am_i_staff()                              to anon, authenticated;
grant execute on function public.set_request_status(uuid, text)            to authenticated;
grant execute on function public.event_stats()                             to authenticated;
grant execute on function public.reset_event()                             to authenticated;

-- ---------------------------------------------------------------------
-- 7b. Messages from the organizer to the manager (staff only, never guests)
-- ---------------------------------------------------------------------
create table if not exists public.messages (
  id         uuid primary key default gen_random_uuid(),
  body       text not null check (char_length(body) between 1 and 500),
  sender     text check (char_length(sender) <= 60),
  urgent     boolean not null default false,
  created_at timestamptz not null default now(),
  seen_at    timestamptz                       -- set when the manager taps "Got it"
);
create index if not exists messages_created_idx on public.messages (created_at desc);
alter table public.messages enable row level security;

drop policy if exists "staff read messages"   on public.messages;
drop policy if exists "staff send messages"   on public.messages;
drop policy if exists "staff update messages" on public.messages;
drop policy if exists "staff delete messages" on public.messages;
create policy "staff read messages"   on public.messages for select to authenticated using (public.is_staff());
create policy "staff send messages"   on public.messages for insert to authenticated with check (public.is_staff());
create policy "staff update messages" on public.messages for update to authenticated using (public.is_staff()) with check (public.is_staff());
create policy "staff delete messages" on public.messages for delete to authenticated using (public.is_staff());

revoke all on public.messages from anon;
grant select, insert, update, delete on public.messages to authenticated;

-- ---------------------------------------------------------------------
-- 8. Live updates: send changes on these tables to every open screen
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['requests', 'event_settings', 'setlist', 'messages'] loop
      if not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 9. The manager account. The dashboard asks only for a password and
--    signs in as this email (MANAGER_EMAIL in js/config.js). Create the
--    user with this exact email under Authentication → Users.
-- ---------------------------------------------------------------------
insert into public.managers (email) values ('manager@perennialfilms.in') on conflict do nothing;

-- The organizer account (ORGANIZER_EMAIL in js/config.js). Create a user with
-- this exact email under Authentication → Users and give it its own password.
insert into public.managers (email, role) values ('organizer@perennialfilms.in', 'organizer')
  on conflict (email) do update set role = 'organizer';
