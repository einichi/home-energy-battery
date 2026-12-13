import { finiteNumberOrNull } from "./numbers.js";
import { rateForTimestamp } from "./tariffs.js";
import type { ApplicationConfig } from "../contracts/configuration.js";
import type { AdaptiveChargeSlot, AdaptiveTimelineSlot, AdaptiveTimelineViewEntry } from "./adaptive-planning-types.js";
import { discountedTimelineWindows } from "./adaptive-plan-utils.js";
import { discountedWindowSolarOpportunity } from "./adaptive-window-policy.js";
import type { AdaptivePlan, AdaptivePlanWindow } from "./adaptive-state.js";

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


export function buildAdaptiveChargingTimelineView({
  timeline = [],
  slots = [],
  initialStoredKwh,
  floorKwh,
  capacityKwh,
  chargeToStoredRatio = 1,
  maximumChargeWatts = Number.POSITIVE_INFINITY,
  config,
  standbyWindowEnd = null,
  observedSoc,
}: {
  timeline?: AdaptiveTimelineSlot[];
  slots?: Partial<AdaptiveChargeSlot>[];
  initialStoredKwh: number;
  floorKwh: number;
  capacityKwh: number;
  chargeToStoredRatio?: number;
  maximumChargeWatts?: number;
  config?: Pick<ApplicationConfig, "rateBands" | "standardRateYenPerKwh">;
  standbyWindowEnd?: string | null;
  observedSoc?: { atMs: number; percent: number };
}) {
  let storedKwh = Math.max(0, Math.min(capacityKwh, Number(initialStoredKwh)));
  const normalizedSlots = slots.map((slot) => ({
    ...slot,
    startMs: Date.parse(slot.start ?? ""),
    endMs: Date.parse(slot.end ?? ""),
    targetKwh: Math.max(0, Number(slot.targetWh) || 0) / 1000,
  })).filter((slot) => Number.isFinite(slot.startMs)
    && Number.isFinite(slot.endMs)
    && slot.endMs > slot.startMs);
  const view: AdaptiveTimelineViewEntry[] = [];
  const solarResponsiveIntervals = new Set(discountedTimelineWindows(timeline)
    .filter((window) => discountedWindowSolarOpportunity(window.slots))
    .flatMap((window) => window.slots));

  for (const interval of timeline) {
    const intervalDurationMs = Math.max(0, interval.endMs - interval.startMs);
    if (!(intervalDurationMs > 0)) continue;
    const intervalSlots = normalizedSlots.filter(
      (slot) => slot.startMs < interval.endMs && slot.endMs > interval.startMs,
    );
    const boundaries = [...new Set([
      interval.startMs,
      interval.endMs,
      ...(observedSoc && observedSoc.atMs > interval.startMs && observedSoc.atMs < interval.endMs
        ? [observedSoc.atMs] : []),
      ...intervalSlots.flatMap((slot) => [
        Math.max(interval.startMs, slot.startMs),
        Math.min(interval.endMs, slot.endMs),
      ]),
    ])].sort((left, right) => left - right);

    for (let index = 0; index < boundaries.length - 1; index += 1) {
      const segmentStartMs = boundaries[index];
      const segmentEndMs = boundaries[index + 1];
      const segmentDurationMs = segmentEndMs - segmentStartMs;
      if (!(segmentDurationMs > 0)) continue;
      const intervalFraction = segmentDurationMs / intervalDurationMs;
      let plannedChargeWh = 0;
      let predictedStoredChargeWh = 0;
      const plannedChargeKwh = intervalSlots.reduce((sum, slot) => {
        const durationMs = slot.endMs - slot.startMs;
        const chargeWhAt = (time: number) => slot.targetKwh * 1000
          * Math.max(0, Math.min(time - slot.startMs, durationMs)) / durationMs;
        const startWh = chargeWhAt(segmentStartMs);
        const endWh = chargeWhAt(segmentEndMs);
        plannedChargeWh += Math.round(endWh) - Math.round(startWh);
        predictedStoredChargeWh += Math.round(endWh * chargeToStoredRatio) - Math.round(startWh * chargeToStoredRatio);
        return sum + (endWh - startWh) / 1000;
      }, 0);
      const segment: AdaptiveTimelineSlot = {
        ...interval,
        startMs: segmentStartMs,
        endMs: segmentEndMs,
        solarKwh: Number(interval.solarKwh || 0) * intervalFraction,
        fuelCellP20Kwh: Number(interval.fuelCellP20Kwh || 0) * intervalFraction,
        fuelCellMedianKwh: Number(interval.fuelCellMedianKwh || 0) * intervalFraction,
        fuelCellP80Kwh: Number(interval.fuelCellP80Kwh || 0) * intervalFraction,
        netKwh: Number(interval.netKwh || 0) * intervalFraction,
        chargeCapacityKwh: Number(interval.chargeCapacityKwh || 0) * intervalFraction,
      };
      const standbyHold = segmentStartMs < new Date(standbyWindowEnd ?? "").getTime();
      const chargingSegment = normalizedSlots.some((slot) => slot.continuousWindowCharge
        && segmentStartMs >= slot.startMs && segmentStartMs < Date.parse(slot.windowEnd ?? slot.end ?? ""));
      if (standbyHold) segment.netKwh = 0;
      else if (chargingSegment) segment.netKwh = Math.max(0, Number(segment.netKwh || 0));
      else if (interval.band && !solarResponsiveIntervals.has(interval)) segment.netKwh = 0;
      if (observedSoc?.atMs === segmentStartMs) storedKwh = capacityKwh * observedSoc.percent / 100;
      const startingStoredKwh = storedKwh;
      storedKwh = applyAdaptiveChargingTimelineSlot(
        storedKwh,
        segment,
        plannedChargeKwh,
        floorKwh,
        capacityKwh,
        chargeToStoredRatio,
        maximumChargeWatts,
      );
      const durationHours = segmentDurationMs / 3_600_000;
      const rate = interval.displayRate ?? interval.band ?? (config ? rateForTimestamp(
        config.rateBands,
        new Date(segmentStartMs),
        config.standardRateYenPerKwh,
      ) : null);
      view.push({
        start: new Date(segmentStartMs).toISOString(),
        end: new Date(segmentEndMs).toISOString(),
        solarW: durationHours > 0 ? Number(segment.solarKwh || 0) * 1000 / durationHours : 0,
        fuelCellP20W: durationHours > 0 ? Number(segment.fuelCellP20Kwh || 0) * 1000 / durationHours : 0,
        fuelCellMedianW: durationHours > 0 ? Number(segment.fuelCellMedianKwh || 0) * 1000 / durationHours : 0,
        fuelCellP80W: durationHours > 0 ? Number(segment.fuelCellP80Kwh || 0) * 1000 / durationHours : 0,
        fuelCellSampleCount: interval.fuelCellSampleCount ?? 0,
        demandW: Number(interval.demandW) || 0,
        predictedStartSocPercent: capacityKwh > 0 ? startingStoredKwh / capacityKwh * 100 : null,
        predictedEndSocPercent: capacityKwh > 0 ? storedKwh / capacityKwh * 100 : null,
        predictedSocPercent: capacityKwh > 0 ? storedKwh / capacityKwh * 100 : null,
        discounted: Boolean(interval.band),
        rateLabel: rate?.label ?? null,
        yenPerKwh: finiteNumberOrNull(rate?.yenPerKwh),
        plannedChargeWh,
        predictedStoredChargeWh,
        away: interval.away === true,
        awayDemandConfidence: interval.awayDemandConfidence ?? null,
      });
    }
  }
  return view;
}

