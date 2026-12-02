# UAGradeFlow

UAGradeFlow is an academic grading and student management portal for the University of the Assumption. It provides administrator, teacher, and student experiences for enrollment, academic structure, classwork, and grades. It is an existing single-page JavaScript application backed by a Node.js API and Supabase; it is not a new framework rebuild.

## Features present in this repository

- Student enrollment and course/section placement, including section capacity checks.
- Curriculum subject management and subject enrollment display.
- Course and section administration.
- Faculty records, account enrollment, adviser selection, and teaching assignments.
- Teacher dashboard for assigned classwork and grade workflows.
- Student dashboard for the student's own academic information and released grades.
- Administrator dashboard and role-restricted management routes.
- Supabase Auth password login and recovery.
- Grade calculations and transcript/report generation in the browser.

Teaching assignments currently live in `teachers.data.assignments` as JSON. The UI and server treat the subject, section, academic year, semester, and assignment status as a tuple. A database trigger enforces required active fields and duplicate prevention when the integrity migration is applied. This is not a normalized assignment table.

## Technology

- Node.js (the package declares `>=22.9`)
- JavaScript, HTML, and CSS
- Supabase Auth and PostgreSQL/PostgREST
- Vercel static hosting plus a Vercel Node function for `/api/*` when deployed with this repository's `vercel.json`
- Browser libraries loaded from CDNs: Tailwind CSS, Chart.js, jsPDF, and Google Fonts

The app has no npm runtime dependencies. `package-lock.json` is intentionally small.

## Prerequisites

Install Node.js 22.9 or newer, npm, and Git. Create or obtain access to a Supabase project. GitHub and Vercel accounts are needed only to contribute to or deploy the hosted application.

Check local versions in PowerShell:

```powershell
node --version
npm --version
git --version
```

## Local setup (Windows PowerShell)

```powershell
git clone https://github.com/ranranbagsik/UAGradeFlow.git
cd UAGradeFlow
npm ci
Copy-Item .env.example .env
```

Edit `.env` with the project values described below. Apply reviewed SQL migrations in Supabase, then start the app:

```powershell
npm start
```

The package start script uses Node's `--env-file-if-exists` support and runs `server.js` on port 3000 by default. Open `http://localhost:3000`. For deployments where `.env` must be present, `node --env-file=.env server.js` is equivalent. Do not use the local server to validate production RLS.

## Environment variables

| Variable | Required | Purpose and handling |
| --- | --- | --- |
| `SUPABASE_URL` | Yes | HTTPS URL from Supabase Project Settings → API. |
| `SUPABASE_ANON_KEY` | Yes | Supabase anon/publishable key. It is public by design; database policies must still protect data. |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes for current server routes | Private server credential used for profile lookup, privileged account management, and carefully scoped server operations. Keep it only in local `.env` or the hosting provider's server environment. Never put it in browser code or client-visible variables. |
| `PORT` | No | Local Node server port; defaults to `3000`. |
| `TRUST_PROXY_IP_HEADERS` | No | Set to `true` only after confirming the hosting proxy overwrites forwarded client-IP headers. Otherwise the app uses the direct socket address. |
| `APP_BASE_URL` | No for local | Public HTTPS origin used for password recovery redirects. Local default is `http://localhost:3000`; set the deployed origin in production and allow it in Supabase Auth URL Configuration. |
| `ADMIN_EMAIL`, `ADMIN_USERNAME` | Provisioning only | Initial values used by the one-time local administrator setup command; not needed by the running app. |

`.env` and `.env.*` are ignored by Git. The checked-in `.env.example` contains placeholders only.

## Supabase setup

