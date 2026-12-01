# Laptop Fleet Health (internal)

Read-only dashboard comparing company laptop models and flagging individual devices for IT attention.
Sources: Microsoft Intune, ControlUp, ServiceNow. **No remote actions, no ticket updates, no writes to any source.**

> This is a standalone package inside the WalletWise repository. It shares no code with the Expo app and is not
> covered by the root `npm run verify`. Run everything from this directory.

## Run (sample data, local)

```bash
cd fleet-dashboard
npm install
NODE_ENV=development DEV_AUTH_BYPASS=true DATA_MODE=sample \
  SESSION_SECRET="$(openssl rand -hex 32)" npm start      # http://localhost:3000
npm run verify                                            # typecheck + 37 tests
```

`DEV_AUTH_BYPASS` signs in a fake admin and is **refused** when `NODE_ENV=production` or `DATA_MODE=live`.
Sample mode shows a banner on every screen and a `# SAMPLE DATA` line in CSV exports.

## Run with your own CSV exports

See `docs/CSV_EXPORT_GUIDE.md` (`npm run check-csv -- <dir>` validates and cleans the files first).

## Run (live)

Set the variable *names* in `.env.example` through your secret manager, then `DATA_MODE=live`. Without Entra settings the
server refuses to start: the dashboard is never served unauthenticated. See `docs/INTEGRATION_SETUP.md`.

## Layout

| Path | Purpose |
| --- | --- |
| `src/domain/` | Pure logic: stats, scoring (`analysis.ts`), device flags, key joining. No I/O, no clock. |
| `src/ingest/csv.ts` | CSV parser + validation + formula-injection-safe export |
| `src/sources/` | Intune and ServiceNow read-only adapters, ControlUp (deliberately not implemented), sample data |
| `src/server/` | Express API, Entra OIDC sign-in, roles, audit log, CSRF, in-memory store |
| `public/` | Accessible vanilla-JS UI (no inline script/style; CSP `default-src 'self'`) |
| `templates/` | CSV import templates |
| `docs/` | Setup guide, security and deployment, data model and scoring |

## Roles (Entra App Roles)

`viewer`: model aggregates only. `it_analyst`: + device-level queue, source status, CSV export. `admin`: + config, imports, refresh, connectivity tests.
