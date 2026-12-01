import type { ScoringConfig } from "./config.ts";
import { addDays, dayOf, daysInclusive, dayToMs, eachDay } from "./dates.ts";
import { clamp, incidentsPer100DeviceMonths, mean, median, percentile, present, round, sum } from "./stats.ts";
import type { Device, DeviceDailyMetric, FleetData, Incident } from "./types.ts";

export interface Filters {
  readonly from: string;
  readonly to: string;
  readonly model?: string | undefined;
  readonly manufacturer?: string | undefined;
  readonly osVersion?: string | undefined;
  readonly site?: string | undefined;
}

export type ComponentName = "reliability" | "availability" | "experience" | "support";

export interface ComponentScore {
  readonly name: ComponentName;
  /** 0..100, higher is better. null = insufficient data (never treated as 0). */
  readonly score: number | null;
  readonly weight: number;
  /** Weight actually applied after re-normalising over the components that have data. */
  readonly effectiveWeight: number;
  /** Points this component added to the overall score (effectiveWeight * score). */
  readonly contribution: number | null;
  readonly measuredValue: number | null;
  readonly unit: string;
  readonly note: string;
}

export type ModelLabel = "performing_well" | "within_range" | "needs_review" | "higher_support_rate" | "insufficient_data";

export interface ModelRow {
  readonly manufacturer: string;
  readonly model: string;
  readonly activeDevices: number;
  /** Measured facts. */
  readonly facts: {
    readonly uptimePct: number | null;
    readonly bootMedianSeconds: number | null;
    readonly bootP95Seconds: number | null;
    readonly cpuPressurePct: number | null;
    readonly memoryPressurePct: number | null;
    readonly crashes: number;
    readonly freezes: number;
    readonly crashFreezePer100DeviceDays: number | null;
    readonly crashFreeRatePct: number | null;
    readonly incidents: number;
    readonly incidentsPer100DeviceMonths: number | null;
    readonly deviceDaysObserved: number;
    readonly observationDays: number;
    readonly devicesWithMetrics: number;
  };
  /** Inferred values: derived from the facts and the configured weights. */
  readonly inferred: {
    readonly score: number | null;
    readonly components: readonly ComponentScore[];
    readonly label: ModelLabel;
    readonly rank: number | null;
  };
  readonly sample: {
    readonly meetsMinimum: boolean;
    readonly confidence: "low" | "moderate" | "high";
    readonly caveats: readonly string[];
  };
}

export function normalise(value: number | null, b: { worst: number; best: number }): number | null {
  if (value === null) return null;
  if (b.best === b.worst) return null;
  return clamp(((value - b.worst) / (b.best - b.worst)) * 100, 0, 100);
}

export function applyFilters(data: FleetData, f: Filters): Device[] {
  return data.devices.filter(
    (d) =>
      (!f.model || d.model === f.model) &&
      (!f.manufacturer || d.manufacturer === f.manufacturer) &&
      (!f.osVersion || d.osVersion === f.osVersion) &&
      (!f.site || d.site === f.site),
  );
}

/** Days in [from,to] during which the device counted as active (enrolled, not retired/stale/unenrolled). */
export function activeDeviceDays(d: Device, from: string, to: string): number {
  if (d.lifecycle !== "active") return 0;
  const start = d.enrolledAt && dayOf(d.enrolledAt) > from ? dayOf(d.enrolledAt) : from;
  return start > to ? 0 : daysInclusive(start, to);
}

export function inWindow(day: string, f: { from: string; to: string }): boolean {
  return day >= f.from && day <= f.to;
}

interface Bucket {
  devices: Device[];
  metrics: DeviceDailyMetric[];
  incidents: Incident[];
  exposureDays: number;
}

