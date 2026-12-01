# Data model and scoring

**Entities** (`src/domain/types.ts`): `Device` (inventory, lifecycle active/stale/retired/unenrolled), `DeviceDailyMetric` (device × UTC day; every metric nullable = not measured), `Incident` (linked via mapped CI), `SourceStatus` (state, last successful refresh, count, error), `JoinReport` (unmatched, duplicates).

**Joining:** key = Entra device ID. ControlUp ids and ServiceNow CI refs resolve via the explicit mapping table, or equal a known key (case-insensitive). No name matching. Conflicting mappings are treated as ambiguous. Duplicate Intune keys keep the latest check-in and are reported. Unmatched records are excluded and listed.

**Lifecycle:** retired (retire/wipe states), unenrolled, stale (no check-in > `staleAfterDays`, default 14), else active. Only active devices count in rates and scores; stale devices get a low-severity data-hygiene flag.

**Measured facts:** mean uptime; boot median and p95 (linear interpolation, Excel PERCENTILE.INC); crashes, freezes, crash-free session rate = 1 − crashes/sessions; incidents per 100 active device-months = incidents ÷ (active device-days ÷ 30.4375) × 100.

**Inferred score (example, all values configurable in `src/domain/config.ts`):** each component is normalised linearly to 0–100 (higher = better): reliability (crash-free rate 95→0, 100→100), availability (uptime 90→0, 100→100), experience (mean of boot p95 180 s→0 / 30 s→100, CPU, memory sub-scores that have data), support (25→0, 0→100 incidents/100 device-months). Weights 35/20/25/20. **Missing components are excluded and the remaining weights re-normalised; fewer than 2 components ⇒ "insufficient data".** A model is ranked and labelled only with ≥10 active devices and ≥14 observation days. Labels are neutral: Performing well, Within range, Needs review, Higher support rate (> 1.5× fleet rate), Insufficient data. Scores show association, not cause.

**Device flags:** need a pattern, never one event: boot > 90 s on ≥4 of the last 7 days with data (≥4 days of data required); memory > 90% on ≥4 days; ≥3 crash/freeze events in 14 days; ≥3 incidents in 30 days; stale check-in; non-compliant. Each flag states metric, threshold, window, last observed time.