1. Create a dedicated Supabase project for the environment. Use a separate non-production project for security testing.
2. In Project Settings → API, copy the project URL, anon/publishable key, and service-role/secret key to the appropriate server environment variables. The service-role key must never be included in frontend build variables.
3. In the SQL Editor, run `supabase/diagnostics/inspect_schema.sql` and review its output before applying migrations. Existing application tables use an `id` plus `data` JSONB layout; several migrations intentionally fail if the expected schema is absent.
4. Review and apply migrations in filename order. `20261127_profiles_and_login_throttle.sql` creates the profile foundation and shared login throttle; the `20261128` and `20261130` migrations harden the existing academic tables; `20261201_faculty_assignment_access.sql` scopes faculty reads and classwork to assignment tuples; `20261202_assignment_integrity.sql` validates required assignment fields and prevents duplicate active tuples in the existing JSON model. Review every `DROP POLICY` against the live policy list first.
5. Confirm `profiles` has `id` (UUID linked to `auth.users.id`), `email`, `username`, `role`, and `created_at`, and that RLS is enabled. Confirm the profile select policy uses the UUID owner or trusted `app_metadata.role`. Profile writes are reserved for the server.
6. Verify RLS is enabled on the application tables and inspect `pg_policies`. The app's current JSON grade document is one row per student and can contain multiple subject keys; the SQL layer cannot safely filter those JSON keys for teacher reads. Current teacher grade access is mediated by server code using the service-role key. Treat that server as a security boundary and do not claim database-only teacher grade isolation is complete.
7. Create the first administrator using the controlled setup below. Check the Auth user UUID, trusted `app_metadata.role`, and matching `profiles` row before signing in.
8. Configure Auth site URL and allowed redirect URLs for local and deployed origins. Set `APP_BASE_URL` to the exact deployed HTTPS origin before testing recovery.
9. Test administrator, teacher, and student sign-in with synthetic accounts. Do not seed real student information in a development or test project.

Applying migrations changes database authorization. Do not apply them to production until the institution's database owner has checked the live schema, existing policies, and backup/recovery plan.

## Initial administrator provisioning

This is a local operator script; it is not a public endpoint. It refuses an existing profile collision, creates the Auth account with trusted `app_metadata.role=administrator`, inserts a profile with the exact Auth UUID, and verifies the profile afterward. It does not update or promote an existing account.

In a PowerShell terminal, set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in `.env`, then set the intended username and email for this one command:

```powershell
$env:ADMIN_EMAIL = "admin@school.example"
$env:ADMIN_USERNAME = "admin"
npm run provision:admin
Remove-Item Env:\ADMIN_EMAIL, Env:\ADMIN_USERNAME
```

The script prompts for the new password without echoing it. Use the institution's approved password manager. Then verify the account by signing in through the application and confirm its administrator role. If provisioning reports that Auth succeeded but the profile insert failed, inspect both records and reconcile them manually before retrying. Never paste a service-role key or password into an issue, chat, source file, or commit.

## Roles and access

- **Administrator:** manages students, faculty, course/section/curriculum configuration, assignments, and academic records through protected API operations.
- **Teacher:** sees their own faculty record, assigned sections and students, assigned classwork, and only their assigned subject keys in grade views. Grade writes are checked by server-side assignment validation.
- **Student:** sees their own profile/enrollment and grade record. Server routes reject requests for another student ID.

These API controls supplement RLS. The Vercel/Node server uses a service-role key for some data operations, which bypasses RLS; every such route must authenticate the bearer session and enforce the same role and record checks before issuing the privileged query. A service-role query is never evidence that an RLS policy works.

## Running, checks, and tests

```powershell
npm run check
npm test
```

`npm run check` checks syntax for the browser app, server, Vercel entry point, and provisioning script. `npm test` runs the built-in Node test suite for existing grade/UI behavior and mocked server authentication/authorization behavior. These tests do not connect to PostgreSQL and do not verify deployed RLS policies.

GitHub Actions runs `npm ci`, the syntax checks, and the existing test suite on pushes and pull requests targeting `main`. It needs no Supabase secrets. There is currently no live Supabase RLS integration test harness in this repository. To establish RLS behavior, create an isolated Supabase project with synthetic administrator, two teacher, and two student accounts, apply the reviewed migrations, and use role JWTs to exercise SELECT/INSERT/UPDATE/DELETE on each relevant table. Record each expected and actual result. Do not perform destructive policy tests on production data.

## Deployment

The checked-in `vercel.json` rewrites `/api/*` to `api/index.js`; that function calls the shared request handler in `server.js`. Vercel serves the static frontend files from the project root and invokes the API as a Node function. `server.js` also contains a conventional HTTP listener for local development and compatible long-running Node hosts. It is not necessary for Vercel to run that listener.

