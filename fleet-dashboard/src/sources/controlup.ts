import type { RawMetric } from "../domain/join.ts";
import type { ControlUpAdapter } from "./types.ts";

/**
 * ControlUp: NO API ADAPTER IS IMPLEMENTED, deliberately.
 * The product (Real-Time DX / Insights / Edge DX / Monitor), version and deployment type
 * (SaaS vs on-prem) have not been confirmed, and endpoints and historical-metric availability
 * differ between them. Inventing endpoints would risk reporting a connection that does not
 * exist. Until an admin answers the questions in docs/INTEGRATION_SETUP.md, ControlUp data
 * arrives via the scheduled CSV import (templates/controlup_metrics.csv).
 */
export function createControlUpAdapter(): ControlUpAdapter {
  const confirmed = ["CONTROLUP_PRODUCT", "CONTROLUP_VERSION", "CONTROLUP_DEPLOYMENT"].filter((n) => !process.env[n]);
  return {
    name: "controlup",
    isConfigured: () => ({ configured: false, missing: [...confirmed, "(API adapter not implemented for any product yet)"] }),
    async testConnection() { return { ok: false, message: "No ControlUp API adapter is enabled. Use CSV import until the product/version is confirmed." }; },
    async fetch(): Promise<RawMetric[]> { throw new Error("ControlUp API adapter not implemented; use CSV import."); },
  };
}