export function buildModelRows(data: FleetData, f: Filters, cfg: ScoringConfig): ModelRow[] {
  const devices = applyFilters(data, f);
  const byKey = new Map(devices.map((d) => [d.deviceKey, d]));
  const buckets = new Map<string, Bucket>();
  const keyOf = (d: Device) => `${d.manufacturer}\u0000${d.model}`;

  for (const d of devices) {
    if (d.lifecycle !== "active") continue;
    const k = keyOf(d);
    const b = buckets.get(k) ?? { devices: [], metrics: [], incidents: [], exposureDays: 0 };
    b.devices.push(d);
    b.exposureDays += activeDeviceDays(d, f.from, f.to);
    buckets.set(k, b);
  }
  for (const m of data.metrics) {
    const d = byKey.get(m.deviceKey);
    if (!d || d.lifecycle !== "active" || !inWindow(m.day, f)) continue;
    buckets.get(keyOf(d))?.metrics.push(m);
  }
  for (const i of data.incidents) {
    if (i.deviceKey === null || !inWindow(dayOf(i.openedAt), f)) continue;
    const d = byKey.get(i.deviceKey);
    if (!d || d.lifecycle !== "active") continue;
    buckets.get(keyOf(d))?.incidents.push(i);
  }

  const rows = [...buckets.entries()].map(([k, b]) => buildRow(k, b, cfg));
  const fleetRate = incidentsPer100DeviceMonths(
    sum(rows.map((r) => r.facts.incidents)),
    sum([...buckets.values()].map((b) => b.exposureDays)),
  );

  const finalRows = rows.map((r) => finalise(r, cfg, fleetRate));
  // Rank only models that meet the minimum sample, best score first. Ties share a rank.
  const rankable = finalRows
    .filter((r) => r.sample.meetsMinimum && r.inferred.score !== null)
    .sort((a, b) => (b.inferred.score ?? 0) - (a.inferred.score ?? 0));
  const rankByKey = new Map<ModelRow, number>();
  rankable.forEach((r, i) => {
    const prev = rankable[i - 1];
    rankByKey.set(r, prev && prev.inferred.score === r.inferred.score ? (rankByKey.get(prev) as number) : i + 1);
  });
  return finalRows
    .map((r) => ({ ...r, inferred: { ...r.inferred, rank: rankByKey.get(r) ?? null } }))
    .sort((a, b) => (b.inferred.score ?? -1) - (a.inferred.score ?? -1) || a.model.localeCompare(b.model));
}

function buildRow(key: string, b: Bucket, cfg: ScoringConfig): ModelRow {
  const [manufacturer, model] = key.split("\u0000") as [string, string];
  const m = b.metrics;
  const crashes = sum(m.map((x) => x.crashCount));
  const freezes = sum(m.map((x) => x.freezeCount));
  const crashDays = present(m.map((x) => (x.crashCount === null ? null : 1))).length;
  const sessions = sum(m.filter((x) => x.crashCount !== null).map((x) => x.sessionCount));
  const crashSessions = sum(m.filter((x) => x.sessionCount !== null).map((x) => x.crashCount));
  const incidents = b.incidents.length;
  const bootVals = m.map((x) => x.bootSeconds);
  const facts: ModelRow["facts"] = {
    uptimePct: round(mean(m.map((x) => x.uptimePct)), 2),
    bootMedianSeconds: round(median(bootVals), 1),
    bootP95Seconds: round(percentile(bootVals, 95), 1),
    cpuPressurePct: round(mean(m.map((x) => x.cpuPressurePct)), 1),
    memoryPressurePct: round(mean(m.map((x) => x.memoryPressurePct)), 1),
    crashes,
    freezes,
    crashFreezePer100DeviceDays: crashDays > 0 ? round(((crashes + freezes) / crashDays) * 100, 2) : null,
    crashFreeRatePct:
      sessions > 0 ? round(clamp((1 - crashSessions / sessions) * 100, 0, 100), 2) : null,
    incidents,
    incidentsPer100DeviceMonths: round(incidentsPer100DeviceMonths(incidents, b.exposureDays), 2),
    deviceDaysObserved: m.length,
    observationDays: new Set(m.map((x) => x.day)).size,
    devicesWithMetrics: new Set(m.map((x) => x.deviceKey)).size,
  };
  return {
    manufacturer,
    model,
    activeDevices: b.devices.length,
    facts,
    inferred: { score: null, components: [], label: "insufficient_data", rank: null },
    sample: { meetsMinimum: false, confidence: "low", caveats: [] },
  };
}

