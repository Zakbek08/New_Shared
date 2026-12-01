import { z } from "zod";
import { isValidDay } from "../domain/dates.ts";
import type { DeviceMapping, RawIncident, RawMetric } from "../domain/join.ts";
import { classifyLifecycle } from "../domain/join.ts";
import type { Device } from "../domain/types.ts";

export const LIMITS = { maxBytes: 20 * 1024 * 1024, maxRows: 500_000, maxFieldLength: 200 } as const;

/** Columns that must never be imported: personal data or free text the brief excludes. */
const FORBIDDEN_HEADER = /(caller|requester|requested[_ ]?by|user[_ ]?(name|id|principal)|upn|e-?mail|first[_ ]?name|last[_ ]?name|employee|owner|assigned|comment|work[_ ]?note|description|short[_ ]?desc|attachment|phone|resolution[_ ]?notes?|close[_ ]?notes?)/i;

export interface RowError { readonly row: number; readonly message: string }
export interface ImportResult<T> {
  readonly rows: T[];
  readonly errors: RowError[];
  readonly rowsRead: number;
  /** Set when the whole file was refused (bad header, too large). */
  readonly fatal: string | null;
}

/** RFC 4180 parser: quoted fields, escaped quotes, CRLF/LF, embedded newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === "") inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length > 0) { row.push(field); if (row.length > 1 || row[0] !== "") rows.push(row); }
  return rows;
}

/** CSV/spreadsheet formula injection: a leading = + - @ tab or CR makes Excel run the cell. */
export function neutraliseFormula(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

export function toCsv(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | null>>): string {
  const cell = (v: string | number | null): string => {
    const s = v === null ? "" : neutraliseFormula(String(v));
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header.map(cell).join(","), ...rows.map((r) => r.map(cell).join(","))].join("\r\n") + "\r\n";
}

// ---- field schemas -------------------------------------------------------------------------

/** Identifiers/labels: printable, no control chars, no leading formula characters, bounded. */
const safeText = z.string().trim().min(1).max(LIMITS.maxFieldLength)
  // eslint-disable-next-line no-control-regex
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "contains control characters")
  .refine((s) => !/^[=+\-@]/.test(s), "must not start with = + - @");
const optText = z.string().trim().max(LIMITS.maxFieldLength).transform((s) => (s === "" ? null : s))
  // eslint-disable-next-line no-control-regex
  .refine((s) => s === null || (!/[\u0000-\u001f\u007f]/.test(s) && !/^[=+\-@]/.test(s)), "invalid text");
const num = (lo: number, hi: number) =>
  z.string().trim().transform((s, ctx) => {
    if (s === "") return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n < lo || n > hi) { ctx.addIssue({ code: "custom", message: `must be a number between ${lo} and ${hi}` }); return z.NEVER; }
    return n;
  });
const int = (lo: number, hi: number) => num(lo, hi).refine((n) => n === null || Number.isInteger(n), "must be a whole number");
const isoTs = z.string().trim().refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(s) && !Number.isNaN(Date.parse(s)), "must be an ISO-8601 UTC timestamp ending in Z");
const optTs = z.string().trim().transform((s) => (s === "" ? null : s)).refine((s) => s === null || (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(s) && !Number.isNaN(Date.parse(s))), "must be an ISO-8601 UTC timestamp ending in Z");
const day = z.string().trim().refine(isValidDay, "must be a valid YYYY-MM-DD date");

