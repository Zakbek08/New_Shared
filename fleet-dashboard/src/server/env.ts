export type Role = "viewer" | "it_analyst" | "admin";
export const ROLE_RANK: Record<Role, number> = { viewer: 1, it_analyst: 2, admin: 3 };

export interface Settings {
  readonly nodeEnv: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly sessionSecret: string;
  readonly dataMode: "sample" | "live" | "csv";
  readonly csvImportDir: string | undefined;
  readonly allowPartialLive: boolean;
  readonly devAuthBypass: boolean;
  readonly entra: { tenantId: string; clientId: string; clientSecret: string } | null;
  readonly roleValues: Record<Role, string[]>;
  readonly refreshIntervalMinutes: number;
  readonly retentionDaysMetrics: number;
  readonly retentionDaysIncidents: number;
  readonly auditLogPath: string | undefined;
  readonly controlUpImportDir: string | undefined;
}

const list = (v: string | undefined): string[] => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const posInt = (v: string | undefined, d: number): number => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : d; };

/** The only place process.env is read for application settings. Fails closed. */
export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const nodeEnv = env["NODE_ENV"] ?? "development";
  const prod = nodeEnv === "production";
  const dataMode = env["DATA_MODE"] === "live" ? "live" : env["DATA_MODE"] === "csv" ? "csv" : "sample";
  const devAuthBypass = env["DEV_AUTH_BYPASS"] === "true";
  const entra = env["ENTRA_TENANT_ID"] && env["ENTRA_CLIENT_ID"] && env["ENTRA_CLIENT_SECRET"]
    ? { tenantId: env["ENTRA_TENANT_ID"], clientId: env["ENTRA_CLIENT_ID"], clientSecret: env["ENTRA_CLIENT_SECRET"] } : null;
  const secret = env["SESSION_SECRET"] ?? "";

  if (prod && devAuthBypass) throw new Error("DEV_AUTH_BYPASS must not be set when NODE_ENV=production");
  // Bypass with real CSV data is a local preview only: main.ts binds it to 127.0.0.1. Never with live connectors.
  if (devAuthBypass && dataMode === "live") throw new Error("DEV_AUTH_BYPASS is not allowed with DATA_MODE=live");
  if (dataMode === "csv" && !(env["CSV_IMPORT_DIR"] ?? "")) throw new Error("DATA_MODE=csv requires CSV_IMPORT_DIR");
  if (!entra && !devAuthBypass) throw new Error("Sign-in is not configured: set ENTRA_TENANT_ID, ENTRA_CLIENT_ID, ENTRA_CLIENT_SECRET (or DEV_AUTH_BYPASS=true for local sample data). The dashboard is never served unauthenticated.");
  if (secret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  if (prod && !(env["APP_BASE_URL"] ?? "").startsWith("https://")) throw new Error("APP_BASE_URL must be https in production");

  const port = posInt(env["PORT"], 3000);
  return {
    nodeEnv, port, baseUrl: env["APP_BASE_URL"] ?? `http://localhost:${port}`, sessionSecret: secret, dataMode,
    allowPartialLive: env["ALLOW_PARTIAL_LIVE"] === "true", devAuthBypass, entra,
    roleValues: { viewer: list(env["ROLE_VALUE_VIEWER"]), it_analyst: list(env["ROLE_VALUE_IT_ANALYST"]), admin: list(env["ROLE_VALUE_ADMIN"]) },
    refreshIntervalMinutes: posInt(env["REFRESH_INTERVAL_MINUTES"], 60),
    retentionDaysMetrics: posInt(env["RETENTION_DAYS_METRICS"], 400),
    retentionDaysIncidents: posInt(env["RETENTION_DAYS_INCIDENTS"], 400),
    auditLogPath: env["AUDIT_LOG_PATH"] || undefined,
    controlUpImportDir: env["CONTROLUP_IMPORT_DIR"] || undefined,
    csvImportDir: env["CSV_IMPORT_DIR"] || undefined,
  };
}
