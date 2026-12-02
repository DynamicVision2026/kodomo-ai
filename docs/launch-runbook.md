# Launch runbook — deploy, connect, go live

Repo: `DynamicVision2026/kodomo-ai` · Branch: `claude/sprint-1-setup-ok4oym` · Store: `https://soul-id-2.myshopify.com/`

This is the single, ordered checklist from "code merged" to "a real family can log in, buy, and
play." Google Cloud project `kodomo-ai` (region `asia-northeast1`) already exists with two live
services — `kodomo-ai` (public frontend) and `kodomo-ai-backend` — so most of Part 1/Part 2 below
is now a description of what's already running plus how it stays current, not a from-scratch
bootstrap; Part 2B (`kodomo-ai-admin`) and the CI/CD pipeline are the newer pieces. Whoever has
Google Cloud / Shopify Admin / Anthropic / DeepSeek access follows whichever parts are still
outstanding, top to bottom, no further decisions needed except the one flagged Architect
decision (Part 2's own "CI/CD one-time setup").

**AD-16 §5 architecture — three Cloud Run services, one Firestore database, no Firebase
Hosting:**
- **Public frontend** — Cloud Run service `kodomo-ai` (`Dockerfile.frontend`) — the LP, `/play`,
  `/login`, `/account`, `/claim`, print deck/kit, legal pages. A plain static file server, no
  product code of its own. Never create a second service for this (e.g. `kodomo-ai-frontend`) —
  deploys always update this one existing service.
- **Public backend** — Cloud Run service `kodomo-ai-backend` (`Dockerfile`) — the Shopify
  webhooks, Family Account auth/session API, purchase-intent/claim API, `/units/{id}/open`.
  `--allow-unauthenticated`; its own HMAC/session checks are the real security boundary (see
  `backend/src/router.ts`).
- **`kodomo-ai-admin`** (`Dockerfile.admin`) — the staff dashboard (search/family/order+refund/
  queues/audit log) and its `/admin-api/*`. Deployed behind Google Identity-Aware Proxy, never
  `--allow-unauthenticated`; nothing here is reachable from the other two services' origins, and
  nothing admin-related ships in either of them.
- **Firestore (Native mode)** — the one production database, shared by the public backend and
  `kodomo-ai-admin`; families, sessions, orders, purchase intents, claims, the `staff/` allowlist,
  and the append-only audit log (`backend/src/schema.ts`).
- **Firebase** is used ONLY for Firestore rules/indexes deployment (`firebase.json` today has no
  `hosting` block at all) — Firebase *Hosting* is abandoned. Do not add one back.

Do the parts **in this order** — 2 and 2B depend on 1's output, 3 depends on 1 and 2, and 4 is
independent (do it whenever, including in parallel with 1-3).

```
1. Deploy the Cloud Run backend            ──┐
                                              ├──> 3. Shopify webhook + real order test
2. Deploy the public frontend to Cloud Run ──┘
                                              (needs 1's URL as a build arg, and 2 deployed to receive it)
                                              Both already live today; Part 2's own CI/CD
                                              pipeline is what keeps 2 current from here on —
                                              a normal push, once the one-time setup is done.

2B. Deploy kodomo-ai-admin (IAP) ── independent of 2, needs 1's Firestore project

2C. Map domo-ai.com to 2 ── needs 2 deployed; the canonical-origin cutover in 2C's own
                             last step needs 2C's DNS to be confirmed live FIRST

4. Content pipeline keys ──> real Mission content (independent of 1-3)
```

---

## Part 1 — Deploy the public backend to Cloud Run

Backend source: `backend/src/` (platform-neutral — webhook/HMAC/session/entitlement logic,
`backend/src/router.ts` is the actual route table) + `backend/server/` (Express + Firestore +
Secret Manager, the Cloud-Run-specific glue). Builds via the repo-root `Dockerfile`.
`docs/task7-shopify-backend-runbook.md` documents the ORIGINAL (pre-AD-13) unlock-code design in
detail and is useful background on the Shopify-isolation mechanism (still true today: exact-SKU
matching, `backend/src/shopify.ts`), but its own concrete routes/curl examples describe a system
this repo no longer runs — this Part is the current, accurate one.

**Prerequisite:** a Google Cloud project with the Cloud Run, Artifact Registry, Firestore, and
Secret Manager APIs enabled, and the `gcloud` CLI authenticated (`gcloud auth login`,
`gcloud config set project <PROJECT_ID>`).

```sh
# 1. Create the Firestore database, once per project (Native mode — not Datastore mode; AD-13
#    §1/AD-16 confirm Firestore Native is the one production database, shared with kodomo-ai-admin).
gcloud firestore databases create --location=asia-northeast1
# Pick whatever region you'll also deploy Cloud Run into — same-region keeps latency low.

# 2. Create the three REQUIRED secrets (backend/server/buildEnv.ts's own REQUIRED_SECRET_NAMES —
#    the container refuses to start, and refuses a placeholder value, without all three).
echo -n "<a long random string YOU generate>" | \
  gcloud secrets create admin-token --data-file=-          # legacy CLI-only bearer surface, backend/src/handlers/admin.ts
echo -n "<a long random string YOU generate — never reused elsewhere>" | \
  gcloud secrets create auth-pepper --data-file=-           # HMACs every login code/session/purchase token
echo -n "<placeholder for now>" | \
  gcloud secrets create shopify-webhook-secret --data-file=-
# real value comes from Part 3 step 2 below — update it after with:
#   echo -n "<real value>" | gcloud secrets versions add shopify-webhook-secret --data-file=-

# 3. Optional secrets — only if/when you have them; the backend degrades honestly without them
#    (no Shopify Admin API calls, no email actually sent — see backend/server/buildEnv.ts's own
#    LoggingEmailSender fallback) rather than crashing.
echo -n "<a custom app Admin API token, scope: write_orders>" | \
  gcloud secrets create shopify-admin-api-token --data-file=-
echo -n "<Postmark/SES API key>" | gcloud secrets create email-api-key --data-file=-

# 4. Build and deploy directly from source — gcloud builds the Dockerfile in Cloud Build and
#    deploys the result, no separate docker build/push needed.
gcloud run deploy kodomo-ai-backend \
  --source . \
  --region asia-northeast1 \
  --allow-unauthenticated \
  --set-env-vars=SHOPIFY_SHOP_DOMAIN=soul-id-2.myshopify.com,APP_ORIGIN=https://<your-public-frontend-url>,EMAIL_FROM=<verified-sender@yourdomain> \
  --set-secrets=ADMIN_TOKEN=admin-token:latest,AUTH_PEPPER=auth-pepper:latest,SHOPIFY_WEBHOOK_SECRET=shopify-webhook-secret:latest,SHOPIFY_ADMIN_API_TOKEN=shopify-admin-api-token:latest,EMAIL_API_KEY=email-api-key:latest
```

`--allow-unauthenticated` is required — Shopify's webhook and a family's browser both need to
reach this service without a Google-issued auth token. The service is still safe: every webhook
route checks Shopify's HMAC signature, every `/api/v1/*` route is session/CSRF-checked, and the
legacy `/admin/*` bearer routes check `ADMIN_TOKEN` (`backend/src/router.ts`,
`backend/src/handlers/admin.ts`). `APP_ORIGIN` matters for two separate reasons: it's the one
origin `/api/v1/*` answers CORS for at all (`backend/src/router.ts#corsHeaders` — unset means no
browser can use the API), and it's baked into every email link (`/login`, `/claim?token=...`),
so it must be set to the PUBLIC FRONTEND's own URL (Part 2), not this backend's own URL.

`gcloud run deploy` prints the service's URL — something like
`https://kodomo-ai-backend-<hash>-an.a.run.app`, or your own domain if you map one afterward
(`gcloud run domain-mappings create`). **Save this URL** — Part 2 needs it as
`VITE_FAMILY_API_URL`.

**Sanity check before moving on:**
```sh
curl https://<your-cloud-run-url>/healthz
# expect a bare 200 "ok"

curl -i -X POST https://<your-cloud-run-url>/api/v1/auth/request \
  -H 'content-type: application/json' -H 'origin: https://<your-public-frontend-url>' \
  -d '{"email":"smoke-test@example.com"}'
# expect 200 (AD-13 §5: always the same response, known or unknown email — "no enumeration").
# If EMAIL_API_KEY isn't set yet, the code is only LOGGED (Cloud Run console → Logs), never sent —
# that's the honest not-yet-configured fallback, not a bug.

curl -i -X POST https://<your-cloud-run-url>/api/v1/auth/request \
  -H 'content-type: application/json' -H 'origin: https://evil.example.com' \
  -d '{"email":"smoke-test@example.com"}'
# expect 403 — confirms the CORS/origin check is actually live against the real APP_ORIGIN value.
```

**If you'd rather build/push the image yourself** instead of `--source .` (e.g. to inspect it
first, or wire it into your own CI):
`docker build -t <region>-docker.pkg.dev/<project>/<repo>/kodomo-ai-backend .`,
`docker push` that tag, then `gcloud run deploy kodomo-ai-backend --image <that tag> ...` with
the same `--set-env-vars`/`--set-secrets` flags. The Dockerfile itself doesn't change either
way.

