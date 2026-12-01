import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addDays, dayOf } from "../domain/dates.ts";
import { joinAll, type DeviceMapping, type RawIncident, type RawMetric } from "../domain/join.ts";
import type { Device, FleetData, SourceName, SourceStatus } from "../domain/types.ts";
import { FILE_NAMES, importByKind, importDevices, importIncidents, importMappings, importMetrics, type FileKind, type ImportResult } from "../ingest/csv.ts";
import { buildSampleData } from "../sources/sample.ts";
import { createControlUpAdapter } from "../sources/controlup.ts";
import { createIntuneAdapter } from "../sources/intune.ts";
import { createServiceNowAdapter } from "../sources/servicenow.ts";
import type { Settings } from "./env.ts";

export type ImportKind = "devices" | "metrics" | "incidents" | "mappings";

export interface Store {
  get(): FleetData;
  refresh(): Promise<void>;
  importCsv(kind: ImportKind, text: string): ImportResult<unknown>;
  testSource(name: SourceName): Promise<{ ok: boolean; message: string }>;
}

/**
 * In-memory store. Nothing is persisted: restart = refetch. Retention is applied on every
 * rebuild, so data older than the configured window is dropped from memory and never shown.
 * (If a database is added later, apply the same retention as a scheduled DELETE.)
 */
