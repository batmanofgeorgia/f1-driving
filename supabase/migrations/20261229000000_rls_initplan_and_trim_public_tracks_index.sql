-- Idempotent migration: evaluate auth.uid() via InitPlan across all 7 RLS policies
-- and remove redundant leading is_public key column from idx_tracks_public_created.
-- Safe to re-run in the Supabase SQL Editor without dropping tables or losing data.
-- Note: Rebuilding idx_tracks_public_created acquires a lock while recreating the index.
-- Run during low traffic, or for large public.tracks tables create a replacement index
-- with CREATE INDEX CONCURRENTLY outside a transaction block and swap it in.

-- 1. public.profiles RLS policies (InitPlan scalar subquery)
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using ((select auth.uid()) = id);

drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert with check ((select auth.uid()) = id);

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using ((select auth.uid()) = id);

-- 2. public.tracks partial index (omit redundant constant is_public key column)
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

-- 3. public.tracks RLS policies (InitPlan scalar subquery)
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
