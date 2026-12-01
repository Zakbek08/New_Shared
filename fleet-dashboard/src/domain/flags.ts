import type { ScoringConfig } from "./config.ts";
import { addDays, dayOf, daysBetweenIso } from "./dates.ts";
import { applyFilters, type Filters } from "./analysis.ts";
import { sum } from "./stats.ts";
import type { Device, DeviceDailyMetric, FleetData } from "./types.ts";

export type Severity = "high" | "medium" | "low";
export type FlagKind = "slow_boot" | "memory_pressure" | "crashes_freezes" | "repeat_incidents" | "stale_checkin" | "noncompliant";

export interface DeviceFlag {
  readonly deviceKey: string;
  readonly manufacturer: string;
  readonly model: string;
  readonly kind: FlagKind;
  readonly severity: Severity;
  /** Plain-language trigger: metric, threshold, window, and evidence. */
  readonly reason: string;
  readonly metric: string;
  readonly threshold: string;
  readonly window: string;
  readonly lastObservedAt: string | null;
  readonly intuneId: string | null;
  readonly incidentIds: readonly string[];
}

const SEV_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Evaluate device-level flags as of `f.to`. A flag needs a *pattern* (N of the last W
 * days), never a single observation, and never fires on days with no data.
 */
export function buildDeviceFlags(data: FleetData, f: Filters, cfg: ScoringConfig, asOf: string): DeviceFlag[] {
  const t = cfg.deviceFlags;
  const devices = applyFilters(data, f).filter((d) => d.lifecycle === "active" || d.lifecycle === "stale");
  const metricsByDevice = new Map<string, DeviceDailyMetric[]>();
  for (const m of data.metrics) {
    const list = metricsByDevice.get(m.deviceKey) ?? [];
    list.push(m);
    metricsByDevice.set(m.deviceKey, list);
  }
  const out: DeviceFlag[] = [];

  for (const d of devices) {
    const base = { deviceKey: d.deviceKey, manufacturer: d.manufacturer, model: d.model, intuneId: d.intuneId };
    const metrics = (metricsByDevice.get(d.deviceKey) ?? []).sort((a, b) => a.day.localeCompare(b.day));
    const lastObservedAt = metrics.length ? (metrics[metrics.length - 1] as DeviceDailyMetric).day : null;

    if (d.lifecycle === "stale") {
      const days = d.lastCheckInAt ? Math.floor(daysBetweenIso(d.lastCheckInAt, asOf)) : null;
      out.push({
        ...base, kind: "stale_checkin", severity: "low",
        reason: days === null ? "Device has never checked in to Intune." : `No Intune check-in for ${days} days (threshold ${t.staleAfterDays}).`,
        metric: "Days since Intune check-in", threshold: `> ${t.staleAfterDays} days`, window: `as of ${dayOf(asOf)}`,
        lastObservedAt: d.lastCheckInAt, incidentIds: [],
      });
      continue; // a stale device's performance data is not trustworthy enough to flag on
    }
    if (d.compliance === "noncompliant") {
      out.push({
        ...base, kind: "noncompliant", severity: "low",
        reason: "Intune reports this device as non-compliant.", metric: "Intune compliance state", threshold: "compliant",
        window: `as of ${dayOf(asOf)}`, lastObservedAt: d.lastCheckInAt, incidentIds: [],
      });
    }

    const winStart = addDays(f.to, -(t.windowDays - 1));
    const win = metrics.filter((m) => m.day >= winStart && m.day <= f.to);
    const boot = win.filter((m) => m.bootSeconds !== null);
    const bootOver = boot.filter((m) => (m.bootSeconds as number) > t.bootSecondsThreshold);
    if (boot.length >= t.minDaysWithData && bootOver.length >= t.bootDaysRequired) {
      out.push({
        ...base, kind: "slow_boot", severity: bootOver.length === boot.length && boot.length >= 6 ? "high" : "medium",
        reason: `Boot time is above ${t.bootSecondsThreshold} s on ${bootOver.length} of the last ${boot.length} days with data (window ${winStart} to ${f.to}).`,
        metric: "Boot duration", threshold: `> ${t.bootSecondsThreshold} s on at least ${t.bootDaysRequired} days`,
        window: `${t.windowDays} days to ${f.to}`, lastObservedAt: (boot[boot.length - 1] as DeviceDailyMetric).day, incidentIds: [],
      });
    }
    const mem = win.filter((m) => m.memoryPressurePct !== null);
    const memOver = mem.filter((m) => (m.memoryPressurePct as number) > t.memoryPressureThresholdPct);
    if (mem.length >= t.minDaysWithData && memOver.length >= t.memoryDaysRequired) {
      out.push({
        ...base, kind: "memory_pressure", severity: "medium",
        reason: `Memory pressure is above ${t.memoryPressureThresholdPct}% on ${memOver.length} of the last ${mem.length} days with data (window ${winStart} to ${f.to}).`,
        metric: "Memory pressure", threshold: `> ${t.memoryPressureThresholdPct}% on at least ${t.memoryDaysRequired} days`,
        window: `${t.windowDays} days to ${f.to}`, lastObservedAt: (mem[mem.length - 1] as DeviceDailyMetric).day, incidentIds: [],
      });
    }
    const crashStart = addDays(f.to, -(t.crashWindowDays - 1));
    const cw = metrics.filter((m) => m.day >= crashStart && m.day <= f.to && m.crashCount !== null);
    const events = sum(cw.map((m) => m.crashCount)) + sum(cw.map((m) => m.freezeCount));
    if (cw.length > 0 && events >= t.crashEventsRequired) {
      out.push({
        ...base, kind: "crashes_freezes", severity: events >= t.crashEventsRequired * 2 ? "high" : "medium",
        reason: `${events} crash/freeze events across ${cw.length} days with data in the last ${t.crashWindowDays} days (threshold ${t.crashEventsRequired}).`,
        metric: "Crashes + freezes", threshold: `>= ${t.crashEventsRequired} events`, window: `${t.crashWindowDays} days to ${f.to}`,
        lastObservedAt: (cw[cw.length - 1] as DeviceDailyMetric).day, incidentIds: [],
      });
    }
    const incStart = addDays(f.to, -(t.incidentWindowDays - 1));
    const inc = data.incidents.filter((i) => i.deviceKey === d.deviceKey && dayOf(i.openedAt) >= incStart && dayOf(i.openedAt) <= f.to);
    if (inc.length >= t.incidentsRequired) {
      const latest = inc.map((i) => i.openedAt).sort().pop() ?? null;
      out.push({
        ...base, kind: "repeat_incidents", severity: inc.length >= t.incidentsRequired + 2 ? "high" : "medium",
        reason: `${inc.length} support incidents opened in the last ${t.incidentWindowDays} days (threshold ${t.incidentsRequired}). Incident count only; review the records for context.`,
        metric: "Incidents opened", threshold: `>= ${t.incidentsRequired} incidents`, window: `${t.incidentWindowDays} days to ${f.to}`,
        lastObservedAt: latest, incidentIds: inc.map((i) => i.incidentId).sort(),
      });
    }
  }
  return out.sort(
    (a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.deviceKey.localeCompare(b.deviceKey) || a.kind.localeCompare(b.kind),
  );
}

export type { Device };
