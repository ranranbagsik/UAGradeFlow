# UAGradeFlow security and production-readiness review

**Updated:** 2026-12-02

**Scope:** Checked-in source, migrations, tests, package configuration, and Vercel adapter. The live Supabase project and Vercel settings were not accessible in this workspace.

## Verified implementation

- Login uses Supabase Auth password grant and validates the Auth UUID, email, and trusted `app_metadata.role` against the server-read profile.
- Login now calls a shared PostgreSQL rate-limit function before profile lookup. The proposed migration stores keyed SHA-256 identifier/IP digests and enforces 10 attempts per account and 100 per IP per 15-minute window, returning 429. RPC failures stop login with 503. Existing Auth generic failure messages are retained.
- `teachers.data.assignments` already stores subject/section offerings with academic year, semester, and status. The 2026-12-01 migration uses that structure in assignment helper functions and limits teacher section, classwork, and student access.
- A 2026-12-02 migration adds a database trigger for required active assignment fields and duplicate tuple prevention without creating a second assignment source of truth. Its preflight must be reviewed against the live records.
- The server checks teacher assignment membership before returning or writing grade subject keys. Grade writes are made through a service-role request after the server merges authorized keys.
- The current RLS policy for `grades` is administrator-only; the server's service-role path bypasses RLS. That is a trust boundary, not evidence of teacher grade RLS isolation.
- A new profile migration creates `profiles` if missing, checks the expected UUID/text columns, adds case-insensitive email/username uniqueness, an Auth foreign key and role constraint, enables RLS, allows owner/trusted-admin reads, and revokes client writes.
- A local interactive provisioning script creates an Auth administrator with trusted app metadata and a matching UUID profile. It rejects profile collisions and does not promote or overwrite an existing account.
- `api/index.js` and `vercel.json` route requests through the shared server request handler as a Vercel Node function. The `server.js` listener is for local or conventional Node hosting.
- GitHub Actions runs install, syntax checks, and the existing test suite on pushes and pull requests to `main`.

## Security and verification boundaries

| Area | Status | Limitation / next action |
| --- | --- | --- |
| Profiles foundation | Implemented; not applied to live database | Run the schema diagnostic, inspect current profile rows and policies, then have the database owner approve and apply migrations. |
| Administrator provisioning | Implemented; not run against Supabase | Apply the profile migration and run locally with a verified admin email/username and hidden password prompt. Sign in afterward. |
| Teaching assignment | Existing JSON assignment model retained; integrity migration added | No duplicate relational table was introduced. The server and SQL helper use the existing model. Migration preflight and trigger have not been run against live data. |
| Teacher/student RLS | Migration present; not live-tested | Use role JWT clients in a separate Supabase project and test SELECT/INSERT/UPDATE/DELETE. Existing schema uses JSONB rows. |
| Teacher grades | Server-side assignment checks present; database-only isolation incomplete | Grade rows hold all subject values in one JSONB object. RLS cannot redact unrelated subject keys. Do not grant direct teacher table reads until the schema or a constrained database RPC supports subject-level isolation. |
| Login rate limit | Shared PostgreSQL implementation added; mocked response test added | Apply migration, test parallel requests, 429 recovery after 15 minutes, shared-IP behavior, and successful account counter reset on an isolated database. No live database was available. |
| Deployment | Repository wiring supports Vercel static files and Node function | The live project configuration, current domain, and successful deployment were not inspected. Verify in a Vercel preview. |
| CI | Workflow added | Workflow has not run from this workspace. Node/npm were not installed in the available shell. |
| Automated tests | Existing tests plus rate-limit mock case | JavaScript syntax was checked. The standard Node test command could not run because `node` and `npm` are unavailable in the shell. No live RLS tests were run. |
| Privacy readiness | Technical risks documented in README | This is not a legal compliance certification. Institutional privacy, retention, breach, vendor, and data-subject processes require the authorized privacy officer/system owner. |

## Database migration caution

The migrations alter authorization policies and introduce a `profiles` foreign key. Existing profiles with duplicate normalized email/username values, invalid roles, missing Auth users, or incompatible columns cause migration failure rather than being rewritten. Review `supabase/diagnostics/inspect_schema.sql`, take an approved backup, inspect existing policies, and apply only in a controlled environment before production.

The new rate-limit migration is a login dependency: until it is installed, login returns a generic server failure (503). This is fail-closed behavior. The rate-limit table holds hashed IP/account keys and currently has no scheduled cleanup task; the database owner should set a retention/cleanup policy and monitor table growth.

## Privacy and operations

Potential personal data includes student names/numbers, email/contact details, enrollment, course/section, attendance/classwork, grades, faculty contact/employment details, and Auth/session identifiers. Use synthetic records for development and tests. Never put student data, passwords, access tokens, or service-role keys in source, logs, screenshots, or issue reports.

Before real student records are used, the institution should confirm purpose and lawful basis, minimum required fields, retention and disposal schedule, access review, encryption and backup controls, recovery process, audit logging, incident response, vendor/data-processing terms, privacy notice, and data-subject request handling. Retention periods must come from institutional policy, not this review.
