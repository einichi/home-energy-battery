import assert from "node:assert/strict";

import { cleanConfig } from "../lib/domain/configuration.js";
import { cleanAdaptiveChargingState, type AdaptiveChargingState } from "../lib/domain/adaptive-state.js";
import { adaptiveChargingPlanRefreshDecision, adaptiveChargingScheduledEvent } from "../lib/domain/adaptive-control.js";
import { cleanAutomationRule } from "../lib/domain/automation-rules.js";
import { cleanOperationalOverridesState } from "../lib/domain/operational-overrides.js";
import { createAdaptiveChargingEvaluator } from "../lib/services/adaptive-charging-evaluator.js";
import { createAdaptiveChargingOperations } from "../lib/services/adaptive-charging-operations.js";
import { createBatteryStrategyService } from "../lib/services/battery-strategy-service.js";
import type { BatterySchedule } from "../lib/contracts/schedules.js";

const now = new Date(2026, 6, 11, 23, 15, 0, 0);
const windowEnd = new Date(2026, 6, 12, 1, 0, 0, 0);
const slotStart = new Date(2026, 6, 12, 0, 30, 0, 0);
const forecastFetchedAt = new Date(now.getTime() - 60_000).toISOString();
const forecastStart = new Date(now); forecastStart.setHours(0, 0, 0, 0);
const forecast = {
  fetchedAt: forecastFetchedAt, timezone: "Asia/Tokyo", utcOffsetSeconds: 32_400, latitude: 35, longitude: 139,
  hours: Array.from({ length: 72 }, (_, index) => ({ timestamp: new Date(forecastStart.getTime() + index * 3_600_000).toISOString(), tiltedIrradianceWm2: 0 })),
  days: Array.from({ length: 3 }, (_, offset) => {
    const date = new Date(forecastStart); date.setDate(date.getDate() + offset); date.setHours(18);
    return { date: date.toISOString().slice(0, 10), sunrise: null, sunset: date.toISOString() };
  }),
};
const config = cleanConfig({
  solarEnabled: true,
  smartCosmoEnabled: true,
  rateMode: "multi",
  standardRateYenPerKwh: 40,
  rateBands: [
    { start: "23:00", end: "01:00", yenPerKwh: 15, label: "Night" },
    { start: "01:00", end: "23:00", yenPerKwh: 40, label: "Standard" },
  ],
  batteryCapabilities: { usableCapacityKwh: 10, maximumChargeWatts: 2_000 },
  adaptiveCharging: {
    enabled: true,
    latitude: 35,
    longitude: 139,
    arrayPeakKw: 5,
  },
});
const guardRule = cleanAutomationRule({
  id: "guard",
  name: "Charging Demand Guard",
  type: "backup-demand-guard",
  enabled: true,
  conditions: { breakerVoltage: 100, breakerAmps: 60, reserveAmps: 5 },
});
const plan = {
  available: true,
  createdAt: now.toISOString(),
  forecastFetchedAt,
  chargePerformance: { effectiveWatts: 2_000 },
  slots: [{
    start: slotStart.toISOString(),
    end: windowEnd.toISOString(),
    windowStart: new Date(2026, 6, 11, 23, 0, 0, 0).toISOString(),
    windowEnd: windowEnd.toISOString(),
    label: "Night",
    yenPerKwh: 15,
    targetWh: 1_000,
    targetSocPercent: 90,
  }],
};
const state = cleanAdaptiveChargingState({
  forecast,
  plan,
  lastPlanEventKey: adaptiveChargingScheduledEvent(config, now).eventKey,
  lastAwayStateKey: "home",
});
const actions: Array<{ action: string; payload: Record<string, unknown> }> = [];
let chargeStartError: Error | null = null;
const evaluator = createAdaptiveChargingEvaluator({
  readState: async () => state,
  writeState: async (next) => next,
  history: { awayPeriods: () => [], historicalWeather: () => [] },
  readOperationalOverrides: async () => cleanOperationalOverridesState(),
  executeAction: async (action, payload) => {
    actions.push({ action, payload });
    return { ok: true };
  },
  releaseCharge: async () => false,
  suspendInStandby: async () => false,
  startCharge: async () => {
    if (chargeStartError) throw chargeStartError;
    return { ok: true };
  },
  recoverIdle: async () => false,
  readHistory: async () => [],
  refreshBatteryLearning: async () => state.batteryLearning,
  readDemandProfileDays: async () => [],
  solarForecastAccuracy: () => ({}) as never,
  recordFuelCellPlanForecast: () => 0,
  breakerWaitLogMs: 60_000,
});
const status = {
  energy: {
    battery: {
      remaining_percent: { value: 70 },
      instant_power: { value: -500 },
      operation_mode: { value: "auto" },
    },
    solar: { instant_power: { value: 0 } },
  },
  meter: {
    branch_demand_power: { value: 500 },
    grid_import_power: { value: 20 },
    grid_export_power: { value: 0 },
  },
};

