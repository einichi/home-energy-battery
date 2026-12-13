import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanConfig } from "../lib/domain/configuration.js";
import { adaptiveForecastCoverage, coverageRefreshDue } from "../lib/domain/adaptive-forecast-coverage.js";
import { adaptiveChargingPlanningBlock, cachedForecastIsUsable } from "../lib/domain/adaptive-availability.js";
import { buildAdaptiveChargingPlan } from "../lib/domain/adaptive-planning.js";
import { cleanAdaptiveChargingState } from "../lib/domain/adaptive-state.js";
import { adaptiveChargingPlanRefreshDecision } from "../lib/domain/adaptive-control.js";
import { cleanAutomationRule } from "../lib/domain/automation-rules.js";
import { localDayKey } from "../lib/domain/time.js";
import { planningSunsetWithDiscountedWindow } from "../lib/domain/solar-forecast.js";
import { consumeCompletedAdaptiveChargingSlot, preserveInterruptedAdaptiveCharge } from "../lib/domain/adaptive-control.js";
import { cleanBatteryLearningModel } from "../lib/domain/battery-learning.js";
import { refreshAdaptivePlan } from "../lib/services/adaptive-plan-refresh.js";
import type { AdaptivePlan } from "../lib/domain/adaptive-state.js";
import type { AdaptiveTimelineViewEntry } from "../lib/domain/adaptive-planning-types.js";

const now = new Date(2026, 11, 1, 1);
const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
const config = cleanConfig({
  solarEnabled: true, smartCosmoEnabled: true, fuelCellEnabled: false,
  rateMode: "multi", standardRateYenPerKwh: 30,
  rateBands: [{ start: "00:00", end: "06:00", yenPerKwh: 10, label: "Cheap" }],
  batteryCapabilities: { usableCapacityKwh: 10, maximumChargeWatts: 3_000 },
  adaptiveCharging: { enabled: true, latitude: 35, longitude: 139, arrayPeakKw: 5 },
  settingCache: { discharge_limit: { lastKnown: { decoded: { percent: 20 } }, lastReadAt: now.toISOString() } },
});
const forecast = (length: number) => ({
  fetchedAt: now.toISOString(), timezone: "Asia/Tokyo", utcOffsetSeconds: 32_400, latitude: 35, longitude: 139,
  hours: Array.from({ length }, (_, index) => ({ timestamp: new Date(midnight.getTime() + index * 3_600_000).toISOString(), tiltedIrradianceWm2: 0 })),
  days: Array.from({ length: 3 }, (_, index) => {
    const date = new Date(midnight); date.setDate(date.getDate() + index); date.setHours(18);
    return { date: localDayKey(date), sunrise: null, sunset: date.toISOString() };
  }),
});
const demandDays = Array.from({ length: 21 }, (_, index) => {
  const date = new Date(midnight); date.setDate(date.getDate() - index - 1);
  return { date, key: localDayKey(date), coverage: 1, daytimeCoverage: 1,
    values: new Map(Array.from({ length: 48 }, (_, bucket) => [bucket, 500])),
    coverageByBucket: new Map(Array.from({ length: 48 }, (_, bucket) => [bucket, 1_800])),
  };
});
const planFor = (length: number) => buildAdaptiveChargingPlan({ config, state: { forecast: forecast(length) },
  samples: [{ timestamp: now.toISOString(), stateOfChargePercent: 30 }], historicalDemandDays: demandDays, now });

test("64 usable hours support the normal plan without requiring all 72", () => {
  assert.equal(adaptiveForecastCoverage(config, forecast(64), now).available, true);
  const plan = planFor(64);
  assert.equal(plan.available, true);
  assert.ok("horizonTruncated" in plan && !plan.horizonTruncated);
  const longer = planFor(72);
  assert.ok("forecastLastHour" in plan && "forecastLastHour" in longer);
  assert.deepEqual({ ...plan, forecastLastHour: null }, { ...longer, forecastLastHour: null },
    "unused trailing forecast hours do not affect charging decisions");
});

