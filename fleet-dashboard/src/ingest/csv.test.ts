import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { importDevices, importIncidents, importMappings, importMetrics, neutraliseFormula, parseCsv, toCsv } from "./csv.ts";

const ASOF = "2026-12-01T00:00:00Z";
const tpl = (n: string) => readFileSync(new URL(`../../templates/${n}`, import.meta.url), "utf8");

test("shipped templates import cleanly (negative control for the rejection tests below)", () => {
  assert.equal(importDevices(tpl("intune_devices.csv"), ASOF, 14).errors.length, 0);
  assert.equal(importMetrics(tpl("controlup_metrics.csv")).rows.length, 1);
  assert.equal(importIncidents(tpl("servicenow_incidents.csv")).rows.length, 1);
  assert.equal(importMappings(tpl("device_map.csv")).rows.length, 2);
});

test("parser: quotes, escaped quotes, CRLF, embedded newline, BOM", () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x,1","he said ""hi"""\n"l1\nl2",z'), [["a", "b"], ["x,1", 'he said "hi"'], ["l1\nl2", "z"]]);
});

test("refuses personal-data and free-text columns outright", () => {
  for (const col of ["caller_id", "email", "short_description", "work_notes", "comments", "user_name", "assigned_to"]) {
    const r = importIncidents(`incident_id,ci_ref,opened_at,${col}\nINC1,ci,2026-11-01T00:00:00Z,x\n`);
    assert.match(r.fatal ?? "", /personal data or free text/, col);
    assert.equal(r.rows.length, 0);
  }
});

test("rejects unknown and missing columns", () => {
  assert.match(importIncidents("incident_id,ci_ref,opened_at,bogus\n").fatal ?? "", /Unknown column/);
  assert.match(importIncidents("incident_id,opened_at\n").fatal ?? "", /Missing required column/);
});

test("row validation: bad timestamp, out-of-range number, formula injection, control chars are rejected per row; good rows survive", () => {
  const h = "controlup_id,day,uptime_pct,boot_seconds,crash_count\n";
  const r = importMetrics(h + [
    "ok,2026-11-01,99,40,0",
    "bad-day,2026-02-30,99,40,0",
    "bad-pct,2026-11-01,101,40,0",
    "bad-int,2026-11-01,99,40,1.5",
    "=HYPERLINK(),2026-11-01,99,40,0",
    "short,2026-11-01",
    "nan,2026-11-01,abc,40,0",
  ].join("\n"));
  assert.equal(r.rows.length, 1);
  assert.equal(r.errors.length, 6);
  assert.deepEqual(r.errors.map((e) => e.row), [3, 4, 5, 6, 7, 8]);
  const ctl = importMetrics(h + "a\u0007b,2026-11-01,99,40,0\n");
  assert.equal(ctl.errors.length, 1);
});

test("timestamps must be UTC ISO-8601 with Z", () => {
  const h = "incident_id,ci_ref,opened_at\n";
  assert.equal(importIncidents(h + "I1,c,2026-11-01T10:00:00+02:00\n").errors.length, 1);
  assert.equal(importIncidents(h + "I1,c,2026-11-01 10:00:00\n").errors.length, 1);
  assert.equal(importIncidents(h + "I1,c,2026-11-01T10:00:00Z\n").errors.length, 0);
});

test("empty optional numbers are null (not measured), never 0", () => {
  const r = importMetrics("controlup_id,day,boot_seconds,crash_count\nk,2026-11-01,,\n");
  assert.equal(r.rows[0]?.bootSeconds, null);
  assert.equal(r.rows[0]?.crashCount, null);
});

test("oversize files are refused", () => {
  const big = "controlup_id,day\n" + "x".repeat(21 * 1024 * 1024);
  assert.match(importMetrics(big).fatal ?? "", /exceeds/);
});

test("export neutralises spreadsheet formulas and quotes fields (negative control: plain text untouched)", () => {
  assert.equal(neutraliseFormula("=1+1"), "'=1+1");
  assert.equal(neutraliseFormula("-2+3"), "'-2+3");
  assert.equal(neutraliseFormula("plain"), "plain");
  assert.equal(toCsv(["a"], [["=cmd|' /C calc'!A0"], ['x,"y"']]), `a\r\n'=cmd|' /C calc'!A0\r\n"x,""y"""\r\n`);
});

test("keepOnlyAccepted strips personal-data columns so a raw export can be loaded (negative control: raw file is refused)", async () => {
  const { keepOnlyAccepted } = await import("./csv.ts");
  const raw = "incident_id,caller_id,ci_ref,short_description,opened_at\nINC1,jdoe,ci1,my laptop broke,2026-11-01T10:00:00Z\n";
  assert.ok(importIncidents(raw).fatal);
  const k = keepOnlyAccepted(raw, "incidents");
  assert.deepEqual(k.dropped, ["caller_id", "short_description"]);
  assert.equal(importIncidents(k.text).rows.length, 1);
  assert.doesNotMatch(k.text, /jdoe|broke/);
});
