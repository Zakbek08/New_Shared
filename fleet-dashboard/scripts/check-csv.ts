/**
 * Validate (and optionally reduce) the CSV export files before loading them.
 *   npm run check-csv -- <dir>                 report only
 *   npm run check-csv -- <dir> --clean <out>   also write copies keeping only accepted columns
 * Prints counts and row numbers only, never cell values, so the output is safe to paste into a ticket.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayOf } from "../src/domain/dates.ts";
import { joinAll } from "../src/domain/join.ts";
import { COLUMNS, FILE_NAMES, importDevices, importIncidents, importMappings, importMetrics, keepOnlyAccepted, type FileKind } from "../src/ingest/csv.ts";

const [dir, flag, outDir] = process.argv.slice(2);
if (!dir) { console.error("usage: npm run check-csv -- <dir> [--clean <outdir>]"); process.exit(2); }
const asOf = new Date().toISOString();
const kinds = Object.keys(COLUMNS) as FileKind[];
let problems = 0;
const cleaned = new Map<FileKind, string>();

for (const kind of kinds) {
  const path = join(dir, FILE_NAMES[kind]);
  console.log(`\n${FILE_NAMES[kind]}`);
  if (!existsSync(path)) { console.log("  not found (skipped)"); continue; }
  let text = readFileSync(path, "utf8");
  if (flag === "--clean" && outDir) {
    const k = keepOnlyAccepted(text, kind);
    if (k.dropped.length) console.log(`  dropped ${k.dropped.length} column(s): ${k.dropped.join(", ")}`);
    text = k.text;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, FILE_NAMES[kind]), text, { mode: 0o600 });
    cleaned.set(kind, text);
  }
  const r = kind === "devices" ? importDevices(text, asOf, 14) : kind === "metrics" ? importMetrics(text) : kind === "incidents" ? importIncidents(text) : importMappings(text);
  if (r.fatal) { problems++; console.log(`  REFUSED: ${r.fatal}`); continue; }
  console.log(`  rows read ${r.rowsRead}, accepted ${r.rows.length}, rejected ${r.errors.length}`);
  if (r.errors.length) problems++;
  const byReason = new Map<string, number>();
  for (const e of r.errors) { const k = e.message.replace(/expected \d+ columns, found \d+/, "wrong column count"); byReason.set(k, (byReason.get(k) ?? 0) + 1); }
  for (const [reason, n] of [...byReason].slice(0, 8)) console.log(`    ${n} x ${reason}   (first at line ${r.errors.find((e) => e.message.startsWith(reason.split(":")[0] ?? ""))?.row ?? "?"})`);
}

const read = (k: FileKind) => { const t = cleaned.get(k) ?? (existsSync(join(dir, FILE_NAMES[k])) ? readFileSync(join(dir, FILE_NAMES[k]), "utf8") : null); return t; };
const [d, m, i, p] = [read("devices"), read("metrics"), read("incidents"), read("mappings")];
if (d && m && i) {
  const dev = importDevices(d, asOf, 14), met = importMetrics(m), inc = importIncidents(i), map = p ? importMappings(p) : null;
  if (!dev.fatal && !met.fatal && !inc.fatal) {
    const j = joinAll(dev.rows, met.rows, inc.rows, map && !map.fatal ? map.rows : []);
    const days = met.rows.map((x) => x.day).sort();
    console.log(`\nJoin report (${dayOf(asOf)})`);
    console.log(`  devices ${j.devices.length}; metric rows joined ${j.metrics.length} of ${met.rows.length}; incidents linked ${j.incidents.filter((x) => x.deviceKey).length} of ${inc.rows.length}`);
    console.log(`  unmatched ControlUp ids: ${j.report.unmatchedMetricKeys.length}; unmatched ServiceNow CI refs: ${j.report.unmatchedIncidentRefs.length}; duplicate device keys: ${j.report.duplicateDeviceKeys.length}; conflicting mappings: ${j.report.duplicateMappings.length}`);
    if (days.length) console.log(`  metrics span ${days[0]} to ${days[days.length - 1]} (${new Set(days).size} distinct days)`);
    if (j.report.unmatchedMetricKeys.length > met.rows.length * 0.2) { problems++; console.log("  WARNING: many ControlUp ids do not match any device. Add rows to device_map.csv."); }
  }
}
console.log(problems ? `\n${problems} file(s) need attention.` : "\nAll files OK.");
process.exit(problems ? 1 : 0);
