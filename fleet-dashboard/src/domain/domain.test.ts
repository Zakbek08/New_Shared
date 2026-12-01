import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModelRows, buildOverview, buildTrend, normalise, type Filters } from "./analysis.ts";
import { defaultScoringConfig } from "./config.ts";
import { buildDeviceFlags } from "./flags.ts";
import { classifyLifecycle, dedupeDevices, joinAll, type DeviceMapping, type RawMetric } from "./join.ts";
import { incidentsPer100DeviceMonths, median, percentile } from "./stats.ts";
import type { Device, FleetData } from "./types.ts";

const ASOF = "2026-12-01T00:00:00Z";
const F: Filters = { from: "2026-11-02", to: "2026-11-30" }; // 29 days

const dev = (k: string, o: Partial<Device> = {}): Device => ({
  deviceKey: k, intuneId: null, manufacturer: "M", model: "A", osVersion: "11", site: null, compliance: "compliant",
  lifecycle: "active", enrolledAt: "2025-01-01T00:00:00Z", lastCheckInAt: "2026-11-30T00:00:00Z", ...o,
});
const met = (k: string, day: string, o: Partial<RawMetric> = {}): RawMetric => ({
  sourceId: k, day, uptimePct: 98, bootSeconds: 40, logonSeconds: 20, cpuPressurePct: 30, memoryPressurePct: 50, crashCount: 0, freezeCount: 0, sessionCount: 1, ...o,
});
function fleet(devices: Device[], metrics: RawMetric[], incidents: Parameters<typeof joinAll>[2] = [], maps: DeviceMapping[] = []): FleetData {
  const j = joinAll(devices, metrics, incidents, maps);
  return { devices: j.devices, metrics: j.metrics, incidents: j.incidents, sources: [], join: j.report, isSample: false, asOf: ASOF };
}
const days = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `2026-11-${String(from + i).padStart(2, "0")}`);

test("percentile: hand-checked R-7 interpolation", () => {
  // [10,20,30,40]: p50 rank = 0.5*3 = 1.5 -> 20 + 0.5*(30-20) = 25 ; p95 rank = 2.85 -> 30 + 0.85*10 = 38.5
  assert.equal(median([10, 20, 30, 40]), 25);
  assert.equal(percentile([10, 20, 30, 40], 95), 38.5);
  assert.equal(percentile([], 95), null);
  assert.equal(percentile([null, 7, undefined], 95), 7);
});

test("incident rate: 3 incidents over 304.375 device-days = 3 per 10 device-months = 30 per 100", () => {
  assert.equal(incidentsPer100DeviceMonths(3, 304.375), 30);
  assert.equal(incidentsPer100DeviceMonths(3, 0), null); // no exposure: no division by zero
});

test("normalise: higher is better in both directions, clamps, null stays null", () => {
  assert.equal(normalise(97.5, { worst: 95, best: 100 }), 50);
  assert.equal(normalise(105, { worst: 95, best: 100 }), 100);
  assert.equal(normalise(105, { worst: 180, best: 30 }), 50); // boot 105 s halfway between 180 and 30
  assert.equal(normalise(null, { worst: 0, best: 1 }), null);
});

test("lifecycle: retired, unenrolled, stale at the threshold boundary, active", () => {
  const base = { managed: true, retired: false, lastCheckInAt: "2026-11-17T00:00:00Z" };
  assert.equal(classifyLifecycle(base, ASOF, 14), "active"); // exactly 14 days: not stale
  assert.equal(classifyLifecycle({ ...base, lastCheckInAt: "2026-11-16T23:59:00Z" }, ASOF, 14), "stale");
  assert.equal(classifyLifecycle({ ...base, retired: true }, ASOF, 14), "retired");
  assert.equal(classifyLifecycle({ ...base, managed: false }, ASOF, 14), "unenrolled");
  assert.equal(classifyLifecycle({ ...base, lastCheckInAt: null }, ASOF, 14), "stale");
});

test("join: explicit mapping, identity key, unmatched reported, no fuzzy name matching", () => {
  const devices = [dev("aaaa-1")];
  const maps: DeviceMapping[] = [{ source: "controlup", sourceId: "CU-9", deviceKey: "aaaa-1" }];
  const d = fleet(devices, [met("CU-9", "2026-11-10"), met("AAAA-1", "2026-11-11"), met("aaaa-1-laptop", "2026-11-12"), met("CU-404", "2026-11-12")], [], maps);
  assert.equal(d.metrics.length, 2); // mapped + identity (case-insensitive)
  assert.deepEqual(d.join.unmatchedMetricKeys, ["CU-404", "aaaa-1-laptop"]); // near-miss name is NOT matched
});

