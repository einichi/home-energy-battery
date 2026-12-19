import { timestampMs } from "./values.js";
import type { EnergyMetricKey, HistoryResolution, HistorySample } from "../contracts/history.js";
import { finiteNumberOrNull } from "./numbers.js";

export const HALF_HOUR_SECONDS = 1800;

export function localBucketStart(timeMs: number, resolution: HistoryResolution): number {
  const date = new Date(timeMs);
  if (resolution === "daily") {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }
  const minute = date.getMinutes() < 30 ? 0 : 30;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours(), minute).getTime();
}

interface MeasurementTime {
  timestamp?: string | number | Date;
  rollupStart?: string;
  rollupEnd?: string;
}

export function rollupInterval(sample: MeasurementTime) {
  const startMs = Date.parse(sample.rollupStart ?? "");
  const endMs = Date.parse(sample.rollupEnd ?? "");
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return { startMs, endMs, durationSeconds: (endMs - startMs) / 1000 };
}

function boundedSeconds(value: unknown, durationSeconds: number): number {
  return Math.max(0, Math.min(durationSeconds, finiteNumberOrNull(value) ?? 0));
}

const powerEnergyKeys = {
  branchDemandW: "branchDemandKwh",
  solarPowerW: "solarGenerationKwh",
  fuelCellPowerW: "fuelCellKwh",
} as const;

type PowerKey = keyof typeof powerEnergyKeys;
export interface PowerSample extends MeasurementTime, Partial<Record<PowerKey, unknown>> {
  intervalAveragePowerW?: Partial<Record<PowerKey, unknown>>;
  powerCoverageSeconds?: Partial<Record<PowerKey, unknown>>;
  coverageSeconds?: Partial<Record<EnergyMetricKey, unknown>>;
  expectedIntervalSeconds?: unknown;
}

// The observation time determines freshness. The interval start determines
// the local forecast bucket, including for rollups stamped at their end.
export function powerMeasurement(sample: PowerSample, key: PowerKey, asOfMs = Infinity) {
  const observedMs = new Date(sample.timestamp ?? NaN).getTime();
  const watts = finiteNumberOrNull(sample.intervalAveragePowerW?.[key] ?? sample[key]);
  if (!Number.isFinite(observedMs) || observedMs > asOfMs || watts === null || watts < 0) return null;
  const aggregated = sample.rollupStart !== undefined || sample.rollupEnd !== undefined;
  const rollup = aggregated ? rollupInterval(sample) : null;
  if (aggregated && (!rollup || rollup.endMs > asOfMs || rollup.durationSeconds > HALF_HOUR_SECONDS)) return null;
  const powerSeconds = sample.powerCoverageSeconds?.[key];
  const energySeconds = sample.coverageSeconds?.[powerEnergyKeys[key]];
  // A sampling cadence is evidence for a point estimate only. It cannot
  // establish coverage of an aggregate or settle an energy forecast.
  const seconds = powerSeconds ?? energySeconds ?? (rollup ? undefined : sample.expectedIntervalSeconds);
  const coverageSeconds = seconds === undefined ? null : boundedSeconds(seconds, rollup?.durationSeconds ?? HALF_HOUR_SECONDS);
  return {
    observedMs, bucketMs: rollup?.startMs ?? observedMs, watts, coverageSeconds,
    coverageSource: powerSeconds != null ? "power" : energySeconds != null ? "energy"
      : seconds != null ? "cadence" : "unknown",
    rollup,
  } as const;
}

export interface PowerBucket {
  wattSeconds: number;
  coverageSeconds: number;
}

export function accumulatePower(bucket: PowerBucket, watts: number, seconds: number): boolean {
  const applied = boundedSeconds(seconds, HALF_HOUR_SECONDS - bucket.coverageSeconds);
  if (!applied) return false;
  bucket.wattSeconds += watts * applied;
  bucket.coverageSeconds += applied;
  return true;
}

// Keep energy and its coverage paired. Clipping assumes uniform distribution
// within the source rollup, without promoting partial coverage to full coverage.
export function energyMeasurement(sample: HistorySample, key: EnergyMetricKey, fromMs = -Infinity, untilMs = Infinity) {
  const interval = rollupInterval(sample);
  const kwh = finiteNumberOrNull(sample[key]);
  if (!interval || kwh === null || kwh < 0) return null;
  const startMs = Math.max(fromMs, interval.startMs);
  const endMs = Math.min(untilMs, interval.endMs);
  if (!(endMs > startMs)) return null;
  const fraction = (endMs - startMs) / (interval.endMs - interval.startMs);
  return {
    startMs, endMs, kwh: kwh * fraction,
    coverageSeconds: boundedSeconds(sample.coverageSeconds?.[key], interval.durationSeconds) * fraction,
    quality: sample.energyQuality?.[key] ?? "unknown",
  };
}


const DEFAULT_MAX_INTEGRATION_GAP_MS = 35 * 60_000;

export function maximumIntegrationGapMs(sample: HistorySample): number {
  const expectedSeconds = finiteNumberOrNull(sample.expectedIntervalSeconds);
  if (expectedSeconds === null) return DEFAULT_MAX_INTEGRATION_GAP_MS;
  return Math.max(90_000, Math.min(2 * 60 * 60_000, expectedSeconds * 2.5 * 1000));
}

// Apply the direction transform to each endpoint before averaging so a
// charge/discharge transition cannot cancel out the two energy flows.
export function integratePower(
  sample: HistorySample,
  previous: HistorySample | null | undefined,
  currentValue: unknown,
  previousValue: unknown,
  transform: (watts: number) => number = (watts) => Math.max(0, watts),
) {
  const currentWatts = finiteNumberOrNull(currentValue);
  const previousWatts = finiteNumberOrNull(previousValue);
  if (currentWatts === null || previousWatts === null) return null;
  const startMs = timestampMs(previous?.timestamp);
  const endMs = timestampMs(sample.timestamp);
  if (startMs === null || endMs === null || endMs <= startMs || endMs - startMs > maximumIntegrationGapMs(sample)) return null;
  const averageWatts = (transform(currentWatts) + transform(previousWatts)) / 2;
  return {
    value: (endMs - startMs) / 3_600_000 * averageWatts / 1000,
    seconds: (endMs - startMs) / 1000,
    quality: "integrated",
    averageWatts, startMs, endMs,
  };
}
