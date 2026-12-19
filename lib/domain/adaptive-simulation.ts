import type { AdaptiveTimelineSlot } from "./adaptive-planning-types.js";
import { solarWindowPolicy, SOLAR_WINDOW_DISCHARGE_BUDGET_PERCENT } from "./adaptive-window-policy.js";

export function cumulativeRangeNeeds(
  timeline: readonly AdaptiveTimelineSlot[],
  startIndex: number,
  endIndex: number,
  chargeToStoredRatio = 1,
  maximumChargeWatts = Number.POSITIVE_INFINITY,
) {
  let lowCumulative = 0;
  let highCumulative = 0;
  let maximumDeficitKwh = 0;
  let maximumSurplusKwh = 0;
  for (let index = startIndex; index < endIndex; index += 1) {
    const lowNet = Number(timeline[index]?.netKwh ?? 0);
    const highNet = Number(timeline[index]?.highSolarNetKwh ?? timeline[index]?.netKwh ?? 0);
    const slot = timeline[index];
    const durationHours = slot ? Math.max(0, slot.endMs - slot.startMs) / 3_600_000 : 0;
    const chargeLimit = Number.isFinite(maximumChargeWatts) ? Math.max(0, maximumChargeWatts) * durationHours / 1000 : Number.POSITIVE_INFINITY;
    lowCumulative += lowNet > 0 ? Math.min(lowNet, chargeLimit) * chargeToStoredRatio : lowNet;
    highCumulative += highNet > 0 ? Math.min(highNet, chargeLimit) * chargeToStoredRatio : highNet;
    maximumDeficitKwh = Math.max(maximumDeficitKwh, -lowCumulative);
    maximumSurplusKwh = Math.max(maximumSurplusKwh, highCumulative);
  }
  return { maximumDeficitKwh, maximumSurplusKwh };
}


export function applyPredictedBatteryFlow(
  storedKwh: number,
  netKwh: unknown,
  floorKwh: number,
  capacityKwh: number,
  chargeToStoredRatio = 1,
  maximumChargeKwh = Number.POSITIVE_INFINITY,
): number {
  const net = Number(netKwh || 0);
  const converted = net > 0 ? Math.min(net, Math.max(0, maximumChargeKwh)) * chargeToStoredRatio : net;
  // Raising a reserve setting does not add energy when SOC is already below it.
  return Math.max(Math.min(storedKwh, floorKwh), Math.min(capacityKwh, storedKwh + converted));
}


export function applyAdaptiveChargingTimelineSlot(
  storedKwh: number,
  slot: Pick<AdaptiveTimelineSlot, "chargeCapacityKwh" | "netKwh" | "startMs" | "endMs">,
  chargeKwh: unknown,
  floorKwh: number,
  capacityKwh: number,
  chargeToStoredRatio = 1,
  maximumChargeWatts = Number.POSITIVE_INFINITY,
): number {
  const allocatedChargeKwh = Math.max(0, Number(chargeKwh) || 0);
  const conversion = Math.min(1.5, Math.max(0.5, Number(chargeToStoredRatio) || 1));
  const slotChargeCapacityKwh = Math.max(0, Number(slot?.chargeCapacityKwh) || 0);
  const forcedChargeFraction = slotChargeCapacityKwh > 0
    ? Math.min(1, allocatedChargeKwh / slotChargeCapacityKwh)
    : 0;
  const autoNetKwh = Number(slot?.netKwh || 0) * (1 - forcedChargeFraction);
  const durationHours = Math.max(0, Number(slot.endMs) - Number(slot.startMs)) / 3_600_000;
  const autoChargeLimitKwh = Number.isFinite(maximumChargeWatts)
    ? Math.max(0, maximumChargeWatts) * durationHours / 1000 * (1 - forcedChargeFraction)
    : Number.POSITIVE_INFINITY;
  const afterAuto = applyPredictedBatteryFlow(storedKwh, autoNetKwh, floorKwh, capacityKwh, conversion, autoChargeLimitKwh);
  return Math.min(capacityKwh, afterAuto + allocatedChargeKwh * conversion);
}


interface WindowSimulationOptions {
  capacityKwh: number;
  floorKwh: number;
  chargeToStoredRatio: number;
  maximumChargeWatts: number;
  standbyUntilMs: number;
  solarAvailable: boolean;
  peakSocPercent?: number | null;
  targetSocPercent?: number | null;
}

// Each optimizer trial and each displayed window gets its own cursor. A trial
// must never spend the discharge budget of a subsequent trial or window.
export function createWindowSimulation(options: WindowSimulationOptions) {
  const { capacityKwh, floorKwh, chargeToStoredRatio, maximumChargeWatts } = options;
  let peakKwh = (options.peakSocPercent ?? 0) * capacityKwh / 100;
  let chargingStarted = false;
  return (storedKwh: number, slot: AdaptiveTimelineSlot, allocatedKwh: number, schedulingWatts: number) => {
    peakKwh = Math.max(peakKwh, storedKwh);
    const policy = solarWindowPolicy(options.solarAvailable, peakKwh / capacityKwh * 100,
      storedKwh / capacityKwh * 100, options.targetSocPercent);
    const held = slot.startMs < options.standbyUntilMs;
    const auto = !held && !chargingStarted && policy.solarResponsiveWindow;
    const netKwh = auto ? slot.netKwh
      : !held && chargingStarted ? Math.max(0, slot.netKwh) : 0;
    // A single forecast interval can cross the live controller's stop point.
    const minimumKwh = auto
      ? Math.max(floorKwh, peakKwh - capacityKwh * SOLAR_WINDOW_DISCHARGE_BUDGET_PERCENT / 100)
      : floorKwh;
    const next = applyAdaptiveChargingTimelineSlot(storedKwh, {
      startMs: slot.startMs,
      endMs: slot.endMs,
      netKwh,
      chargeCapacityKwh: schedulingWatts * (slot.endMs - slot.startMs) / 3_600_000 / 1000,
    }, allocatedKwh, minimumKwh, capacityKwh, chargeToStoredRatio, maximumChargeWatts);
    if (allocatedKwh > 0) chargingStarted = true;
    // Stop Auto at the same SOC threshold even if it is crossed mid-interval.
    if (auto && options.targetSocPercent != null && !allocatedKwh) {
      return Math.min(next, Math.max(storedKwh, capacityKwh * options.targetSocPercent / 100));
    }
    return next;
  };
}
