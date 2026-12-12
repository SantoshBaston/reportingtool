# Insuserve1 Operations Hub

## Authorized scope
Build and privately publish a functional cloud application for client and employee administration, AHT productivity reporting, shifts, application inactivity and breaks, manager-approved backup access, a client reporting portal, audit trails and mailbox connections. User invited additional useful features. New Site is owner-private; do not broaden access or send invitations during this build.

## Source and deployment
Project: appgprj_6b1c9f34b86c8191b6c1f46687949bb4. Checkout: /workspace/sites/insuserve1-operations-hub. Sites Vinext starter, React, TypeScript, D1, Drizzle. Use Sites' authentication headers and existing worker wrapper. Repository credentials are held only in tool-session memory. Publish through Sites helper and native deployment tools.

## Non-negotiable rules
- Only super_admin creates client accounts or grants elevated roles.
- super_admin and it_admin can create employee/client users and configure primary/backup assignments. IT cannot grant privileged roles, view productivity, approve backups, or modify audit evidence.
- operations_manager and manager are limited to assigned client scopes; management can read organisation reporting. Client users see shared/approved aggregate reports only for explicitly granted clients.
- A backup assignment alone never grants work access. A separately approved, time-bounded backup request is required. No self-approval. Approval/revocation, rejected work attempts, changes and manager activity are audited.
- Every API enforces identity and resource permissions server-side. Demo roles cannot affect production permissions. No auth based on browser role fields or caller-provided user IDs.
- Server timestamps own shift time. Browser timezone is advisory; display client/device mismatch, DST-aware offsets, and clock drift separately.
- Track application inactivity, breaks, active time and offline/unverified time separately. Do not claim workstation-wide monitoring. No keylogging, screen capture or covert surveillance.
- Daily/weekly/monthly reporting, Monday-Friday weekly convention. Capture AHT at time of work entry; do not rewrite history when client standards change. Carrier Downloads: 10 documents/60 minutes = 6 minutes/document.
- Submitted reports lock included entries. Review/reject/approve/share audited; only shared approved reports are visible to clients.
- No live email sends. Microsoft/Google mailbox connections are read-only and require actual provider app registration and consent. Sites sign-in remains the primary identity boundary.
- Use persistent D1 for business records. Demo sample records are separate, labelled and never stored as live client activity. UI may have a functional browser-local demonstration mode explicitly labelled as sample data.

## Implementation ownership
Root: shared contract, authentication/deployment integration, QA, operational documentation.
Backend agent: db/schema.ts, lib/server.ts, lib/permissions.ts, app/api/state/route.ts, app/api/action/route.ts, backend tests.
Frontend agent: app/page.tsx, app/components/**, app/globals.css, lib/demo.ts, UI tests if useful.
Mail agent: lib/mail.ts, app/api/mail/[...path]/route.ts, provider documentation and mailbox tests. No changes to db/schema.ts; mail schema requirements communicated to backend.

## API contract
See lib/contracts.ts. GET /api/state?from=YYYY-MM-DD&to=YYYY-MM-DD returns scoped State. POST /api/action receives {action,payload,idempotencyKey}. Return {ok:true,data?} or {error:string,code?:string}; errors use appropriate non-2xx statuses. Browser always sends same-origin credentials. For mutations require Origin, JSON content type, validated inputs and an idempotency key (heartbeat exempt).

## Initial experience
Live workspace starts with authenticated owner setup and no invented clients. Bootstrap additionally requires the trusted identity email to match the server secret BOOTSTRAP_OWNER_EMAIL, populated from verified Site owner metadata. A visible Demo workspace link opens a functional, labelled sample-data mode. Live users are provisioned by admin and bind to a trusted Sites identity on their first allowed sign-in. Site audience stays owner-only until the owner enables employee/client access separately.