await evaluator(config, status, [guardRule], now);
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "standby" } }]);
assert.equal(state.standbyHoldUntil, windowEnd.toISOString());
assert.equal(state.lastResult?.skipped, "holding standby until planned discounted charging is due");
assert.notEqual(state.lastResult?.kind, "charging-start-demand-blocked");
state.pendingPlanReason = null;
state.pendingPlanRequestId = null;
state.pendingPlanRequestedAt = null;

actions.length = 0;
status.energy.battery.instant_power.value = 0;
status.energy.battery.operation_mode.value = "standby";
await evaluator(config, status, [guardRule], new Date(now.getTime() + 5_000));
assert.deepEqual(actions, [], "an established discounted-window Standby hold should not issue repeated commands");

actions.length = 0;
status.energy.battery.instant_power.value = -200;
status.energy.battery.operation_mode.value = "auto";
await evaluator(config, status, [guardRule], new Date(now.getTime() + 10_000));
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "standby" } }], "a broken Standby hold should be reasserted when discharge is observed");

actions.length = 0;
state.standbyHoldUntil = null;
state.forecast!.fetchedAt = new Date(now.getTime() - 7 * 60 * 60_000).toISOString();
status.energy.battery.instant_power.value = -300;
status.energy.battery.operation_mode.value = "auto";
await evaluator(config, status, [guardRule], new Date(now.getTime() + 15_000));
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "standby" } }], "a stale forecast must not allow discounted-window discharge");
assert.equal(state.standbyHoldUntil, windowEnd.toISOString());

state.lastForecastError = { at: now.toISOString(), error: "temporary provider timeout", retryCount: 2 };
state.forecast!.fetchedAt = forecastFetchedAt;
await evaluator(config, status, [guardRule], new Date(now.getTime() + 16_000));
assert.notEqual(state.lastResult?.skipped, "temporary provider timeout", "a transient refresh failure must use the still-fresh cached forecast");
state.lastForecastError = null;

actions.length = 0;
chargeStartError = new Error("simulated charge failure");
state.standbyHoldUntil = null;
state.plan = plan;
state.pendingPlanReason = null;
state.pendingPlanRequestId = null;
state.pendingPlanRequestedAt = null;
state.forecast!.fetchedAt = forecastFetchedAt;
state.lastPlanEventKey = String(adaptiveChargingScheduledEvent(config, slotStart).eventKey);
status.energy.battery.instant_power.value = -250;
status.energy.battery.operation_mode.value = "auto";
await assert.rejects(evaluator(config, status, [guardRule], slotStart), /simulated charge failure/);
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "standby" } }], "a failed charge start must fall back to Standby for the discounted window");
assert.equal(state.standbyHoldUntil, windowEnd.toISOString());

actions.length = 0;
chargeStartError = null;
state.standbyHoldUntil = null;
state.pendingPlanReason = null;
state.pendingPlanRequestId = null;
state.pendingPlanRequestedAt = null;
state.activeWindowExecution = null;
state.plan = {
  ...plan,
  timeline: [{
    start: now.toISOString(),
    end: windowEnd.toISOString(),
    solarW: 1_200,
    fuelCellP20W: 0,
    demandW: 500,
  }],
};
state.lastPlanEventKey = String(adaptiveChargingScheduledEvent(config, now).eventKey);
const solarRefresh = adaptiveChargingPlanRefreshDecision(state, config, now);
state.lastPlanEventKey = String(solarRefresh.eventKey);
status.energy.battery.remaining_percent.value = 70;
status.energy.battery.instant_power.value = -300;
status.energy.battery.operation_mode.value = "auto";
await evaluator(config, status, [guardRule], now);
assert.deepEqual(actions, [], "a solar-capable window should remain in Auto before its planned charge");
assert.equal(state.lastResult?.skipped, "observing solar-capable window before planned charging");