For Vercel:

1. Import the repository/project and set the root directory to the directory containing this README, `vercel.json`, and `api/index.js`.
2. Add `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `APP_BASE_URL` in Vercel's server environment settings for the intended deployment environments.
3. Set `APP_BASE_URL` to the final HTTPS site origin. Add that origin to Supabase Auth URL Configuration.
4. Deploy a preview first, then exercise login, role restrictions, enrollment, assignments, grades, and password recovery with synthetic accounts.
5. Promote only after the deployment and database changes are reviewed by the authorized owners.

For a separate Node host, run `npm ci` and `npm start`, set the same variables in that host's secret manager, and point the frontend/API domain at the same server or configure a deliberate API base URL and CORS policy. This app currently uses same-origin relative `/api` paths; a split frontend/backend deployment would need an explicit base-URL and CORS change before it is supported.

## Login abuse protection

The login API calls the shared `check_login_rate_limit` database function before profile lookup. It increments separate hashed account and IP counters, limits each account to 10 attempts and each IP to 100 attempts in a rolling 15-minute window, and returns HTTP 429 with `Retry-After` when exceeded. The higher IP allowance reduces lockouts for legitimate users on shared school networks. A successful login clears that account counter; IP throttling remains for the rest of its window. Only keyed SHA-256 digests are stored, using the server-only key as the HMAC secret. Behind a reverse proxy, configure it to replace the forwarded client-IP header so clients cannot spoof it. The migration must be applied before login will succeed; database/RPC failure is fail-closed as HTTP 503. Supabase Auth's own abuse controls should remain enabled as a second layer. The current tests mock the RPC response; actual shared-counter behavior still requires the isolated database test.

## Security and privacy readiness

This is a technical readiness review, not a legal compliance certification under the Philippine Data Privacy Act of 2012 (Republic Act No. 10173), its implementing rules, or NPC guidance.

The application handles or can handle student names, student numbers, email addresses, course/section enrollment, subject enrollment, attendance/classwork, grades, faculty contact and employment information, and Auth account/session data. Store only fields needed for the educational purpose. Do not use real names, grades, or contact details in sample data, screenshots, logs, or issue reports.

Current controls include Supabase Auth instead of application-managed plaintext passwords, trusted Auth `app_metadata` roles, server-side session checks, owner/assignment authorization in API paths, RLS migrations, `.env` ignore rules, generic password failure responses, and the shared login limiter. Known gaps and boundaries:

- Live schema, live RLS, Vercel project settings, and current deployment behavior have not been inspected from this workspace.
- RLS policies have not been tested with real role JWTs. Service-role server paths bypass RLS and therefore need independent route tests and review.
- Grade data is a student-level JSON document, so the database cannot apply subject-level column filtering to teachers. A normalized grade/assessment schema or carefully designed database RPC is needed before direct teacher grade access can be safely granted by RLS alone.
- The code does not establish the institution's retention/deletion schedule, privacy notice, lawful basis, data-subject request process, breach response, or records-disposal approval.
- Verify TLS, provider access controls, backup encryption/retention, audit log coverage, restore procedures, secrets rotation, monitoring, and vendor/data-processing arrangements with the service owners.
- CDN-loaded frontend libraries are external dependencies; review supply-chain controls and availability requirements before production use.

The University's authorized privacy officer and system owner must determine purposes and lawful basis, minimum data fields, retention periods, data-subject processes, incident notification workflow, hosting/vendor agreements, and approval for use with real student records. This README does not invent retention periods or certify compliance.

## Repository map

- `index.html`, `app.js`, `styles.css` — browser application.
- `server.js` — shared API handler and local HTTP server.
- `api/index.js`, `vercel.json` — Vercel API adapter and rewrite.
- `supabase/migrations/` — reviewed schema and RLS changes.
- `supabase/diagnostics/inspect_schema.sql` — read-only schema/policy diagnostic.
- `test/` — mocked Node tests; not live database tests.
- `scripts/provision-admin.js` — one-time local administrator provisioning.