export function reprojectAdaptiveChargingTimeline(
  plan: Pick<AdaptivePlan, "timeline" | "batteryModel" | "chargePerformance" | "currentSocPercent"
    | "dischargeLimitPercent" | "fuelCellModel" | "standbyWindowEnd"> & { windows?: Partial<AdaptivePlanWindow>[] },
  slots: Partial<AdaptiveChargeSlot>[],
  observedSoc?: { atMs: number; percent: number },
) {
  const capacityKwh = Number(plan.batteryModel?.capacityKwh) || 0;
  const maximumChargeWatts = plan.chargePerformance?.effectiveWatts ?? Number.POSITIVE_INFINITY;
  const chargeToStoredRatio = plan.batteryModel?.chargeToStoredRatio ?? 1;
  const timeline = (plan.timeline ?? []).flatMap((entry): AdaptiveTimelineSlot[] => {
    const startMs = Date.parse(entry.start);
    const endMs = Date.parse(entry.end);
    if (!Number.isFinite(startMs) || !(endMs > startMs)) return [];
    const durationHours = (endMs - startMs) / 3_600_000;
    const solarW = entry.solarW ?? 0;
    const demandW = entry.demandW ?? 0;
    const fuelCellP20W = entry.fuelCellP20W ?? 0;
    const band = entry.discounted ? { label: entry.rateLabel ?? "Discounted", yenPerKwh: entry.yenPerKwh ?? 0 } : null;
    const window = band ? plan.windows?.find((candidate) => Date.parse(candidate.start ?? "") <= startMs
      && endMs <= Date.parse(candidate.end ?? "") && (candidate.yenPerKwh ?? band.yenPerKwh) === band.yenPerKwh) : undefined;
    return [{
      startMs,
      endMs,
      demandW,
      solarKwh: solarW * durationHours / 1000,
      fuelCellP20Kwh: fuelCellP20W * durationHours / 1000,
      fuelCellMedianKwh: (entry.fuelCellMedianW ?? 0) * durationHours / 1000,
      fuelCellP80Kwh: (entry.fuelCellP80W ?? 0) * durationHours / 1000,
      fuelCellSampleCount: entry.fuelCellSampleCount,
      netKwh: (solarW + (plan.fuelCellModel?.influence === "active" ? fuelCellP20W : 0) - demandW) * durationHours / 1000,
      band,
      displayRate: { label: entry.rateLabel ?? null, yenPerKwh: entry.yenPerKwh ?? null },
      rateWindowStartMs: window ? Date.parse(window.start ?? "") : undefined,
      rateWindowEndMs: window ? Date.parse(window.end ?? "") : undefined,
      chargeCapacityKwh: band ? maximumChargeWatts * durationHours / 1000 : 0,
      away: entry.away,
      awayDemandConfidence: entry.awayDemandConfidence,
    }];
  });
  return buildAdaptiveChargingTimelineView({
    timeline,
    slots,
    initialStoredKwh: capacityKwh * (plan.currentSocPercent ?? plan.timeline?.[0]?.predictedStartSocPercent ?? 0) / 100,
    floorKwh: capacityKwh * Math.max(0, plan.dischargeLimitPercent ?? 0) / 100,
    capacityKwh,
    chargeToStoredRatio,
    maximumChargeWatts,
    standbyWindowEnd: plan.standbyWindowEnd,
    observedSoc,
  });
}
