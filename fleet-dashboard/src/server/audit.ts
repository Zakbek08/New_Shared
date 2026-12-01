import { appendFileSync } from "node:fs";

export type AuditEvent =
  | "signin.success" | "signin.failure" | "signout"
  | "access.denied" | "access.device_level" | "access.config" | "export.csv" | "import.csv" | "refresh" | "source.test";

export interface AuditRecord {
  readonly event: AuditEvent;
  readonly actor: string | null; // Entra object id (pseudonymous). Never an email or display name.
  readonly role: string | null;
  readonly path?: string;
  readonly outcome: "ok" | "denied" | "error";
  /** Free-form but caller-controlled: pass counts and parameter NAMES, never secrets or free text. */
  readonly detail?: Record<string, string | number | boolean | readonly string[]>;
}

export type AuditSink = (line: string) => void;

export function createAuditSink(path: string | undefined): AuditSink {
  if (path) return (line) => appendFileSync(path, line + "\n", { mode: 0o600 });
  return (line) => process.stdout.write(line + "\n");
}

export function createAudit(sink: AuditSink, clock: () => string) {
  return (r: AuditRecord): void => sink(JSON.stringify({ ts: clock(), type: "audit", ...r }));
}
export type Audit = ReturnType<typeof createAudit>;
