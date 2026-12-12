# Insuserve1 Operations Hub — GitHub handoff

This package contains the complete frontend and backend source for the published Insuserve1 Operations Hub, together with database migrations, original brand assets, tests and administrator guides.

**Source version:** 8  
**Source commit:** `66e8c912faeb30d98e4b308a6d397023adf411f8`  
**Export date:** December 12, 2026  
**Source files:** 167 files, preserved byte for byte from that commit.

The supplemental files added for this download are listed in `EXPORT_CONTENTS.json`. Exporting this package does not change the existing live application.

## 1. What this package gives you

| Area | Included source |
| --- | --- |
| Frontend | React/TypeScript dashboards, employee workspace, client portal, user administration, task catalog, charts, reporting, login-code screen and logout controls |
| Backend | Server-side role checks, client and employee assignments, AHT calculations, shifts, breaks, activity records, backup approvals, report approval/sharing, audit logging and API handlers |
| Database | Drizzle schema and all five ordered Cloudflare D1 SQL migrations |
| Email and integrations | Microsoft 365 welcome/assignment notifications, email login verification, and delegated Microsoft/Google mailbox connection code |
| Branding | Original Insuserve1 logo, font files, CSS and included third-party attribution files |
| Development | Dependency lockfile, portable build scripts, TypeScript configuration and automated tests |
| GitHub handoff | This guide, Node version file, environment-variable example, CI workflow and file checksums |

Production records, credentials, provider grants and deployment access are not part of the source package. There is no production database dump. The sample clients and activity in `lib/demo.ts` are fictional demonstration data.

## 2. Upload the source to GitHub

Create an **empty private repository** named `insuserve1-operations-hub` in your GitHub account or organization. To follow the commands below, leave the repository's README, license and gitignore initialization options unselected, because this folder already contains project files.

Extract the ZIP and open a terminal in the `insuserve1-operations-hub` folder. Replace `YOUR_ORGANIZATION` with the actual GitHub owner:

```sh
git init
git add .
git commit -m "Import Insuserve1 Operations Hub source"
git branch -M main
git remote add origin https://github.com/YOUR_ORGANIZATION/insuserve1-operations-hub.git
git push -u origin main
```

Authenticate using your normal GitHub sign-in or credential manager. Do not put a GitHub token into a source file or command URL. GitHub Desktop can also create a repository from the extracted folder and publish it privately.

Upload the **extracted files**, with `package.json` at the repository root. Uploading only the ZIP would store a download file rather than a usable source tree. Keep the included dot-directories such as `.github` and `.openai`; the project imports `.openai/hosting.json` during its build. That file identifies the original Site and its logical bindings; it does not grant deployment access.

This download contains the current source snapshot, not the original Git history. The import creates a new history in your GitHub repository.

## 3. Run the local demonstration

Use Node.js 24 and npm. The included `.nvmrc` selects Node 24 when using a compatible version manager. The package itself declares Node `>=22.13.0`, and the backend tests use Node's SQLite module.

From the extracted project folder:

```sh
npm run install:ci
npm run dev
```

Open `http://localhost:5173/?demo=1` to explore the sample dashboards. To preview the security-code screen, open `http://localhost:5173/?demo=1&security=preview`. The preview code is `123456`; this demonstration does not send real email or verify a production account.

The local development identity mock is a loopback-only development aid. It is not employee authentication and must not be used as production sign-in. The demo uses browser-local sample data, so viewing it does not migrate or initialize the live company's database.

## 4. Build and test

```sh
npm run typecheck
npm test
npm run build
```

The full application suite has 160 tests covering access restrictions, task reporting, shift accounting, client scoping, mail integrations, notifications and email-code security. Provider requests are mocked in tests; successful tests do not establish a live Microsoft or Google connection.

The source includes its own build scripts. A clean copy defaults to the portable execution profile and does not require a plugin installation path from the original development environment. The build generates a Cloudflare Worker under `dist/server` and client assets under `dist/client`.

The included GitHub workflow, `.github/workflows/ci.yml`, runs installation, type checking, tests and the build on pushes to `main`, pull requests and manual runs. It does not deploy, send email, connect to production data or use production credentials. GitHub Actions execution must be enabled in your repository.

## 5. GitHub storage and application hosting are separate

You can store and develop the complete project in a GitHub repository now. **GitHub Pages alone cannot run this full application.** Pages is static hosting, while this project contains server APIs, database transactions, authenticated reporting and outbound email.

The existing runtime uses **Vinext + Vite + React**, a **Cloudflare Worker**, and **Cloudflare D1**. It uses Next-style routes, but the package's build command is Vinext; do not replace it with `next build` merely because `next` is also listed as a dependency.

