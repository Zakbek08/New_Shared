/** Shared helpers for read-only vendor HTTP calls. Secrets never appear in thrown messages. */

export async function fetchJson(url: string, init: RequestInit, timeoutMs = 30_000): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!res.ok) {
    // Status only: response bodies can echo request details, so they are not propagated.
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  }
  return res.json();
}

export function requireEnv(names: readonly string[]): { ok: boolean; missing: string[] } {
  const missing = names.filter((n) => !process.env[n]);
  return { ok: missing.length === 0, missing };
}

export function assertHttpsHost(url: string, allowedHostSuffix: string): void {
  const u = new URL(url);
  if (u.protocol !== "https:" || !(u.hostname === allowedHostSuffix || u.hostname.endsWith(`.${allowedHostSuffix}`)))
    throw new Error(`Refusing request to unexpected host ${u.hostname}`);
}