actions.length = 0;
state.standbyHoldUntil = windowEnd.toISOString();
status.energy.battery.remaining_percent.value = 69;
status.energy.battery.instant_power.value = 0;
status.energy.battery.operation_mode.value = "standby";
await evaluator(config, status, [guardRule], new Date(now.getTime() + 30_000));
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "auto" } }], "a solar-capable window should release an obsolete Standby hold");
assert.equal(state.standbyHoldUntil, null);

actions.length = 0;
state.pendingPlanReason = null;
state.pendingPlanRequestId = null;
state.pendingPlanRequestedAt = null;
state.lastPlanEventKey = String(solarRefresh.eventKey);
status.energy.battery.remaining_percent.value = 68;
status.energy.battery.instant_power.value = -300;
status.energy.battery.operation_mode.value = "auto";
await evaluator(config, status, [guardRule], new Date(now.getTime() + 60_000));
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "standby" } }], "a two-point SOC drop should exhaust the solar-window discharge budget");
assert.equal(state.lastResult?.skipped, "solar-window discharge budget reached; holding standby until planned charging is due");

const blockedState = cleanAdaptiveChargingState({
  forecast,
  plan,
  lastPlanEventKey: adaptiveChargingScheduledEvent(config, slotStart).eventKey,
  lastAwayStateKey: "home",
});
const sentStandbyModes: unknown[] = [];
const blockedOperations = createAdaptiveChargingOperations({
  execute: async (_action, payload) => {
    sentStandbyModes.push(payload?.mode);
    if (sentStandbyModes.length === 1) throw new Error("battery verification timed out");
  },
  readState: async () => blockedState,
  writeState: async (next) => next,
  retryDelayMs: 5000,
  guardOwnsStandby: async () => false,
});
const blockedEvaluator = createAdaptiveChargingEvaluator({
  readState: async () => blockedState,
  writeState: async (next) => next,
  history: { awayPeriods: () => [], historicalWeather: () => [] },
  readOperationalOverrides: async () => cleanOperationalOverridesState(),
  executeAction: async () => ({ ok: true }),
  releaseCharge: async () => false,
  suspendInStandby: blockedOperations.suspendInStandby,
  startCharge: async () => ({ ok: true }),
  recoverIdle: async () => false,
  readHistory: async () => [],
  refreshBatteryLearning: async () => blockedState.batteryLearning,
  readDemandProfileDays: async () => [],
  solarForecastAccuracy: () => ({}) as never,
  recordFuelCellPlanForecast: () => 0,
  breakerWaitLogMs: 60_000,
});
const activeGuardRule = {
  ...guardRule,
  state: { ...guardRule.state, awaitingRestore: true },
};

await blockedEvaluator(config, status, [activeGuardRule], slotStart);
assert.equal(blockedState.activeWindowExecution?.interruptionCount, 1);
assert.equal(blockedState.activeWindowExecution?.guardInterruptionStartedAt, slotStart.toISOString());

await blockedEvaluator(config, status, [activeGuardRule], new Date(slotStart.getTime() + 5_000));
assert.equal(blockedState.activeWindowExecution?.interruptionCount, 1, "one guard incident must not be counted on every refresh");

await blockedEvaluator(config, status, [guardRule], new Date(slotStart.getTime() + 10_000));
assert.equal(blockedState.activeWindowExecution?.guardInterruptionStartedAt, null);
assert.equal(blockedState.activeWindowExecution?.guardInterruptedMs, 10_000);
assert.equal(blockedState.activeWindowExecution?.initialGuardBlockedMs, 10_000);