For an independent production deployment, the developer needs to complete these concrete integration steps:

1. **Provide a real runtime and database binding.** The current Vite configuration uses a local placeholder D1 identifier. Create the intended environment, connect its actual database to the `DB` binding and apply the five existing migrations in order. Generate new migrations for later schema changes; do not edit migrations that have already run.
2. **Adapt the authentication boundary.** The current Site's hosting layer supplies trusted `oai-authenticated-user-*` headers and its native sign-in/sign-out endpoints. Those services are not included in a source export. On an independent host, authenticate users with a verified server-side identity/session implementation, then map that verified identity into the application's membership checks. Strip or ignore client-supplied copies of trusted identity headers. Never expose the unchanged header-trusting API directly to the internet.
3. **Preserve authorization after changing sign-in.** Keep role checks, exact-domain client restrictions, explicit client assignments, backup approvals and server-side report scoping. Connecting a mailbox does not authorize a user to access the app.
4. **Configure runtime secrets and provider registrations.** Use `docs/environment.example` as an inventory, then install the actual values through the selected host's secure configuration. Update the public origin and Microsoft/Google callback registrations to the actual deployed URL.
5. **Validate email verification before requiring it.** The code is included, but Microsoft 365 sending still requires authorization and configuration. Confirm actual inbox delivery and successful code verification before setting `EMAIL_LOGIN_CODES_REQUIRED=true`. The additional email-code step supplements primary authentication; it does not replace the missing independent identity provider.
6. **Move production data only as a separate migration.** This package includes schema and code, not client records, user assignments, reports, activity logs or encrypted mailbox credentials. A data migration requires its own export/import and a plan for the corresponding encryption keys.
7. **Connect the desired domain after the new deployment is ready.** `workspace.insuserve1.com` is the intended custom address discussed for this project. Uploading to GitHub does not configure GoDaddy DNS, certificates or application routing.

The package deliberately has no automatic external deployment workflow, because the destination runtime, database and independent sign-in provider have not been configured. The existing live Site remains separate from the new GitHub repository unless you explicitly establish a deployment integration.

## 6. Code map

| Path | Responsibility |
| --- | --- |
| `app/components/hub.tsx` | Main application workflows and role-specific navigation |
| `app/components/role-dashboard.tsx` | Shared role dashboards and BI charts |
| `app/components/work-analytics.tsx` | Additional workload and report charts |
| `app/components/login-security.tsx` | Email-code interface and logout helpers |
| `app/*.css` | Branding, dashboard colors, mobile layouts and print styling |
| `app/api/` | State, actions, mailbox, notification and security endpoints |
| `app/chatgpt-auth.ts` | Current hosting platform's identity and sign-in helpers |
| `lib/server.ts` | Core database operations, authorization and audit logic |
| `lib/permissions.ts`, `lib/client-access.ts` | Role, account and domain restrictions |
| `lib/login-security.ts` | Code challenges, rate limits, verification and session revocation |
| `lib/notifications.ts` | Central Microsoft 365 welcome and assignment email sender |
| `lib/mail.ts` | Delegated Microsoft/Google OAuth and mailbox metadata sync |
| `lib/work-analytics.ts` | Reporting aggregates and chart data |
| `lib/demo.ts` | Fictional sample users, client accounts and activity |
| `db/`, `drizzle/` | Database schema and migration history |
| `worker/index.ts` | Cloudflare Worker entry point |
| `scripts/` | Build, installation and development support |
| `tests/` | Automated service and data-access checks |
| `public/brand/` | Original logo and bundled font assets |

## 7. Existing administrator guides

- [Operating guide](docs/OPERATING_GUIDE.md)
- [Microsoft and Google mailbox connections](docs/MAIL_SETUP.md)
- [User and account-assignment email notifications](docs/NOTIFICATION_SETUP.md)
- [Email login verification](docs/LOGIN_SECURITY.md)
- [Brand sources](docs/BRAND_SOURCES.md)
- [Environment-variable inventory](docs/environment.example)
- [Export verification](EXPORT_VERIFICATION.md)

## 8. Files intentionally excluded

The ZIP excludes `.git`, `node_modules`, generated builds, local databases, logs, runtime caches, real `.env`/`.dev.vars` files, tokens and production secret values. The lockfile is included so dependencies can be installed again. Keep the bundled third-party licenses; no open-source license has been assigned to the whole Insuserve1 application as part of this export.

## References

- GitHub Pages' static hosting scope: https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages
- GitHub's Node.js CI workflow guidance: https://docs.github.com/en/actions/tutorials/build-and-test-code/nodejs

Architecture and operational details above were checked against the included source at the identified commit.