test("join: conflicting mappings are ambiguous, reported and never guessed", () => {
  const devices = [dev("k1"), dev("k2")];
  const maps: DeviceMapping[] = [
    { source: "controlup", sourceId: "X", deviceKey: "k1" },
    { source: "controlup", sourceId: "X", deviceKey: "k2" },
  ];
  const d = fleet(devices, [met("X", "2026-11-10")], [], maps);
  assert.equal(d.metrics.length, 0);
  assert.deepEqual(d.join.duplicateMappings, ["controlup:X"]);
  assert.deepEqual(d.join.unmatchedMetricKeys, ["X"]);
});

test("join: duplicate device keys keep the most recent check-in and are reported", () => {
  const r = dedupeDevices([dev("k", { lastCheckInAt: "2026-11-01T00:00:00Z", model: "Old" }), dev("K", { lastCheckInAt: "2026-11-20T00:00:00Z", model: "New" })]);
  assert.equal(r.devices.length, 1);
  assert.equal(r.devices[0]?.model, "New");
  assert.deepEqual(r.duplicates.length, 1);
});

/** Build n devices of one model with daily metrics on the given days. */
function modelFleet(n: number, dayList: string[], metric: Partial<RawMetric>, model = "A") {
  const ds = Array.from({ length: n }, (_, i) => dev(`${model}-${i}`, { model }));
  const ms = ds.flatMap((d) => dayList.map((day) => met(d.deviceKey, day, metric)));
  return { ds, ms };
}

test("scoring: hand-checked weighted score", () => {
  // 10 devices x 14 days. crash-free 100% -> 100; uptime 95 -> (95-90)/10 = 50; boot p95 105 -> 50 and cpu 55 -> (55-90)/(20-90)=50, mem 67.5 -> 50 => experience 50.
  // No incidents -> support 100. Weights .35/.2/.25/.2 => 35 + 10 + 12.5 + 20 = 77.5
  const { ds, ms } = modelFleet(10, days(2, 15), { uptimePct: 95, bootSeconds: 105, cpuPressurePct: 55, memoryPressurePct: 67.5 });
  const [row] = buildModelRows(fleet(ds, ms), F, defaultScoringConfig());
  assert.equal(row?.inferred.score, 77.5);
  assert.equal(row?.inferred.rank, 1);
  assert.equal(row?.inferred.label, "performing_well");
});

test("scoring: below minimum devices or days => not ranked, no best/worst label", () => {
  const few = modelFleet(9, days(2, 15), {});
  const r1 = buildModelRows(fleet(few.ds, few.ms), F, defaultScoringConfig())[0];
  assert.equal(r1?.inferred.rank, null);
  assert.equal(r1?.inferred.label, "insufficient_data");
  const short = modelFleet(10, days(2, 14), {});
  const r2 = buildModelRows(fleet(short.ds, short.ms), F, defaultScoringConfig())[0];
  assert.equal(r2?.sample.meetsMinimum, false);
  const ok = modelFleet(10, days(2, 15), {}); // exactly at both minimums: allowed
  assert.equal(buildModelRows(fleet(ok.ds, ok.ms), F, defaultScoringConfig())[0]?.sample.meetsMinimum, true);
});

test("scoring: missing metrics are excluded, not penalised; too few components => insufficient", () => {
  const cfg = defaultScoringConfig();
  // No session counts (reliability null) and incidents are zero. Remaining: availability 100, experience, support 100.
  const { ds, ms } = modelFleet(10, days(2, 15), { uptimePct: 100, bootSeconds: 30, cpuPressurePct: 20, memoryPressurePct: 40, crashCount: null, freezeCount: null, sessionCount: null });
  const row = buildModelRows(fleet(ds, ms), F, cfg)[0]!;
  assert.equal(row.inferred.components.find((c) => c.name === "reliability")?.score, null);
  assert.equal(row.inferred.score, 100); // all present components are perfect: the missing one did not drag it down
  // With only support available (no metrics at all) and minComponents=2 => null
  const none = buildModelRows(fleet(ds, []), F, cfg)[0]!;
  assert.equal(none.inferred.score, null);
  assert.equal(none.inferred.label, "insufficient_data");
});

test("labels: higher support rate is neutral wording and requires the sample minimum", () => {
  const good = modelFleet(10, days(2, 15), {}, "Good");
  const bad = modelFleet(10, days(2, 15), {}, "Chatty");
  const inc = bad.ds.flatMap((d, i) => [0, 1].map((k) => ({ incidentId: `I${i}${k}`, ciRef: d.deviceKey, openedAt: `2026-11-1${k}T10:00:00Z`, resolvedAt: null, category: null, priority: null, state: null, reopenCount: null })));
  const rows = buildModelRows(fleet([...good.ds, ...bad.ds], [...good.ms, ...bad.ms], inc), F, defaultScoringConfig());
  const chatty = rows.find((r) => r.model === "Chatty")!;
  assert.equal(chatty.inferred.label, "higher_support_rate");
  assert.equal(rows.find((r) => r.model === "Good")?.inferred.label, "performing_well");
});

