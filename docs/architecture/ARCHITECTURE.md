# Jatimetri: Architecture

Jatimetri is a single-page web app for a self-reflection assessment. It has two
deployables:

| Part | Tech | Hosted on | Source |
|---|---|---|---|
| Frontend SPA | React 19, Vite 8, TypeScript, Tailwind 3, shadcn-style UI (Radix) | Cloudflare Pages (`jatimetri`) | `src/`, `public/`, `index.html` |
| API + login receiver | Hono on Cloudflare Workers, D1 (SQLite), R2 | Worker `jatimetri-api`, routed on the same host: `/api/*`, `/masuk-bcb*` | `worker/`, `wrangler.toml` |

Authentication is the **BCB Academy unified login** ("login terpadu", repo
`belajarcarabelajar/bcb`): users log in only at `belajarcarabelajar.com`, which hands
a short-lived signed token to Jatimetri; the Worker then mints its own first-party
session cookie. The SPA never sees a token or key. (Clerk was used until 2026-11-06.)

```
 Browser                      jatimetri.belajarcarabelajar.com                 belajarcarabelajar.com (apex)
 ┌───────────────┐  /masuk-bcb/mulai   ┌───────────────────────────┐  303 /masuk/jatimetri?next&s   ┌──────────────┐
 │ SPA (Pages)   │ ──────────────────▶ │ Worker: state cookie      │ ─────────────────────────────▶ │ login (OTP / │
 │ useSession()  │                     │                           │ ◀───────────────────────────── │ Google), v1  │
 │  GET /api/me  │  cookie             │ /masuk-bcb?t&next&s:      │  303 /masuk-bcb?t=<token>&s    │ token issuer │
 │  /api/*       │ ──────────────────▶ │  state, HMAC, aud, age,   │                                └──────────────┘
 └───────────────┘                     │  burn nonce → session     │──▶ D1: users, assessments, sessions, sso_nonce
                                       │ /api/* (session cookie)   │──▶ R2: reports/<assessmentId>.pdf
                                       └───────────────────────────┘
```

## Frontend

### Routes (`src/App.tsx`)

| Path | Component | Auth | Notes |
|---|---|---|---|
| `/` | `Home` (in `App.tsx`) | no | Landing page |
| `/assessment` | `features/assessment/Assessment` | no | Full-screen, outside `MainLayout` |
| `/dashboard` | `features/dashboard/Dashboard` | no (saving needs sign-in) | Result of the current or a historical attempt |
| `/profile` | `features/profile/Profile` | **yes** (`RequireSession`) | History, delete Jatimetri data |
| `*` | `components/NotFound` | no | |

`src/main.tsx` wires `ThemeProvider` (next-themes, system theme), `I18nextProvider`
and `SessionProvider` (`src/lib/auth`: `useSession()` reads `GET /api/me`; `signIn()` is a
full-page navigation to `/masuk-bcb/mulai?next=…`; `signOut()` posts `/api/logout`).
API calls go through `src/lib/api.ts` (relative same-origin URLs, `credentials: "include"`).
The API must stay on the site's origin: the session cookie is host-only and SameSite=Lax,
so a cross-site API never receives it.
No environment variables are required.

### Assessment flow

- **Question bank:** `src/data/questions/v1-bank.ts`, one linear list of slides
  (`Q-ID-*` identity questions, transitions, `tap-card`, `scale-1-5`, `ranking`,
  `yes-no`, `dropdown`, `text`). Prompts can vary by stage (`prompts.child/teen/adult`)
  and `Q-ID-03` options depend on the stage chosen in `Q-ID-02`.
- **Rendering:** `AssessmentFlow.tsx` shows one slide at a time. Desktop uses
  prev/next buttons; mobile is a vertical carousel (swipe or the "Kembali" button),
  with non-current slides `inert`. `QuestionCard.tsx` renders each input type.
- **State:** `src/store/useAssessmentStore.ts` (zustand + `persist`, key
  `jatimetri-v1-storage` in localStorage) keeps `stage`, `userName`, `answers`
  and `currentSlideIndex`, so a user can resume after a reload.

