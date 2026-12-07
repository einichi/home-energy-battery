import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cleanAdaptiveChargingState, finalizeAdaptiveChargingWindowExecution, recordAdaptiveChargingWindowInterruption,
  recordInitialGuardWait, settleInitialGuardWait, startAdaptiveChargeSession, syncAdaptiveChargingWindowExecution,
} from "../lib/domain/adaptive-state.js";
import { adaptiveChargingShortfallMessage } from "../lib/domain/adaptive-control/formatting.js";
import { cleanConfig } from "../lib/domain/configuration.js";
import { GUARD_ACTIVATED_DEDUPE_KEY } from "../lib/domain/notification-configuration.js";
import { cleanOperationalOverridesState } from "../lib/domain/operational-overrides.js";
import { createNotificationService, type NotificationEvent } from "../lib/notifications.js";
import { createAutomationOrchestrator } from "../lib/services/automation-orchestrator.js";

const at = (time: string) => new Date(`2026-11-24T${time}+09:00`);
const window = { start: at("11:00:00").toISOString(), end: at("13:00:00").toISOString(), band: { label: "EVデイタイム" } };
const slot = { start: window.start, end: window.end, windowEnd: window.end, targetWh: 2002 };

test("the shortfall message retains the opening plan through a replan and restart", () => {
  let state = cleanAdaptiveChargingState();
  syncAdaptiveChargingWindowExecution(state, window, { slots: [slot] }, 10, at("11:00:07"));
  recordInitialGuardWait(state, at("11:00:07"), slot.end);
  state = cleanAdaptiveChargingState(JSON.parse(JSON.stringify(state)));
  settleInitialGuardWait(state, at("12:00:08"));
  syncAdaptiveChargingWindowExecution(state, window, { slots: [{ ...slot, targetWh: 1093 }] }, 10, at("12:00:08"), true);
  recordInitialGuardWait(state, at("12:00:08"), slot.end);
  startAdaptiveChargeSession(state, slot, 10, at("12:03:38"));
  state.activeWindowExecution!.deliveredWh = 841;
  recordAdaptiveChargingWindowInterruption(state, at("12:26:38"));
  recordInitialGuardWait(state, at("12:26:38"), slot.end);
  finalizeAdaptiveChargingWindowExecution(state, 26, at("13:00:08"));
  const [summary] = cleanAdaptiveChargingState(state).windowSummaries;
  const message = adaptiveChargingShortfallMessage(summary);
  assert.match(message, /delivered 841 Wh/);
  assert.match(message, /Opening plan 2,002 Wh \(1,161 Wh short\)/);
  assert.match(message, /Final plan 1,093 Wh \(252 Wh short\)/);
  assert.match(message, /63\.5 min.*33\.4 min/);
  assert.match(message, /Breaker interruptions 1.*Solar-headroom pauses 0.*SOC 10% to 26%/);
});

test("a blocked first start ends at its due slot even if the window closes later", () => {
  const state = cleanAdaptiveChargingState();
  syncAdaptiveChargingWindowExecution(state, window, { slots: [slot] }, 10, at("11:00:07"));
  recordInitialGuardWait(state, at("12:00:00"), at("12:15:00").toISOString());
  recordAdaptiveChargingWindowInterruption(state, at("12:00:00"));
  const summary = finalizeAdaptiveChargingWindowExecution(state, 10, at("13:01:00"))!;
  assert.equal(summary.initialGuardBlockedMs, 15 * 60_000);
  assert.equal(summary.postStartGuardInterruptedMs, 0);
  const [legacy] = cleanAdaptiveChargingState({ windowSummaries: [{ ...summary,
    openingPlannedWh: undefined, initialGuardBlockedMs: undefined, postStartGuardInterruptedMs: undefined,
  }] }).windowSummaries;
  assert.match(adaptiveChargingShortfallMessage(legacy), /Opening plan unavailable/);
  assert.match(adaptiveChargingShortfallMessage(legacy), /Pre-start timing unavailable/);
});