---

## Part 2 — Deploy the public frontend to Cloud Run

**Firebase Hosting is abandoned** (WO-22B: Firebase CLI auth was blocked on the original
deployment machine; the founder never revisited it once Cloud Run worked, and AD-16 §5 makes it
official — Firebase is used only for Firestore rules/indexes now, `firebase.json` carries no
`hosting` block at all). This is a **multi-page static site, not a client-side-routed SPA** —
serve it with a plain static file server, never a catch-all rewrite to `index.html` (that would
silently serve the landing page for `/play`, `/legal/privacy`, etc.). `Dockerfile.frontend`
already does this correctly (`serve`, no `-s`/`--single` flag) — see its own header comment.

**The EXISTING service name is `kodomo-ai`** (this repo's own frontend service, already live —
never `kodomo-ai-frontend`; nothing in this runbook or the CI/CD pipeline below ever creates a
second service).

### Normal path — CI/CD, no manual commands

Once the one-time setup below has been done, **a normal push to the production branch is the
entire deploy process** — `.github/workflows/ci.yml`'s own `deploy-frontend` job runs the full
gate/test suite, builds `Dockerfile.frontend`, pushes it to Artifact Registry, deploys it to
`kodomo-ai` with `--no-traffic`, smoke-tests the candidate revision against the exact routes
listed below, and only THEN shifts production traffic to it. A failed test/gate/build/smoke-test
never touches production — the previous revision keeps serving 100% of traffic the whole time,
and stays available afterward for an instant rollback (`gcloud run services update-traffic
kodomo-ai --region asia-northeast1 --to-revisions=<previous-revision>=100`). See "CI/CD one-time
setup" below for what the Founder does once to enable this.

### Manual path — first bootstrap, or emergency-only

Before the pipeline exists (or if GitHub Actions itself is down and something urgent needs
shipping), the equivalent manual command:

```sh
# VITE_FAMILY_API_URL (Part 1's URL) and VITE_SHOPIFY_PRODUCT_URL are BUILD ARGS, not container
# env vars — Vite inlines import.meta.env.* into the static bundle at build time
# (src/family/api.ts, src/lp/LandingPage.tsx). Neither is a secret (both end up in the public
# bundle regardless) — never store either as a GitHub Actions "secret"; VITE_FAMILY_API_URL is
# resolved live from kodomo-ai-backend's own Cloud Run URL by the CI/CD job below rather than
# hand-typed anywhere, precisely so it can't drift.
gcloud run deploy kodomo-ai \
  --source . \
  --dockerfile Dockerfile.frontend \
  --region asia-northeast1 \
  --allow-unauthenticated \
  --build-env-vars=VITE_FAMILY_API_URL=https://<kodomo-ai-backend-url>,VITE_SHOPIFY_PRODUCT_URL=https://soul-id-2.myshopify.com/products/kodomo-ai-m1
```