Object.assign(blockedState, cleanAdaptiveChargingState({
  forecast,
  plan,
  owner: "adaptiveCharging",
  activeSlot: plan.slots[0],
  activeChargedKwh: 0.2,
  lastPlanEventKey: adaptiveChargingScheduledEvent(config, slotStart).eventKey,
  lastAwayStateKey: "home",
}));
const missingMeterStatus = { ...status, meter: {}, unavailableEquipment: ["Smart Cosmo"] };
const telemetryGuard = cleanAutomationRule({
  ...guardRule,
  state: { awaitingRestore: true, standbyUnconfirmed: true, trigger: "demand-unavailable" },
});
await blockedEvaluator(config, missingMeterStatus, [telemetryGuard], slotStart);
assert.equal(blockedState.owner, "adaptiveCharging", "keep ownership until the battery pause is confirmed");

telemetryGuard.state.standbyUnconfirmed = false;
await blockedEvaluator(config, missingMeterStatus, [telemetryGuard], new Date(slotStart.getTime() + 5_000));
assert.equal(blockedState.owner, null);
assert.equal(blockedState.interruptedCharge?.remainingWh, 800);
assert.equal(blockedState.breakerRecovery?.consecutiveSafeChecks, 0);
assert.deepEqual(sentStandbyModes, [], "Adaptive Charging defers to an enabled guard");

Object.assign(blockedState, cleanAdaptiveChargingState({
  forecast,
  plan,
  owner: "adaptiveCharging",
  activeSlot: plan.slots[0],
  lastAwayStateKey: "home",
}));
const disabledGuard = { ...guardRule, enabled: false };
await blockedEvaluator(config, missingMeterStatus, [disabledGuard], slotStart);
assert.equal(blockedState.lastResult?.kind, "demand-standby-retry");
assert.equal(blockedState.owner, "adaptiveCharging");
await blockedEvaluator(config, status, [disabledGuard], new Date(slotStart.getTime() + 5_000));
assert.deepEqual(sentStandbyModes, ["standby", "standby"], "retry the unconfirmed pause even if demand returns");
assert.equal(blockedState.owner, null);
assert.equal(blockedState.breakerRecovery?.consecutiveSafeChecks, 0);