test("blocked starts alert through the Guard trigger once per wait and share its cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: at("11:34:00") });
  const dataDir = await mkdtemp(join(tmpdir(), "charging-window-notification-test-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = cleanConfig({
    rateMode: "offPeak", solarEnabled: true, smartCosmoEnabled: true,
    batteryCapabilities: { usableCapacityKwh: 5.4, maximumChargeWatts: 2_192 },
    adaptiveCharging: { enabled: true, latitude: 35.6, longitude: 139.7, arrayPeakKw: 4 },
    notifications: { enabled: true },
  });
  const sent: NotificationEvent[] = [];
  let stored: Record<string, unknown> | undefined;
  const notifications = createNotificationService({
    dataDir,
    getConfig: async () => config,
    providers: { smtp: { send: async (_channel, _secrets, event) => { sent.push(event); } } },
    stateStore: { isReady: () => true, read: (_key, fallback) => stored ?? fallback, write: (_key, value) => { stored = value; } },
  });
  const state = cleanAdaptiveChargingState();
  const observations: Promise<unknown>[] = [];
  const projectedBlock = { kind: "charging-start-demand-blocked", demandW: 2_620, projectedDemandW: 4_812, breakerLimitW: 4_800 };
  const headroomBlock = { kind: "charging-start-demand-blocked", gridImportW: 2_530, thresholdW: 2_408 };
  let evaluation: Record<string, unknown> = projectedBlock;
  const orchestrator = createAutomationOrchestrator({
    intervalMs: 30_000, forecastRefreshMs: 3 * 3_600_000,
    readConfig: async () => config, readAutomationRules: async () => [], writeAutomationRuleStates: async () => {},
    readOperationalOverridesState: async () => cleanOperationalOverridesState(), readAdaptiveChargingState: async () => state,
    getStatusSnapshot: async () => ({}), deviceTimings: () => [], evaluateAutomationRule: async () => ({ changed: false }),
    executeAction: async () => {}, refreshAdaptiveChargingForecast: async () => state,
    evaluateAdaptiveCharging: async (_config, _status, _rules, now) => ({ ...state, lastResult: { at: now.toISOString(), ...evaluation } }),
    notifications: { observeCondition: (condition) => {
      observations.push(notifications.observeCondition(condition as Parameters<typeof notifications.observeCondition>[0]));
    }, enqueue: notifications.enqueue }, warn: () => {},
  });
  const run = async () => {
    await orchestrator.run();
    await Promise.all(observations.splice(0));
  };
  const guardEvents = () => sent.filter((event) => event.type === "guardActivated");

  await run();
  assert.equal(guardEvents().length, 1);
  assert.match(guardEvents()[0]!.message, /2620 W.*4812 W.*4800 W/);
  assert.equal(guardEvents()[0]!.dedupeKey, GUARD_ACTIVATED_DEDUPE_KEY);
  assert.equal((await notifications.deliver({ type: "guardActivated", dedupeKey: GUARD_ACTIVATED_DEDUPE_KEY })).skipped, "cooldown");
  t.mock.timers.tick(16 * 60_000);
  await run();
  assert.equal(guardEvents().length, 1, "continued blocking must not send another email after the cooldown");

  evaluation = { skipped: "no planned charge is due" };
  await run();
  evaluation = headroomBlock;
  await run();
  assert.equal(guardEvents().length, 2);
  assert.match(guardEvents()[1]!.message, /Grid import is 2530 W, above the 2408 W threshold/);

  t.mock.timers.tick(16 * 60_000);
  evaluation = { skipped: "grid import unavailable" };
  await run();
  config.notifications.triggers.guardActivated.enabled = false;
  evaluation = projectedBlock;
  await run();
  assert.equal(guardEvents().length, 2, "the existing trigger setting controls blocked start alerts");
});