`--dockerfile Dockerfile.frontend` is REQUIRED — this repo has three Dockerfiles now
(`Dockerfile` for the backend, `Dockerfile.frontend`, `Dockerfile.admin`), and `gcloud run
deploy --source .` only auto-detects the one literally named `Dockerfile` otherwise (the backend
image — wrong, and the proximate cause of a real production build failure: "TS5083: Cannot read
file '/app/tsconfig.json'", from Cloud Build using `.dockerignore`'s old backend-only exclude
list against a frontend build it never named explicitly; both are fixed now — see `.dockerignore`
and `Dockerfile.frontend`'s own header comments).

Or build/push the image yourself: `docker build -f Dockerfile.frontend -t
asia-northeast1-docker.pkg.dev/kodomo-ai/kodomo-ai/kodomo-ai --build-arg
VITE_FAMILY_API_URL=... --build-arg VITE_SHOPIFY_PRODUCT_URL=... .`, `docker push`, then `gcloud
run deploy kodomo-ai --image <that tag> --region asia-northeast1 --allow-unauthenticated`.

If this is the very first deploy (the `kodomo-ai` service doesn't exist yet at all): **save the
printed URL** and go back to Part 1 to redeploy the backend with `APP_ORIGIN` set to it (a
circular dependency between the two services is normal here). The CI/CD pipeline never needs
this step again once both services exist, since it resolves `VITE_FAMILY_API_URL` live on every
run.

### Sanity check / smoke test

Every real route `vite.config.ts`'s own multi-page `input` map builds — the CI/CD pipeline
checks these seven automatically against the candidate revision before promoting traffic; the
same list to check by hand after a manual deploy:
- `https://<your-site-url>/` — the LP loads, headline + trust banner visible.
- `https://<your-site-url>/play/` — Mission 1-1 is playable as a guest, no login prompt yet
  (client-side `hasAccess` still passes a free mission before any server call — AD-16 §6's real
  gate only engages once `VITE_FAMILY_API_URL` is actually configured, which it now is).
- `https://<your-site-url>/login/` — request a code, confirm the email arrives (needs Part 1's
  `EMAIL_API_KEY` configured) or check Cloud Run logs for the logged code otherwise, log in.
- `https://<your-site-url>/account/` — while logged in, shows the device list and (AD-16 §1) a
  purchase button.
- `https://<your-site-url>/claim/` — with no `?token=` query param, shows the honest "invalid
  link" message rather than an error page (AD-16 §2).
- `https://<your-site-url>/legal/privacy/` and `/legal/tokushoho/` both load.
- An unrelated path (e.g. `/nonsense`) 404s — confirms there's no accidental SPA catch-all
  silently swallowing bad links.

**Before this URL goes anywhere public:** `gate:no-llm` (already green in CI) only checks the
build output has no LLM/API hostnames baked in — it does not check for the two content
caveats already flagged in `docs/work-order-w1.md`: no native-speaker review stamp on Mission
1-1 or the LP copy yet, and the LP's §1A alignment claims + legal pages are still founder-review
drafts. Don't route real traffic here until those are cleared. The LP's own "no account
required" framing (`src/lp/LandingPage.tsx`'s trust banner) is also now stale against the real
AD-15/16 account-first trial model — a parent has to log in before Mission 1-1's own trial
clock can start server-side — and needs a founder-approved copy pass before launch; this runbook
does not silently rewrite marketing copy.

### CI/CD one-time setup (do this once, before the first automated deploy)

`.github/workflows/ci.yml`'s `deploy-frontend` job authenticates to GCP via Workload Identity
Federation — no long-lived JSON key ever stored in GitHub. Run `scripts/bootstrap-gcp-ci.sh`
once (from a machine already `gcloud auth login`'d against the `kodomo-ai` project — the
Founder's own Mac is fine for this ONE-TIME step; it is never needed again afterward, that's the
whole point) to create the deploy service account, the Workload Identity Pool/Provider scoped to
exactly this repo, and the Artifact Registry Docker repository. It prints two values; add them
as GitHub repository secrets (repo Settings → Secrets and variables → Actions):
- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_SERVICE_ACCOUNT_EMAIL`

Optionally also add the (non-secret, public) repository **variable** `VITE_SHOPIFY_PRODUCT_URL`
once the Shopify listing is live — the pipeline runs without it, the LP just keeps its existing
honest "pending" fallback until then.

**ARCHITECT DECISION NEEDED — production branch/trigger:** this repository has no `main` or
other durable release branch. `.github/workflows/ci.yml`'s `deploy-frontend` job currently
triggers on push to `claude/sprint-1-setup-ok4oym` (the branch presumed to be driving today's
live `kodomo-ai`/`kodomo-ai-backend` revisions, per the work order that requested this pipeline)
— a working default, not an invented one, but also not a durable naming convention: a future
session working from a differently-named branch would silently stop triggering production
deploys, and nothing prevents a second branch from also claiming to be "production" later. The
recommended fix is to create a real `main` branch from the current production lineage, retarget
`ci.yml`'s `PRODUCTION_BRANCH` env var to it, and treat `claude/*` branches as ephemeral
work-in-progress branches going forward, same as any other feature branch — but this is a
release-process decision for the Architect/Founder to confirm, not something to silently change
here.

---

## Part 2B — `kodomo-ai-admin`: enable IAP, add the Founder, seed `staff/`

AD-16 §8's staff dashboard — search / family / order+refund / queues / audit log. A THIRD,
separate Cloud Run service; never merged into Part 1 or Part 2's own deploy. **Deployment itself
is now automatic** — the `deploy-admin` CI job (`.github/workflows/ci.yml`) builds
`Dockerfile.admin` and deploys `kodomo-ai-admin` on every push to the production branch, the same
`--no-traffic` / tagged-revision / smoke-test / promote pattern `deploy-backend`/`deploy-frontend`
already use, with `--no-allow-unauthenticated` (IAP is the only intended entry point — nothing
here is ever reachable without it). The four steps below are the ones CI genuinely cannot do —
they need a human with Owner/IAM-admin rights on the Google Cloud project and Shopify admin
account access, and each is a one-time setup, not a per-deploy action:

A staff member's identity here is **their own Google account** (whatever Google sign-in IAP
authenticates them as) — never `info@domo-ai.com` or any other non-Google mailbox; that address is
ナゼホリ's public contact/support address (Part 1), a completely separate thing from "who is
allowed into this dashboard." The Founder's own Google account is whichever one he actually signs
into Google with (Gmail or Workspace) — substitute it for `<FOUNDER_GOOGLE_ACCOUNT>` below.

**1. Enable IAP directly on `kodomo-ai-admin`** (GA since March 2026 — no load balancer needed).
One command per step, run once, in order:
```sh
gcloud services enable iap.googleapis.com --project=<PROJECT_ID>

gcloud beta services identity create --service=iap.googleapis.com --project=<PROJECT_ID>

gcloud run services add-iam-policy-binding kodomo-ai-admin \
  --region=asia-northeast1 \
  --member="serviceAccount:service-<PROJECT_NUMBER>@gcp-sa-iap.iam.gserviceaccount.com" \
  --role="roles/run.invoker"

gcloud run services update kodomo-ai-admin --region=asia-northeast1 --iap
```
The 3rd command grants IAP's own service agent permission to reach `kodomo-ai-admin` — since GA,
Cloud Run actually enforces this (Preview didn't), so skipping it leaves IAP unable to reach the
service at all. Scoped to this one service only, deliberately: the Founder's Google account should
never be able to reach `kodomo-ai` or `kodomo-ai-backend` through this same path. (Console
equivalent for all four: **Security → Identity-Aware Proxy** → find `kodomo-ai-admin` → toggle it
**on** — the console flow enables the API and grants the service agent for you.)

**2. Add the Founder's own Google account.**
Same **Identity-Aware Proxy** page → select `kodomo-ai-admin` → **Add principal** →
`<FOUNDER_GOOGLE_ACCOUNT>` → role **"IAP-secured Web App User"** — or:
```sh
gcloud run services add-iam-policy-binding kodomo-ai-admin \
  --region=asia-northeast1 \
  --member="user:<FOUNDER_GOOGLE_ACCOUNT>" \
  --role="roles/iap.httpsResourceAccessor"
```
IAP is WHO may even reach the app; the `staff/` allowlist below is "may this dashboard actually do
anything" — both are required, neither alone is enough.

**3. Find the real `IAP_AUDIENCE` value — don't guess it.**
The exact `aud` format IAP uses differs by how it's fronting the service (App Engine, a load
balancer's backend service, or this direct Cloud Run integration all differ) and isn't worth
copying from memory. Instead, read it from what Cloud Run actually received: after step 1, visit
the service's own URL once while signed into the granted account (step 2) with `IAP_AUDIENCE`
still unset — the request will 401, and `backend/src/iap.ts` logs exactly one line to Cloud
Logging: `[iap] audience mismatch: received aud="..."` (only the `aud` — never the email or any
other token contents). Copy that value verbatim as `IAP_AUDIENCE`.
```sh
gcloud logging read \
  'resource.type=cloud_run_revision AND resource.labels.service_name=kodomo-ai-admin AND textPayload:"audience mismatch"' \
  --limit=1 --format="value(textPayload)" --project=<PROJECT_ID>
```

**4. Set `IAP_AUDIENCE` for CI, and seed `staff/`.**
```sh
# 4a. Set the IAP_AUDIENCE repo VARIABLE (not a secret — it's not sensitive, just specific to this
#     project) so every future deploy-admin run carries it forward automatically. Console:
#     github.com/DynamicVision2026/kodomo-ai → Settings → Secrets and variables → Actions →
#     Variables tab → New repository variable → name IAP_AUDIENCE, value from step 3 — or:
gh variable set IAP_AUDIENCE --body "<value from step 3>" --repo DynamicVision2026/kodomo-ai
# Then push anything to the production branch (or re-run the latest deploy-admin job) once, so
# the live service actually picks up the new env var — CI doesn't retroactively update a
# service nothing changed for.
```
Setting this variable also switches what `deploy-admin`'s own smoke test checks, starting with the
very next run: before this step, it calls the candidate revision directly with a Cloud-Run-IAM
token and expects an app response (`/healthz` → 200). Once `IAP_AUDIENCE` is set, IAP sits in
front of every request — including that same authenticated call, which would now just get refused
by IAP for reasons unrelated to whether the deploy is actually healthy — so the check instead
becomes "an unauthenticated request to the candidate is refused" (a redirect or 401/403; see the
`deploy-admin` job's own comments in `.github/workflows/ci.yml`). This is expected: it's not a
sign anything broke, it's CI testing the *correct* thing for the state you just put the service in.
**4b. Seed the `staff/` allowlist** — one Firestore doc per staff member, role `viewer` or
`operator`. No UI for this yet (AD-16 §8 doesn't build one) and there is no `gcloud firestore
documents create` command (it doesn't exist) — use the **Firestore console** directly:
Console → Firestore Database → **Data** tab → **Start collection** → collection ID `staff` →
document ID **exactly** `<FOUNDER_GOOGLE_ACCOUNT>`, all lower-case (the backend looks the doc up by
the lower-cased email it verifies from the IAP JWT's own `email` claim — `backend/src/iap.ts`
trims and lower-cases it before the lookup, so the *document ID* is the only place case has to be
gotten right by hand) → add field `role` (type `string`) = `operator`.

**Sanity check (Founder, on his own device — work order §5's own acceptance list):**
- Visiting the service's own URL while NOT logged into the granted Google account redirects to
  Google sign-in (IAP's own behavior) — never shows any dashboard content. A different,
  non-granted Google account is refused the same way.
- Logging in as a granted-but-unseeded account (no `staff/` doc yet) reaches the dashboard shell
  but shows "アクセス権を確認できませんでした" — confirms the allowlist check is live, not just
  IAP alone.
- Once seeded, `検索`/`キュー`/`監査ログ` all load; searching `info@domo-ai.com` finds the family,
  its profiles, trial, the Module 1 entitlement (with its granted date) and per-module
  `firstPaidUseAt`; an `operator` role sees the real (unmasked) email and can act — every
  mutating action (resend, bind, change email, grant/revoke, sign out devices) opens a required
  reason field first and appears in the audit log; a `viewer` role sees masked data and no
  mutating controls at all.
- Order #1006 shows `binding = token` — recording a test refund request there freezes an
  eligibility snapshot (days since payment, whether the paid lesson was opened first) that
  never silently recomputes afterward, plus a direct link to open the order in Shopify admin.

---

## Part 2C — Custom domain: domo-ai.com

Connects `https://domo-ai.com` (and `https://www.domo-ai.com`, redirecting to it) to the
existing public frontend service (`kodomo-ai`). **No load balancer, no second Cloud Run service,
and no new reverse-proxy code are needed** — `backend/server/frontendIndex.ts` (Part 2's own
"Architect decision, post-incident" server) already serves every real route AND reverse-proxies
`/api/*` to `kodomo-ai-backend` from ONE service. Mapping a domain straight to `kodomo-ai` is
therefore enough to make `/`, `/course/`, `/course/beginner/`, `/login/`, `/account/`, `/claim/`,
the legal pages, and `/api/*` all work at `https://domo-ai.com` in one step.

This is a real-world, external step (DNS + a Google-verified domain) that only someone with
`gcloud` access to the `kodomo-ai` project AND admin access to the お名前メール control panel for
`domo-ai.com` can actually carry out — no session working in this repo can run these commands or
edit that DNS zone itself. The commands below are exactly what to run.

### 1. Verify domain ownership (one-time, if not already done)

Cloud Run refuses to map a domain it can't confirm you own. If `domo-ai.com` isn't already
verified under this Google Cloud account:
```sh
gcloud domains verify domo-ai.com
```
This opens Google Search Console and walks through verification (usually a TXT record — a
temporary one, only for proving ownership, not part of the permanent DNS set below). Skip this
step if `gcloud run domain-mappings create` below doesn't complain about ownership.

### 2. Create the domain mappings

```sh
gcloud run domain-mappings create --service=kodomo-ai --domain=domo-ai.com --region=asia-northeast1
gcloud run domain-mappings create --service=kodomo-ai --domain=www.domo-ai.com --region=asia-northeast1
```
Both point at the SAME service — `www` is not a separate deploy. (If either command errors that
domain mappings aren't supported in `asia-northeast1`, its own error message names the region(s)
that do support them; re-run with that region instead — the mapping is a routing resource,
independent of which region actually runs the service's containers.)

Each command prints the DNS records Cloud Run needs for that exact hostname — **treat that
printed output as the authoritative source**, not the table below, since Google can change the
exact IP set over time. As of this session, a root-domain mapping (`domo-ai.com`) asks for 4 A
records and 4 AAAA records, and a subdomain mapping (`www.domo-ai.com`) asks for 1 CNAME:

| Type | Name | Value |
|---|---|---|
| A | `@` (domo-ai.com) | `216.239.32.21` |
| A | `@` (domo-ai.com) | `216.239.34.21` |
| A | `@` (domo-ai.com) | `216.239.36.21` |
| A | `@` (domo-ai.com) | `216.239.38.21` |
| AAAA | `@` (domo-ai.com) | `2001:4860:4802:32::15` |
| AAAA | `@` (domo-ai.com) | `2001:4860:4802:34::15` |
| AAAA | `@` (domo-ai.com) | `2001:4860:4802:36::15` |
| AAAA | `@` (domo-ai.com) | `2001:4860:4802:38::15` |
| CNAME | `www` | `ghs.googlehosted.com.` |

**Web records only** — add exactly these in お名前メール's DNS panel, and do not touch the
existing MX, DKIM, Return-Path (CNAME under `pm-bounces.` or similar), or DMARC (`_dmarc.`)
records already there for mail. They're different record names/types (mail records live at `@`
MX and various `_domainkey`/`pm-bounces`/`_dmarc` subdomains, none of which collide with the A/
AAAA/CNAME rows above) — Postmark's sending domain for `no-reply@domo-ai.com` depends on those
staying exactly as they are.

### 3. Wait for propagation, then verify

```sh
gcloud run domain-mappings describe --domain=domo-ai.com --region=asia-northeast1 --format='value(status.conditions)'
gcloud run domain-mappings describe --domain=www.domo-ai.com --region=asia-northeast1 --format='value(status.conditions)'
# both should show a "Ready" condition True once DNS has propagated and Google has issued the
# managed TLS certificate — this can take anywhere from minutes to a few hours.

dig +short domo-ai.com A
dig +short www.domo-ai.com CNAME
curl -s -o /dev/null -w '%{http_code}\n' https://domo-ai.com/          # expect 200
curl -s -o /dev/null -w '%{http_code}\n' https://www.domo-ai.com/      # expect 200 (will 301 once the app-level redirect below is live)
```

### 4. Only THEN flip the app's own canonical-origin config

This session has already prepared (in this repo, as an unpushed local commit) the one-line
config change this needs: `.github/workflows/ci.yml`'s `deploy-frontend` job's `CANONICAL_HOST`
and `deploy-backend`/`deploy-admin`'s `CANONICAL_ORIGIN` both switch from the `*.run.app` URL to
`https://domo-ai.com` (keeping the old `*.run.app` origin listed in `APP_ORIGINS`, the CSRF
allowlist, so it isn't suddenly rejected — see that file's own comments). **Deliberately not
pushed yet** — a normal push to the production branch deploys immediately, and
`backend/server/frontendIndex.ts`'s `canonicalRedirect` would then force-redirect every visitor,
including everyone currently on the `*.run.app` URL, to `domo-ai.com` — which is exactly the
outage this ordering avoids: pushed before step 3 confirms `Ready`, this would 301 the entire
live site toward a domain that doesn't resolve yet.

Once step 3's checks are green, say so — that's the signal to push this held commit and let CI's
own `deploy-frontend`/`deploy-backend`/`deploy-admin` jobs redeploy with the new canonical origin
on the next run.

### 5. `www` → apex redirect — no extra config

Mapping `www.domo-ai.com` to the same `kodomo-ai` service is deliberately all that's needed: once
`CANONICAL_HOST=domo-ai.com` is live (step 4), `canonicalRedirect` 301s ANY other Host header —
`www.domo-ai.com` included — to `domo-ai.com`, path and query preserved. No separate redirect
rule, no load balancer, no registrar-side "domain forwarding" product.

### 6. The `*.run.app` URL as a fallback

The same mechanism means the old `*.run.app` URL keeps *resolving* (Cloud Run never stops serving
its own default hostname alongside a mapped custom domain) — a visit there 301s to `domo-ai.com`
rather than 404ing or going dark. That's a real trade-off, not a true independent fallback: if
`domo-ai.com`'s own DNS ever broke, the `*.run.app` redirect target would be unreachable too, so
it wouldn't help in exactly that failure mode. The alternative — leaving `*.run.app` fully,
independently live (no redirect) — is the two-hostname architecture `frontendIndex.ts`'s own
`canonicalRedirect` exists to CLOSE (its header comment: a real production incident traced to
exactly that). This runbook keeps the redirect and treats "still resolves, redirects you to the
live site" as the fallback — flag it back if a stronger, independent fallback matters enough to
reopen that trade-off.

### 7. Order-status page's "アプリを開いて学習を始める" button (manual, Shopify Admin)

Outside this repo entirely — nothing in `backend/src/shopify.ts`/`purchaseIntents.ts` builds or
stores this link; Shopify generates the order-status page, and this specific button was added to
it by hand (it isn't a stock Shopify element — "return to store" is the closest built-in
equivalent, but this button's own Japanese label means it was custom-added, most likely as a
checkout-editor block or a snippet of custom Liquid/HTML on the Thank-you/Order-status page).
This session cannot open Shopify Admin itself, so here's the exact click path for both ways that
button is normally added — use whichever matches what's actually there:

- **If it's a checkout-editor block** (most likely on Shopify's current checkout):
  1. Shopify Admin → **Settings** → **Checkout**.
  2. Click **Customize** next to the checkout — this opens the checkout editor.
  3. In the page selector at the top (Checkout / Thank you / **Order status**), switch to
     **Order status** — this button only needs to change here, not on the Thank-you page, unless
     the same button also appears there (check both).
  4. Click directly on the "アプリを開いて学習を始める" button in the preview to select its block.
  5. In the right-hand settings panel, find its **Link**/**URL** field and replace whatever is
     there now with `https://domo-ai.com/login` (the `/login` path, not just the bare domain —
     item 7's ask is specifically the login page, not the marketing landing page).
  6. **Save**, then open a real (or test) order-status page and click the button to confirm it
     lands on `/login`.
- **If it's custom Liquid/HTML** (only if no such block exists in the checkout editor above):
  1. Shopify Admin → **Settings** → **Checkout** → scroll to **Order status page additional
     scripts** (a free-text HTML/Liquid/JS box at the bottom of that settings page).
  2. Find the `<a href="...">アプリを開いて学習を始める</a>` (or similar) markup there and change
     its `href` to `https://domo-ai.com/login`.
  3. **Save**, then re-check a real order-status page the same way as above.

---

## Part 2D — Custom domain: nazehori.beyondculture.ai (WO-C10, 2 Dec 2026)

domo-ai.com's registration expired. The Architect decided to move ナゼホリ to
`nazehori.beyondculture.ai` today rather than wait for renewal; the other two products sharing
this DNS zone (視点レンズ, つまずきマップ) already moved to `lens.`/`tsumazuki.beyondculture.ai` the
same night, each in its own GCP project — this repo only ever touches its own mapping. The old
`domo-ai.com`/`www.domo-ai.com` Cloud Run domain mappings on this service (Part 2C above) are left
exactly as they are — **not deleted, not repointed** — so they come back by themselves once the
Founder renews the domain; `CANONICAL_HOST`'s own redirect (step 5/6 below, same mechanism as
Part 2C) will then 301 a `domo-ai.com` visit to the new canonical host, the same way it already
301s a `*.run.app` visit today. Same process as Part 2C, same reasoning throughout — only the
target domain differs.

### 1. Create the domain mapping

```sh
gcloud run domain-mappings create --service=kodomo-ai --domain=nazehori.beyondculture.ai --region=asia-northeast1
```
`beyondculture.ai` is already verified in the Founder's Google account (a different project's
earlier verification covers the whole apex domain) — step "verify domain ownership" from Part 2C
should not be needed here; if `gcloud` disagrees, follow that section's own instructions, just for
this domain. Only the frontend service (`kodomo-ai`) needs a mapping: the backend
(`kodomo-ai-backend`) and admin (`kodomo-ai-admin`) are each addressed directly by their own
stable `*.run.app` URL (resolved live at deploy time — `BACKEND_URL`/IAP's own audience), never by
a custom domain, and that does not change here.

This prints the DNS record Cloud Run needs — **treat that printed output as authoritative**, not
any record set elsewhere in this doc. As of Part 2C's own session, a subdomain mapping asked for
one CNAME; expect the same shape here (`nazehori` → `ghs.googlehosted.com.`), but confirm against
the real command output.

### 2. Founder: add the DNS record at GoDaddy

Add exactly the record the command above printed — almost certainly a single CNAME,
`nazehori` → `ghs.googlehosted.com.`, TTL as GoDaddy defaults to. **Never edit or delete any of
the other 39 existing records in this zone** — Shopify email DKIM, the site's own A/AAAA records
for the apex, MX, SPF, DMARC, the `lens`/`tsumazuki` CNAMEs from tonight's other two moves, none of
it collides with a new `nazehori` subdomain record, and none of it should be touched regardless.

### 3. Wait for propagation, then verify

```sh
gcloud run domain-mappings describe --domain=nazehori.beyondculture.ai --region=asia-northeast1 --format='value(status.conditions)'
# expect a "Ready" condition True once DNS has propagated and Google has issued the managed TLS
# certificate — minutes to a few hours.

dig +short nazehori.beyondculture.ai CNAME
curl -s -o /dev/null -w '%{http_code}\n' https://nazehori.beyondculture.ai/   # expect 200
```

### 4. Only THEN flip the app's own canonical-origin config

Same ordering hazard Part 2C already documents, same fix: the config change (this repo's own
`.github/workflows/ci.yml` — `deploy-frontend`'s `CANONICAL_HOST` and `deploy-backend`/
`deploy-admin`'s `CANONICAL_ORIGIN`, both now `nazehori.beyondculture.ai`) must not reach
production until step 3 above confirms `Ready` — pushed too early, `canonicalRedirect` would
301 every visitor (including everyone currently on the `*.run.app` URL) to a domain that doesn't
resolve yet, which is the exact outage this ordering avoids. The PR carrying this change says so
explicitly and should not be merged until that's confirmed.

### 5. `www` → apex, and the `*.run.app` fallback

No `www.nazehori.beyondculture.ai` mapping was created — nothing in this migration asked for one,
and the original `www.domo-ai.com` mapping already demonstrates the pattern if it's ever needed.
The `*.run.app` URL keeps resolving and redirecting to the new canonical host, same trade-off
Part 2C's own step 6 already describes.

### 6. Postmark (Step B) — must complete before relying on email

Separately from the domain mapping above: `beyondculture.ai` must be added and verified as a
sender domain in Postmark (DKIM + Return-Path records, given to the Founder to add at GoDaddy —
same "do not touch the other 39 records" rule as step 2) before `EMAIL_FROM`/`EMAIL_REPLY_TO` in
`ci.yml` are allowed to actually go live pointing at `no-reply@beyondculture.ai`/
`info@beyondculture.ai` — sending from an unverified domain fails or lands in spam, and this is
exactly the login-code email the whole product depends on. Do not promote the code PR's deploy
until this is confirmed, even if the domain mapping above is already `Ready`.

---

## Part 3 — Shopify: webhooks, purchase-intent variant, real order test

AD-14/AD-16 replaced the original unlock-code design's Shopify Flow / metafield / custom-email
approach entirely — the backend now sends its own emails directly (`backend/src/email.ts`) and
binds a purchase to a family via a token, an existing account's email, or a claim link
(`backend/src/handlers/webhook.ts`, AD-16 §1/§2). `docs/task7-shopify-backend-runbook.md`'s own
Flow/metafield steps no longer apply — do not follow them.

1. **Product listing.** Create (or confirm) the product with **SKU `kodomo-ai-m1`** — must
   match `backend/src/shopify.ts`'s `SKU_TO_MODULE_IDS` key exactly, this is the entire
   isolation mechanism (exact SKU only, never a title/prefix match — AD-14). ¥4,980, household
   licence (profiles capped at 3 — AD-15). Products A-D (`KD-*`, `SOULID-*`) need zero changes;
   the webhook writes nothing at all for an order that doesn't include `kodomo-ai-m1`. The
   refund-window wording (AD-16 §7: 10-day voluntary window, contingent on whether paid content
   was actually opened) is still pending final legal copy — don't publish specific refund terms
   on the product page yet.
2. **Record the variant ID** — `backend/server/buildEnv.ts` reads `SHOPIFY_VARIANT_IDS` as a
   JSON map (`{"m1":"<numeric variant id>"}`), needed for the purchase-intent cart permalink
   (AD-16 §1, `POST /api/v1/purchase-intents`) to point at a real product. Set it on the
   backend service:
   ```sh
   gcloud run services update kodomo-ai-backend --region asia-northeast1 \
     --update-env-vars=SHOPIFY_VARIANT_IDS='{"m1":"<the real numeric variant id>"}'
   ```
   Until this is set, the "purchase" button on `/account` answers `not_configured` rather than a
   broken link — a direct storefront purchase (no purchase-intent token) still works either way.
3. **Orders webhook.** Admin → **Settings → Notifications** → **Webhooks** → **Create webhook**:
   - Event: **Order payment** (`orders/paid`) — not `orders/create`.
   - Format: JSON.
   - URL: `https://<your-backend-cloud-run-url>/webhooks/shopify/orders-paid` (Part 1).
   - Save — Shopify shows a **signing secret once**. That's the real value for
     `SHOPIFY_WEBHOOK_SECRET`:
     ```sh
     echo -n "<the real signing secret>" | \
       gcloud secrets versions add shopify-webhook-secret --data-file=-
     gcloud run services update kodomo-ai-backend --region asia-northeast1   # picks up the new version
     ```
4. **Refunds webhook.** Same Notifications page, a second webhook:
   - Event: **Refund create** (`refunds/create`).
   - URL: `https://<your-backend-cloud-run-url>/webhooks/shopify/refunds-create`.
   - Same signing secret as step 3 (Shopify signs every webhook on the store with the one
     secret shown when notifications were first configured — confirm this in the Shopify docs
     for your API version before assuming it, rather than guessing).
5. **Test each webhook without a real order.** Shopify Admin → each webhook's detail page →
   **Send test notification**. This uses placeholder SKUs (not `kodomo-ai-m1`), so it proves
   the backend responds `200` and writes nothing — it will NOT bind or grant anything (the SKU
   won't match the allowlist, which is correct, not a bug).
6. **Test with a real order** (the actual proof): have a parent log in on the public frontend
   FIRST (Part 2's `/login`), then buy the product for real using the purchase-intent link from
   their own `/account` page → confirm the webhook fired (Cloud Run console → `kodomo-ai-backend`
   → **Logs**, or `gcloud run services logs read kodomo-ai-backend`) → confirm the "モジュール1が
   使えるようになりました" email arrived and the module unlocked on `/account`/`/play`. Then, as a
   SECOND real order, buy directly from the storefront with NO purchase-intent link and an email
   that has never logged in before → confirm it lands in `awaiting_claim` (visible in
   `kodomo-ai-admin`'s Queues page, Part 2B) and the "ご購入の受け取り" claim email arrives with a
   working `/claim?token=...` link. Issue a real refund on one of the two test orders afterward →
   confirm the entitlement is revoked (account/progress must remain untouched — AD-16 §7).
**Verifying a purchase from Cloud Shell, without opening Firestore.** Post-launch-check
(Founder): every `orders/paid`/`refunds/create` call that reaches a decision now ends with one
`[order] order=<id> binding=<token|email_match|claim|admin|none> family=<sha256, first 16 hex
chars, never the raw id> entitlement=<granted|duplicate|revoked|awaiting_claim|needs_review>
email_sent=<yes|no>` line in Cloud Logging (`backend/src/handlers/webhook.ts`'s own
`logOrderProcessed` — fires on a fresh order AND on every later idempotent replay, so a stale
Shopify retry after staff have since bound the order some other way still shows the CURRENT
state). No personal data in it — no email, no raw family id — so it's safe to paste into a
support thread. Install a one-line Cloud Shell alias once, in whichever shell config Cloud Shell
persists for you (e.g. `~/.customize_environment` or `~/.bashrc`):
```sh
cat >> ~/.bashrc <<'EOF'
nz() {
  if [ "$1" = "order" ] && [ -n "$2" ]; then
    gcloud logging read \
      'resource.type="cloud_run_revision" resource.labels.service_name="kodomo-ai-backend" textPayload:"[order] order='"$2"' "' \
      --project=kodomo-ai --limit=20 --format='value(textPayload)' --freshness=7d
  else
    echo "usage: nz order <shopify-order-id>" >&2
    return 1
  fi
}
EOF
source ~/.bashrc
```
Then `nz order 7215074017528` prints every `[order]` line Cloud Logging has for that order, newest
first — no `gcloud firestore` / Firestore console needed for a routine "did this purchase bind"
check.

8. **Confirm isolation held.** Check products A-D's own confirmation/shipping emails are
   byte-for-byte unchanged, and that nothing about their orders looks different — nothing in
   this integration ever calls the Admin API for a non-`kodomo-ai-m1` order, but this is the
   step that actually proves it against your real store, not just the tests that prove it
   against fakes.

9. **Order confirmation email — check `kodomo-ai-m1`'s own branding, not just the other
   products' (manual, Shopify Admin).** Found live (1 Oct 2026): a real `kodomo-ai-m1` order's
   "ご注文内容の確認" email came through using another product's branding (漢字でんしゃ's
   記念乗車券／わたしのれっしゃ号／でんしゃに乗る！copy), not ナゼホリ's. This confirmation
   email is Shopify's own **Order confirmation** notification
   (Admin → **Settings → Notifications → Order confirmation**) — one shared Liquid template for
   every product in the store; nothing in this repo sends it, builds it, or can scope it
   (`backend/src/email.ts` only ever sends the LOGIN/activation/claim emails, never the
   Shopify-native purchase receipt — see its own doc comments).

   The 漢字でんしゃ copy is almost certainly sitting in that template as a plain, unconditional
   block (not generated per-product by Shopify itself, which only auto-renders the real line
   item name/image/price) — that's why it shows on every order regardless of what was bought.
   Fix: open **Settings → Notifications → Order confirmation**, find that block
   (search the template for "記念乗車券" or "わたしのれっしゃ号" to locate it fast), and wrap it
   in a per-SKU condition using this ready-to-paste pattern — drop it in at the same spot,
   keeping your existing 漢字でんしゃ HTML as-is inside its branch and filling in the ナゼホリ
   branch (the ★-marked lines are the only ones you need to write; everything else is
   copy-paste):

   ```liquid
   {% assign has_nazehori = false %}
   {% assign has_other_product = false %}
   {% for line_item in line_items %}
     {% if line_item.sku == 'kodomo-ai-m1' %}
       {% assign has_nazehori = true %}
     {% else %}
       {% assign has_other_product = true %}
     {% endif %}
   {% endfor %}

   {% if has_nazehori %}
     <!-- ★ ナゼホリ branding — replace with real ナゼホリ marketing copy/images -->
     <p>この度は「ナゼホリ」入門コースをご購入いただき、ありがとうございます。</p>
     <p>下記のリンクからログインして、レッスンをはじめてください。</p>
     <p><a href="https://domo-ai.com/login">https://domo-ai.com/login</a></p>
   {% endif %}

   {% if has_other_product %}
     <!-- ★ existing 漢字でんしゃ block — move your CURRENT unconditional copy here unchanged,
          e.g. the 記念乗車券／わたしのれっしゃ号／でんしゃに乗る！section as it is today -->
   {% endif %}
   ```

   This handles a mixed cart (both blocks show if someone somehow buys both) without needing to
   know Shopify's exact internal variable names beyond the standard `line_items`/`line_item.sku`
   every Shopify notification template exposes. After saving, use **Preview** (top-right of the
   template editor) with a real `kodomo-ai-m1` order, then **Send test** to your own inbox, to
   confirm the ナゼホリ block shows and the 漢字でんしゃ block doesn't — then repeat for a real
   漢字でんしゃ order to confirm the reverse. Step 8 above already covers confirming products A-D
   stay fully unaffected once this is edited.

10. **Product catalog listing — remove the 準備中 badge before go-live (manual, Shopify
    Admin).** The `kodomo-ai-m1` card on the store's own multi-product catalog page still shows
    a "準備中" (not yet available) badge as of 1 Oct 2026 — a real customer who lands there
    (e.g. from the storefront nav, not a direct product link) sees the product marked not
    available even though checkout itself works. This badge comes from one of two places —
    check both, in this order, since either alone can cause it:
    1. **A product tag.** Admin → **Products** → open **kodomo-ai-m1** → right-hand side,
       **Tags** field. If a tag like `準備中` / `coming soon` / `sold-out` (or similar) is there,
       remove it and **Save** — most Japanese Shopify themes drive a "準備中" catalog badge
       directly off a tag like this, not off inventory at all.
    2. **Inventory/availability, if step 1 shows no such tag.** Same product page →
       **Inventory** section → confirm **Track quantity** is either off, or on with a real
       quantity greater than 0; if "Track quantity" is on and quantity is 0, also check
       **Continue selling when out of stock** — if that's off, a 0-quantity product shows as
       unavailable/"sold out" on the catalog card, which some themes also label 準備中. Also
       confirm the product's own **Sales channels** (bottom-right of the same page) includes
       **Online Store** — a product excluded from that channel can show as unavailable or not
       appear at all. Fix whichever of these is the actual cause, **Save**, then reload the
       public catalog page (not just the product page — Shopify caches catalog pages briefly)
       to confirm the badge is gone.

**Items 7, 9 and 10 above are all Shopify storefront/template/catalog configuration this repo
has no code path to reach — `backend/src/shopify.ts`'s `ShopifyOrderPayload`/webhook handlers
only ever READ a completed order, never touch the checkout UI, the order-status page, Shopify's
own notification templates, or product-listing badges. Each needs a Shopify Admin action before
flip, not a code change; this runbook is where to track them until they're confirmed fixed.**

---

## Part 4 — Content pipeline: inject API keys, run Task 1

**Independent of Parts 1-3** — do this whenever, in parallel if you like. This produces real
Mission content (replacing/joining the one hand-authored `bread` topic); it has no dependency
on the backend or Shopify. It also does not run inside the Cloud Run service — the pipeline is
a separate CLI tool (`pipeline/`), never bundled into the backend's Docker image.

### 4.1 — Keys

Set these as actual environment variables in whatever machine/session runs the pipeline (a
`.env` file only works if the tool loading it is actually reading from this same filesystem —
if you're doing this from a fresh Claude Code session or your own terminal, export them there
directly):

| Variable | Powers | Get it from |
|---|---|---|
| `ANTHROPIC_API_KEY` | `01_research.ts` (Claude + web search), `03_render.ts` (Claude render) | console.anthropic.com |
| `DEEPSEEK_API_KEY` | `02_crosscheck.ts`, `05_entail.ts`, `tag_audit.ts` (default second-opinion provider as of this sprint) | platform.deepseek.com |

`DEEPSEEK_API_KEY` is the default now (`pipeline/lib/secondOpinion.ts`); set
`CROSSCHECK_PROVIDER=openai` and `OPENAI_API_KEY` instead if you'd rather use GPT-4o for that
role — both are supported, nothing else in the pipeline changes either way.

If you'd rather run the pipeline from a GCP-hosted environment (a Cloud Build job, a Cloud Run
Job, a Compute Engine box) instead of a laptop, you can store these two keys in Secret Manager
the same way Part 1 stores the backend's secrets and load them into that environment's own
process — `backend/server/secrets.ts`'s `loadMissingSecrets()` helper is generic (it takes a
list of secret names) and would work for this too, though nothing currently calls it from the
pipeline scripts; that's a small addition if you want it, not something this pass built.

### 4.2 — Run the pipeline, one topic at a time

```sh
# 1. Research: drafts 4-6 atomic claims with sources, all status: pending. Never auto-approves.
npx tsx pipeline/01_research.ts <topic-slug> "<question in Japanese>"
# writes src/modules/m1/topics/<topic-slug>/facts.yaml

# 2. Cross-check: a DIFFERENT model (DeepSeek by default) re-verifies each claim against its
#    source, writes a verdict. Never changes status — flags only.
npx tsx pipeline/02_crosscheck.ts <topic-slug>
```

### 4.3 — Gate 1: approve the claims (manual — no review tool exists yet)

This was flagged as a TODO in `docs/work-order-w1.md` Task 1.3 ("a one-screen CLI or markdown
checklist") and was never built. Right now, Gate 1 is: open
`src/modules/m1/topics/<topic-slug>/facts.yaml` in a text editor, read each claim + its
`crosscheck.verdict`/`note`, and for every claim you approve, hand-edit:

```yaml
status: approved
approvedBy: "<your name>"
approvedAt: "2026-01-15"   # ISO date
```

`03_render.ts` refuses to run (`assertAllApproved`) until every claim in the file is
`approved` — there is no partial-render path, by design.

### 4.4 — Render, lint, entail, tag-audit

```sh
# 3. Render: approved claims -> stage mission JSON. Deterministic shape, model fills text only.
npx tsx pipeline/03_render.ts <topic-slug> --stage 2
# writes src/modules/m1/topics/<topic-slug>/s2.json — refuses to overwrite an existing file.
# (--stage 1 / --stage 3 also work now, Sprint 1-A — Stage 1's own claim count is still a
# placeholder pending its own design spike, see docs/work-order-w2-stage-expansion.md §4.)

# 4. Deterministic lint — already run inside 03_render, but confirm explicitly:
npm run lint:content

# 5. Entailment check: does each line say ONLY what its claim ids support? Flags, never edits.
npx tsx pipeline/05_entail.ts <topic-slug> --stage 2
# exits non-zero ONLY on a "contradicts" verdict — review src/modules/m1/topics/<topic-slug>/entail-report.json

# 6. Tag audit: a second model blind-classifies every follow-up card, flags a mismatch.
npx tsx pipeline/tag_audit.ts <topic-slug> --stage 2
# review src/modules/m1/topics/<topic-slug>/tag-audit-report.json
```

### 4.5 — Gate 2: native-speaker review (manual — also no tooling yet)

Have your native-speaker reviewer read the rendered `sN.json` against the entailment/tag-audit
reports. Once they sign off, add the review stamp directly to that JSON file (matches
`Mission['review']` in `src/engine/types.ts`):

```json
"review": { "by": "<reviewer name>", "date": "2026-01-16" }
```

`gate:claims` only *requires* this stamp when run with `RELEASE=1` (`npm run gate:claims` with
`RELEASE=1` set) — that's the flag that distinguishes "still drafting" from "ready to ship."

### 4.6 — Repeat, then re-deploy

Each new topic/mission needs `main.tsx`'s and/or `module.json`'s `missionOrder` updated to
include it (see `src/shell/missionLibrary.ts#pickNextMission` — Sprint 1-A already made mission
selection stage-generic, so wiring in a second real mission is a content change, not a code
change). Once you have real content ready, commit and push it to the production branch — Part 2's
own CI/CD pipeline builds and deploys it automatically; no manual `gcloud run deploy` needed once
that pipeline exists (Part 2's own manual command is the fallback for before it does).

---

## Final go-live checklist

Pulled from `docs/work-order-w1.md`'s own Sprint DoD — repeated here so it's in the same place
as the deploy steps:

- [ ] Mission 1-1 end to end on iPad Safari, Chrome (Windows/Chromebook), and phone — including
      a private-mode/storage-blocked pass.
- [ ] `RELEASE=1 npm run gate:claims` green (real approved claims + native-review stamps, not
      just the structural gate).
- [ ] Native-review stamp on every shipped mission AND all LP copy (§1A alignment claims
      especially — currently marked "draft, pending native and legal check").
- [ ] Founder's own legal sign-off on `/legal/tokushoho` and `/legal/privacy` (real company
      data is already in, per `src/legal/company.ts` — the review itself hasn't happened).
- [ ] A real ¥4,980 test purchase completes with card, and the module unlocks
      via the purchase-intent path AND the claim-email path (Part 3, step 6 above).
- [ ] Products A-D's own order flow confirmed untouched (Part 3, step 7 above).
- [ ] `docs/spec-v0.5.md` §1A's four "Allowed" alignment sentences get real, stable MEXT source
      URLs (currently literal `#` placeholders in `src/lp/LandingPage.tsx` — this session
      would not guess a specific government URL to cite on a trust-sensitive section).
- [ ] AD-16 §7's refund policy (10-day voluntary window, contingent on paid-content use) gets its
      final server-side wording and Japanese legal copy before any real refund request is
      recorded through `kodomo-ai-admin` — the data model is ready (`OrderDoc.refund`); the
      policy text a family actually reads is not.
- [ ] The LP's "no account required" trust-banner framing is reconciled with the real AD-15/16
      account-first trial model (a parent must log in before Mission 1-1's trial clock can start)
      — founder/legal copy decision, not something this runbook or its code changes silently.

---

## Beginner-course launch (WO-C5/COPY-01) — the two flags, switched together

The 入門コース launch (Playground free, 72-hour trial retired, new landing page/FAQ/emails —
COPY-01) is gated behind exactly two flags, both defaulting to unset/off in every deploy to date.
Flipping only one leaves the site in an inconsistent state (e.g. new marketing copy promising a
free Playground while the backend still enforces the old trial, or vice versa) — **set both to
`1` in the same push/redeploy**:

| Flag | Where | Set via | Controls |
|---|---|---|---|
| `VITE_BEGINNER_LAUNCH` | Frontend build arg (`Dockerfile.frontend`, threaded from `.github/workflows/ci.yml`'s `deploy-frontend` job) | GitHub repo variable `vars.VITE_BEGINNER_LAUNCH` (Settings → Secrets and variables → Actions → Variables) | `/` shows the new landing page instead of the old one (`src/lp/main.tsx`); `src/course/BeginnerCourseApp.tsx`'s own build-flag branch; `/legal/tokushoho/`'s 商品名/refund rows (`src/legal/tokushoho/TokushohoPage.tsx`) |
| `BEGINNER_LAUNCH` | Backend env var (`.github/workflows/ci.yml`'s `deploy-backend` job) | GitHub repo variable `vars.BEGINNER_LAUNCH` | `isBeginnerLaunchEnabled`/`isCourseAllowedForFamily` (`backend/src/course.ts`) — course visibility + free Playground entry, trial retirement (`backend/src/access.ts`, `backend/src/handlers/units.ts`); the two purchase emails' new copy (`backend/src/email.ts`) |

Both repo variables are unset today, so both env vars resolve to `''` (`!== '1'`) — a no-op.
Setting a GitHub Actions **variable** does not itself trigger a deploy; the next push to the
production branch (or a manual re-run of the latest `deploy-frontend`/`deploy-backend` jobs)
picks it up.

Not required for launch, safe to leave as-is either way:
- `COURSE_PREVIEW_EMAILS` (staff preview access by login email, `info@domo-ai.com` today) — a
  narrower mechanism that keeps working once `BEGINNER_LAUNCH` is on (it's now redundant, not
  broken); remove it whenever staff no longer need a separate preview path.
- `config/course.allowFamilies` (Firestore) — the original per-family allowlist. Once
  `BEGINNER_LAUNCH=1`, `isBeginnerLaunchEnabled` short-circuits before ever reading it.

Separately, manual (Shopify Admin, not a code flag — COPY-01 §4/§7, Founder's own action, text
only): paste the new product title/description, and add the ★ refund sentence as its own
paragraph in Settings → Policies' refund policy (headed 「ナゼホリ入門コースについて」, other
products' terms untouched).

---

## Platform history

Parts 1 and 3 originally targeted Cloudflare Workers + KV; the founder later moved the backend
and webhook deployment target to Google Cloud Run (`backend/` was `worker/` before that — see
`docs/task7-shopify-backend-runbook.md`'s own "Platform history" note for what did and didn't
change in the code itself). Part 2 first documented Cloudflare Pages as a low-effort option,
then Firebase Hosting for one-console consistency, then (WO-22B, once Firebase CLI auth turned
out to be blocked on the deployment machine) Cloud Run — the same static-`serve` packaging this
runbook's own Part 2 now documents, unchanged since.

Separately, AD-13 replaced the entire original product model this document once described: a
single anonymous "redeem a unlock code at `/play/unlock`" flow, issued by Shopify Flow emailing
a metafield-stored code, redeemed against a KV/Firestore code store with a soft per-device cap.
AD-13 through AD-16 replaced all of it with Family Accounts (email OTP login, Firestore-backed
family/profile/session/entitlement records), server-authoritative purchase binding (purchase
intents, claim links — AD-16 §1/§2), and a separate IAP-protected `kodomo-ai-admin` staff
dashboard (AD-16 §8, Part 2B above) — this Part 1/2/2B/3 rewrite reflects that; anything else in
this repo (`docs/task7-shopify-backend-runbook.md` and `docs/work-order-w1.md` in particular)
that still describes the unlock-code flow is describing a system this repo no longer runs.