### Scoring (`src/data/scoring/scoring-matrix.ts`)

`evaluateAnswers(answers, stage)` is a pure function:

1. Skips identity answers (`Q-ID-*`).
2. `scale-1-5` answers ≥ 4 on specific question IDs add 1 point to a tendency.
3. Every string / array answer that exactly matches a keyword in `keywordMap`
   adds 1 point to that tendency.
4. The highest score is the dominant pattern (`"Balanced Individual"` if all are 0);
   up to three tendencies with ≥ 2 points are reported with quality
   Low (< 3) / Medium (3–4) / High (≥ 5).
5. Radar data uses a fixed axis order, `min(100, score × 15 + 20)`.

Six tendencies: Exploration-Oriented, Structured Executor, Human-Centered
Contributor, Creative Maker, Analytical Problem Solver, Adaptive Growth Seeker.
The stage is currently not used in scoring.

### Reports

- `features/dashboard/Dashboard.tsx` renders the result (radar chart via
  Recharts, `SpectrumSlider` per tendency) and a hidden `ReportPDF` layout.
- `features/pdf/generatePDF.ts` rasterises that layout with html2canvas and builds
  the PDF with jsPDF (loaded on demand when the user downloads).
- "Unduh PDF" stays on the device and sends nothing to the server.
  Signed-in users can "Simpan Laporan", which saves only the result
  (`/api/save-attempt`); the app uploads no PDF. Historical reports opened from
  `/profile` are passed through `sessionStorage` (`view-historical-report`) and are
  never re-saved.

### i18n

`src/lib/i18n.ts` (i18next). Indonesian (`id`) is the default and fallback;
English is opt-in through `components/layout/LanguageSwitcher.tsx`, and the choice
is stored in localStorage (`i18nextLng`). Only UI chrome is translated
(`src/locales/{id,en}/translation.json`); questions, tendency descriptions and the
PDF are Indonesian.

## API (`worker/src/app.ts`, entry `worker/src/index.ts`)

- **Login receiver** (`worker/src/auth/`): `bcb-sso.ts` is a dependency-free copy of the
  bcb token v1 contract (`HMAC-SHA256(secret, "bcb-sso|v1|jatimetri|email|exp|nonce")`,
  120 s lifetime, ±30 s skew), verified against bcb's shared fixture
  `sso-v1.fixture.json`. `session.ts` stores only the SHA-256 of the 32-byte cookie token
  (`__Host-jatimetri_sesi`, HttpOnly, Secure, SameSite=Lax, 30 days).
- **Auth:** every `/api/*` route except `/api/logout` requires a live session; otherwise `401`.
- **CSRF:** SameSite=Lax plus an Origin allowlist for non-GET requests (production domain,
  Vite dev/preview ports only when the Worker runs locally, optional `ALLOWED_ORIGINS`); `/api/logout` requires an Origin.
- **Errors:** `app.onError` logs only the error name and returns a generic `500`.

| Method & path | Purpose |
|---|---|
| `GET /masuk-bcb/mulai?next` | Existing session → `next`; else state cookie + 303 to `belajarcarabelajar.com/masuk/jatimetri` |
| `GET /masuk-bcb?t&next&s` | Verify state, token, audience, age; burn nonce; create user + session; 303 to safe `next` (400 on any failure, 503 without secret) |
| `GET /api/me` | `{ email }` |
| `POST /api/logout` | Delete session, clear cookie (204) |
| `POST /api/save-attempt` | Upsert user row, insert an assessment, returns `assessmentId` |
| `GET /api/reports` | The user's assessments, newest first |
| `DELETE /api/assessments/:id` | Delete one owned assessment and its PDF (R2 first, both key layouts, then the row) |
| `POST /api/upload-pdf` | Store a PDF for an owned assessment at `R2://reports/<assessmentId>.pdf` and remove a legacy `<email>/<assessmentId>.pdf` copy |
| `DELETE /api/account` | Delete all Jatimetri data (PDFs in both key layouts, assessments, user row, sessions) and sign out; the BCB account is untouched |