export function createStore(s: Settings, clock: () => string): Store {
  const intune = createIntuneAdapter(clock);
  const snow = createServiceNowAdapter();
  const cu = createControlUpAdapter();
  let devices: Device[] = [];
  let metrics: RawMetric[] = [];
  let incidents: RawIncident[] = [];
  let mappings: DeviceMapping[] = [];
  const status = new Map<SourceName, SourceStatus>();
  let current: FleetData = emptyData(clock());

  const setStatus = (source: SourceName, p: Partial<SourceStatus>) =>
    status.set(source, { source, state: "not_configured", lastSuccessfulRefreshAt: null, recordCount: 0, errorSummary: null, note: null, ...status.get(source), ...p });

  function rebuild(): void {
    const asOf = clock();
    const mCut = addDays(dayOf(asOf), -s.retentionDaysMetrics), iCut = addDays(dayOf(asOf), -s.retentionDaysIncidents);
    metrics = metrics.filter((m) => m.day >= mCut);
    incidents = incidents.filter((i) => dayOf(i.openedAt) >= iCut);
    const j = joinAll(devices, metrics, incidents, mappings);
    setStatus("activedirectory", { state: "not_configured", note: "Not used: the Entra device ID from Intune is the join key; no AD attributes are needed." });
    current = { devices: j.devices, metrics: j.metrics, incidents: j.incidents, sources: [...status.values()], join: j.report, isSample: false, asOf };
  }

  async function pull<T>(name: SourceName, a: { isConfigured(): { configured: boolean; missing: string[] }; fetch(since: null): Promise<T[]> }): Promise<T[] | null> {
    const c = a.isConfigured();
    if (!c.configured) { setStatus(name, { state: status.get(name)?.state === "csv_import" ? "csv_import" : "not_configured", errorSummary: `Missing: ${c.missing.join(", ")}` }); return null; }
    try { const rows = await a.fetch(null); setStatus(name, { state: "connected", lastSuccessfulRefreshAt: clock(), recordCount: rows.length, errorSummary: null }); return rows; }
    catch (e) { setStatus(name, { state: "disconnected", errorSummary: (e as Error).message.slice(0, 200) }); return null; }
  }

  /** Read whichever of the four export files exist in `dir`. Missing files leave that source "not configured". */
  function loadCsvDir(dir: string, kinds: readonly FileKind[] = ["devices", "metrics", "incidents", "mappings"]): void {
    const asOf = clock();
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);
    const apply = <T>(kind: FileKind, source: SourceName | null, assign: (rows: T[]) => void) => {
      if (!kinds.includes(kind)) return;
      const text = read(FILE_NAMES[kind]);
      if (text === null) { if (source) setStatus(source, { state: "not_configured", errorSummary: `File not found: ${FILE_NAMES[kind]}` }); return; }
      const r = importByKind(kind, text, asOf) as ImportResult<T>;
      if (r.fatal) { if (source) setStatus(source, { state: "disconnected", errorSummary: r.fatal.slice(0, 200) }); return; }
      assign(r.rows);
      if (source) setStatus(source, { state: "csv_import", lastSuccessfulRefreshAt: asOf, recordCount: r.rows.length, errorSummary: r.errors.length ? `${r.errors.length} of ${r.rowsRead} rows rejected (run npm run check-csv for details)` : null, note: `Loaded from ${FILE_NAMES[kind]}` });
    };
    apply<Device>("devices", "intune", (r) => { devices = r; });
    apply<RawMetric>("metrics", "controlup", (r) => { metrics = r; });
    apply<RawIncident>("incidents", "servicenow", (r) => { incidents = r; });
    apply<DeviceMapping>("mappings", null, (r) => { mappings = r; });
  }

  return {
    get: () => current,
    async refresh() {
      if (s.dataMode === "sample") { current = buildSampleData(clock()); return; }
      if (s.dataMode === "csv") { loadCsvDir(s.csvImportDir as string); rebuild(); return; }
      const d = await pull("intune", intune); if (d) devices = d;
      const i = await pull("servicenow", snow); if (i) incidents = i;
      setStatus("controlup", { note: "No API adapter: CSV import only until product/version is confirmed." });
      if (s.controlUpImportDir) { const t = existsSync(join(s.controlUpImportDir, FILE_NAMES.metrics)); if (t) { loadCsvDir(s.controlUpImportDir, ["metrics", "mappings"]); } }
      rebuild();
    },
    importCsv(kind, text) {
      if (s.dataMode === "sample") return { rows: [], errors: [], rowsRead: 0, fatal: "Imports are disabled in sample mode (DATA_MODE=sample)." };
      const asOf = clock();
      let r: ImportResult<unknown>;
      if (kind === "devices") { const x = importDevices(text, asOf, 14); if (!x.fatal) { devices = x.rows; setStatus("intune", { state: "csv_import", lastSuccessfulRefreshAt: asOf, recordCount: x.rows.length, errorSummary: x.errors.length ? `${x.errors.length} rows rejected` : null }); } r = x; }
      else if (kind === "metrics") { const x = importMetrics(text); if (!x.fatal) { metrics = x.rows; setStatus("controlup", { state: "csv_import", lastSuccessfulRefreshAt: asOf, recordCount: x.rows.length, errorSummary: x.errors.length ? `${x.errors.length} rows rejected` : null }); } r = x; }
      else if (kind === "incidents") { const x = importIncidents(text); if (!x.fatal) { incidents = x.rows; setStatus("servicenow", { state: "csv_import", lastSuccessfulRefreshAt: asOf, recordCount: x.rows.length, errorSummary: x.errors.length ? `${x.errors.length} rows rejected` : null }); } r = x; }
      else { const x = importMappings(text); if (!x.fatal) mappings = x.rows; r = x; }
      if (!r.fatal) rebuild();
      return r;
    },
    async testSource(name) {
      if (name === "intune") return intune.isConfigured().configured ? intune.testConnection() : { ok: false, message: `Not configured: ${intune.isConfigured().missing.join(", ")}` };
      if (name === "servicenow") return snow.isConfigured().configured ? snow.testConnection() : { ok: false, message: `Not configured: ${snow.isConfigured().missing.join(", ")}` };
      if (name === "controlup") return cu.testConnection();
      return { ok: false, message: "Active Directory is intentionally not used." };
    },
  };
}

export function emptyData(asOf: string): FleetData {
  return { devices: [], metrics: [], incidents: [], sources: [], isSample: false, asOf, join: { unmatchedMetricKeys: [], unmatchedIncidentRefs: [], duplicateDeviceKeys: [], duplicateMappings: [] } };
}
