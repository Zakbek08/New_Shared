import { daysBetweenIso } from "./dates.ts";
import type { Device, DeviceDailyMetric, DeviceLifecycle, Incident, JoinReport } from "./types.ts";

/**
 * Explicit mapping from a source system's own identifier to the approved DeviceKey.
 * There is deliberately NO fuzzy or name-based matching: an identifier is either
 * mapped, or equal to a known DeviceKey, or reported as unmatched.
 */
export interface DeviceMapping {
  readonly source: "controlup" | "servicenow";
  readonly sourceId: string;
  readonly deviceKey: string;
}

const norm = (s: string): string => s.trim().toLowerCase();

export interface RawMetric extends Omit<DeviceDailyMetric, "deviceKey"> {
  /** The source's own identifier (a DeviceKey, or whatever the mapping table maps). */
  readonly sourceId: string;
}
export interface RawIncident extends Omit<Incident, "deviceKey"> {}

export function classifyLifecycle(
  raw: { managed: boolean; retired: boolean; lastCheckInAt: string | null },
  asOf: string,
  staleAfterDays: number,
): DeviceLifecycle {
  if (raw.retired) return "retired";
  if (!raw.managed) return "unenrolled";
  if (raw.lastCheckInAt === null) return "stale";
  return daysBetweenIso(raw.lastCheckInAt, asOf) > staleAfterDays ? "stale" : "active";
}

/** Collapse duplicate DeviceKeys (keep the most recent check-in) and report them. */
export function dedupeDevices(devices: readonly Device[]): { devices: Device[]; duplicates: string[] } {
  const best = new Map<string, Device>();
  const dup = new Set<string>();
  for (const d of devices) {
    const k = norm(d.deviceKey);
    const cur = best.get(k);
    if (cur) {
      dup.add(d.deviceKey);
      if ((d.lastCheckInAt ?? "") > (cur.lastCheckInAt ?? "")) best.set(k, d);
    } else best.set(k, d);
  }
  return { devices: [...best.values()], duplicates: [...dup].sort() };
}

export function buildResolver(
  devices: readonly Device[],
  mappings: readonly DeviceMapping[],
): { resolve: (source: DeviceMapping["source"], id: string) => string | null; duplicateMappings: string[] } {
  const known = new Map(devices.map((d) => [norm(d.deviceKey), d.deviceKey]));
  const table = new Map<string, string>();
  const conflicted = new Set<string>();
  const dups: string[] = [];
  for (const m of mappings) {
    const k = `${m.source}\u0000${norm(m.sourceId)}`;
    const target = known.get(norm(m.deviceKey));
    if (!target) continue; // mapping to a device we do not have: ignored, records stay unmatched
    const prev = table.get(k);
    if (prev !== undefined && prev !== target) {
      conflicted.add(k);
      dups.push(`${m.source}:${m.sourceId}`);
    }
    table.set(k, target);
  }
  return {
    duplicateMappings: [...new Set(dups)].sort(),
    resolve(source, id) {
      const k = `${source}\u0000${norm(id)}`;
      if (conflicted.has(k)) return null; // ambiguous: never guess
      return table.get(k) ?? known.get(norm(id)) ?? null;
    },
  };
}

export function joinAll(
  devicesIn: readonly Device[],
  rawMetrics: readonly RawMetric[],
  rawIncidents: readonly RawIncident[],
  mappings: readonly DeviceMapping[],
): { devices: Device[]; metrics: DeviceDailyMetric[]; incidents: Incident[]; report: JoinReport } {
  const { devices, duplicates } = dedupeDevices(devicesIn);
  const { resolve, duplicateMappings } = buildResolver(devices, mappings);

  const unmatchedMetric = new Set<string>();
  const metrics: DeviceDailyMetric[] = [];
  for (const { sourceId, ...rest } of rawMetrics) {
    const deviceKey = resolve("controlup", sourceId);
    if (deviceKey === null) unmatchedMetric.add(sourceId);
    else metrics.push({ ...rest, deviceKey });
  }

  const unmatchedInc = new Set<string>();
  const incidents: Incident[] = rawIncidents.map((i) => {
    const deviceKey = resolve("servicenow", i.ciRef);
    if (deviceKey === null) unmatchedInc.add(i.ciRef);
    return { ...i, deviceKey };
  });

  return {
    devices,
    metrics,
    incidents,
    report: {
      unmatchedMetricKeys: [...unmatchedMetric].sort(),
      unmatchedIncidentRefs: [...unmatchedInc].sort(),
      duplicateDeviceKeys: duplicates,
      duplicateMappings,
    },
  };
}
