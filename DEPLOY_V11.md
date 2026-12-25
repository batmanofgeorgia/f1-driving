# Nasazení F1 Driving v11 (Supabase + Google OAuth + Cloud Run)

## 1. Nastavení Supabase (databáze tratí a přihlášení)

1. Vytvoř bezplatný projekt na [supabase.com](https://supabase.com) (region `Central EU (Frankfurt)`).
2. V levém menu otevři **SQL Editor -> New query**, vlož celý obsah souboru `supabase/schema.sql` a klikni na **Run**.
3. V **Project Settings -> API** si zkopíruj:
   - `Project URL` (`SUPABASE_URL`)
   - `anon public` klíč (`SUPABASE_ANON_KEY`)

## 2. Zapnutí Google Sign-In

1. V **Google Cloud Console -> APIs & Services -> Credentials** vytvoř **OAuth 2.0 Client ID** (typ *Web application*).
2. Do **Authorized redirect URIs** přidej:
   `https://<TVUJ-PROJEKT>.supabase.co/auth/v1/callback`
3. V **Supabase -> Authentication -> Providers -> Google** zapni provider a vlož `Client ID` a `Client Secret` z Google Cloud.
4. V **Supabase -> Authentication -> URL Configuration** nastav:
   - **Site URL:** `https://f1-driving-370222114337.europe-central2.run.app` (nebo vlastní doménu)
   - **Redirect URLs:** `https://f1-driving-370222114337.europe-central2.run.app/**`

## 3. Nasazení na Google Cloud Run

Po rozbalení archivu `f1-driving-v11.zip` do lokálního klonu repozitáře `f1-driving`:

```bash
git status
npm ci
npm test
```

Nasazení s doporučenými parametry pro WebSockets (`--max-instances=1` drží všechny hráče v jedné lobby, `--timeout=3600` brání předčasnému ukončení WS a `--cpu-boost` zrychluje cold start):

```bash
gcloud run deploy f1-driving \
  --source . \
  --region europe-central2 \
  --allow-unauthenticated \
  --max-instances=1 \
  --timeout=3600 \
  --cpu-boost \
  --set-env-vars="SUPABASE_URL=https://<TVUJ-PROJEKT>.supabase.co,SUPABASE_ANON_KEY=<ANON_KEY>"
```

*(Při dalším nasazení bez změny Supabase údajů parametr `--set-env-vars` vynechej, případně použij `--update-env-vars`, aby se stávající proměnné nepřepsaly.)*

## 4. Push na GitHub

```bash
git add -A
git commit -m "v11: 30Hz sync, reconnect, 8 car models, 3 biomes, slipstream, F1 circuits & Supabase tracks"
git push origin main
```

GitHub Actions (`.github/workflows/verify.yml`) automaticky spustí `npm ci`, kompletní sadu property a regresních testů (`npm test`, 95+ testů), formální důkazy v Z3 (`npm run prove`), výkonnostní benchmark (`npm run bench`) a UI + WCAG 2.2 AA audit (`npm run test:ui`).