function finalise(row: ModelRow, cfg: ScoringConfig, fleetRate: number | null): ModelRow {
  const f = row.facts;
  const bd = cfg.bounds;
  const expScores = present([
    normalise(f.bootP95Seconds, bd.bootP95Seconds),
    normalise(f.cpuPressurePct, bd.cpuPressurePct),
    normalise(f.memoryPressurePct, bd.memoryPressurePct),
  ]);
  const raw: Array<Omit<ComponentScore, "effectiveWeight" | "contribution">> = [
    { name: "reliability", score: normalise(f.crashFreeRatePct, bd.crashFreeRatePct), weight: cfg.weights.reliability, measuredValue: f.crashFreeRatePct, unit: "% crash-free sessions", note: "Needs session counts from ControlUp." },
    { name: "availability", score: normalise(f.uptimePct, bd.uptimePct), weight: cfg.weights.availability, measuredValue: f.uptimePct, unit: "% uptime", note: "Mean daily uptime across observed device-days." },
    { name: "experience", score: expScores.length ? mean(expScores) : null, weight: cfg.weights.experience, measuredValue: f.bootP95Seconds, unit: "s boot p95", note: "Mean of boot p95, CPU and memory pressure sub-scores that have data." },
    { name: "support", score: normalise(f.incidentsPer100DeviceMonths, bd.incidentsPer100DeviceMonths), weight: cfg.weights.support, measuredValue: f.incidentsPer100DeviceMonths, unit: "incidents / 100 active device-months", note: "Needs ServiceNow incidents linked to devices." },
  ];
  const withData = raw.filter((c) => c.score !== null && c.weight > 0);
  const totalW = sum(withData.map((c) => c.weight));
  const components: ComponentScore[] = raw.map((c) => {
    const used = c.score !== null && c.weight > 0 && totalW > 0;
    const effectiveWeight = used ? c.weight / totalW : 0;
    return {
      ...c,
      score: round(c.score, 1),
      effectiveWeight: round(effectiveWeight, 3) as number,
      contribution: used ? round(effectiveWeight * (c.score as number), 1) : null,
    };
  });

  const caveats: string[] = [];
  const enoughDevices = row.activeDevices >= cfg.minActiveDevices;
  const enoughDays = f.observationDays >= cfg.minObservationDays;
  if (!enoughDevices) caveats.push(`Only ${row.activeDevices} active devices (minimum ${cfg.minActiveDevices}); not ranked.`);
  if (!enoughDays) caveats.push(`Only ${f.observationDays} observation days (minimum ${cfg.minObservationDays}); not ranked.`);
  for (const c of components) if (c.score === null) caveats.push(`No data for ${c.name}: excluded from the score, not treated as zero.`);
  if (row.activeDevices > 0 && f.devicesWithMetrics / row.activeDevices < 0.5)
    caveats.push(`Performance metrics cover only ${f.devicesWithMetrics} of ${row.activeDevices} active devices.`);
  caveats.push("Scores describe association, not cause: hardware, user mix, site and software image can all differ between models.");

  // Sum the UNROUNDED contributions: summing per-component values already rounded to 1 dp can drift the total by 0.1.
  const exactScore = sum(withData.map((c) => (c.weight / totalW) * (c.score as number)));
  const score = withData.length >= cfg.minComponentsForScore ? round(exactScore, 1) : null;
  if (score === null) caveats.push(`Fewer than ${cfg.minComponentsForScore} score components have data: insufficient data.`);

  const meetsMinimum = enoughDevices && enoughDays;
  const confidence: ModelRow["sample"]["confidence"] =
    !meetsMinimum ? "low" : row.activeDevices >= cfg.minActiveDevices * 3 && f.observationDays >= cfg.minObservationDays * 2 ? "high" : "moderate";

  let label: ModelLabel = "insufficient_data";
  if (meetsMinimum && score !== null) {
    const hiSupport =
      f.incidentsPer100DeviceMonths !== null && fleetRate !== null && fleetRate > 0 &&
      f.incidentsPer100DeviceMonths > fleetRate * cfg.labels.higherSupportFactor;
    label = hiSupport
      ? "higher_support_rate"
      : score >= cfg.labels.performingWellScore
        ? "performing_well"
        : score < cfg.labels.needsReviewScore
          ? "needs_review"
          : "within_range";
  }
  return { ...row, inferred: { score, components, label, rank: null }, sample: { meetsMinimum, confidence, caveats } };
}

