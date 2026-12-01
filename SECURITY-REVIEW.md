# UAGradeFlow Security and Reliability Review

**Updated:** 2026-11-30  
**Scope:** Source, configuration examples, tests, and checked-in Supabase migrations. The live database and deployment configuration were not available for inspection.

## Confirmed changes in this workspace

- API calls now reject teacher writes to settings, curriculum structure, teacher records, and logs. The log is administrator-only. Teachers retain table-level access to classwork, student records, and grades.
- The Supabase migration applies the same administrator-only restrictions to settings, subjects, courses, sections, and logs.
- The frontend now replaces its cached role and identity with the profile returned by `/api/auth/me` after server verification.
- The settings sync now supports the verified live schema where `settings.id` is an integer identity: it reuses the existing row ID, or omits the ID on first insert so PostgreSQL generates it. The old `default` URL is handled as a compatibility sentinel by the server.
- Teacher state synchronization now skips administrator-only tables so a settings permission denial does not prevent grade and classwork saves.
- Student account deletion now uses an administrator-only server route that verifies the profile/Auth identity, then removes grade and student rows, the profile, and the linked Auth user. The UI no longer reports a local-only deletion as complete.
- Student password reset now uses an administrator-only request endpoint to ask Supabase Auth to email a recovery link. The recovery page accepts the short-lived token from the URL fragment, removes it from the address bar, and forwards a new password to Supabase Auth without storing it in app state.
- Student login no longer trims the password, so valid passwords containing leading or trailing spaces remain intact.
- Auth tests now mock profile lookup and the Auth password grant. They cover normalized email and username lookup, invalid credentials, missing input, UUID mismatches, and invalid or mismatched roles.
- The `.env.example` now identifies the service-role key as server-only and required for profile lookup/account provisioning. It contains a placeholder only.
- Supabase table errors log the HTTP method, allowlisted table, HTTP status, and PostgreSQL/PostgREST code without printing the full response body.

## Findings and remaining limitations

| Severity | File / area | Finding | Status |
|---|---|---|---|
| High | Supabase `settings` table | The supplied live schema shows `id` is an integer identity column, while the original client used the string `default`. This caused the reported `22P02` error. | Fixed in the application: the server resolves the existing row or lets PostgreSQL generate the ID, then returns that ID to the client. Automated tests cover both update and initial insert paths. Live Supabase verification is still required. |
| High | Teacher access to academic tables | There is no teacher-to-section or teacher-to-subject assignment model. Teachers can still read and manage all records allowed by the student, grade, and classwork table policies. | Role-level access is retained to avoid breaking teacher workflows. Per-assignment restrictions require an agreed assignment schema and migration. |
| High | `profiles` and manually created Auth users | The checked-in migrations do not create or populate `public.profiles`. Login requires a matching profile row and trusted `app_metadata.role`; manually adding an Auth user alone is insufficient. | Live profile schema and account setup steps need confirmation. Never use editable `user_metadata.role` for authorization. |
| Medium | Data synchronization | General local-state reconciliation still does not issue deletes for every removed row type. | Student account deletion now has an explicit server endpoint. Other entity deletions are not automatically reconciled because broad reconciliation could erase shared records. |
| Medium | Deployment | The project has a traditional Node HTTP listener and no Vercel function configuration in the inspected directory. | Vercel API deployment is not verified and may require adapting routes to Vercel Functions or choosing a Node server host. |
| Medium | Password reset deployment configuration | Recovery links redirect to `APP_BASE_URL` (defaults to local development origin). | Set `APP_BASE_URL` to the deployed HTTPS origin and add that exact root URL to Supabase Auth's allowed redirect URLs before using reset emails in production. |
| Low | `index.html` | Third-party libraries are loaded from CDN URLs without Subresource Integrity. | Existing scripts and versions are pinned where applicable; verified integrity hashes or local bundling remain a hardening task. |

## Database error diagnosis

The frontend originally sent the `settings` table with path ID `default`, and the API converted that to an integer-column upsert. The supplied schema confirms `settings.id` is integer with a sequence default. The server now treats `default` only as a compatibility marker: it selects the existing settings row and updates using its integer ID, or inserts without an ID and returns the generated ID. The frontend caches that ID for later updates. No schema migration is required for this fix.

## RLS and authorization notes

The new migration narrows configuration and audit-log writes to administrators. It leaves teacher access to students, grades, and classwork intact because the application has no assignment table or ownership columns to enforce teacher scoping. Students remain restricted to records whose row ID matches their trusted student-number claim by the existing policies. Confirm the claims and actual table IDs match before applying migrations.

## Verification boundary

The automated tests use mocked Supabase responses. Passing tests establish local request behavior only; they do not verify the live schema, policies, Auth users, credentials, RLS, Vercel deployment, or database CRUD. Those checks require the diagnostic output and a controlled test account in the intended Supabase project.
