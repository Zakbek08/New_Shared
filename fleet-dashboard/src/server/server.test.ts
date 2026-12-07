import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createAudit } from "./audit.ts";
import { createApp } from "./app.ts";
import { roleFromClaims, sign, verify } from "./auth.ts";
import { loadSettings, type Role } from "./env.ts";
import { createStore } from "./store.ts";

const ENV = { NODE_ENV: "test", DEV_AUTH_BYPASS: "true", SESSION_SECRET: "x".repeat(40), DATA_MODE: "sample" };
const settings = loadSettings(ENV);
const clock = () => "2026-12-01T12:00:00Z";
const logs: string[] = [];
const audit = createAudit((l) => logs.push(l), clock);
const store = createStore(settings, clock);
let base = "";
let close: () => void;

before(async () => {
  await store.refresh();
  const srv = createApp({ settings, store, audit, clock }).listen(0);
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  close = () => srv.close();
});
after(() => close());

const cookieFor = (role: Role, exp = Math.floor(Date.now() / 1000) + 600) => `fd_session=${encodeURIComponent(sign({ oid: "u1", role, exp }, settings.sessionSecret))}`;
const get = (p: string, role?: Role) => fetch(base + p, { headers: role ? { cookie: cookieFor(role) } : {}, redirect: "manual" });

test("settings fail closed", () => {
  assert.throws(() => loadSettings({ ...ENV, NODE_ENV: "production", APP_BASE_URL: "https://x" }), /DEV_AUTH_BYPASS must not be set/);
  assert.throws(() => loadSettings({ NODE_ENV: "development", SESSION_SECRET: "x".repeat(40) }), /Sign-in is not configured/);
  assert.throws(() => loadSettings({ ...ENV, SESSION_SECRET: "short" }), /SESSION_SECRET/);
  assert.throws(() => loadSettings({ ...ENV, DATA_MODE: "live" }), /not allowed with DATA_MODE=live/);
});

test("every data endpoint requires a session", async () => {
  for (const p of ["/api/overview", "/api/attention", "/api/sources", "/api/meta", "/api/export/models.csv", "/api/config"]) assert.equal((await get(p)).status, 401, p);
  assert.equal((await get("/")).status, 302); // unauthenticated page request is redirected to sign-in
});

test("tampered or expired sessions are rejected", async () => {
  const good = cookieFor("admin");
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: good } })).status, 200);
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: good.replace("fd_session=", "fd_session=A") } })).status, 401);
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: cookieFor("admin", 1) } })).status, 401);
  assert.equal(verify(sign({ a: 1 }, "s".repeat(40)), "t".repeat(40)), null);
});

test("role gating: viewer sees aggregates only; analyst gets device level; admin gets config", async () => {
  assert.equal((await get("/api/overview", "viewer")).status, 200);
  assert.equal((await get("/api/attention", "viewer")).status, 403);
  assert.equal((await get("/api/export/attention.csv", "viewer")).status, 403);
  assert.equal((await get("/api/attention", "it_analyst")).status, 200);
  assert.equal((await get("/api/config", "it_analyst")).status, 403);
  assert.equal((await get("/api/config", "admin")).status, 200);
});

test("viewer payloads contain no device keys (aggregation only)", async () => {
  const body = await (await get("/api/overview", "viewer")).text();
  assert.doesNotMatch(body, /sample-\d{5}/);
  const att = await (await get("/api/attention", "it_analyst")).text();
  assert.match(att, /sample-\d{5}/); // negative control: the analyst endpoint does carry keys
});

test("sample data is labelled in API payloads and CSV exports", async () => {
  assert.equal(((await (await get("/api/overview", "viewer")).json()) as { isSample: boolean }).isSample, true);
  assert.match(await (await get("/api/export/models.csv", "it_analyst")).text(), /^# SAMPLE DATA/);
});

test("device-level access and exports are audited without secrets or free text", async () => {
  logs.length = 0;
  await get("/api/attention?model=Aurora%2014", "it_analyst");
  await get("/api/attention", "viewer");
  const parsed = logs.map((l) => JSON.parse(l) as { event: string; detail?: { filterKeys?: string[] } });
  assert.ok(parsed.some((l) => l.event === "access.device_level"));
  assert.ok(parsed.some((l) => l.event === "access.denied"));
  assert.deepEqual(parsed.find((l) => l.event === "access.device_level")?.detail?.filterKeys, ["model"]); // names, not values
  assert.doesNotMatch(logs.join(), /Aurora|secret|@/);
});

test("state-changing endpoints need the CSRF header; imports are refused in sample mode", async () => {
  const noHdr = await fetch(`${base}/api/refresh`, { method: "POST", headers: { cookie: cookieFor("admin") } });
  assert.equal(noHdr.status, 403);
  const foreign = await fetch(`${base}/api/refresh`, { method: "POST", headers: { cookie: cookieFor("admin"), "x-requested-with": "fleet-dashboard", origin: "https://evil.example" } });
  assert.equal(foreign.status, 403);
  const imp = await fetch(`${base}/api/import/metrics`, { method: "POST", headers: { cookie: cookieFor("admin"), "x-requested-with": "fleet-dashboard", "content-type": "text/csv" }, body: "controlup_id,day\n" });
  assert.equal(imp.status, 422);
  assert.equal((await fetch(`${base}/api/refresh`, { method: "POST", headers: { cookie: cookieFor("analyst" as Role), "x-requested-with": "fleet-dashboard" } })).status, 401); // bogus role value in a validly-signed cookie is not "admin"
});

test("invalid query parameters are rejected", async () => {
  assert.equal((await get("/api/overview?from=2026-13-01", "viewer")).status, 400);
  assert.equal((await get("/api/overview?from=2026-11-30&to=2026-11-01", "viewer")).status, 400);
  assert.equal((await get("/api/overview?from=2024-01-01&to=2026-11-01", "viewer")).status, 400);
});

test("security headers are set", async () => {
  const r = await get("/api/me", "viewer");
  assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("Entra app roles map to the highest granted dashboard role; no role => null", () => {
  const map = { viewer: ["Fleet.Viewer"], it_analyst: ["Fleet.Analyst"], admin: ["Fleet.Admin"] };
  assert.equal(roleFromClaims(["Fleet.Viewer", "Fleet.Admin"], map), "admin");
  assert.equal(roleFromClaims(["Fleet.Analyst"], map), "it_analyst");
  assert.equal(roleFromClaims(["Other"], map), null);
  assert.equal(roleFromClaims([], { viewer: [], it_analyst: [], admin: [] }), null);
});

test("CSV mode loads the export folder, joins via mapping, and is not labelled sample", async () => {
  const { mkdtempSync, copyFileSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "csv-"));
  const tpl = new URL("../../templates/", import.meta.url).pathname;
  for (const f of readdirSync(tpl)) copyFileSync(join(tpl, f), join(dir, f));
  const s = loadSettings({ ...ENV, DATA_MODE: "csv", CSV_IMPORT_DIR: dir });
  const st = createStore(s, clock);
  await st.refresh();
  const d = st.get();
  assert.equal(d.isSample, false);
  assert.equal(d.devices.length, 1);
  assert.equal(d.metrics.length, 1); // joined through device_map.csv or identity key
  assert.equal(d.sources.find((x) => x.source === "intune")?.state, "csv_import");
  rmSync(dir, { recursive: true, force: true });
  assert.throws(() => loadSettings({ ...ENV, DATA_MODE: "csv" }), /CSV_IMPORT_DIR/);
  assert.throws(() => loadSettings({ ...ENV, DATA_MODE: "live" }), /not allowed with DATA_MODE=live/);
});
