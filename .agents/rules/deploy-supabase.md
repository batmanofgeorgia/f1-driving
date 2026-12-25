---
description: Deployment, Cloud Run, Dockerfile, and Supabase PostgreSQL/RLS safety rules.
trigger: model_decision
---
# Cloud Run Deployment & Supabase Rules

Apply these rules whenever editing `Dockerfile`, `DEPLOY_V11.md`, `supabase/schema.sql`, or running Cloud Run / Supabase commands:

1. **Single-instance Cloud Run invariant:**
   - Service: `f1-driving`, region: `europe-central2`.
   - Always include `--max-instances=1`, `--timeout=3600`, `--cpu-boost`, and `--allow-unauthenticated`.
   - Scaling above 1 instance splits WebSocket players across separate in-memory lobbies and breaks multiplayer.
2. **Environment variables:**
   - Prefer `--update-env-vars` over `--set-env-vars` on redeploy so existing `SUPABASE_URL`, `SUPABASE_ANON_KEY`, or JWT secrets are not accidentally wiped.
   - Never hardcode or print `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET`, or OAuth secrets in source code, commits, or logs.
3. **Supabase schema & RLS (`supabase/schema.sql`):**
   - Keep Row Level Security enabled on `public.profiles` and `public.tracks`.
   - Keep policies scoped to `auth.uid()` (plus `is_public = true` for public track gallery reads) and keep CHECK constraints synced with `CAR_MODELS`, `VALID_BIOMES`, `MAP_SIZES`, and `MIN_TRACK_LENGTH` in `server.js`.
   - Never run destructive DDL (`DROP TABLE`, `TRUNCATE`) without explicit user confirmation.
4. **Runtime parity:** Keep `Dockerfile` aligned with the Node.js major version tested in `.github/workflows/verify.yml` (`node:22-slim`).
