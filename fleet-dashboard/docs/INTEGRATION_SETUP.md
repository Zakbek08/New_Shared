# Integration setup guide

**Status today: nothing is connected to a real system.** All figures shown by the shipped build are synthetic sample data.
Vendor documentation could not be reached from the build environment, so every vendor-specific detail below
(permission names, property names, endpoints) is from the author's knowledge and **must be checked against current
vendor docs** before go-live. The connectivity test (`POST /api/test/<source>`, admin) is the first check.

## Microsoft Intune (Microsoft Graph v1.0) — adapter implemented, untested live
- Admin: Entra application administrator + Intune/Global admin to grant consent.
- App registration with **application** permission `DeviceManagementManagedDevices.Read.All` only. No write scopes.
- Fields requested: `id, azureADDeviceId, manufacturer, model, osVersion, complianceState, managementState, enrolledDateTime, lastSyncDateTime`, filtered to Windows. Device name, user, UPN, email are not requested.
- Join key: `azureADDeviceId` (Entra device ID). Devices without one are skipped.
- Secrets: `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET` (prefer a certificate or managed identity if policy requires).
- Network: HTTPS 443 to `login.microsoftonline.com` and `graph.microsoft.com`.
- Test: `POST /api/test/intune` reads one `managedDevices` row.
- Open items: how to restrict to **laptops** (Graph v1.0 has no reliable form-factor field; choose a model allow-list or a device group); how to supply **site/group** (not on `managedDevice`; needs an approved group mapping); Endpoint Analytics is *not* used (beta-only resources, separate review).

## ControlUp — NO API adapter (product/version unconfirmed)
Endpoints and historical-metric availability differ between ControlUp products and between SaaS and on-prem. Nothing was guessed.
**Please confirm:** product (Real-Time DX, Insights, Edge DX, Monitor…), version, SaaS vs on-prem, whether device-level
**history** is available through a supported API/export, auth method, and the stable device identifier it exposes.
Until then: scheduled CSV import (`templates/controlup_metrics.csv`) dropped into `CONTROLUP_IMPORT_DIR`, or admin upload to `POST /api/import/metrics`.
Names reserved: `CONTROLUP_PRODUCT`, `CONTROLUP_VERSION`, `CONTROLUP_DEPLOYMENT`, `CONTROLUP_BASE_URL`, `CONTROLUP_API_KEY`.

## ServiceNow (Table API, GET only) — adapter implemented, untested live
- Admin: ServiceNow admin to create an OAuth client and a read-only integration role.
- Read access to table `incident`, columns only: `number, cmdb_ci, opened_at, resolved_at, category, priority, state, reopen_count`. Caller, short description, comments, work notes, attachments are never requested (the code uses a `sysparm_fields` allow-list).
- Secrets: `SERVICENOW_INSTANCE_URL` (https), `SERVICENOW_CLIENT_ID`, `SERVICENOW_CLIENT_SECRET`; optional `SERVICENOW_INCIDENT_QUERY` to scope to laptops.
- Confirm your release supports the OAuth client-credentials grant; otherwise an approved alternative is needed.
- `cmdb_ci` is a sys_id, not the Entra device ID: supply `templates/device_map.csv` (`servicenow,<ci sys_id>,<device_key>`), e.g. exported from the CMDB. Unmapped CIs are reported, never fuzzy-matched.
- Network: HTTPS 443 to the instance. Test: `POST /api/test/servicenow`.

## Active Directory — not used
The Entra device ID already provides the key and compliance state. Nothing in the brief needs AD; no LDAP path is opened. If a site attribute is later approved, use an on-prem connector over LDAPS, requesting only that attribute.

## CSV fallback
Templates in `templates/`. Files are validated: limits (20 MB, 500k rows), required/unknown columns, UTC ISO-8601 timestamps, numeric ranges, control characters, leading `= + - @`. Columns that look like personal data or free text (caller, email, description, notes, comments…) cause the **whole file to be refused**. Bad rows are rejected individually and counted.

## What an administrator must provide next
1. Entra tenant ID; an app registration for sign-in (redirect URI `<APP_BASE_URL>/auth/callback`) with App Roles whose values go in `ROLE_VALUE_*`; a second (or same) app for Graph with the permission above and admin consent.
2. Confirmed ControlUp product/version/deployment and whether history is API-accessible (else, who owns the scheduled export).
3. ServiceNow instance URL, OAuth client, read-only role, laptop scoping query, and a CI-to-Entra-device-ID mapping source.
4. Laptop scoping rule and site/group source for Intune.
5. Approved hosting, outbound firewall rules (443 to the hosts above), secret manager, log destination, retention periods.