test("a recent forecast must cover demand until the recharge opportunity following sunset", () => {
  const short = forecast(24);
  const coverage = adaptiveForecastCoverage(config, short, now);
  assert.equal(coverage.available, false);
  assert.match(coverage.reason!, /next discounted charging opportunity/);
  assert.equal(coverage.requiredThrough, new Date(midnight.getTime() + 24 * 3_600_000).toISOString());
  assert.equal(cachedForecastIsUsable({ forecast: short }, now, config), false);
  assert.equal(planFor(24).available, false);
  const guard = cleanAutomationRule({ type: "backup-demand-guard", enabled: true,
    conditions: { breakerVoltage: 200, breakerAmps: 30, reserveAmps: 0 } });
  const block = adaptiveChargingPlanningBlock(config, cleanAdaptiveChargingState({ forecast: short }), [guard], now);
  assert.equal(block?.kind, "forecast");
  assert.equal(block?.reason, coverage.reason);
  assert.equal(adaptiveForecastCoverage(config, forecast(25), now).available, true, "exactly reaching the next window is sufficient");
});

test("a limited plan ends before a final charging window with unknown following demand", () => {
  const plan = planFor(30);
  assert.equal(plan.available, true);
  assert.ok("horizonEnd" in plan);
  assert.equal(plan.horizonTruncated, true);
  const nextWindow = new Date(midnight.getTime() + 24 * 3_600_000).toISOString();
  assert.equal(plan.horizonEnd, nextWindow);
  assert.equal(plan.timeline.at(-1)?.end, nextWindow);
  assert.ok(plan.plannedChargeKwh > 0, "cover the intervening demand instead of assuming missing future demand is zero");
  assert.ok(plan.slots.every((slot) => Date.parse(slot.end) <= Date.parse(nextWindow)));
});

test("gaps, expired coverage, and forecasts beginning in the future are unavailable", () => {
  const gap = forecast(64); gap.hours.splice(12, 1);
  assert.equal(adaptiveForecastCoverage(config, gap, now).available, false);
  const late = forecast(64); late.hours.splice(0, 4);
  assert.equal(adaptiveForecastCoverage(config, late, now).available, false);
  const expired = forecast(25);
  assert.equal(adaptiveForecastCoverage(config, expired, new Date(Date.parse(expired.hours.at(-1)!.timestamp))).available, false);
});

test("coverage refreshes early without polling continuously for a longer provider run", () => {
  const nearSunset = new Date(midnight); nearSunset.setHours(17);
  const recent = { ...forecast(25), fetchedAt: new Date(nearSunset.getTime() - 10 * 60_000).toISOString() };
  // Past today's cheap window, tomorrow's sunset is the first planning target.
  assert.equal(adaptiveForecastCoverage(config, recent, nearSunset).available, false);
  assert.equal(coverageRefreshDue(config, recent, nearSunset, 3 * 3_600_000), false);
  recent.fetchedAt = new Date(nearSunset.getTime() - 15 * 60_000).toISOString();
  assert.equal(coverageRefreshDue(config, recent, nearSunset, 3 * 3_600_000), true);
  const ample = { ...forecast(64), fetchedAt: recent.fetchedAt };
  assert.equal(coverageRefreshDue(config, ample, nearSunset, 3 * 3_600_000), false);
  const approachingEndOfWindow = new Date(midnight); approachingEndOfWindow.setHours(5);
  const stillUsable = { ...forecast(25), fetchedAt: new Date(approachingEndOfWindow.getTime() - 20 * 60_000).toISOString() };
  assert.equal(adaptiveForecastCoverage(config, stillUsable, approachingEndOfWindow).available, true);
  assert.equal(coverageRefreshDue(config, stillUsable, approachingEndOfWindow, 3 * 3_600_000), true, "refresh before the current coverage becomes insufficient");
});

test("coverage changes and reaching the previous plan boundary request recalculation", () => {
  const state = { forecast: forecast(64), plan: { forecastFetchedAt: now.toISOString(), forecastLastHour: forecast(72).hours.at(-1)!.timestamp } };
  assert.equal(adaptiveChargingPlanRefreshDecision(state, config, now).trigger, "forecast coverage changed");
  state.plan.forecastLastHour = state.forecast.hours.at(-1)!.timestamp;
  const expiredPlan = { ...state, plan: { ...state.plan, horizonEnd: now.toISOString() } };
  assert.equal(adaptiveChargingPlanRefreshDecision(expiredPlan, config, now).refresh, true);
});