for (const source of ["gridImportW", "branchDemandW"] as const) {
const preflightConfig = cleanConfig({
  ...config,
  batteryCapabilities: { ...config.batteryCapabilities, maximumChargeWatts: 2_000 },
});
const preflightRule = cleanAutomationRule({
  ...guardRule,
  id: `${source}-guard`,
  conditions: { source, breakerVoltage: 100, breakerAmps: 40, reserveAmps: 5 },
});
const preflightState = cleanAdaptiveChargingState({
  forecast,
  plan,
  batteryLearning: {
    power: { source: "learned", activeWatts: 500 },
  },
  standbyHoldUntil: windowEnd.toISOString(),
  lastPlanEventKey: adaptiveChargingScheduledEvent(preflightConfig, slotStart).eventKey,
  lastAwayStateKey: "home",
});
let preflightChargeStarts = 0;
const preflightActions: Array<{ action: string; payload: Record<string, unknown> }> = [];
const releaseReasons: string[] = [];
const preflightEvaluator = createAdaptiveChargingEvaluator({
  readState: async () => preflightState,
  writeState: async (next) => next,
  history: { awayPeriods: () => [], historicalWeather: () => [] },
  readOperationalOverrides: async () => cleanOperationalOverridesState(),
  executeAction: async (action, payload) => {
    preflightActions.push({ action, payload });
    return { ok: true };
  },
  releaseCharge: async (current, reason) => {
    releaseReasons.push(reason);
    current.owner = null;
    current.activeSlot = null;
    return true;
  },
  suspendInStandby: async () => false,
  startCharge: async () => {
    preflightChargeStarts += 1;
    return { ok: true };
  },
  recoverIdle: async () => false,
  readHistory: async () => [],
  refreshBatteryLearning: async () => preflightState.batteryLearning,
  readDemandProfileDays: async () => [],
  solarForecastAccuracy: () => ({}) as never,
  recordFuelCellPlanForecast: () => 0,
  breakerWaitLogMs: 60_000,
});
const preflightStatus = {
  energy: {
    battery: {
      remaining_percent: { value: 70 },
      instant_power: { value: 0 },
      operation_mode: { value: "auto" },
    },
    solar: { instant_power: { value: 0 } },
  },
  meter: {
    branch_demand_power: { value: 2_000 },
    grid_import_power: { value: source === "gridImportW" ? 2_000 : 1_000 },
    grid_export_power: { value: 0 },
  },
};
await preflightEvaluator(preflightConfig, preflightStatus, [preflightRule], slotStart);
assert.equal(preflightChargeStarts, 0, "maximum-power preflight blocks despite learned headroom passing");
assert.equal(preflightState.lastResult?.skipped, "Charging Demand Guard: projected charging demand reaches breaker reserve");
assert.equal(preflightState.lastResult?.kind, "charging-start-demand-blocked");
assert.deepEqual(preflightActions, [{ action: "set-mode", payload: { mode: "standby" } }]);
preflightStatus.meter.branch_demand_power.value = 1_000;
preflightStatus.meter.grid_import_power.value = 1_000;
preflightStatus.energy.battery.operation_mode.value = "standby";
await preflightEvaluator(preflightConfig, preflightStatus, [preflightRule], new Date(slotStart.getTime() + 5_000));
assert.equal(preflightChargeStarts, 1, "adaptive charging starts when the configured branch-demand source falls within reserve");

assert.equal(preflightState.activeWindowExecution?.initialGuardBlockedMs, 5_000);

preflightActions.length = 0;
await preflightEvaluator(preflightConfig, { ...preflightStatus, unavailableEquipment: ["Ene-Farm"] }, [preflightRule], slotStart);
assert.deepEqual(releaseReasons, ["Equipment unavailable: Ene-Farm"], "Adaptive Charging releases its active charge");
assert.equal(preflightState.owner, null);
preflightState.standbyHoldUntil = windowEnd.toISOString();
await preflightEvaluator(preflightConfig, { ...preflightStatus, unavailableEquipment: ["Ene-Farm"] }, [preflightRule], slotStart);
assert.deepEqual(preflightActions, [{ action: "set-mode", payload: { mode: "auto" } }], "Adaptive Charging releases its standby hold");
assert.equal(preflightState.standbyHoldUntil, null);
assert.equal(preflightState.lastResult?.kind, "equipment-unavailable");
assert.equal(preflightChargeStarts, 1, "a missing device prevents another charging start");
await preflightEvaluator(preflightConfig, { ...preflightStatus, unavailableEquipment: [] }, [preflightRule], new Date(slotStart.getTime() + 10_000));
assert.notEqual(preflightState.lastResult?.kind, "equipment-unavailable", "fresh equipment readings clear the equipment pause");

Object.assign(preflightState, cleanAdaptiveChargingState({
  forecast,
  plan,
  standbyHoldUntil: windowEnd.toISOString(),
  lastPlanEventKey: adaptiveChargingScheduledEvent(preflightConfig, slotStart).eventKey,
  lastAwayStateKey: "home",
}));
preflightStatus.meter.branch_demand_power.value = 1_400;
preflightStatus.meter.grid_import_power.value = 1_400;
await preflightEvaluator(preflightConfig, preflightStatus, [preflightRule], new Date(slotStart.getTime() + 15_000));
assert.equal(preflightState.lastResult?.kind, "charging-start-demand-blocked");
assert.equal(preflightState.lastResult?.thresholdW, 1_300, "the live start margin can block charging even below the projected breaker limit");
await preflightEvaluator(preflightConfig, { ...preflightStatus, meter: { branch_demand_power: { value: 1_400 } } }, [preflightRule], new Date(slotStart.getTime() + 20_000));
assert.notEqual(preflightState.lastResult?.kind, "charging-start-demand-blocked", "missing grid telemetry is not an overload");
}

const schedule: BatterySchedule = {
  id: "legacy-schedule",
  name: "set-mode",
  action: "set-mode",
  payload: { mode: "auto" },
  enabled: true,
  repeat: "daily",
  time: "23:30",
  days: [0, 1, 2, 3, 4, 5, 6],
};
let strategyConfig = config;
let strategyForecastLearned = true;
let strategyState: AdaptiveChargingState = state;
const strategyView = createBatteryStrategyService({
  readConfig: async () => strategyConfig,
  readAdaptiveChargingState: async () => strategyState,
  readOperationalOverridesState: async () => cleanOperationalOverridesState(),
  readAutomationRules: async () => [guardRule],
  readSchedules: async () => [schedule],
  readCommandReceipts: () => [],
  historyReady: () => false,
  awayPeriodsView: () => ({ active: null, next: null, state: "home" }),
  solarForecastAccuracy: () => ({ learned: strategyForecastLearned }),
});