### Data model (D1, `worker/src/db/schema.ts`, migrations in `worker/drizzle/`)

The database is `jatimetri-db`. Until 2026-11-11 it was `inner_potential_db`, the name from
the app's earlier "Inner Potential" days; D1 cannot rename a database, so the data was copied
to a new one (export kept in `~/backups/jatimetri-rename-20261111/`) and the old one deleted.

- `users(id TEXT PK, email, created_at)`; `id` is the normalised BCB email
- `assessments(id TEXT PK, user_id → users.id, stage, dominance_pattern,
  radar_data JSON, tendencies JSON, created_at)`
- `sessions(id_hash PK, email, created_at, expires_at)`, `sso_nonce(nonce PK, expires_at)`
  (`0001_bcb_sso.sql`, idempotent, applied with `wrangler d1 execute`)

Raw answers are sent by the client but **not** stored.

### Report PDFs (R2 `jatimetri-reports`)

Since 2026-12-06 a PDF is stored at `reports/<assessmentId>.pdf`. The assessment id is a random UUID
made by the Worker, and ownership is checked in D1, so no key carries an email (a bucket served publicly
would otherwise list account emails, CWE-200). PDFs written before that sit at the legacy
`<email>/<assessmentId>.pdf`. Nothing new is written there, but every delete path still removes it:
single delete removes both keys, account delete removes the new keys of the user's assessments and
sweeps the `<email>/` prefix, and a re-upload removes the legacy copy. Rolling back to a Worker from
before this change would leave `reports/*` PDFs out of account deletes.

### Clerk-era data (purged 2026-11-11)

The old Worker stored only `users (id)` with the Clerk user id, so no Clerk id maps to an
email and nobody could reach that data after the switch. A normalised BCB email always
contains exactly one `@` (`normalEmail` in `worker/src/auth/bcb-sso.ts`) and a Clerk user id
contains none, so `@` separates the two. On 2026-11-11 the owner approved the purge:
`scripts/purge-clerk-era.ts` exported the database first, then removed 1 Clerk-era user,
1 assessment and its R2 PDF (`<clerkId>/<assessmentId>.pdf`). The export is in
`~/backups/jatimetri-purge-20261111/`. To check that none came back:

```bash
bunx wrangler d1 execute jatimetri-db --remote --command "SELECT (SELECT COUNT(*) FROM users WHERE id NOT LIKE '%@%') AS clerk_users, (SELECT COUNT(*) FROM assessments WHERE user_id NOT LIKE '%@%') AS clerk_assessments"
```

## Configuration

| Variable | Where | Purpose |
|---|---|---|
| `VITE_API_URL` | `.env.local` / Pages build env (optional) | API base URL; default same origin. Only for a same-origin path prefix or local development (the session cookie never reaches another site) |
| `BCB_SSO_RAHASIA` | `.dev.vars` / `wrangler secret put` | Hand-off secret, same value as `SSO_RAHASIA_JATIMETRI` on the BCB apex |
| `ALLOWED_ORIGINS` | Worker vars (optional) | Extra CORS origins |
| `DB`, `REPORTS_BUCKET` | `wrangler.toml` bindings | D1 database, R2 bucket |

Security headers and a report-only CSP for the SPA live in `public/_headers`.

## Tooling

- **Package manager:** Bun (version in `.bun-version`), lockfiles `bun.lock` and
  `worker/bun.lock`.
- **Scripts:** `dev`, `build` (`tsc -b && vite build`), `lint`, `test`,
  `test:coverage`, `worker:dev`, `worker:deploy`, `worker:typecheck`, `worker:test`.
- **Tests:** Vitest + Testing Library (jsdom), colocated `*.test.ts(x)` plus
  `tests/unit/`. Coverage thresholds in `vitest.config.ts`.
- **CI** (`.github/workflows/ci.yml`, on `main`): lint → tests with coverage →
  build → worker type-check → worker tests. No automatic deploy.
- **Deploy:** `scripts/deploy-website.sh` (build + `wrangler pages deploy`) and
  `bun run worker:deploy`.
- **Dependencies:** Dependabot weekly (`.github/dependabot.yml`).
