-- ==========================================================
-- BeaverSpot database: accounts, room profiles, reviews, photos.
-- Run this whole file in the Supabase dashboard: SQL Editor > New query > paste > Run.
-- It is safe to run again (every step is "if not exists" / "or replace" / drop-then-create),
-- so after editing it you can just run the whole file again.
-- Then run supabase/seed.sql to fill the rooms table (see README, "Backend setup").
--
-- Security model (Row Level Security is on for every table):
--   * anyone, signed in or not, can read profiles, rooms, reviews, photos and ratings
--   * only signed-in users can add reviews, photos and amenity reports, always as themselves
--   * users can change or delete only their own profile, reviews, photos and amenity reports
--   * rooms are read-only from the website; they come from seed.sql
-- ==========================================================

-- ---------------- profiles: one per account ----------------
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default 'Student'
               check (char_length(btrim(display_name)) between 1 and 40),
  avatar_url   text check (avatar_url is null or (avatar_url ~ '^https://' and char_length(avatar_url) <= 500)),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- A profile is made automatically when someone signs up. The name comes from
-- the sign-up form (display_name), Google (full_name / name) or the email.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  name text := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(btrim(new.raw_user_meta_data ->> 'name'), ''),
    nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
    'Student');
  avatar text := new.raw_user_meta_data ->> 'avatar_url';
begin
  if avatar is null or avatar !~ '^https://' or char_length(avatar) > 500 then
    avatar := null;
  end if;
  insert into public.profiles (id, display_name, avatar_url)
  values (new.id, left(name, 40), avatar)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- accounts made before this file was run get a profile too
insert into public.profiles (id, display_name)
select u.id, left(coalesce(nullif(split_part(coalesce(u.email, ''), '@', 1), ''), 'Student'), 40)
from auth.users u
on conflict (id) do nothing;

-- ---------------- rooms: one row per mapped room (filled by seed.sql) ----------------
-- id is "<building>-<room>", e.g. "nac-6313" or "nac-6110-6116" for a row of small rooms.
create table if not exists public.rooms (
  id         text primary key check (id ~ '^[a-z0-9]+-[A-Za-z0-9-]+$'),
  building   text not null,
  floor      text not null,
  number     text not null,
  name       text,
  created_at timestamptz not null default now()
);
create index if not exists rooms_building_floor_idx on public.rooms (building, floor);

