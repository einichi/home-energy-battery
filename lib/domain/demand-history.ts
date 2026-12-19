import { halfHourIndex, localDayKey } from "./time.js";
import { HALF_HOUR_SECONDS, accumulatePower, powerMeasurement, type PowerBucket, type PowerSample } from "./history-measurements.js";

export interface DemandDay {
  key: string;
  date: Date;
  values: Map<number, number>;
  coverageByBucket?: Map<number, number>;
  coverage: number;
  daytimeCoverage: number;
}

export function demandDayCoverage(coverageByBucket: ReadonlyMap<number, number>) {
  const seconds = [...coverageByBucket.values()].reduce(
    (sum, value) => sum + Math.min(HALF_HOUR_SECONDS, Number(value) || 0),
    0,
  );
  const daytimeSeconds = [...coverageByBucket]
    .filter(([bucket]) => bucket >= 12 && bucket < 36)
    .reduce((sum, [, value]) => sum + Math.min(HALF_HOUR_SECONDS, Number(value) || 0), 0);
  return {
    coverage: seconds / (48 * HALF_HOUR_SECONDS),
    daytimeCoverage: daytimeSeconds / (24 * HALF_HOUR_SECONDS),
  };
}


export type DemandIndex = Map<string, Map<number, PowerBucket>>;

export function addDemandSample(index: DemandIndex, sample: PowerSample, include?: (at: number) => boolean) {
  const reading = powerMeasurement(sample, "branchDemandW");
  if (!reading?.coverageSeconds || (include && !include(reading.bucketMs))) return null;
  const time = new Date(reading.bucketMs);
  const key = localDayKey(time);
  const position = halfHourIndex(time);
  const day = index.get(key) ?? new Map<number, PowerBucket>();
  const bucket = day.get(position) ?? { wattSeconds: 0, coverageSeconds: 0 };
  if (!accumulatePower(bucket, reading.watts, reading.coverageSeconds)) return null;
  day.set(position, bucket);
  index.set(key, day);
  return key;
}

export function demandDay(key: string, buckets: Map<number, PowerBucket>): DemandDay {
  const coverageByBucket = new Map<number, number>();
  const values = new Map<number, number>();
  for (const [position, bucket] of buckets) {
    coverageByBucket.set(position, bucket.coverageSeconds);
    values.set(position, bucket.wattSeconds / bucket.coverageSeconds);
  }
  return { key, date: new Date(`${key}T00:00:00`), ...demandDayCoverage(coverageByBucket), coverageByBucket, values };
}

export function demandProfileDays(index: DemandIndex): DemandDay[] {
  return Array.from(index, ([key, buckets]) => demandDay(key, buckets));
}