export interface TrendPoint {
  readonly period: string;
  readonly uptimePct: number | null;
  readonly bootMedianSeconds: number | null;
  readonly crashFreezePer100DeviceDays: number | null;
  readonly incidents: number;
  readonly activeDevicesReporting: number;
}

/** Daily or ISO-week (Monday start) buckets across the filtered active fleet. */
export function buildTrend(data: FleetData, f: Filters, bucket: "day" | "week"): TrendPoint[] {
  const keys = new Set(applyFilters(data, f).filter((d) => d.lifecycle === "active").map((d) => d.deviceKey));
  const periodOf = (day: string): string => {
    if (bucket === "day") return day;
    const dow = (new Date(dayToMs(day)).getUTCDay() + 6) % 7; // Monday = 0
    return addDays(day, -dow);
  };
  const groups = new Map<string, { m: DeviceDailyMetric[]; inc: number }>();
  for (const day of eachDay(f.from, f.to)) groups.set(periodOf(day), groups.get(periodOf(day)) ?? { m: [], inc: 0 });
  for (const m of data.metrics) {
    if (keys.has(m.deviceKey) && inWindow(m.day, f)) groups.get(periodOf(m.day))?.m.push(m);
  }
  for (const i of data.incidents) {
    const day = dayOf(i.openedAt);
    if (i.deviceKey && keys.has(i.deviceKey) && inWindow(day, f)) {
      const g = groups.get(periodOf(day));
      if (g) g.inc += 1;
    }
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, g]) => {
      const crashDays = g.m.filter((x) => x.crashCount !== null).length;
      return {
        period,
        uptimePct: round(mean(g.m.map((x) => x.uptimePct)), 2),
        bootMedianSeconds: round(median(g.m.map((x) => x.bootSeconds)), 1),
        crashFreezePer100DeviceDays:
          crashDays > 0 ? round(((sum(g.m.map((x) => x.crashCount)) + sum(g.m.map((x) => x.freezeCount))) / crashDays) * 100, 2) : null,
        incidents: g.inc,
        activeDevicesReporting: new Set(g.m.map((x) => x.deviceKey)).size,
      };
    });
}

export interface FleetOverview {
  readonly activeDevices: number;
  readonly lifecycleCounts: Readonly<Record<string, number>>;
  readonly averageHealthScore: number | null;
  readonly rankedModelCount: number;
  readonly crashFreeRatePct: number | null;
  readonly incidentsPer100DeviceMonths: number | null;
  readonly incidents: number;
}

export function buildOverview(data: FleetData, f: Filters, rows: readonly ModelRow[]): FleetOverview {
  const devices = applyFilters(data, f);
  const counts: Record<string, number> = { active: 0, stale: 0, retired: 0, unenrolled: 0 };
  for (const d of devices) counts[d.lifecycle] = (counts[d.lifecycle] ?? 0) + 1;
  const scored = rows.filter((r) => r.inferred.score !== null && r.sample.meetsMinimum);
  const w = sum(scored.map((r) => r.activeDevices));
  const keys = new Set(devices.filter((d) => d.lifecycle === "active").map((d) => d.deviceKey));
  const mm = data.metrics.filter(
    (m) => keys.has(m.deviceKey) && inWindow(m.day, f) && m.crashCount !== null && m.sessionCount !== null,
  );
  const sessions = sum(mm.map((m) => m.sessionCount));
  const crashFree = sessions > 0 ? clamp((1 - sum(mm.map((m) => m.crashCount)) / sessions) * 100, 0, 100) : null;
  const exposure = sum(devices.map((d) => activeDeviceDays(d, f.from, f.to)));
  const incidents = sum(rows.map((r) => r.facts.incidents));
  return {
    activeDevices: counts["active"] ?? 0,
    lifecycleCounts: counts,
    averageHealthScore: w > 0 ? round(sum(scored.map((r) => (r.inferred.score as number) * r.activeDevices)) / w, 1) : null,
    rankedModelCount: scored.length,
    crashFreeRatePct: round(crashFree, 2),
    incidentsPer100DeviceMonths: round(incidentsPer100DeviceMonths(incidents, exposure), 2),
    incidents,
  };
}
