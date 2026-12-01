import { addDays, dayOf } from "../domain/dates.ts";
import { classifyLifecycle, joinAll, type RawIncident, type RawMetric } from "../domain/join.ts";
import type { Device, FleetData, SourceStatus } from "../domain/types.ts";

/**
 * Deterministic SAMPLE data. Everything here is synthetic: model names are invented
 * ("Aurora"/"Borealis"...), device keys are fake GUID-shaped strings, and nothing
 * describes any real company laptop. A seeded PRNG keeps output identical per run.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Profile {
  manufacturer: string; model: string; count: number; boot: number; uptime: number; crashRate: number; incidentRate: number; mem: number;
}
// Profiles are deliberately varied, including one under-sampled model and one without crash data.
const PROFILES: Profile[] = [
  { manufacturer: "SampleCo", model: "Aurora 14", count: 60, boot: 38, uptime: 98.6, crashRate: 0.01, incidentRate: 0.012, mem: 55 },
  { manufacturer: "SampleCo", model: "Aurora 16", count: 40, boot: 46, uptime: 98.0, crashRate: 0.02, incidentRate: 0.02, mem: 62 },
  { manufacturer: "Borealis", model: "Borealis X1", count: 50, boot: 72, uptime: 95.5, crashRate: 0.06, incidentRate: 0.06, mem: 82 },
  { manufacturer: "Borealis", model: "Borealis Lite", count: 30, boot: 55, uptime: 97.2, crashRate: 0.03, incidentRate: 0.03, mem: 70 },
  { manufacturer: "Cirrus", model: "Cirrus Pro", count: 6, boot: 150, uptime: 91, crashRate: 0.2, incidentRate: 0.2, mem: 92 },
];
const SITES = ["SITE-A", "SITE-B", "SITE-C"] as const;
const OS = ["10.0.22631", "10.0.26100"] as const;

export function buildSampleData(asOf: string): FleetData {
  const rnd = mulberry32(20261201);
  const today = dayOf(asOf);
  const devices: Device[] = [];
  const rawMetrics: RawMetric[] = [];
  const rawIncidents: RawIncident[] = [];
  let n = 0;
  let inc = 1;

  for (const p of PROFILES) {
    for (let i = 0; i < p.count; i++) {
      n++;
      const key = `sample-${String(n).padStart(5, "0")}`;
      const state = rnd();
      const retired = state > 0.97;
      const stale = !retired && state > 0.93;
      const lastCheckIn = retired || stale ? `${addDays(today, -(stale ? 30 : 90))}T08:00:00Z` : `${addDays(today, -Math.floor(rnd() * 2))}T07:00:00Z`;
      devices.push({
        deviceKey: key, intuneId: `sample-intune-${n}`, manufacturer: p.manufacturer, model: p.model,
        osVersion: OS[Math.floor(rnd() * OS.length)] as string, site: SITES[Math.floor(rnd() * SITES.length)] as string,
        compliance: rnd() > 0.95 ? "noncompliant" : "compliant",
        enrolledAt: `${addDays(today, -(120 + Math.floor(rnd() * 500)))}T09:00:00Z`,
        lastCheckInAt: lastCheckIn,
        lifecycle: classifyLifecycle({ managed: true, retired, lastCheckInAt: lastCheckIn }, asOf, 14),
      });
      if (retired) continue;
      // One ControlUp id per device that differs from the device key, exercised via the mapping table.
      const cuId = `CU-${String(n).padStart(5, "0")}`;
      const lemon = rnd() < 0.06; // a few genuinely troubled devices
      for (let d = 0; d < 60; d++) {
        const day = addDays(today, -d);
        if (rnd() < 0.15) continue; // laptop not seen that day
        const noise = () => 0.8 + rnd() * 0.4;
        const crashed = rnd() < p.crashRate * (lemon ? 4 : 1);
        rawMetrics.push({
          sourceId: cuId, day,
          uptimePct: Math.min(100, Math.round(p.uptime * (lemon ? 0.97 : 1) * noise() * 100) / 100),
          bootSeconds: Math.round(p.boot * (lemon ? 1.8 : 1) * noise()),
          logonSeconds: Math.round(25 * noise()),
          cpuPressurePct: Math.min(100, Math.round(40 * noise())),
          memoryPressurePct: Math.min(100, Math.round(p.mem * (lemon ? 1.15 : 1) * noise())),
          // Cirrus Pro reports no crash telemetry: exercises "insufficient data" handling.
          crashCount: p.model === "Cirrus Pro" ? null : crashed ? 1 : 0,
          freezeCount: p.model === "Cirrus Pro" ? null : rnd() < p.crashRate / 2 ? 1 : 0,
          sessionCount: p.model === "Cirrus Pro" ? null : 1 + Math.floor(rnd() * 3),
        });
      }
      const incidents = Math.floor(rnd() * 3 * (p.incidentRate * 20) * (lemon ? 3 : 1) / 2);
      for (let k = 0; k < Math.min(incidents, 6); k++) {
        const opened = addDays(today, -Math.floor(rnd() * 60));
        const resolved = rnd() > 0.2;
        rawIncidents.push({
          incidentId: `SAMPLE-INC-${String(inc++).padStart(6, "0")}`, ciRef: `snow-ci-${n}`,
          openedAt: `${opened}T10:00:00Z`, resolvedAt: resolved ? `${opened}T16:00:00Z` : null,
          category: rnd() > 0.5 ? "hardware" : "software", priority: String(2 + Math.floor(rnd() * 3)), state: resolved ? "Resolved" : "In Progress", reopenCount: rnd() > 0.9 ? 1 : 0,
        });
      }
    }
  }
  // Deliberate join problems so the unmatched/duplicate reporting is visible in the UI.
  rawMetrics.push({ sourceId: "CU-GHOST-1", day: addDays(today, -1), uptimePct: 99, bootSeconds: 40, logonSeconds: 20, cpuPressurePct: 30, memoryPressurePct: 50, crashCount: 0, freezeCount: 0, sessionCount: 1 });
  rawIncidents.push({ incidentId: "SAMPLE-INC-999999", ciRef: "snow-ci-unknown", openedAt: `${addDays(today, -3)}T10:00:00Z`, resolvedAt: null, category: "hardware", priority: "3", state: "New", reopenCount: 0 });
  const mappings = devices.flatMap((d) => {
    const k = d.deviceKey.slice(-5);
    return [
      { source: "controlup" as const, sourceId: `CU-${k}`, deviceKey: d.deviceKey },
      { source: "servicenow" as const, sourceId: `snow-ci-${Number(k)}`, deviceKey: d.deviceKey },
    ];
  });
  const joined = joinAll(devices, rawMetrics, rawIncidents, mappings);
  const sources: SourceStatus[] = (["intune", "controlup", "servicenow"] as const).map((source) => ({
    source, state: "sample", lastSuccessfulRefreshAt: null,
    recordCount: source === "intune" ? joined.devices.length : source === "controlup" ? joined.metrics.length : joined.incidents.length,
    errorSummary: null, note: "Synthetic sample data. Not a connection to the real system.",
  }));
  sources.push({ source: "activedirectory", state: "not_configured", lastSuccessfulRefreshAt: null, recordCount: 0, errorSummary: null, note: "Not used: Entra device ID from Intune already provides the join key." });
  return { devices: joined.devices, metrics: joined.metrics, incidents: joined.incidents, sources, join: joined.report, isSample: true, asOf };
}
