# Insuserve1 Operations Hub

A private cloud application for client account ownership, AHT workload reporting, employee shifts, approved backup coverage and client report sharing.

## What is implemented

- Persistent client, employee, task, assignment, work-entry, shift, report and audit records in Cloudflare D1.
- Server-enforced roles: Super Admin, IT Admin, Operations Manager, Account Manager, Management, Employee and Client.
- A shared, responsive dashboard design for every role: personalized overview, colorful summary cards, task mix, activity trends, scoped reporting and mobile navigation. IT sees access and account coverage instead of productivity.
- Client portal access requires one explicit account assignment and an exact match between the trusted sign-in email domain and the client's configured domain. The rule applies to reports, exports and chart aggregates.
- Client-specific FT/PT service plans, location, IANA time zone, shift hours and immediate account manager.
- Primary and backup ownership, bounded backup requests, scoped approval/rejection/revocation, and recorded work attribution.
- Employee-specific My client accounts, with read-only task/AHT details and own work/report access; Super Admin and IT manage primary and backup coverage directly from each employee's user record. Client account creation and setup edits remain Super Admin-only.
- Welcome emails containing the application URL and separate client-assignment notifications, with a persistent status history, explicit resend controls and a central Microsoft 365 sender. Sending requires the administrator's Microsoft authorization and server-side credentials; account creation and assignment succeed independently of email delivery.
- A manually maintained reusable Task Catalog, explicit client task selection, independent per-client AHT standards, preserved historical rates and volume-based workload calculations. Client creation starts with no tasks selected.
- Daily, Monday–Friday weekly and monthly reports, overlapping rollups, locked submissions, review, explicit client sharing, CSV and browser printing.
- Complete database aggregates even when detailed previews are capped; estimated workload is kept separate from tracked time.
- Colorful BI charts for daily task trends, task mix, client volume and authorised employee output, with client/date filters and volume or AHT-hour views.
- Employee shift start, breaks, application inactivity, missing-heartbeat time, clock/timezone warnings and audited manager corrections.
- Microsoft 365 and Google Workspace delegated OAuth handlers, encrypted credentials, explicit bounded metadata snapshots and disconnect. Real provider registration and consent remain necessary.
- A clearly labelled sample workspace isolated in browser storage; it does not impersonate real users or write sample records into the live database.

## Start here

Read [Operating guide](docs/OPERATING_GUIDE.md) for account setup, roles, reporting and time-tracking definitions. Read [Mailbox setup](docs/MAIL_SETUP.md) for provider credentials, callbacks, consent and synchronization limits, and [Notification setup](docs/NOTIFICATION_SETUP.md) for the central Microsoft 365 email sender.

The deployed workspace starts empty and owner-private. Its configured owner can create the initial Super Admin through the first-run setup. Application profiles and Site audience grants are distinct controls; creating a profile does not send an invitation or give someone Site access.

## Development and verification

This project uses the Sites Vinext/React starter and its managed build, preview and publication workflow. Preserve `worker/index.ts`, the Sites Vite plugin and `.openai/hosting.json` integration when making changes.

```sh
npm run typecheck
npm test
npm run build
```

The tests execute the real service code against SQLite with D1-compatible transaction behavior. Mail tests use mocked provider endpoints; they are not evidence of a live tenant connection. Backend cases cover identity binding, scoped roles, task-history preservation, report locks/rollups, backup approval, time conservation, concurrent changes and complete aggregates above detail limits.

The generated schema-only migrations are in `drizzle/` and must be applied in order. Do not edit an applied migration. Generate the next migration for subsequent schema changes. Do not put production data or seed rows into migration SQL.

## Source map

| Path | Purpose |
| --- | --- |
| `app/components/hub.tsx` | Main responsive interface and role-specific workflows |
| `app/components/work-analytics.tsx` | Reusable interactive activity charts |
| `lib/work-analytics.ts` | Chart aggregation and scoped display data |
| `app/globals.css` | Application styling and print layout |
| `app/brand.css` | Original Insuserve1 branding and BI presentation |
| `lib/contracts.ts` | Shared types and example AHT tasks used only by the demo |
| `lib/server.ts` | Identity, scoped data reads, transactional actions, aggregates and audit |
| `lib/permissions.ts` | Role and time-accounting helpers |
| `lib/mail.ts` | OAuth, token encryption, metadata snapshots and lifecycle |
| `lib/demo.ts` | Isolated sample workspace |
| `db/schema.ts` | Persistent data model |
| `app/api/` | Authenticated API route adapters |
| `tests/` | Focused backend and mailbox verification |
| `docs/` | Operating and administrator guides |

## Operational boundaries

Web application inactivity is not workstation-wide idle time. AHT minutes are estimated effort, not actual handling time or a quality score. Mail metadata counts are not task completions. Client users see only explicitly shared reporting, and never employee time tracking or internal audit records. The Site audience should remain limited to intended users.

Production provider secrets are configured only in server environment settings and are absent from the repository. The database and credential-encryption key require an agreed backup and retention process before broad operational rollout.
