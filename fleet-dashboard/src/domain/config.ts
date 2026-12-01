import { z } from "zod";

/**
 * Every threshold and weight lives here so administrators can see and change it.
 * Defaults are a documented *example*, not an organisational standard: review them.
 */
export const ScoringConfigSchema = z.object({
  /** A model is not ranked or labelled best/worst below this many active devices ... */
  minActiveDevices: z.number().int().min(1).default(10),
  /** ... or this many distinct days with any metric observations. */
  minObservationDays: z.number().int().min(1).default(14),
  /** A score needs at least this many components with data, else "insufficient data". */
  minComponentsForScore: z.number().int().min(1).max(4).default(2),
  weights: z
    .object({
      reliability: z.number().min(0).default(0.35),
      availability: z.number().min(0).default(0.2),
      experience: z.number().min(0).default(0.25),
      support: z.number().min(0).default(0.2),
    })
    .default({}),
  /** Linear normalisation: `worst` maps to 0, `best` maps to 100, values clamp. */
  bounds: z
    .object({
      crashFreeRatePct: z.object({ worst: z.number(), best: z.number() }).default({ worst: 95, best: 100 }),
      uptimePct: z.object({ worst: z.number(), best: z.number() }).default({ worst: 90, best: 100 }),
      bootP95Seconds: z.object({ worst: z.number(), best: z.number() }).default({ worst: 180, best: 30 }),
      cpuPressurePct: z.object({ worst: z.number(), best: z.number() }).default({ worst: 90, best: 20 }),
      memoryPressurePct: z.object({ worst: z.number(), best: z.number() }).default({ worst: 95, best: 40 }),
      incidentsPer100DeviceMonths: z.object({ worst: z.number(), best: z.number() }).default({ worst: 25, best: 0 }),
    })
    .default({}),
  labels: z
    .object({
      performingWellScore: z.number().default(75),
      needsReviewScore: z.number().default(55),
      /** "Higher support rate" when the rate exceeds the fleet rate times this factor. */
      higherSupportFactor: z.number().default(1.5),
    })
    .default({}),
  deviceFlags: z
    .object({
      windowDays: z.number().int().default(7),
      minDaysWithData: z.number().int().default(4),
      bootSecondsThreshold: z.number().default(90),
      bootDaysRequired: z.number().int().default(4),
      memoryPressureThresholdPct: z.number().default(90),
      memoryDaysRequired: z.number().int().default(4),
      crashWindowDays: z.number().int().default(14),
      crashEventsRequired: z.number().int().default(3),
      incidentWindowDays: z.number().int().default(30),
      incidentsRequired: z.number().int().default(3),
      /** No Intune check-in for this many days => lifecycle "stale". */
      staleAfterDays: z.number().int().default(14),
    })
    .default({}),
});

export type ScoringConfig = z.infer<typeof ScoringConfigSchema>;
export const defaultScoringConfig = (): ScoringConfig => ScoringConfigSchema.parse({});
