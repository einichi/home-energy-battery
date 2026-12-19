import assert from "node:assert/strict";
import { test } from "node:test";
import { CURRENT_BACKTEST_MODEL, evaluateBacktestCase } from "../lib/domain/backtesting.js";
import { extractBatteryLearningObservations } from "../lib/domain/battery-learning.js";
import { cleanConfig } from "../lib/domain/configuration.js";
import { aggregateDemandDays } from "../lib/domain/demand-forecast.js";
import { energyMetricQuality, hasPowerSample, samplePowerKwh } from "../lib/domain/energy-summary.js";
import { energyMeasurement, powerMeasurement } from "../lib/domain/history-measurements.js";
import { enrichHistorySample } from "../lib/domain/history-samples.js";
import { learnedSolarFactor } from "../lib/domain/solar-forecast.js";
import { halfHourIndex } from "../lib/domain/time.js";
import { createAdaptiveHistoryService } from "../lib/services/adaptive-history-service.js";

const start = new Date(2026, 11, 1, 10, 30).getTime();
const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
const interval = { rollupStart: at(0), rollupEnd: at(30), timestamp: at(30) };

test("forecast and cache assign end-stamped rollups to the same pre-tariff buckets", async () => {
  const samples = [1, 5, 11, 13].map((hour) => {
    const end = new Date(2026, 11, 1, hour);
    return { rollupStart: new Date(end.getTime() - 1_800_000).toISOString(),
      rollupEnd: end.toISOString(), timestamp: end.toISOString(),
      intervalAveragePowerW: { branchDemandW: hour * 100 }, powerCoverageSeconds: { branchDemandW: 2_000 } };
  });
  const history = createAdaptiveHistoryService({
    querySamples: () => samples, eventsBetween: () => [], isReady: () => false,
    batteryChargeCurveSamples: () => [], recordEvent: () => true,
  }, { cacheMs: 60_000, seasonalLookbackYears: 2 });
  const days = aggregateDemandDays(samples);
  assert.deepEqual(await history.readDemandProfileDays(), days);
  assert.deepEqual(aggregateDemandDays(await history.readHistory(new Date(at(240)))), days);
  for (const sample of samples) {
    const bucket = halfHourIndex(sample.rollupStart);
    assert.equal(days[0]?.values.get(bucket), sample.intervalAveragePowerW.branchDemandW);
    assert.equal(days[0]?.coverageByBucket?.get(bucket), 1800);
  }
});

test("raw estimates preserve measured zero without inventing rollup coverage", () => {
  const point = { timestamp: at(0), branchDemandW: 0, expectedIntervalSeconds: 5 };
  assert.equal(powerMeasurement(point, "branchDemandW")?.coverageSource, "cadence");
  assert.equal(aggregateDemandDays([point])[0]?.coverageByBucket?.get(21), 5);
  assert.deepEqual(aggregateDemandDays([{ ...point, ...interval }]), []);
  assert.deepEqual(aggregateDemandDays([{ ...point, powerCoverageSeconds: { branchDemandW: Infinity } }]), []);
  assert.equal(powerMeasurement({ ...point, ...interval, timestamp: at(10) }, "branchDemandW", start + 900_000), null);
});

test("solar calibration pairs the covered interval average with its ending weather hour", () => {
  const config = cleanConfig();
  const weather = [{ timestamp: at(30), tiltedIrradianceWm2: 500 }];
  const sample = { ...interval, solarPowerW: 0, intervalAveragePowerW: { solarPowerW: 1000 },
    powerCoverageSeconds: { solarPowerW: 1800 } };
  assert.equal(learnedSolarFactor([sample], weather, config).validDays, 1);
  assert.equal(learnedSolarFactor([sample], weather, config, start + 900_000).validDays, 0);
  assert.equal(learnedSolarFactor([{ timestamp: at(0), solarPowerW: null }], weather, config).validDays, 0);
  assert.equal(learnedSolarFactor([{ timestamp: at(0), solarPowerW: 0 }], weather, config).validDays, 1);
});

