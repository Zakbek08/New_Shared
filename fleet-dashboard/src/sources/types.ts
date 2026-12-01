import type { Device } from "../domain/types.ts";
import type { DeviceMapping, RawIncident, RawMetric } from "../domain/join.ts";

export interface TestResult { readonly ok: boolean; readonly message: string }

/** Read-only adapter contract. No method may mutate the remote system. */
export interface Adapter<T> {
  readonly name: "intune" | "controlup" | "servicenow";
  isConfigured(): { configured: boolean; missing: string[] };
  /** Connectivity test: one minimal read request. Never logs credentials. */
  testConnection(): Promise<TestResult>;
  fetch(since: string | null): Promise<T[]>;
}
export type IntuneAdapter = Adapter<Device>;
export type ServiceNowAdapter = Adapter<RawIncident>;
export type ControlUpAdapter = Adapter<RawMetric>;
export type { DeviceMapping };