const adaptiveStrategy = await strategyView(now);
assert.equal(adaptiveStrategy.kind, "adaptive-charging");
assert.equal(adaptiveStrategy.nextSchedule, null, "disabled legacy schedules must not appear while Adaptive Charging is active");
assert.equal(adaptiveStrategy.nextAction?.confidence, "calibrated", "the next action should use live history-derived forecast accuracy");

strategyForecastLearned = false;
const initialForecastStrategy = await strategyView(now);
assert.equal(initialForecastStrategy.nextAction?.confidence, "initial", "the next action should remain initial until forecast history is calibrated");

const duringSlot = new Date(slotStart.getTime() + 13 * 60_000);
strategyState = cleanAdaptiveChargingState({ forecast, plan });
assert.equal((await strategyView(now)).nextAction?.action, "charge", "a future slot retains its scheduled start");
assert.equal((await strategyView(duringSlot)).nextAction?.action, "charging-window-open", "an elapsed start is no longer displayed as upcoming");
strategyState = cleanAdaptiveChargingState({
  forecast,
  plan,
  standbyHoldUntil: windowEnd.toISOString(),
  activeWindowExecution: {
    key: "current-window",
    windowStart: plan.slots[0].windowStart,
    windowEnd: windowEnd.toISOString(),
    initialGuardWait: { since: slotStart.toISOString(), until: windowEnd.toISOString() },
  },
});
const waitingStrategy = await strategyView(duringSlot);
assert.equal(waitingStrategy.nextAction?.action, "wait-for-headroom");
assert.equal(waitingStrategy.nextAction?.at, undefined);
assert.equal(waitingStrategy.nextAction?.endAt, windowEnd.toISOString());
assert.equal(waitingStrategy.description, waitingStrategy.nextAction?.reason);
assert.notEqual((await strategyView(windowEnd)).nextAction?.action, "wait-for-headroom", "the wait expires with the slot");
strategyState = cleanAdaptiveChargingState({ ...strategyState, owner: "adaptiveCharging", activeSlot: plan.slots[0] });
assert.equal((await strategyView(duringSlot)).nextAction?.action, "continue-charging", "verified charging takes precedence over the wait");

strategyState = cleanAdaptiveChargingState({
  forecast: { fetchedAt: new Date(now.getTime() - 7 * 3_600_000).toISOString() },
  lastForecastError: { error: "fetch failed", kind: "provider" },
  plan,
});
const forecastBlockedStrategy = await strategyView(now);
assert.equal(forecastBlockedStrategy.nextAction?.title, "Waiting for solar forecast");
assert.equal(forecastBlockedStrategy.nextAction?.reason, "Could not connect to Open-Meteo.");
assert.equal(forecastBlockedStrategy.nextAction?.action, undefined, "an old slot must not be presented as the next charge");

strategyConfig = cleanConfig({ ...config, adaptiveCharging: { ...config.adaptiveCharging, enabled: false } });
const scheduledStrategy = await strategyView(now);
assert.equal(scheduledStrategy.nextSchedule?.id, schedule.id, "the next schedule should return when Adaptive Charging is disabled");

// Coverage can disappear while an old plan still contains an active charge.
Object.assign(state, cleanAdaptiveChargingState({
  forecast: { ...forecast, hours: forecast.hours.slice(0, 25) },
  plan, owner: "adaptiveCharging", activeSlot: plan.slots[0], lastAwayStateKey: "home",
}));
actions.length = 0;
status.energy.battery.operation_mode.value = "charging";
await evaluator(config, status, [guardRule], now);
assert.deepEqual(actions, [{ action: "set-mode", payload: { mode: "standby" } }], "insufficient coverage must stop charging despite the previous plan");
assert.match(String(state.lastResult?.skipped), /planning requires coverage through/);
assert.equal(state.standbyHoldUntil, windowEnd.toISOString());

console.log("adaptive charging service tests passed");
