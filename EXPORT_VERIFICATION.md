# Export verification

## Source and integrity

- Application: Insuserve1 Operations Hub.
- Published source version: **8**.
- Source commit: `66e8c912faeb30d98e4b308a6d397023adf411f8`.
- Export date: **December 12, 2026**.
- Original tracked files: **167**.
- Original tracked content size: **2,042,211 bytes**.
- All 167 original files were compared by content and remain byte-identical to the identified commit.
- The existing live repository was not edited, committed, redeployed or linked to a new GitHub repository during this export.

`EXPORT_CONTENTS.json` records original-file hashes and separately identifies supplemental handoff files. `SHA256SUMS` provides hashes for every package file except the checksum file itself.

## Portable build and tests

Checks ran in a separate copy of the exported source using **Node v24.24.0**, with no managed execution-profile file. The repository selected its default **portable** profile.

| Check | Result |
| --- | --- |
| TypeScript, before any build | Passed |
| Full application test suite | 160 passed, 0 failed |
| Portable production build | Passed |
| Worker output | `dist/server/index.js` generated |
| Client output | `dist/client` generated |
| Original source bytes after verification | All 167 files unchanged |

The validation copy used dependencies copied from the already-installed development environment. A fresh dependency download/install was **not** performed. The lockfile resolves package downloads through `registry.npmjs.org`. The included GitHub workflow has been parsed and reviewed, but has not yet run on a GitHub runner because this task creates a download, not a GitHub repository.

Existing nonfatal build notices concern a client bundle above 500 kB, Vinext's static classification of the root route, and environment npm/proxy configuration. No new build failure remained.

## Export boundaries

The ZIP contains authored source, assets, scripts, tests, schema/migrations and documentation. It excludes Git history, repository credentials, production secrets, production records, local database state, node_modules, caches and generated build output. A focused credential-pattern check found no apparent live credentials in the package. Test fixtures remain included and are not real access credentials.

This is not a backup of the live database and is not a configured independent production deployment. Current hosting-platform identity services, D1 provisioning, secret settings, Microsoft/Google consent, custom-domain records and certificates require separate configuration. Email security codes remain pending Microsoft 365 sender activation. See `GITHUB_SETUP.md` for the handoff scope.
