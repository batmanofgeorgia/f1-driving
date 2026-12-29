-- F1 Driving v11 — Supabase PostgreSQL Schema
-- Spusť tento skript v Supabase Dashboard -> SQL Editor -> New query

-- 1. Uživatelské profily (přezdívka, preferovaný model auta a zvuk motoru)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default 'Hráč' check (char_length(display_name) between 1 and 20),
  car_model text not null default 'f1' check (car_model in ('f1','apollo','bugatti','koenigsegg','mercedes','bmw','ferrari','porsche')),
  sound_preset text not null default 'f1' check (sound_preset in ('f1','v8','electro')),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using ((select auth.uid()) = id);

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert with check ((select auth.uid()) = id);

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using ((select auth.uid()) = id);

-- 2. Uložené tratě (vlastní soukromé + veřejná galerie tratí)
create table if not exists public.tracks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  owner_name text not null default 'Hráč' check (char_length(owner_name) between 1 and 20),
  name text not null check (char_length(name) between 1 and 30),
  map_size text not null default 'standard' check (map_size in ('standard', 'large')),
  biome text not null default 'europe' check (biome in ('europe', 'desert', 'monaco')),
  points jsonb not null,
  length numeric not null check (length >= 700),
  is_public boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_tracks_owner_created on public.tracks (owner_id, created_at desc);

do $$
declare
  idx_def text;
begin
  select pg_get_indexdef(c.oid)
    into idx_def
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
     and c.relname = 'idx_tracks_public_created'
     and c.relkind = 'i';

  if idx_def is not null and idx_def ~* 'using\s+\w+\s*\([^)]*\yis_public\y' then
    drop index public.idx_tracks_public_created;
  end if;
end $$;

create index if not exists idx_tracks_public_created on public.tracks (created_at desc) where is_public = true;

alter table public.tracks enable row level security;

drop policy if exists "tracks_select_public_or_own" on public.tracks;
create policy "tracks_select_public_or_own" on public.tracks
  for select using (is_public = true or (select auth.uid()) = owner_id);

drop policy if exists "tracks_insert_own" on public.tracks;
create policy "tracks_insert_own" on public.tracks
  for insert with check ((select auth.uid()) = owner_id);

drop policy if exists "tracks_update_own" on public.tracks;
create policy "tracks_update_own" on public.tracks
  for update using ((select auth.uid()) = owner_id);

drop policy if exists "tracks_delete_own" on public.tracks;
create policy "tracks_delete_own" on public.tracks
  for delete using ((select auth.uid()) = owner_id);
