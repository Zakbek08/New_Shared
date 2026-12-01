# Getting started with CSV exports

Put four files in one folder (call it `exports/`; it is git-ignored, keep it that way and delete raw exports after use).
Column names are in `templates/`. **Timestamps must be UTC ISO-8601 ending in `Z`; days are `YYYY-MM-DD`.**

| File | From | Must contain |
| --- | --- | --- |
| `intune_devices.csv` | Intune device export | `device_key` (Entra device ID), `manufacturer`, `model`, `os_version`, `compliance_state` (compliant/noncompliant/unknown), `management_state` (managed/retired/unenrolled), `last_check_in_at`; optional `enrolled_at`, `site`, `intune_id` |
| `controlup_metrics.csv` | ControlUp export, one row per device per day | `controlup_id`, `day`; any of `uptime_pct, boot_seconds, logon_seconds, cpu_pressure_pct, memory_pressure_pct, crash_count, freeze_count, session_count`. Leave unmeasured cells **empty**, never 0 |
| `servicenow_incidents.csv` | ServiceNow incident list/report | `incident_id`, `ci_ref`, `opened_at`; optional `resolved_at, category, priority, state, reopen_count` |
| `device_map.csv` | You (or the CMDB) | `source,source_id,device_key` rows linking each ControlUp id / ServiceNow CI to the Entra device ID. Not needed where the ControlUp id already equals the device key |

**Do not include** user names, emails, caller, descriptions, notes, comments. Raw portal exports usually contain them; the loader
refuses a file with such columns. Run the cleaner instead of editing by hand.

I could not check the exact column headings the Intune, ControlUp and ServiceNow portals produce, so you may need to rename headers
(or add a computed `management_state`) to match the templates. The checker tells you what is missing.

## Steps

```bash
cd fleet-dashboard
npm run check-csv -- exports                      # what is wrong?
npm run check-csv -- exports --clean exports-clean   # drop personal-data/extra columns, re-check, show join report
```

Fix until it says `All files OK` and the join report shows few unmatched ids. Then view it **on your own machine only**:

```bash
NODE_ENV=development DATA_MODE=csv CSV_IMPORT_DIR=exports-clean DEV_AUTH_BYPASS=true \
  SESSION_SECRET="$(openssl rand -hex 32)" npm start      # http://127.0.0.1:3000
```

With `DEV_AUTH_BYPASS` the server binds to 127.0.0.1 only and there is no real sign-in, so use it for a local preview, not on a shared server.
For anything shared, configure Entra sign-in (see `INTEGRATION_SETUP.md`) and drop the bypass. Overwrite the files and the dashboard
re-reads them every `REFRESH_INTERVAL_MINUTES`. Data older than the retention window is dropped.

Models need at least 10 active devices and 14 observed days to be ranked; smaller groups show "insufficient data" by design.
