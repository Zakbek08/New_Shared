import express from "express";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { buildModelRows, buildOverview, buildTrend, applyFilters, type Filters } from "../domain/analysis.ts";
import { defaultScoringConfig, type ScoringConfig } from "../domain/config.ts";
import { addDays, dayOf, daysInclusive, isValidDay } from "../domain/dates.ts";
import { buildDeviceFlags } from "../domain/flags.ts";
import { toCsv } from "../ingest/csv.ts";
import type { Audit } from "./audit.ts";
import { attachSession, authRouter, requireRole } from "./auth.ts";
import type { Settings } from "./env.ts";
import type { ImportKind, Store } from "./store.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../../public", import.meta.url));
const MAX_RANGE_DAYS = 400;

const text = z.string().trim().min(1).max(120).optional();
const QuerySchema = z.object({
  from: z.string().refine(isValidDay).optional(), to: z.string().refine(isValidDay).optional(),
  model: text, manufacturer: text, osVersion: text, site: text, bucket: z.enum(["day", "week"]).optional(),
});

export interface Deps { settings: Settings; store: Store; audit: Audit; clock: () => string; config?: ScoringConfig }

export function createApp({ settings, store, audit, clock, config = defaultScoringConfig() }: Deps) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    if (settings.nodeEnv === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });
  app.use(attachSession(settings));
  app.use(authRouter(settings, audit, express));

  // State-changing requests must carry a custom header (not sendable cross-site without CORS) and a same-origin Origin.
  const csrf: express.RequestHandler = (req, res, next) => {
    const origin = req.headers.origin;
    if (req.headers["x-requested-with"] !== "fleet-dashboard" || (origin && origin !== new URL(settings.baseUrl).origin)) { res.status(403).json({ error: "csrf check failed" }); return; }
    next();
  };
  const api = express.Router();
  api.use((req, res, next) => (req.session ? next() : void res.status(401).json({ error: "authentication required" })));

  function parseFilters(req: express.Request, res: express.Response): Filters | null {
    const q = QuerySchema.safeParse(req.query);
    if (!q.success) { res.status(400).json({ error: "invalid query", issues: q.error.issues.map((i) => i.path.join(".")) }); return null; }
    const asOfDay = dayOf(clock());
    const to = q.data.to ?? asOfDay;
    const from = q.data.from ?? addDays(to, -29);
    if (from > to || daysInclusive(from, to) > MAX_RANGE_DAYS) { res.status(400).json({ error: `date range must be 1-${MAX_RANGE_DAYS} days, from <= to` }); return null; }
    return { from, to, model: q.data.model, manufacturer: q.data.manufacturer, osVersion: q.data.osVersion, site: q.data.site };
  }
  const sampleBanner = () => store.get().isSample;

  api.get("/me", (req, res) => res.json({ role: req.session?.role, sample: sampleBanner() }));

  api.get("/meta", requireRole("viewer", audit), (_req, res) => {
    const d = store.get();
    const uniq = (f: (x: (typeof d.devices)[number]) => string | null) => [...new Set(d.devices.map(f).filter((v): v is string => !!v))].sort();
    res.json({
      isSample: d.isSample, asOf: d.asOf, timezone: "UTC",
      refreshIntervalMinutes: settings.refreshIntervalMinutes,
      retention: { metricsDays: settings.retentionDaysMetrics, incidentsDays: settings.retentionDaysIncidents },
      options: { manufacturers: uniq((x) => x.manufacturer), models: uniq((x) => x.model), osVersions: uniq((x) => x.osVersion), sites: uniq((x) => x.site) },
      minimums: { activeDevices: config.minActiveDevices, observationDays: config.minObservationDays },
      freshness: d.sources.map((s) => ({ source: s.source, state: s.state, lastSuccessfulRefreshAt: s.lastSuccessfulRefreshAt })),
    });
  });

  api.get("/overview", requireRole("viewer", audit), (req, res) => {
    const f = parseFilters(req, res); if (!f) return;
    const d = store.get();
    const models = buildModelRows(d, f, config);
    res.json({ isSample: d.isSample, filters: f, overview: buildOverview(d, f, models), models });
  });

  api.get("/model", requireRole("viewer", audit), (req, res) => {
    const f = parseFilters(req, res); if (!f) return;
    if (!f.model) { res.status(400).json({ error: "model is required" }); return; }
    const models = buildModelRows(store.get(), { ...f, model: f.model }, config).filter((m) => !f.manufacturer || m.manufacturer === f.manufacturer);
    const row = models[0];
    if (!row) { res.status(404).json({ error: "no active devices for that model and filters" }); return; }
    res.json({ isSample: store.get().isSample, model: row, weights: row.inferred.components.map((c) => ({ name: c.name, weight: c.weight, effectiveWeight: c.effectiveWeight })) });
  });

  api.get("/trend", requireRole("viewer", audit), (req, res) => {
    const f = parseFilters(req, res); if (!f) return;
    const bucket = QuerySchema.parse(req.query).bucket ?? (daysInclusive(f.from, f.to) > 90 ? "week" : "day");
    res.json({ isSample: store.get().isSample, bucket, points: buildTrend(store.get(), f, bucket) });
  });

  const attention = (req: express.Request, res: express.Response, event: "access.device_level" | "export.csv") => {
    const f = parseFilters(req, res); if (!f) return null;
    audit({ event, actor: req.session?.oid ?? null, role: req.session?.role ?? null, path: req.path, outcome: "ok", detail: { filterKeys: Object.keys(req.query) } });
    return { f, flags: buildDeviceFlags(store.get(), f, config, store.get().asOf) };
  };
  api.get("/attention", requireRole("it_analyst", audit), (req, res) => {
    const r = attention(req, res, "access.device_level"); if (!r) return;
    const snowBase = process.env["SERVICENOW_INSTANCE_URL"]?.replace(/\/+$/, "");
    res.json({
      isSample: store.get().isSample, count: r.flags.length,
      flags: r.flags.map((x) => ({
        ...x,
        links: [
          ...(snowBase && !store.get().isSample ? x.incidentIds.map((n) => ({ label: n, url: `${snowBase}/incident.do?sysparm_query=number=${encodeURIComponent(n)}` })) : []),
        ],
      })),
    });
  });

  api.get("/export/attention.csv", requireRole("it_analyst", audit), (req, res) => {
    const r = attention(req, res, "export.csv"); if (!r) return;
    res.type("text/csv").attachment("needs-attention.csv").send(
      (store.get().isSample ? "# SAMPLE DATA - not real company findings\r\n" : "") +
      toCsv(["device_key", "manufacturer", "model", "severity", "kind", "reason", "metric", "threshold", "window", "last_observed_at"],
        r.flags.map((x) => [x.deviceKey, x.manufacturer, x.model, x.severity, x.kind, x.reason, x.metric, x.threshold, x.window, x.lastObservedAt])),
    );
  });

  api.get("/export/models.csv", requireRole("it_analyst", audit), (req, res) => {
    const f = parseFilters(req, res); if (!f) return;
    audit({ event: "export.csv", actor: req.session?.oid ?? null, role: req.session?.role ?? null, path: req.path, outcome: "ok" });
    const rows = buildModelRows(store.get(), f, config);
    res.type("text/csv").attachment("model-comparison.csv").send(
      (store.get().isSample ? "# SAMPLE DATA - not real company findings\r\n" : "") +
      toCsv(["manufacturer", "model", "active_devices", "score", "label", "rank", "uptime_pct", "boot_median_s", "boot_p95_s", "crashes", "freezes", "incidents_per_100_device_months", "confidence"],
        rows.map((m) => [m.manufacturer, m.model, m.activeDevices, m.inferred.score, m.inferred.label, m.inferred.rank, m.facts.uptimePct, m.facts.bootMedianSeconds, m.facts.bootP95Seconds, m.facts.crashes, m.facts.freezes, m.facts.incidentsPer100DeviceMonths, m.sample.confidence])),
    );
  });

  api.get("/sources", requireRole("it_analyst", audit), (_req, res) => {
    const d = store.get();
    res.json({ isSample: d.isSample, sources: d.sources, join: d.join });
  });
  api.get("/config", requireRole("admin", audit), (req, res) => {
    audit({ event: "access.config", actor: req.session?.oid ?? null, role: req.session?.role ?? null, path: req.path, outcome: "ok" });
    res.json(config);
  });
  api.post("/refresh", csrf, requireRole("admin", audit), async (req, res) => {
    audit({ event: "refresh", actor: req.session?.oid ?? null, role: req.session?.role ?? null, outcome: "ok" });
    await store.refresh(); res.json({ ok: true });
  });
  api.post("/test/:source", csrf, requireRole("admin", audit), async (req, res) => {
    const src = z.enum(["intune", "controlup", "servicenow", "activedirectory"]).safeParse(req.params["source"]);
    if (!src.success) { res.status(400).json({ error: "unknown source" }); return; }
    const r = await store.testSource(src.data);
    audit({ event: "source.test", actor: req.session?.oid ?? null, role: req.session?.role ?? null, outcome: r.ok ? "ok" : "error", detail: { source: src.data } });
    res.json(r);
  });
  api.post("/import/:kind", csrf, requireRole("admin", audit), express.text({ type: "text/csv", limit: "20mb" }), (req, res) => {
    const kind = z.enum(["devices", "metrics", "incidents", "mappings"]).safeParse(req.params["kind"]);
    if (!kind.success || typeof req.body !== "string") { res.status(400).json({ error: "bad kind or body (send text/csv)" }); return; }
    const r = store.importCsv(kind.data as ImportKind, req.body);
    audit({ event: "import.csv", actor: req.session?.oid ?? null, role: req.session?.role ?? null, outcome: r.fatal ? "error" : "ok", detail: { kind: kind.data, accepted: r.rows.length, rejected: r.errors.length } });
    res.status(r.fatal ? 422 : 200).json({ accepted: r.rows.length, rejected: r.errors.length, rowsRead: r.rowsRead, fatal: r.fatal, errors: r.errors.slice(0, 50) });
  });

  app.use("/api", api);
  // Static assets (HTML/JS/CSS) are not sensitive; every data route above requires a session.
  app.get("/", (req, res, next) => (req.session ? next() : res.redirect("/auth/login")));
  app.use(express.static(PUBLIC_DIR, { index: "index.html" }));
  return app;
}
export { applyFilters };
