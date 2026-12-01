# Security and deployment assumptions

- **Auth:** Entra ID OIDC authorization-code + PKCE; ID token validated (issuer, audience, nonce, signature via tenant JWKS). The session is an HMAC-signed, HttpOnly, SameSite=Lax (Secure in prod) cookie, 8 h. Not yet exercised against a real tenant.
- **Authorization:** App Roles → `viewer` / `it_analyst` / `admin`, enforced server-side on every route; unknown roles are denied. Viewers receive model aggregates only; device keys appear only in analyst+ endpoints.
- **Secrets:** read from environment/secret manager only; never logged, never sent to the browser; vendor errors surface HTTP status only.
- **Least privilege:** read-only scopes; adapters issue GET (token POSTs only). No restart, wipe, remediation, policy or ticket calls exist in the code.
- **Privacy:** no names, emails, UPNs, ticket text. Device *name* is not collected. CSV import refuses personal-data columns. Device key is the Entra device ID (pseudonymous).
- **Audit log:** JSON lines (`AUDIT_LOG_PATH` or stdout): sign-in success/failure, denied access, device-level views, exports, imports, refresh, connectivity tests. Actor is the Entra object ID; detail holds parameter names and counts, never values or secrets. Ship to your SIEM; protect the file (0600).
- **Web hardening:** CSP `default-src 'self'` (no inline), nosniff, no-referrer, `no-store`, HSTS in prod, CSRF header + Origin check on writes, CSV formula-injection neutralised on export, outbound Graph pagination pinned to `graph.microsoft.com`, redirects refused.
- **Refresh and retention:** refresh every `REFRESH_INTERVAL_MINUTES` (default 60); the store is **in memory only** (restart = refetch). Metrics/incidents older than `RETENTION_DAYS_*` (default 400) are dropped on every rebuild. Source freshness is shown in the UI.
- **Time:** all timestamps ISO-8601 UTC; days are UTC calendar days.
- **Network paths:** users → app (HTTPS via your reverse proxy/App Gateway); app → `login.microsoftonline.com`, `graph.microsoft.com`, ServiceNow instance (443). Nothing inbound from vendors.
- **Assumptions / not done:** TLS terminates at a trusted proxy (`trust proxy` = 1); single instance (sessions are stateless, but the store and rate limiting are per-process; no rate limiter is implemented, put one at the gateway); no deployment or infrastructure was created or changed.
