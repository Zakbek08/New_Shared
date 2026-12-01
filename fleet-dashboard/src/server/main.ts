import { createAudit, createAuditSink } from "./audit.ts";
import { createApp } from "./app.ts";
import { loadSettings } from "./env.ts";
import { createStore } from "./store.ts";

const settings = loadSettings();
const clock = (): string => new Date().toISOString(); // the single place the clock is read
const store = createStore(settings, clock);
const audit = createAudit(createAuditSink(settings.auditLogPath), clock);

await store.refresh();
if (settings.dataMode === "live" && !settings.allowPartialLive) {
  const bad = store.get().sources.filter((s) => s.source !== "activedirectory" && s.source !== "controlup" && s.state !== "connected" && s.state !== "csv_import");
  if (bad.length) throw new Error(`DATA_MODE=live but not connected: ${bad.map((b) => b.source).join(", ")}. Fix configuration or set ALLOW_PARTIAL_LIVE=true.`);
}
setInterval(() => void store.refresh().catch(() => undefined), settings.refreshIntervalMinutes * 60_000).unref();

// Without real sign-in (DEV_AUTH_BYPASS) the server is reachable from this machine only.
const host = settings.devAuthBypass ? "127.0.0.1" : undefined;
const onListen = () => process.stdout.write(`fleet-dashboard listening on ${host ?? "all interfaces"}:${settings.port} (data: ${settings.dataMode})\n`);
const app = createApp({ settings, store, audit, clock });
if (host) app.listen(settings.port, host, onListen); else app.listen(settings.port, onListen);