test("battery learning rejects missing SOC and unsupported coverage", () => {
  const sample = { ...interval, batteryChargeKwh: 1, startStateOfChargePercent: 20, endStateOfChargePercent: 40 };
  const [uncovered] = extractBatteryLearningObservations([sample]);
  assert.equal(uncovered?.eligible, false);
  assert.equal(uncovered?.coverageRatio, 0);
  const covered = { ...sample, coverageSeconds: { batteryChargeKwh: 1_800 } };
  assert.equal(extractBatteryLearningObservations([covered])[0]?.eligible, true);
  assert.deepEqual(extractBatteryLearningObservations([{ ...covered, startStateOfChargePercent: null, stateOfChargePercent: null }]), []);
});

test("summaries and backtests clip energy and coverage together, rejecting orphaned coverage", () => {
  const sample = { ...interval, branchDemandKwh: 1, coverageSeconds: { branchDemandKwh: 1620 },
    energyQuality: { branchDemandKwh: "integrated" } };
  const from = start + 900_000;
  const reading = energyMeasurement(sample, "branchDemandKwh", from);
  assert.equal(reading?.coverageSeconds, 810);
  assert.equal(reading?.kwh, 0.5);
  assert.deepEqual(energyMetricQuality([sample], "branchDemandKwh", { startMs: from, endMs: start + 1_800_000 }),
    { coverageSeconds: 810, coveragePercent: 90, quality: "integrated" });
  const snapshot = { id: 1, createdAt: at(15), trigger: "test", config: cleanConfig(),
    modelId: CURRENT_BACKTEST_MODEL.id, modelVersion: CURRENT_BACKTEST_MODEL.version,
    plan: { available: true, targetSunset: at(30), slots: [] } };
  const now = new Date(at(60));
  assert.equal(evaluateBacktestCase({ snapshot, samples: [sample], now }).components.demand.actualKwh, 0.5);
  assert.equal(evaluateBacktestCase({ snapshot, samples: [{ ...sample, branchDemandKwh: null }], now }).evaluable, false);
});

test("storage and reporting use the same integration gap and signed battery flows", () => {
  const previous = { timestamp: at(0), batteryPowerW: -1200 };
  for (const minutes of [1, 2]) {
    const sample = { timestamp: at(minutes), batteryPowerW: 1200, expectedIntervalSeconds: 5 };
    const stored = enrichHistorySample(sample, previous);
    assert.equal(hasPowerSample(sample, "batteryChargeKwh", "batteryPowerW", previous), minutes === 1);
    for (const key of ["batteryChargeKwh", "batteryDischargeKwh"] as const) {
      const reported = samplePowerKwh(sample, key, "batteryPowerW", previous, {},
        (watts) => key === "batteryChargeKwh" ? watts : -watts);
      assert.equal(reported, minutes === 1 ? 0.01 : 0);
      assert.equal(stored[key] ?? 0, reported);
    }
  }
});

test("raw and rolled-up solar history learn the same factor despite uneven sampling", () => {
  const days = Array.from({ length: 7 }, (_, i) => start + i * 86_400_000);
  const weather = days.map((day) => ({ timestamp: day + 1_800_000, tiltedIrradianceWm2: 500 }));
  const raw = days.flatMap((day) => [
    { timestamp: day, solarPowerW: 0, powerCoverageSeconds: { solarPowerW: 600 } },
    { timestamp: day + 600_000, solarPowerW: 1500, powerCoverageSeconds: { solarPowerW: 1200 } },
    { timestamp: day + 900_000, solarPowerW: 2500 },
  ]);
  const rolled = days.map((day) => ({ timestamp: day + 1_800_000,
    rollupStart: new Date(day).toISOString(), rollupEnd: new Date(day + 1_800_000).toISOString(),
    intervalAveragePowerW: { solarPowerW: 1000 }, powerCoverageSeconds: { solarPowerW: 1800 } }));
  const config = cleanConfig();
  const learned = learnedSolarFactor(raw, weather, config);
  assert.equal(learned.factor, 2);
  assert.deepEqual(learnedSolarFactor(rolled, weather, config), learned);
});