function importTable<S extends z.ZodRawShape, T>(
  text: string,
  columns: S,
  required: readonly (keyof S & string)[],
  map: (row: z.infer<z.ZodObject<S>>) => T,
): ImportResult<T> {
  const fail = (fatal: string): ImportResult<T> => ({ rows: [], errors: [], rowsRead: 0, fatal });
  if (Buffer.byteLength(text, "utf8") > LIMITS.maxBytes) return fail(`File exceeds ${LIMITS.maxBytes} bytes.`);
  const table = parseCsv(text);
  const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
  if (header.length === 0) return fail("File is empty.");
  const known = new Set(Object.keys(columns));
  const banned = header.filter((h) => FORBIDDEN_HEADER.test(h));
  if (banned.length) return fail(`Refused: column(s) ${banned.join(", ")} look like personal data or free text. This dashboard never imports those; remove them from the export.`);
  const unknown = header.filter((h) => !known.has(h));
  if (unknown.length) return fail(`Unknown column(s): ${unknown.join(", ")}. See templates/ for the accepted columns.`);
  const missing = required.filter((r) => !header.includes(r));
  if (missing.length) return fail(`Missing required column(s): ${missing.join(", ")}.`);
  if (header.length !== new Set(header).size) return fail("Duplicate column names in header.");
  if (table.length - 1 > LIMITS.maxRows) return fail(`More than ${LIMITS.maxRows} rows.`);

  const schema = z.object(columns);
  const rows: T[] = [];
  const errors: RowError[] = [];
  for (let r = 1; r < table.length; r++) {
    const cells = table[r] as string[];
    const rowNo = r + 1; // 1-based line number including the header
    if (cells.length !== header.length) { errors.push({ row: rowNo, message: `expected ${header.length} columns, found ${cells.length}` }); continue; }
    const obj: Record<string, string> = {};
    header.forEach((h, i) => { obj[h] = cells[i] as string; });
    for (const k of known) if (!(k in obj)) obj[k] = "";
    const parsed = schema.safeParse(obj);
    if (!parsed.success) {
      errors.push({ row: rowNo, message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      continue;
    }
    rows.push(map(parsed.data));
  }
  return { rows, errors, rowsRead: table.length - 1, fatal: null };
}

export function importDevices(text: string, asOf: string, staleAfterDays: number): ImportResult<Device> {
  return importTable(
    text,
    {
      device_key: safeText, intune_id: optText, manufacturer: safeText, model: safeText, os_version: safeText, site: optText,
      compliance_state: z.enum(["compliant", "noncompliant", "unknown"]),
      management_state: z.enum(["managed", "retired", "unenrolled"]),
      enrolled_at: optTs, last_check_in_at: optTs,
    },
    ["device_key", "manufacturer", "model", "os_version", "compliance_state", "management_state"],
    (r): Device => ({
      deviceKey: r.device_key, intuneId: r.intune_id, manufacturer: r.manufacturer, model: r.model, osVersion: r.os_version,
      site: r.site, compliance: r.compliance_state, enrolledAt: r.enrolled_at, lastCheckInAt: r.last_check_in_at,
      lifecycle: classifyLifecycle({ managed: r.management_state !== "unenrolled", retired: r.management_state === "retired", lastCheckInAt: r.last_check_in_at }, asOf, staleAfterDays),
    }),
  );
}

export function importMetrics(text: string): ImportResult<RawMetric> {
  return importTable(
    text,
    {
      controlup_id: safeText, day, uptime_pct: num(0, 100), boot_seconds: num(0, 36_000), logon_seconds: num(0, 36_000),
      cpu_pressure_pct: num(0, 100), memory_pressure_pct: num(0, 100), crash_count: int(0, 10_000), freeze_count: int(0, 10_000), session_count: int(0, 100_000),
    },
    ["controlup_id", "day"],
    (r): RawMetric => ({
      sourceId: r.controlup_id, day: r.day, uptimePct: r.uptime_pct, bootSeconds: r.boot_seconds, logonSeconds: r.logon_seconds,
      cpuPressurePct: r.cpu_pressure_pct, memoryPressurePct: r.memory_pressure_pct, crashCount: r.crash_count, freezeCount: r.freeze_count, sessionCount: r.session_count,
    }),
  );
}

export function importIncidents(text: string): ImportResult<RawIncident> {
  return importTable(
    text,
    { incident_id: safeText, ci_ref: safeText, opened_at: isoTs, resolved_at: optTs, category: optText, priority: optText, state: optText, reopen_count: int(0, 1000) },
    ["incident_id", "ci_ref", "opened_at"],
    (r): RawIncident => ({
      incidentId: r.incident_id, ciRef: r.ci_ref, openedAt: r.opened_at, resolvedAt: r.resolved_at,
      category: r.category, priority: r.priority, state: r.state, reopenCount: r.reopen_count,
    }),
  );
}

export function importMappings(text: string): ImportResult<DeviceMapping> {
  return importTable(
    text,
    { source: z.enum(["controlup", "servicenow"]), source_id: safeText, device_key: safeText },
    ["source", "source_id", "device_key"],
    (r): DeviceMapping => ({ source: r.source, sourceId: r.source_id, deviceKey: r.device_key }),
  );
}

/** Accepted columns per file kind (single source of truth for the checker and the cleaner). */
export const COLUMNS = {
  devices: ["device_key", "intune_id", "manufacturer", "model", "os_version", "site", "compliance_state", "management_state", "enrolled_at", "last_check_in_at"],
  metrics: ["controlup_id", "day", "uptime_pct", "boot_seconds", "logon_seconds", "cpu_pressure_pct", "memory_pressure_pct", "crash_count", "freeze_count", "session_count"],
  incidents: ["incident_id", "ci_ref", "opened_at", "resolved_at", "category", "priority", "state", "reopen_count"],
  mappings: ["source", "source_id", "device_key"],
} as const;
export const FILE_NAMES = { devices: "intune_devices.csv", metrics: "controlup_metrics.csv", incidents: "servicenow_incidents.csv", mappings: "device_map.csv" } as const;
export type FileKind = keyof typeof COLUMNS;

export function importByKind(kind: FileKind, text: string, asOf: string, staleAfterDays = 14): ImportResult<unknown> {
  return kind === "devices" ? importDevices(text, asOf, staleAfterDays) : kind === "metrics" ? importMetrics(text) : kind === "incidents" ? importIncidents(text) : importMappings(text);
}

/**
 * Keep only the accepted columns (dropping personal-data and any other extra columns) so a raw
 * portal export can be reduced to the template. Returns the dropped header names for reporting.
 */
export function keepOnlyAccepted(text: string, kind: FileKind): { text: string; dropped: string[] } {
  const table = parseCsv(text);
  const header = (table[0] ?? []).map((h) => h.trim().toLowerCase());
  const allowed = new Set<string>(COLUMNS[kind]);
  const keep = header.map((h, i) => (allowed.has(h) ? i : -1)).filter((i) => i >= 0);
  const dropped = header.filter((h) => !allowed.has(h));
  const out = table.map((row) => keep.map((i) => row[i] ?? ""));
  return { text: toCsv(out[0] ?? [], out.slice(1)), dropped };
}