const productionBands = [
  { start: "11:00", end: "13:00", yenPerKwh: 12.6, label: "Day" },
  { start: "01:00", end: "05:00", yenPerKwh: 14.6, label: "Night" },
];
const localAt = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const planningScenario = (at: Date, length: number, rateBands = productionBands) => ({
  config: cleanConfig({ ...config, rateBands, standardRateYenPerKwh: 25.77,
    settingCache: { discharge_limit: { lastKnown: { decoded: { percent: 20 } }, lastReadAt: at.toISOString() } } }),
  state: { forecast: { ...forecast(length), fetchedAt: at.toISOString() } },
  samples: [{ timestamp: at.toISOString(), stateOfChargePercent: 25 }],
  historicalDemandDays: demandDays,
  now: at,
});

test("the production tariff windows retain half-hour demand intervals and exact tariff transitions", () => {
  const plan = buildAdaptiveChargingPlan(planningScenario(localAt(1, 0, 45), 60));
  assert.ok("windows" in plan);
  const expectedTransitions = [[1, 0, true], [5, 0, false], [11, 0, true], [13, 0, false]] as const;
  for (const [hour, minute, discounted] of expectedTransitions) {
    const start = localAt(1, hour, minute).toISOString();
    const segment: AdaptiveTimelineViewEntry | undefined = plan.timeline.find((item) => item.start === start);
    assert.equal(segment?.discounted, discounted);
    assert.ok(plan.timeline.some((item) => item.end === start));
  }
  assert.ok(plan.timeline.some((item) => item.start === localAt(1, 13).toISOString()
    && item.end === localAt(1, 13, 30).toISOString()));
  assert.ok(plan.slots.length > 0);
  assert.ok(plan.slots.every((slot) => Date.parse(slot.start) >= Date.parse(slot.windowStart!)
    && Date.parse(slot.end) <= Date.parse(slot.windowEnd!)));
});

test("quarter-hour tariff boundaries split only their half-hour buckets", () => {
  const rateBands = [
    { ...productionBands[0]!, start: "11:15", end: "11:30" },
    { ...productionBands[1]!, start: "01:15", end: "04:45" },
  ];
  const scenario = planningScenario(localAt(1, 11, 1), 60, rateBands);
  const sunset = localAt(1, 11, 27).toISOString();
  scenario.state.forecast.days[0] = { ...scenario.state.forecast.days[0]!, sunset };
  assert.equal(planningSunsetWithDiscountedWindow(scenario.config, scenario.state.forecast, scenario.now)?.sunset, sunset);
  const plan = buildAdaptiveChargingPlan(scenario);
  assert.ok("windows" in plan);
  for (const [day, hour, minute, discounted] of [[1, 11, 15, true], [1, 11, 30, false],
    [2, 1, 15, true], [2, 4, 45, false]] as const) {
    const start = localAt(day, hour, minute).toISOString();
    assert.equal(plan.timeline.find((item) => item.start === start)?.discounted, discounted);
    assert.ok(plan.timeline.some((item) => item.end === start));
  }
  assert.ok(plan.timeline.some((item) => item.start === localAt(1, 12).toISOString()
    && item.end === localAt(1, 12, 30).toISOString()));
  assert.ok(plan.slots.every((slot) => Date.parse(slot.start) >= Date.parse(slot.windowStart!)
    && Date.parse(slot.end) <= Date.parse(slot.windowEnd!)));
});

test("the production tariff horizon includes complete windows with enough coverage for the demand they serve", () => {
  const at = localAt(1, 6, 30); // The 30-hour look-ahead lands at 12:30 during the next day's discount.
  const ample = buildAdaptiveChargingPlan(planningScenario(at, 60));
  assert.ok("windows" in ample);
  assert.equal(ample.horizonTruncated, false);
  assert.equal(ample.horizonEnd, localAt(3, 1).toISOString());
  const finalWindow = ample.windows.at(-1)!;
  assert.equal(finalWindow.start, localAt(2, 11).toISOString());
  assert.equal(finalWindow.planningEnd, finalWindow.end);

  // An evening plan's nominal cutoff falls during the second following overnight window.
  const overnight = buildAdaptiveChargingPlan(planningScenario(localAt(1, 22, 45), 60));
  assert.ok("windows" in overnight);
  assert.equal(overnight.horizonEnd, localAt(3, 11).toISOString());
  assert.equal(overnight.windows.at(-1)?.start, localAt(3, 1).toISOString());
  assert.equal(overnight.windows.at(-1)?.planningEnd, localAt(3, 5).toISOString());

  for (const hours of [37, 40]) {
    const limited = buildAdaptiveChargingPlan(planningScenario(at, hours));
    assert.ok("windows" in limited);
    assert.equal(limited.horizonTruncated, true);
    assert.equal(limited.horizonEnd, localAt(2, 11).toISOString());
    assert.equal(limited.windows.at(-1)?.end, localAt(2, 5).toISOString());
    assert.ok(limited.windows.every((window) => window.planningEnd === window.end));
    assert.ok(limited.slots.every((slot) => Date.parse(slot.end) <= Date.parse(limited.horizonEnd)));
  }
});

