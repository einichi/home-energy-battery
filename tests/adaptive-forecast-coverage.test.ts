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