-- ---------------- reviews: one per user per room, editable ----------------
create table if not exists public.reviews (
  id         bigint generated always as identity primary key,
  room_id    text not null references public.rooms (id) on delete cascade,
  user_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  rating     smallint not null check (rating between 1 and 5),
  comment    text not null default '' check (char_length(comment) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (room_id, user_id)
);
create index if not exists reviews_user_idx on public.reviews (user_id);

-- ---------------- room_photos: files live in the room-photos storage bucket ----------------
-- storage_path is the file's path inside the bucket and must start with the
-- uploader's user id ("<uid>/<room>/<random>.jpg"), matching the storage policies below.
create table if not exists public.room_photos (
  id           bigint generated always as identity primary key,
  room_id      text not null references public.rooms (id) on delete cascade,
  user_id      uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  storage_path text not null unique check (char_length(storage_path) <= 300),
  caption      text not null default '' check (char_length(caption) <= 200),
  created_at   timestamptz not null default now(),
  constraint room_photos_path_owner check (storage_path like user_id::text || '/%')
);
create index if not exists room_photos_room_idx on public.room_photos (room_id, created_at desc);
create index if not exists room_photos_user_idx on public.room_photos (user_id);

-- ---------------- amenity_reports: what each student says a room has ----------------
-- One row per user per room, editable (like reviews). data holds only the fields
-- the student filled in, e.g. {"noise": "quiet", "outlets": "many", "microwave": false}.
-- The site shows the average of the amenities file and every report
-- (mergeAmenities in js/backend.js). Allowed keys and values match AMENITY_FIELDS in js/floor.js.
create table if not exists public.amenity_reports (
  id         bigint generated always as identity primary key,
  room_id    text not null references public.rooms (id) on delete cascade,
  user_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (room_id, user_id),
  constraint amenity_reports_shape check (
    jsonb_typeof(data) = 'object'
    and (data - array['capacity', 'outlets', 'microwave', 'wifi', 'noise', 'naturalLight', 'hours']) = '{}'::jsonb
    and (not data ? 'capacity'     or (jsonb_typeof(data -> 'capacity') = 'number'
                                       and (data ->> 'capacity')::numeric between 0 and 999
                                       and (data ->> 'capacity')::numeric = floor((data ->> 'capacity')::numeric)))
    and (not data ? 'outlets'      or data ->> 'outlets' in ('none', 'few', 'some', 'many', 'every-seat'))
    and (not data ? 'wifi'         or data ->> 'wifi'    in ('none', 'weak', 'ok', 'good', 'excellent'))
    and (not data ? 'noise'        or data ->> 'noise'   in ('silent', 'quiet', 'moderate', 'loud'))
    and (not data ? 'microwave'    or jsonb_typeof(data -> 'microwave') = 'boolean')
    and (not data ? 'naturalLight' or jsonb_typeof(data -> 'naturalLight') = 'boolean')
    and (not data ? 'hours'        or (jsonb_typeof(data -> 'hours') = 'string'
                                       and char_length(data ->> 'hours') between 1 and 60))
  )
);
create index if not exists amenity_reports_room_idx on public.amenity_reports (room_id);
create index if not exists amenity_reports_user_idx on public.amenity_reports (user_id);

-- ---------------- server-set columns ----------------
-- Timestamps are always set here, and an update can never move a row to
-- another user or room, whatever the browser sends.
create or replace function public.stamp_row()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := now();
    if tg_table_name in ('reviews', 'profiles', 'amenity_reports') then new.updated_at := now(); end if;
  else
    new.created_at := old.created_at;
    if tg_table_name = 'profiles' then
      new.id := old.id;
      new.updated_at := now();
    elsif tg_table_name in ('reviews', 'amenity_reports') then
      new.user_id := old.user_id;
      new.room_id := old.room_id;
      new.updated_at := now();
    elsif tg_table_name = 'room_photos' then
      new.user_id := old.user_id;
      new.room_id := old.room_id;
      new.storage_path := old.storage_path;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists stamp_profiles on public.profiles;
create trigger stamp_profiles before insert or update on public.profiles
  for each row execute function public.stamp_row();
drop trigger if exists stamp_reviews on public.reviews;
create trigger stamp_reviews before insert or update on public.reviews
  for each row execute function public.stamp_row();
drop trigger if exists stamp_room_photos on public.room_photos;
create trigger stamp_room_photos before insert or update on public.room_photos
  for each row execute function public.stamp_row();

drop trigger if exists stamp_amenity_reports on public.amenity_reports;
create trigger stamp_amenity_reports before insert or update on public.amenity_reports
  for each row execute function public.stamp_row();

-- ---------------- average rating per room ----------------
-- security_invoker: the view reads reviews with the caller's rights (RLS applies).
create or replace view public.room_ratings
with (security_invoker = true) as
select room_id,
       count(*)::int                  as review_count,
       round(avg(rating)::numeric, 2) as avg_rating
from public.reviews
group by room_id;

-- ---------------- Row Level Security ----------------
alter table public.profiles    enable row level security;
alter table public.rooms       enable row level security;
alter table public.reviews     enable row level security;
alter table public.room_photos enable row level security;
alter table public.amenity_reports enable row level security;

-- profiles
drop policy if exists "profiles are public" on public.profiles;
create policy "profiles are public" on public.profiles
  for select to anon, authenticated using (true);
drop policy if exists "users create their own profile" on public.profiles;
create policy "users create their own profile" on public.profiles
  for insert to authenticated with check ((select auth.uid()) = id);
drop policy if exists "users update their own profile" on public.profiles;
create policy "users update their own profile" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

-- rooms: read only (no insert/update/delete policies, so the website cannot change them)
drop policy if exists "rooms are public" on public.rooms;
create policy "rooms are public" on public.rooms
  for select to anon, authenticated using (true);

-- reviews
drop policy if exists "reviews are public" on public.reviews;
create policy "reviews are public" on public.reviews
  for select to anon, authenticated using (true);
drop policy if exists "users add their own reviews" on public.reviews;
create policy "users add their own reviews" on public.reviews
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "users edit their own reviews" on public.reviews;
create policy "users edit their own reviews" on public.reviews
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "users delete their own reviews" on public.reviews;
create policy "users delete their own reviews" on public.reviews
  for delete to authenticated using ((select auth.uid()) = user_id);

-- room_photos
drop policy if exists "photos are public" on public.room_photos;
create policy "photos are public" on public.room_photos
  for select to anon, authenticated using (true);
drop policy if exists "users add their own photos" on public.room_photos;
create policy "users add their own photos" on public.room_photos
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "users edit their own photos" on public.room_photos;
create policy "users edit their own photos" on public.room_photos
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "users delete their own photos" on public.room_photos;
create policy "users delete their own photos" on public.room_photos
  for delete to authenticated using ((select auth.uid()) = user_id);

-- amenity_reports
drop policy if exists "amenity reports are public" on public.amenity_reports;
create policy "amenity reports are public" on public.amenity_reports
  for select to anon, authenticated using (true);
drop policy if exists "users add their own amenity reports" on public.amenity_reports;
create policy "users add their own amenity reports" on public.amenity_reports
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "users edit their own amenity reports" on public.amenity_reports;
create policy "users edit their own amenity reports" on public.amenity_reports
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "users delete their own amenity reports" on public.amenity_reports;
create policy "users delete their own amenity reports" on public.amenity_reports
  for delete to authenticated using ((select auth.uid()) = user_id);

-- Table rights on top of RLS: the website (anon / authenticated) can never write rooms.
grant usage on schema public to anon, authenticated;
grant select on public.profiles, public.rooms, public.reviews, public.room_photos, public.amenity_reports, public.room_ratings to anon, authenticated;
revoke insert, update, delete, truncate on public.rooms from anon, authenticated;
revoke insert, update, delete, truncate on public.profiles, public.reviews, public.room_photos, public.amenity_reports from anon;
grant insert, update on public.profiles to authenticated;
grant insert, update, delete on public.reviews, public.room_photos, public.amenity_reports to authenticated;

-- ---------------- storage buckets ----------------
-- Public read (anyone can view the pictures); uploads limited by size and type.
-- The site shrinks photos to about 1600 px JPEG before uploading, so 5 MB is plenty.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('room-photos', 'room-photos', true, 5242880, array['image/jpeg', 'image/png', 'image/webp']),
       ('avatars',     'avatars',     true, 1048576, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Signed-in users may upload only into a folder named after their own user id
-- ("<uid>/..."), and delete only files in that folder. No update policy: files
-- are never overwritten (every upload gets a new random name).
drop policy if exists "room photos: upload to own folder" on storage.objects;
create policy "room photos: upload to own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'room-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "room photos: delete own files" on storage.objects;
create policy "room photos: delete own files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'room-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "avatars: upload to own folder" on storage.objects;
create policy "avatars: upload to own folder" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "avatars: delete own files" on storage.objects;
create policy "avatars: delete own files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
