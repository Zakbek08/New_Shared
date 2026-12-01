/**
 * Normalised data model. All timestamps are ISO-8601 UTC strings ("...Z"); all
 * "day" values are UTC calendar dates ("YYYY-MM-DD"). No local time zones anywhere
 * in the domain layer.
 */

/** Stable, approved join key. Chosen as the Entra device ID (Intune `azureADDeviceId`). */
export type DeviceKey = string;

export type DeviceLifecycle = "active" | "stale" | "retired" | "unenrolled";
export type Compliance = "compliant" | "noncompliant" | "unknown";

export interface Device {
  readonly deviceKey: DeviceKey;
  /** Intune's own object id, kept only so a record link can be built. */
  readonly intuneId: string | null;
  readonly manufacturer: string;
  readonly model: string;
  readonly osVersion: string;
  /** Approved site/group dimension, e.g. "NYC". null = not provided. */
  readonly site: string | null;
  readonly compliance: Compliance;
  readonly lifecycle: DeviceLifecycle;
  readonly enrolledAt: string | null;
  readonly lastCheckInAt: string | null;
}

/** One device on one UTC day. Every metric is nullable: null means "not measured". */
export interface DeviceDailyMetric {
  readonly deviceKey: DeviceKey;
  readonly day: string;
  readonly uptimePct: number | null;
  readonly bootSeconds: number | null;
  readonly logonSeconds: number | null;
  readonly cpuPressurePct: number | null;
  readonly memoryPressurePct: number | null;
  readonly crashCount: number | null;
  readonly freezeCount: number | null;
  /** Sessions observed that day, the denominator of crash-free rate. */
  readonly sessionCount: number | null;
}

export interface Incident {
  readonly incidentId: string;
  /** Raw CI reference as supplied by ServiceNow; resolved to a DeviceKey via the mapping table. */
  readonly ciRef: string;
  readonly deviceKey: DeviceKey | null;
  readonly openedAt: string;
  readonly resolvedAt: string | null;
  readonly category: string | null;
  readonly priority: string | null;
  readonly state: string | null;
  readonly reopenCount: number | null;
}

export type SourceName = "intune" | "controlup" | "servicenow" | "activedirectory";
export type SourceState = "connected" | "disconnected" | "not_configured" | "sample" | "csv_import";

export interface SourceStatus {
  readonly source: SourceName;
  readonly state: SourceState;
  readonly lastSuccessfulRefreshAt: string | null;
  readonly recordCount: number;
  readonly errorSummary: string | null;
  /** Human note, e.g. why a source is not used. */
  readonly note: string | null;
}

export interface JoinReport {
  readonly unmatchedMetricKeys: readonly string[];
  readonly unmatchedIncidentRefs: readonly string[];
  readonly duplicateDeviceKeys: readonly string[];
  readonly duplicateMappings: readonly string[];
}

export interface FleetData {
  readonly devices: readonly Device[];
  readonly metrics: readonly DeviceDailyMetric[];
  readonly incidents: readonly Incident[];
  readonly sources: readonly SourceStatus[];
  readonly join: JoinReport;
  readonly isSample: boolean;
  /** The clock is read once, at the edge, and passed in. The domain never calls Date.now(). */
  readonly asOf: string;
}
