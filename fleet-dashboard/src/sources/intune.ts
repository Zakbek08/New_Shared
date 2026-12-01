import { classifyLifecycle } from "../domain/join.ts";
import type { Device } from "../domain/types.ts";
import { assertHttpsHost, fetchJson, requireEnv } from "./http.ts";
import type { IntuneAdapter } from "./types.ts";

/**
 * Microsoft Intune via Microsoft Graph v1.0, client-credentials flow.
 * Permission (application, read-only): DeviceManagementManagedDevices.Read.All
 * UNVERIFIED against live docs: vendor documentation was unreachable from the build
 * sandbox. Property names below follow the Graph v1.0 managedDevice resource as the
 * author knew it; confirm with the connectivity test before trusting the data.
 * Endpoint Analytics (startup performance, scores) is NOT used: those resources have
 * been beta-only and need separate permission review.
 */
const ENV = ["GRAPH_TENANT_ID", "GRAPH_CLIENT_ID", "GRAPH_CLIENT_SECRET"] as const;
const SELECT = ["id", "azureADDeviceId", "manufacturer", "model", "osVersion", "complianceState", "managementState", "enrolledDateTime", "lastSyncDateTime"].join(",");
const START = "https://graph.microsoft.com/v1.0/deviceManagement/managedDevices";

async function token(): Promise<string> {
  const body = new URLSearchParams({
    client_id: process.env["GRAPH_CLIENT_ID"] as string, client_secret: process.env["GRAPH_CLIENT_SECRET"] as string,
    scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials",
  });
  const tenant = encodeURIComponent(process.env["GRAPH_TENANT_ID"] as string);
  const j = (await fetchJson(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  })) as { access_token?: string };
  if (!j.access_token) throw new Error("Token response contained no access_token");
  return j.access_token;
}

interface GraphDevice {
  id?: string; azureADDeviceId?: string; manufacturer?: string; model?: string; osVersion?: string;
  complianceState?: string; managementState?: string; enrolledDateTime?: string; lastSyncDateTime?: string;
}

export function mapGraphDevice(g: GraphDevice, asOf: string, staleAfterDays: number): Device | null {
  // The Entra device id is the approved key. The all-zero GUID means "not Entra-registered": unusable.
  const key = g.azureADDeviceId;
  if (!key || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(key) || !g.model || !g.manufacturer) return null;
  const lastCheckInAt = g.lastSyncDateTime && !g.lastSyncDateTime.startsWith("0001") ? g.lastSyncDateTime : null;
  const retired = g.managementState === "retired" || g.managementState === "retirePending" || g.managementState === "wipePending";
  return {
    deviceKey: key, intuneId: g.id ?? null, manufacturer: g.manufacturer, model: g.model, osVersion: g.osVersion ?? "unknown",
    site: null, // Site/group is not in managedDevice; supply via an approved group mapping (see setup guide).
    compliance: g.complianceState === "compliant" ? "compliant" : g.complianceState === "noncompliant" ? "noncompliant" : "unknown",
    enrolledAt: g.enrolledDateTime ?? null, lastCheckInAt,
    lifecycle: classifyLifecycle({ managed: true, retired, lastCheckInAt }, asOf, staleAfterDays),
  };
}

export function createIntuneAdapter(clock: () => string, staleAfterDays = 14): IntuneAdapter {
  return {
    name: "intune",
    isConfigured: () => { const r = requireEnv(ENV); return { configured: r.ok, missing: r.missing }; },
    async testConnection() {
      try {
        const t = await token();
        await fetchJson(`${START}?$top=1&$select=id`, { headers: { authorization: `Bearer ${t}` } });
        return { ok: true, message: "Token acquired and one managedDevices page read." };
      } catch (e) { return { ok: false, message: (e as Error).message }; }
    },
    async fetch() {
      const t = await token();
      const asOf = clock();
      const out: Device[] = [];
      let url: string | null = `${START}?$select=${SELECT}&$filter=${encodeURIComponent("operatingSystem eq 'Windows'")}&$top=500`;
      while (url) {
        assertHttpsHost(url, "graph.microsoft.com"); // never follow a nextLink off-host
        const page = (await fetchJson(url, { headers: { authorization: `Bearer ${t}` } })) as { value?: GraphDevice[]; "@odata.nextLink"?: string };
        for (const g of page.value ?? []) { const d = mapGraphDevice(g, asOf, staleAfterDays); if (d) out.push(d); }
        url = page["@odata.nextLink"] ?? null;
      }
      return out;
    },
  };
}
