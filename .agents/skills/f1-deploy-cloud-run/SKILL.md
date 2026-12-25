---
name: f1-deploy-cloud-run
description: >-
  Safely deploys F1 Driving to Google Cloud Run (europe-central2, --max-instances=1,
  WebSocket timeout, Supabase env var preservation) with pre-deploy test gates and
  post-deploy smoke checks. Use when deploying or troubleshooting Cloud Run / Supabase releases.
---
# F1 Driving Cloud Run Deployment Runbook

Use this runbook to prevent the two most common production outages: scaling above 1 instance (splitting in-memory multiplayer lobbies) or wiping existing `SUPABASE_*` environment variables on redeploy.

## Pre-Deploy Gate

1. Verify clean working tree or intended branch (`git status`).
2. Run core verification before deploying:
   ```bash
   npm test
   ```
   If physics/server geometry changed, also run `npm run prove`.
3. If `supabase/schema.sql` changed, confirm with the user that the SQL migration has been applied in Supabase SQL Editor and that RLS remains enabled on `public.profiles` and `public.tracks`.

## Deploy Command

Deploy to `europe-central2` with **mandatory** single-instance WebSocket flags:

```bash
gcloud run deploy f1-driving \
  --source . \
  --region europe-central2 \
  --allow-unauthenticated \
  --max-instances=1 \
  --timeout=3600 \
  --cpu-boost \
  --quiet
```

- **Preserving Supabase env vars:** Omit `--set-env-vars` on normal redeploys so existing `SUPABASE_URL` and `SUPABASE_ANON_KEY` remain intact. When adding or changing a variable, use `--update-env-vars="KEY=VALUE"` instead of `--set-env-vars`.
- **Never** pass `--max-instances` greater than `1`.
- **Never** print or log `SUPABASE_SERVICE_ROLE_KEY` or `SUPABASE_JWT_SECRET`.

## Post-Deploy Smoke Test

After `gcloud run deploy` outputs the live service URL (`SERVICE_URL`), verify HTTP & API health:

```bash
curl -fsS "${SERVICE_URL}/api/config"
curl -fsS "${SERVICE_URL}/api/lobby-status"
```

Confirm both return HTTP 200 with valid JSON (`supabaseEnabled` matches expectation, lobby state responds cleanly).
