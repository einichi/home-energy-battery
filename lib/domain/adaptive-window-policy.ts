import type { AdaptiveTimelineSlot } from "./adaptive-planning-types.js";

export const MIN_WINDOW_SOLAR_WH = 100;
export const MIN_WINDOW_SURPLUS_WH = 50;
export const MIN_WINDOW_SURPLUS_W = 200;

export const SOLAR_WINDOW_DISCHARGE_BUDGET_PERCENT = 2;

export function solarWindowPolicy(available: boolean, peakSoc: number | null | undefined,
  soc: number | null, targetSoc?: number | null) {
  const solarWindowSocDrop = peakSoc != null && soc != null ? Math.max(0, peakSoc - soc) : 0;
  const solarWindowDischargeBudgetExceeded = available
    && solarWindowSocDrop + 1e-9 >= SOLAR_WINDOW_DISCHARGE_BUDGET_PERCENT;
  const activeWindowTargetReached = targetSoc != null && soc != null && soc >= targetSoc;
  return {
    solarWindowSocDrop,
    solarWindowDischargeBudgetExceeded,
    activeWindowTargetReached,
    solarResponsiveWindow: available && !solarWindowDischargeBudgetExceeded && !activeWindowTargetReached,
  };
}

type SolarInterval = Pick<AdaptiveTimelineSlot, "startMs" | "endMs" | "netKwh" | "solarKwh">;

export function discountedWindowSolarOpportunity(slots: readonly SolarInterval[]) {
  let solarWh = 0;
  let surplusWh = 0;
  let peakSurplusW = 0;
  for (const slot of slots) {
    const hours = Math.max(0, slot.endMs - slot.startMs) / 3_600_000;
    if (!hours) continue;
    // netKwh already excludes observe-only generation.
    const surplusKwh = Math.max(0, slot.netKwh);
    solarWh += Math.max(0, slot.solarKwh ?? surplusKwh) * 1000;
    surplusWh += surplusKwh * 1000;
    peakSurplusW = Math.max(peakSurplusW, surplusKwh * 1000 / hours);
  }
  const meets = (value: number, threshold: number) => value + 1e-9 >= threshold;
  return {
    available: meets(solarWh, MIN_WINDOW_SOLAR_WH) && meets(surplusWh, MIN_WINDOW_SURPLUS_WH)
      && meets(peakSurplusW, MIN_WINDOW_SURPLUS_W),
    predictedSolarWh: Math.round(solarWh),
    predictedSurplusWh: Math.round(surplusWh),
    peakSurplusW: Math.round(peakSurplusW),
  };
}
