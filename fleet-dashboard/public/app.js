// All data is written with textContent / setAttribute only: never innerHTML. CSP forbids inline script.
const $ = (id) => document.getElementById(id);
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); }
  for (const k of kids.flat()) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
};
// Inline style attributes are blocked by CSP; the CSSOM is allowed.
const bar = (pct) => { const e = h("div", { class: "bar" }); e.style.width = `${Math.min(100, pct)}%`; return e; };
const fmt = (v, d = 1) => (v === null || v === undefined ? "insufficient data" : Number(v).toFixed(d));
const LABELS = { performing_well: "Performing well", within_range: "Within range", needs_review: "Needs review", higher_support_rate: "Higher support rate", insufficient_data: "Insufficient data" };
let me = null, meta = null;

async function api(path, opts) {
  const r = await fetch(path, { credentials: "same-origin", ...opts, headers: { "x-requested-with": "fleet-dashboard", ...(opts && opts.headers) } });
  if (r.status === 401) { location.href = "/auth/login"; throw new Error("auth"); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
  return r;
}
const json = async (p, o) => (await api(p, o)).json();
const qs = () => {
  const p = new URLSearchParams();
  for (const k of ["from", "to", "manufacturer", "model", "osVersion", "site"]) { const v = $(k).value; if (v) p.set(k, v); }
  return p.toString();
};
const fillSelect = (id, values, any) => { const s = $(id), cur = s.value; s.replaceChildren(h("option", { value: "" }, any), ...values.map((v) => h("option", { value: v }, v))); s.value = cur; };

function applyPreset() {
  const days = Number($("preset").value);
  if (!days || !meta) return;
  const to = meta.asOf.slice(0, 10);
  $("to").value = to;
  $("from").value = new Date(Date.parse(to) - (days - 1) * 86400000).toISOString().slice(0, 10);
}

function renderTiles(o) {
  const t = [
    ["Active devices", o.activeDevices, `${o.lifecycleCounts.stale} stale, ${o.lifecycleCounts.retired} retired, ${o.lifecycleCounts.unenrolled} unenrolled`],
    ["Average health score", fmt(o.averageHealthScore), `Device-weighted over ${o.rankedModelCount} models meeting the minimum sample`],
    ["Crash-free session rate", o.crashFreeRatePct === null ? "insufficient data" : `${fmt(o.crashFreeRatePct, 2)}%`, "Needs ControlUp session counts"],
    ["Incidents / 100 active device-months", fmt(o.incidentsPer100DeviceMonths, 2), `${o.incidents} incidents linked to active devices`],
  ];
  $("tiles").replaceChildren(...t.map(([l, v, n]) => h("div", { class: "tile" }, h("div", { class: "v" }, v), h("div", { class: "l" }, l), h("div", { class: "muted" }, n))));
}

function renderModels(models) {
  const body = $("models").querySelector("tbody");
  body.replaceChildren(...models.map((m) => h("tr", {},
    h("td", { class: "num" }, m.inferred.rank ?? "not ranked"), h("td", {}, m.manufacturer),
    h("td", {}, h("button", { class: "link", type: "button", "aria-label": `Details for ${m.model}`, onclick: () => showDetail(m) }, m.model)),
    h("td", { class: "num" }, m.activeDevices), h("td", { class: "num" }, fmt(m.inferred.score)), h("td", {}, LABELS[m.inferred.label]),
    h("td", { class: "num" }, fmt(m.facts.uptimePct, 2)), h("td", { class: "num" }, fmt(m.facts.bootMedianSeconds)), h("td", { class: "num" }, fmt(m.facts.bootP95Seconds)),
    h("td", { class: "num" }, m.facts.crashFreezePer100DeviceDays === null ? "insufficient data" : `${m.facts.crashes} / ${m.facts.freezes}`),
    h("td", { class: "num" }, fmt(m.facts.incidentsPer100DeviceMonths, 2)), h("td", {}, m.sample.confidence))));
  if (!models.length) body.replaceChildren(h("tr", {}, h("td", { colspan: "12" }, "No active devices match these filters.")));
}

function showDetail(m) {
  const sec = $("detail");
  sec.hidden = false;
  $("d-h").textContent = `${m.manufacturer} ${m.model}`;
  const comp = m.inferred.components;
  $("detail-body").replaceChildren(
    h("p", {}, `Assessment: ${LABELS[m.inferred.label]}. Score ${fmt(m.inferred.score)} of 100. ${m.activeDevices} active devices, ${m.facts.devicesWithMetrics} with performance data, ${m.facts.observationDays} observation days.`),
    h("h3", {}, "What drove the score (inferred)"),
    h("table", {}, h("thead", {}, h("tr", {}, ...["Component", "Measured", "Component score", "Weight applied", "Points contributed"].map((x) => h("th", {}, x)))),
      h("tbody", {}, ...comp.map((c) => h("tr", {}, h("td", {}, c.name), h("td", {}, c.measuredValue === null ? "insufficient data" : `${fmt(c.measuredValue, 2)} ${c.unit}`),
        h("td", { class: "num" }, fmt(c.score)), h("td", { class: "num" }, `${Math.round(c.effectiveWeight * 100)}%`),
        h("td", {}, c.contribution === null ? "excluded (no data)" : h("div", { class: "bar-bg" }, bar(c.contribution), `${fmt(c.contribution)}`)))))),
    h("h3", {}, "Caveats"), h("ul", {}, ...m.sample.caveats.map((c) => h("li", {}, c))));
  sec.focus();
}

function renderTrend(points) {
  const metric = $("trend-metric").value;
  const vals = points.map((p) => p[metric]);
  const nums = vals.filter((v) => v !== null);
  const box = $("trend");
  if (nums.length < 2) { box.replaceChildren(h("p", {}, "Insufficient data for a trend in this range.")); return; }
  const W = 800, H = 220, P = 40, lo = Math.min(...nums), hi = Math.max(...nums), span = hi - lo || 1;
  const NS = "http://www.w3.org/2000/svg";
  const el = (t, a) => { const e = document.createElementNS(NS, t); for (const [k, v] of Object.entries(a)) e.setAttribute(k, v); return e; };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Trend of ${$("trend-metric").selectedOptions[0].text} from ${points[0].period} to ${points[points.length - 1].period}; minimum ${fmt(lo, 2)}, maximum ${fmt(hi, 2)}.` });
  const x = (i) => P + (i * (W - 2 * P)) / Math.max(1, points.length - 1), y = (v) => H - P - ((v - lo) / span) * (H - 2 * P);
  svg.append(el("line", { x1: P, y1: H - P, x2: W - P, y2: H - P, stroke: "currentColor", opacity: ".3" }));
  let d = ""; vals.forEach((v, i) => { if (v !== null) d += `${d && vals[i - 1] !== null ? "L" : "M"}${x(i)},${y(v)}`; });
  svg.append(el("path", { d, fill: "none", stroke: "#0b5cad", "stroke-width": 2.5 }));
  for (const [t, v] of [[fmt(hi, 2), P - 6], [fmt(lo, 2), H - P]]) { const tx = el("text", { x: 2, y: v + 4 }); tx.textContent = t; svg.append(tx); }
  for (const i of [0, points.length - 1]) { const tx = el("text", { x: x(i), y: H - 12, "text-anchor": i === 0 ? "start" : "end" }); tx.textContent = points[i].period; svg.append(tx); }
  box.replaceChildren(svg);
}

function renderAttention(flags) {
  $("attention").querySelector("tbody").replaceChildren(...(flags.length ? flags.map((f) => h("tr", {},
    h("td", {}, f.deviceKey), h("td", {}, `${f.manufacturer} ${f.model}`), h("td", { class: `sev-${f.severity}` }, f.severity),
    h("td", {}, h("div", {}, f.reason), h("div", { class: "muted" }, `Metric: ${f.metric}. Threshold: ${f.threshold}. Window: ${f.window}.`)),
    h("td", {}, f.lastObservedAt ?? "n/a"), h("td", {}, f.links.length ? f.links.map((l) => h("a", { href: l.url, rel: "noopener noreferrer" }, l.label)) : "no approved link configured"))) : [h("tr", {}, h("td", { colspan: "6" }, "No devices currently meet a flag rule."))]));
}

function renderSources(r) {
  $("sources").querySelector("tbody").replaceChildren(...r.sources.map((s) => h("tr", {}, h("td", {}, s.source), h("td", {}, s.state.replace("_", " ")),
    h("td", {}, s.lastSuccessfulRefreshAt ?? "never"), h("td", { class: "num" }, s.recordCount), h("td", {}, [s.errorSummary, s.note].filter(Boolean).join(" | ") || "none"))));
  const j = r.join;
  $("join").replaceChildren(...[
    `Unmatched ControlUp ids: ${j.unmatchedMetricKeys.length}`, `Unmatched ServiceNow CI refs: ${j.unmatchedIncidentRefs.length}`,
    `Duplicate device keys in Intune: ${j.duplicateDeviceKeys.length}`, `Conflicting mappings: ${j.duplicateMappings.length}`,
  ].map((t) => h("li", {}, t)));
}

async function load() {
  const q = qs();
  const [ov, tr] = await Promise.all([json(`/api/overview?${q}`), json(`/api/trend?${q}`)]);
  $("sample-banner").hidden = !ov.isSample;
  renderTiles(ov.overview); renderModels(ov.models); renderTrend(tr.points);
  $("trend-note").textContent = `Granularity: ${tr.bucket}. UTC. Gaps mean no data, not zero.`;
  window.__trend = tr.points;
  if (me.role !== "viewer") {
    $("attention-sec").hidden = false; $("sources-sec").hidden = false;
    const [a, s] = await Promise.all([json(`/api/attention?${q}`), json("/api/sources")]);
    renderAttention(a.flags); renderSources(s);
  }
}

async function init() {
  me = await json("/api/me");
  $("role-chip").textContent = `Role: ${me.role}`;
  meta = await json("/api/meta");
  const o = meta.options;
  fillSelect("manufacturer", o.manufacturers, "All"); fillSelect("model", o.models, "All"); fillSelect("osVersion", o.osVersions, "All"); fillSelect("site", o.sites, "All");
  $("freshness").textContent = `Data as of ${meta.asOf} (UTC). Refreshed every ${meta.refreshIntervalMinutes} min. Retention: metrics ${meta.retention.metricsDays} days, incidents ${meta.retention.incidentsDays} days. Minimum to rank a model: ${meta.minimums.activeDevices} active devices and ${meta.minimums.observationDays} observation days. Sources: ${meta.freshness.map((f) => `${f.source} ${f.state}`).join("; ")}.`;
  if (me.role !== "viewer") $("export-models").hidden = false;
  if (me.role === "admin") {
    $("refresh").hidden = false; $("config-sec").hidden = false;
    $("config").textContent = JSON.stringify(await json("/api/config"), null, 2);
  }
  applyPreset();
  $("preset").addEventListener("change", () => { applyPreset(); });
  for (const id of ["from", "to"]) $(id).addEventListener("change", () => { $("preset").value = "custom"; });
  $("filters").addEventListener("submit", (e) => { e.preventDefault(); load(); });
  $("trend-metric").addEventListener("change", () => renderTrend(window.__trend));
  $("export-models").addEventListener("click", () => { location.href = `/api/export/models.csv?${qs()}`; });
  $("export-attention").addEventListener("click", () => { location.href = `/api/export/attention.csv?${qs()}`; });
  $("refresh").addEventListener("click", async () => { await json("/api/refresh", { method: "POST" }); location.reload(); });
  $("logout").addEventListener("click", async () => { await api("/auth/logout", { method: "POST" }); location.href = "/auth/login"; });
  await load();
}
init().catch((e) => { if (e.message !== "auth") document.querySelector("main").prepend(h("p", { role: "alert" }, `Failed to load: ${e.message}`)); });
