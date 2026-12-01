/** Small statistics helpers. Every function treats null/undefined as "not measured". */

export type Maybe = number | null | undefined;

export function present(values: readonly Maybe[]): number[] {
  return values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
}

export function mean(values: readonly Maybe[]): number | null {
  const v = present(values);
  if (v.length === 0) return null;
  return v.reduce((a, b) => a + b, 0) / v.length;
}

export function sum(values: readonly Maybe[]): number {
  return present(values).reduce((a, b) => a + b, 0);
}

/**
 * Percentile with linear interpolation between closest ranks (the "R-7" method used by
 * Excel's PERCENTILE.INC). p is 0..100. Returns null for an empty sample.
 */
export function percentile(values: readonly Maybe[], p: number): number | null {
  const v = present(values).sort((a, b) => a - b);
  if (v.length === 0) return null;
  if (v.length === 1) return v[0] ?? null;
  const rank = (Math.min(100, Math.max(0, p)) / 100) * (v.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const a = v[lo] as number;
  const b = v[hi] as number;
  return a + (b - a) * (rank - lo);
}

export const median = (values: readonly Maybe[]): number | null => percentile(values, 50);

/** Round to a fixed number of decimals, tolerating binary-float artefacts such as 1.005. */
export function round(value: number | null, decimals = 1): number | null {
  if (value === null) return null;
  const f = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * f) / f;
}

export function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/** Days per month used to convert device-days to device-months. Documented, not configurable. */
export const DAYS_PER_MONTH = 30.4375;

/** Incidents per 100 active device-months. Null when there is no exposure (never divides by 0). */
export function incidentsPer100DeviceMonths(incidents: number, activeDeviceDays: number): number | null {
  if (activeDeviceDays <= 0) return null;
  return (incidents / (activeDeviceDays / DAYS_PER_MONTH)) * 100;
}