function assertExecutableTotals(plan: AdaptivePlan) {
  const executableWh = plan.slots.reduce((total, slot) => total + slot.targetWh, 0);
  assert.equal(plan.plannedChargeKwh, executableWh / 1000);
  assert.equal(plan.timeline?.reduce((total, item) => total + (item.plannedChargeWh ?? 0), 0), executableWh);
  assert.equal(plan.requiredGridChargeKwh, plan.plannedChargeKwh + (plan.unmetChargeKwh ?? 0));
  for (const window of plan.windows ?? []) {
    assert.equal(window.plannedChargeKwh, plan.slots.filter((slot) => slot.windowStart === window.start && slot.windowEnd === window.end)
      .reduce((total, slot) => total + slot.targetWh, 0) / 1000);
    assert.equal(window.requestedChargeKwh, window.plannedChargeKwh + (window.unmetChargeKwh ?? 0));
  }
}

test("production-tariff interruptions update the executable plan, timeline, and refresh snapshot", async () => {
  const at = localAt(1, 11);
  const scenario = planningScenario(at, 60);
  const plan = buildAdaptiveChargingPlan(scenario);
  assert.ok("windows" in plan);
  const activeSlot = plan.slots[0]!;
  assert.equal(activeSlot.windowStart, localAt(1, 11).toISOString());
  const interruptionTime = new Date(Date.parse(activeSlot.start) + 2 * 60_000);
  const state = cleanAdaptiveChargingState({ plan, activeSlot, activeChargedKwh: 0.1 });
  const interruption = preserveInterruptedAdaptiveCharge(state, interruptionTime);
  assert.equal(interruption?.remainingWh, activeSlot.targetWh - 100);
  assertExecutableTotals(state.plan!);
  assert.ok(state.plan!.timeline!.filter((item) => Date.parse(item.end) <= interruptionTime.getTime())
    .every((item) => item.plannedChargeWh === 0));

  const cappedRemainingWh = Math.floor(activeSlot.targetWh / 2);
  let snapshot: AdaptivePlan | undefined;
  const refreshed = await refreshAdaptivePlan(cleanAdaptiveChargingState({ ...scenario.state,
    interruptedCharge: { ...interruption, remainingWh: cappedRemainingWh } }), scenario.config, {}, [], {}, at, {
    readHistory: async () => [...scenario.samples],
    historicalWeather: () => [],
    solarForecastAccuracy: () => ({ learned: false, sampleCount: 0, factor: 1, measuredFactor: null,
      meanAbsolutePercentageError: null, outcomes: [] }),
    refreshBatteryLearning: async () => cleanBatteryLearningModel(),
    readDemandProfileDays: async () => demandDays,
    recordFuelCellPlanForecast: () => 0,
    recordPlanSnapshot: (record) => { snapshot = record.plan; return 1; },
    appendLog: () => undefined,
  });
  assert.ok(snapshot);
  assert.equal(snapshot, refreshed.plan);
  assert.equal(snapshot.slots[0]?.targetWh, cappedRemainingWh);
  assertExecutableTotals(snapshot);
  assert.match(snapshot.warning ?? "", /shortfall/);
  assert.ok(snapshot.timeline?.some((item) => item.start === snapshot?.slots[0]?.start && item.plannedChargeWh! > 0));
  assert.ok(snapshot.windows![0]!.predictedEndSocPercent! < plan.windows[0]!.predictedEndSocPercent!);

  const completed = consumeCompletedAdaptiveChargingSlot(snapshot, snapshot.slots[0]!, interruptionTime, 32);
  assertExecutableTotals(completed);
  const activeWindow = completed.timeline?.find((item) => item.start === interruptionTime.toISOString());
  assert.equal(activeWindow?.predictedStartSocPercent, 32);
  assert.ok(completed.slots.every((slot) => slot.slotId !== snapshot?.slots[0]?.slotId));
});
