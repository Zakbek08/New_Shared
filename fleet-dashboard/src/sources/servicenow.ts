import type { RawIncident } from "../domain/join.ts";
import { fetchJson, requireEnv } from "./http.ts";
import type { ServiceNowAdapter } from "./types.ts";

/**
 * ServiceNow Table API, GET only. `sysparm_fields` is an allow-list of non-personal
 * fields: caller, short_description, comments, work_notes and attachments are never requested.
 * UNVERIFIED against live docs (unreachable from the build sandbox); confirm the OAuth grant
 * type your release supports, and that your read-only role can read these columns (ACLs).
 */
const ENV = ["SERVICENOW_INSTANCE_URL", "SERVICENOW_CLIENT_ID", "SERVICENOW_CLIENT_SECRET"] as const;
export const SNOW_FIELDS = ["number", "cmdb_ci", "opened_at", "resolved_at", "category", "priority", "state", "reopen_count"] as const;

interface SnowRow {
  number?: string; cmdb_ci?: { value?: string } | string; opened_at?: string; resolved_at?: string;
  category?: string; priority?: string; state?: string; reopen_count?: string;
}

/** ServiceNow returns "YYYY-MM-DD HH:MM:SS" in UTC for the Table API. Convert to ISO-8601 Z. */
export function snowTimeToIso(s: string | undefined): string | null {
  if (!s) return null;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(s);
  return m ? `${m[1]}T${m[2]}Z` : null;
}

export function mapSnowRow(r: SnowRow): RawIncident | null {
  const ci = typeof r.cmdb_ci === "string" ? r.cmdb_ci : r.cmdb_ci?.value;
  const openedAt = snowTimeToIso(r.opened_at);
  if (!r.number || !ci || !openedAt) return null; // no CI link => cannot be tied to a device
  const reopen = Number(r.reopen_count);
  return {
    incidentId: r.number, ciRef: ci, openedAt, resolvedAt: snowTimeToIso(r.resolved_at),
    category: r.category || null, priority: r.priority || null, state: r.state || null,
    reopenCount: Number.isFinite(reopen) ? reopen : null,
  };
}

export function createServiceNowAdapter(): ServiceNowAdapter {
  const base = () => (process.env["SERVICENOW_INSTANCE_URL"] as string).replace(/\/+$/, "");
  async function token(): Promise<string> {
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: process.env["SERVICENOW_CLIENT_ID"] as string, client_secret: process.env["SERVICENOW_CLIENT_SECRET"] as string });
    const j = (await fetchJson(`${base()}/oauth_token.do`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body })) as { access_token?: string };
    if (!j.access_token) throw new Error("Token response contained no access_token");
    return j.access_token;
  }
  const urlFor = (since: string | null, limit: number, offset: number): string => {
    const parts = [process.env["SERVICENOW_INCIDENT_QUERY"] ?? "", since ? `opened_at>=${since.replace("T", " ").replace("Z", "")}` : ""].filter(Boolean);
    const q = new URLSearchParams({
      sysparm_fields: SNOW_FIELDS.join(","), sysparm_limit: String(limit), sysparm_offset: String(offset),
      sysparm_display_value: "false", sysparm_exclude_reference_link: "true", ...(parts.length ? { sysparm_query: parts.join("^") } : {}),
    });
    return `${base()}/api/now/table/incident?${q}`;
  };
  return {
    name: "servicenow",
    isConfigured: () => { const r = requireEnv(ENV); return { configured: r.ok, missing: r.missing }; },
    async testConnection() {
      try {
        const t = await token();
        await fetchJson(urlFor(null, 1, 0), { headers: { authorization: `Bearer ${t}`, accept: "application/json" } });
        return { ok: true, message: "Token acquired and one incident row read." };
      } catch (e) { return { ok: false, message: (e as Error).message }; }
    },
    async fetch(since) {
      if (!base().startsWith("https://")) throw new Error("SERVICENOW_INSTANCE_URL must be https");
      const t = await token();
      const out: RawIncident[] = [];
      for (let offset = 0; ; offset += 1000) {
        const j = (await fetchJson(urlFor(since, 1000, offset), { headers: { authorization: `Bearer ${t}`, accept: "application/json" } })) as { result?: SnowRow[] };
        const rows = j.result ?? [];
        for (const r of rows) { const m = mapSnowRow(r); if (m) out.push(m); }
        if (rows.length < 1000) break;
      }
      return out;
    },
  };
}