test("exposure: retired/stale devices are excluded from counts and rates", () => {
  const ds = [dev("a"), dev("b", { lifecycle: "retired" }), dev("c", { lifecycle: "stale" })];
  const d = fleet(ds, [met("a", "2026-11-10"), met("b", "2026-11-10")]);
  const o = buildOverview(d, F, buildModelRows(d, F, defaultScoringConfig()));
  assert.equal(o.activeDevices, 1);
  assert.equal(o.lifecycleCounts["retired"], 1);
});

test("flags: boot above threshold on 5 of 7 days states metric, threshold, window and last observed", () => {
  const d = fleet([dev("slow")], days(24, 30).map((day, i) => met("slow", day, { bootSeconds: i < 5 ? 120 : 40 })));
  const flags = buildDeviceFlags(d, F, defaultScoringConfig(), ASOF);
  const f = flags.find((x) => x.kind === "slow_boot")!;
  assert.match(f.reason, /above 90 s on 5 of the last 7 days with data/);
  assert.equal(f.lastObservedAt, "2026-11-30");
  assert.equal(f.threshold, "> 90 s on at least 4 days");
});

test("flags: a single bad day, or too little data, never fires (boundary 3 vs 4 days)", () => {
  const one = fleet([dev("x")], days(24, 30).map((day, i) => met("x", day, { bootSeconds: i === 0 ? 300 : 40 })));
  assert.equal(buildDeviceFlags(one, F, defaultScoringConfig(), ASOF).length, 0);
  const three = fleet([dev("y")], days(24, 30).map((day, i) => met("y", day, { bootSeconds: i < 3 ? 120 : 40 })));
  assert.equal(buildDeviceFlags(three, F, defaultScoringConfig(), ASOF).length, 0);
  const sparse = fleet([dev("z")], days(24, 26).map((day) => met("z", day, { bootSeconds: 300 }))); // only 3 days of data
  assert.equal(buildDeviceFlags(sparse, F, defaultScoringConfig(), ASOF).length, 0);
  const four = fleet([dev("w")], days(24, 30).map((day, i) => met("w", day, { bootSeconds: i < 4 ? 120 : 40 })));
  assert.equal(buildDeviceFlags(four, F, defaultScoringConfig(), ASOF).filter((x) => x.kind === "slow_boot").length, 1);
});

test("flags: missing boot data produces no flag (absence is not a problem)", () => {
  const d = fleet([dev("n")], days(24, 30).map((day) => met("n", day, { bootSeconds: null })));
  assert.equal(buildDeviceFlags(d, F, defaultScoringConfig(), ASOF).length, 0);
});

test("flags: crashes, repeat incidents and stale check-in; stale devices skip performance flags", () => {
  const inc = [1, 2, 3].map((k) => ({ incidentId: `INC${k}`, ciRef: "c", openedAt: `2026-11-2${k}T10:00:00Z`, resolvedAt: null, category: null, priority: null, state: null, reopenCount: null }));
  const d = fleet([dev("c"), dev("old", { lifecycle: "stale", lastCheckInAt: "2026-10-01T00:00:00Z" })],
    [...days(20, 30).map((day) => met("c", day, { crashCount: day < "2026-11-23" ? 1 : 0 })), met("old", "2026-11-30", { bootSeconds: 999 })], inc);
  const flags = buildDeviceFlags(d, F, defaultScoringConfig(), ASOF);
  assert.ok(flags.some((x) => x.deviceKey === "c" && x.kind === "crashes_freezes"));
  assert.ok(flags.some((x) => x.deviceKey === "c" && x.kind === "repeat_incidents" && x.incidentIds.length === 3));
  assert.deepEqual(flags.filter((x) => x.deviceKey === "old").map((x) => x.kind), ["stale_checkin"]);
});

test("trend: weekly buckets start on Monday and gaps stay null, not zero", () => {
  const d = fleet([dev("t")], [met("t", "2026-11-04")]); // a Wednesday
  const pts = buildTrend(d, { from: "2026-11-02", to: "2026-11-15" }, "week");
  assert.deepEqual(pts.map((p) => p.period), ["2026-11-02", "2026-11-09"]);
  assert.equal(pts[1]?.uptimePct, null);
  assert.equal(pts[0]?.uptimePct, 98);
});
