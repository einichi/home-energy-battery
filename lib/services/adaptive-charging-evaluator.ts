import type { ApplicationConfig } from "../contracts/configuration.js";
import type { AdaptiveChargingState, AdaptivePlan } from "../domain/adaptive-state.js";
import type { AutomationRule } from "../domain/automation-rules.js";
import type { OperationalOverridesState } from "../domain/operational-overrides.js";
import type { AwayPeriod } from "../contracts/away-period.js";
import type { SolarForecastHour } from "../domain/solar-forecast.js";
import type { AdaptiveEvaluationStatus } from "./automation-orchestrator.js";
import type { createAdaptiveChargingOperations } from "./adaptive-charging-operations.js";
import type { createAdaptiveHistoryService } from "./adaptive-history-service.js";
import type { createAdaptiveForecastService } from "./adaptive-forecast-service.js";
import { refreshAdaptivePlan } from "./adaptive-plan-refresh.js";
import type { PlanSnapshotRecorderInput } from "./adaptive-plan-refresh.js";
import { ADAPTIVE_CHARGING_SOLAR_WINDOW_DISCHARGE_BUDGET_PERCENT, evaluateAdaptiveSolarHeadroom } from "./adaptive-solar-headroom.js";
import { prepareAdaptiveEvaluation } from "./adaptive-evaluation-lifecycle.js";
import { observeAwayFuelCell } from "./away-fuel-cell-service.js";
import { stopOrRefreshActiveCharge } from "./adaptive-charge-stop.js";
import {
  adaptiveChargingBaseAvailability,
  adaptiveChargingBreakerSettings,
  forecastIsFresh,
} from "../domain/adaptive-planning.js";
import {
  appendAdaptiveChargingLog,
  completeAdaptiveChargingWindowInterruption,
  finalizeAdaptiveChargeSession,
  finalizeExpiredAdaptiveChargingWindow,
  recordAdaptiveChargingWindowInterruption,
  recordInitialGuardWait,
  settleInitialGuardWait,
  startAdaptiveChargeSession,
  syncAdaptiveChargingWindowExecution,
} from "../domain/adaptive-state.js";
import {
  adaptiveChargingLiveChargeHeadroom,
  adaptiveChargingLiveImportSafety,
  adaptiveChargingPlanRefreshDecision,
  adaptiveChargingSlotAt,
  adaptiveChargingConfiguredActive,
  advanceAdaptiveChargingBreakerRecovery,
  beginAdaptiveChargingBreakerRecovery,
  capAdaptiveChargingSlotToRemainingTime,
  consumeBatteryLearningModelSwitch,
  logAdaptiveChargingBreakerWait,
  logAdaptiveChargingInitialHeadroomWait,
  preserveInterruptedAdaptiveCharge,
  queueAdaptiveChargingPlanRefresh,
  updateActiveAdaptiveChargingObjective,
} from "../domain/adaptive-control.js";
import { discountedBandOccurrence, explicitDiscountedBand } from "../domain/tariffs.js";
import { numericMetric } from "../domain/telemetry.js";
import { batteryOperationMode, chargingStartGuard } from "../domain/automation-rules.js";
import { adaptiveForecastCoverage } from "../domain/adaptive-forecast-coverage.js";
import { cachedForecastIsUsable } from "../domain/adaptive-availability.js";

type AdaptiveOperations = ReturnType<typeof createAdaptiveChargingOperations>;
type AdaptiveHistory = ReturnType<typeof createAdaptiveHistoryService>;
type AdaptiveForecast = ReturnType<typeof createAdaptiveForecastService>;

export interface AdaptiveChargingEvaluatorDependencies {
  readState(): Promise<AdaptiveChargingState>;
  writeState(state: AdaptiveChargingState): Promise<AdaptiveChargingState>;
  history: {
    awayPeriods(options: { includeCompleted: boolean; nowMs: number }): AwayPeriod[];
    historicalWeather(): SolarForecastHour[];
  };
  readOperationalOverrides(): Promise<OperationalOverridesState>;
  executeAction(action: string, payload: Record<string, unknown>): Promise<unknown>;
  releaseCharge: AdaptiveOperations["release"];
  suspendInStandby: AdaptiveOperations["suspendInStandby"];
  startCharge: AdaptiveOperations["start"];
  recoverIdle: AdaptiveOperations["recoverIdle"];
  readHistory: AdaptiveHistory["readHistory"];
  refreshBatteryLearning: AdaptiveHistory["refreshBatteryLearning"];
  readDemandProfileDays: AdaptiveHistory["readDemandProfileDays"];
  solarForecastAccuracy: AdaptiveForecast["accuracy"];
  recordFuelCellPlanForecast(plan: AdaptivePlan | null, now?: Date): number;
  recordPlanSnapshot?(input: PlanSnapshotRecorderInput): number;
  breakerWaitLogMs: number;
}

export function createAdaptiveChargingEvaluator(dependencies: AdaptiveChargingEvaluatorDependencies) {
  const readAdaptiveChargingState = dependencies.readState;
  const writeAdaptiveChargingState = dependencies.writeState;
  const historyStore = dependencies.history;
  const releaseAdaptiveCharge = dependencies.releaseCharge;
  const suspendAdaptiveChargeInStandby = dependencies.suspendInStandby;
  const executeAdaptiveChargeStart = dependencies.startCharge;
  const recoverIdleAdaptiveCharge = dependencies.recoverIdle;
  const ADAPTIVE_CHARGING_BREAKER_WAIT_LOG_MS = dependencies.breakerWaitLogMs;
  const executeAdaptiveChargingAction = (action: string, payload: Record<string, unknown> = {}) =>
    dependencies.executeAction(action, payload);

  async function ensureDiscountedWindowStandby(
    state: AdaptiveChargingState,
    status: AdaptiveEvaluationStatus,
    windowEnd: string,
    reason: string,
    now: Date,
  ): Promise<void> {
    const holdUntilMs = new Date(state.standbyHoldUntil ?? "").getTime();
    const windowEndMs = new Date(windowEnd).getTime();
    const holdActive = Number.isFinite(holdUntilMs) && holdUntilMs >= windowEndMs && holdUntilMs > now.getTime();
    const batteryPowerW = numericMetric(status.energy?.battery?.instant_power);
    const operationMode = batteryOperationMode(status);
    const needsReassertion = operationMode !== "standby" || (batteryPowerW !== null && batteryPowerW < 0);
    if (!holdActive || needsReassertion) {
      try {
        await executeAdaptiveChargingAction("set-mode", { mode: "standby" });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        appendAdaptiveChargingLog(
          state,
          `Failed to prevent battery discharge during the discounted window: ${message}; will retry on the next check`,
          "error",
          now,
        );
        state.lastResult = {
          ok: false,
          at: now.toISOString(),
          error: message,
          kind: "discounted-window-standby-retry",
        };
        await writeAdaptiveChargingState(state);
        throw error;
      }
      state.standbyHoldUntil = new Date(windowEndMs).toISOString();
      if (!holdActive) queueAdaptiveChargingPlanRefresh(state, "discounted window Standby established", now);
      appendAdaptiveChargingLog(
        state,
        `${reason}; holding Standby operation mode until ${state.standbyHoldUntil} to prevent battery discharge during the discounted window`,
        holdActive ? "maintain" : "guard",
        now,
      );
    }
  }

  async function ensureSolarWindowAuto(
    state: AdaptiveChargingState,
    status: AdaptiveEvaluationStatus,
    now: Date,
  ): Promise<void> {
    const operationMode = batteryOperationMode(status);
    const releasingHold = Boolean(state.standbyHoldUntil);
    if (operationMode === "standby" || releasingHold) {
      await executeAdaptiveChargingAction("set-mode", { mode: "auto" });
      state.standbyHoldUntil = null;
      queueAdaptiveChargingPlanRefresh(state, "solar-capable window entered Auto", now);
      appendAdaptiveChargingLog(
        state,
        "Usable solar is predicted during this discounted window; using Auto before the planned charge and recalculating every five minutes",
        "solar",
        now,
      );
    }
  }

  return async function evaluateAdaptiveCharging(
    config: ApplicationConfig,
    status: AdaptiveEvaluationStatus,
    rules: AutomationRule[],
    now: Date = new Date(),
  ): Promise<AdaptiveChargingState> {
    let state = await readAdaptiveChargingState();
    if (consumeBatteryLearningModelSwitch(state, now)) {
      // Persist the one-shot transition before history/model work so a failed or
      // overlapping evaluation can retry the queued plan without re-arming it.
      state = await writeAdaptiveChargingState(state);
    }
    settleInitialGuardWait(state, now);
    const lifecycle = await prepareAdaptiveEvaluation(state, status, now, {
      history: historyStore,
      readOperationalOverrides: dependencies.readOperationalOverrides,
      writeState: writeAdaptiveChargingState,
      observeAwayFuelCell: (current, periods) => observeAwayFuelCell(current, config, status, periods, now, dependencies.readHistory),
    });
    state = lifecycle.state;
    const awayPeriods = lifecycle.awayPeriods;
    if (lifecycle.stopped) return state;
    if (state.interruptedCharge
      && new Date(state.interruptedCharge.slotEnd ?? "").getTime() <= now.getTime()) {
      state.interruptedCharge = null;
      if (state.breakerRecovery?.demandStableSince === undefined) state.breakerRecovery = null;
    }
    const paused = state.pausedUntil && new Date(state.pausedUntil).getTime() > now.getTime();
    const activeGuards = rules.filter((rule) => rule.enabled && rule.type === "backup-demand-guard" && rule.state?.awaitingRestore);
    const guardActive = activeGuards.length > 0;
    const guardStandbyConfirmed = activeGuards.some((rule) => rule.state.standbyUnconfirmed !== true);
    const telemetryGuardHolding = activeGuards.some((rule) => rule.state.trigger === "demand-unavailable" && rule.state.standbyUnconfirmed !== true);
    const unavailableEquipment = status.unavailableEquipment ?? [];
    const liveBranchDemandW = numericMetric(status.meter?.branch_demand_power);
    const liveGridImportW = numericMetric(status.meter?.grid_import_power);
    const liveSoc = numericMetric(status.energy?.battery?.remaining_percent);
    const demandUnavailable = liveBranchDemandW === null || liveGridImportW === null;
    const telemetryReady = !demandUnavailable && liveSoc !== null && !unavailableEquipment.length;
    if (state.breakerRecovery && (demandUnavailable || (state.breakerRecovery.demandStableSince !== undefined && !telemetryReady))) {
      state.breakerRecovery.consecutiveSafeChecks = 0;
      if (state.breakerRecovery.demandStableSince !== undefined) state.breakerRecovery.demandStableSince = null;
    }
    const demandPausePending = state.lastResult?.kind === "demand-standby-retry";
    if (!guardActive && state.owner === "adaptiveCharging" && (demandUnavailable || demandPausePending)) {
      const reason = "Demand unavailable";
      const interruption = preserveInterruptedAdaptiveCharge(state, now);
      try {
        await suspendAdaptiveChargeInStandby(state, reason, now, null, undefined, state.activeSlot?.windowEnd);
      } catch (failure: unknown) {
        const error = failure instanceof Error ? failure.message : String(failure);
        appendAdaptiveChargingLog(state, `${reason}; could not confirm Standby: ${error}`, "error", now);
        state.lastResult = { ok: false, at: now.toISOString(), kind: "demand-standby-retry", skipped: reason, error };
        return writeAdaptiveChargingState(state);
      }
      if (interruption) recordAdaptiveChargingWindowInterruption(state, now);
      beginAdaptiveChargingBreakerRecovery(state, adaptiveChargingLiveChargeHeadroom(status, config, state, rules), now, { demandUnavailable: true });
      state.lastResult = { ok: true, at: now.toISOString(), kind: "demand-unavailable", skipped: reason };
      return writeAdaptiveChargingState(state);
    }
    if (!guardActive && state.breakerRecovery?.demandStableSince !== undefined) {
      const headroom = adaptiveChargingLiveChargeHeadroom(status, config, state, rules);
      const recovery = advanceAdaptiveChargingBreakerRecovery(state, { ...headroom, available: headroom.available && telemetryReady }, now);
      if (!recovery.ready) {
        logAdaptiveChargingBreakerWait(state, headroom, recovery, now);
        state.lastResult = { ok: true, at: now.toISOString(), kind: "demand-recovery", skipped: "waiting for stable demand and charging headroom" };
        return writeAdaptiveChargingState(state);
      }
      if (!discountedBandOccurrence(config, now)) {
        await executeAdaptiveChargingAction("set-mode", { mode: "auto" });
        state.standbyHoldUntil = null;
        state.breakerRecovery = null;
      }
    }
    if (unavailableEquipment.length && !telemetryGuardHolding
      && (adaptiveChargingConfiguredActive(config) || state.owner === "adaptiveCharging" || state.standbyHoldUntil)) {
      const reason = `Equipment unavailable: ${unavailableEquipment.join(", ")}`;
      let error: string | undefined;
      if (!guardActive && !unavailableEquipment.includes("Battery")) {
        try {
          if (state.owner === "adaptiveCharging") {
            preserveInterruptedAdaptiveCharge(state, now);
            await releaseAdaptiveCharge(state, reason, now);
          } else if (state.standbyHoldUntil) {
            await executeAdaptiveChargingAction("set-mode", { mode: "auto" });
            state.standbyHoldUntil = null;
          }
        } catch (failure) {
          error = failure instanceof Error ? failure.message : String(failure);
        }
      }
      if (state.lastResult?.skipped !== reason) appendAdaptiveChargingLog(state, reason, "pause", now);
      finalizeExpiredAdaptiveChargingWindow(state, numericMetric(status.energy?.battery?.remaining_percent), now);
      state.lastResult = { ok: !error, at: now.toISOString(), kind: "equipment-unavailable", skipped: reason, ...(error ? { error } : {}) };
      return writeAdaptiveChargingState(state);
    }
    if (!unavailableEquipment.length && state.lastResult?.kind === "equipment-unavailable") {
      if (!guardActive && state.owner === "adaptiveCharging") {
        preserveInterruptedAdaptiveCharge(state, now);
        await releaseAdaptiveCharge(state, "Equipment availability restored", now);
      } else if (!guardActive && state.standbyHoldUntil) {
        await executeAdaptiveChargingAction("set-mode", { mode: "auto" });
        state.standbyHoldUntil = null;
      }
      queueAdaptiveChargingPlanRefresh(state, "Equipment availability restored", now);
      state.lastResult = { ok: true, at: now.toISOString(), kind: "equipment-restored" };
      state = await writeAdaptiveChargingState(state);
    }
    const activeDiscountedWindow = discountedBandOccurrence(config, now);
    const standbyHoldUntilMs = new Date(state.standbyHoldUntil ?? "").getTime();
    if (state.standbyHoldUntil
      && (!Number.isFinite(standbyHoldUntilMs) || standbyHoldUntilMs <= now.getTime())
      && !guardActive) {
      await executeAdaptiveChargingAction("set-mode", { mode: "auto" });
      appendAdaptiveChargingLog(
        state,
        "Discounted charging hold ended; restoring operation mode to Auto",
        "stop",
        now,
      );
      state.standbyHoldUntil = null;
    }
    const guardSettings = adaptiveChargingBreakerSettings(rules);
    const base = adaptiveChargingBaseAvailability(config);
    const shouldProtectDiscountedWindow = Boolean(
      base.available
      && adaptiveChargingConfiguredActive(config)
      && activeDiscountedWindow
      && !paused
      && !guardActive,
    );
    const refreshError = state.lastForecastError?.error ? String(state.lastForecastError.error) : null;
    // A transient provider failure does not invalidate a still-fresh cached
    // forecast. Timezone/configuration incompatibility remains a hard stop.
    const forecastError = refreshError && !cachedForecastIsUsable(state, now, config)
      ? refreshError
      : null;
    const coverageError = adaptiveForecastCoverage(config, state.forecast, now).reason;
    if (!base.available || !guardSettings.valid || paused || !forecastIsFresh(state.forecast, now) || forecastError || coverageError) {
      const unavailableReason = paused
        ? "Adaptive Charging is paused"
        : base.reason
          || (!guardSettings.valid ? "Charging Demand Guard settings are unavailable" : null)
          || forecastError
          || coverageError
          || "Forecast is unavailable";
      if (!guardActive && state.owner === "adaptiveCharging") await releaseAdaptiveCharge(state, unavailableReason, now);
      if (shouldProtectDiscountedWindow && activeDiscountedWindow) {
        await ensureDiscountedWindowStandby(
          state,
          status,
          activeDiscountedWindow.end,
          `Adaptive Charging is temporarily unavailable (${unavailableReason})`,
          now,
        );
      }
      finalizeExpiredAdaptiveChargingWindow(state, numericMetric(status.energy?.battery?.remaining_percent), now);
      state.lastResult = { ok: true, at: now.toISOString(), skipped: paused ? "paused after manual action" : unavailableReason };
      return writeAdaptiveChargingState(state);
    }
    if (guardActive) {
      if (!guardStandbyConfirmed) {
        state.lastResult = { ok: false, at: now.toISOString(), skipped: "Charging Demand Guard could not confirm Standby" };
        return writeAdaptiveChargingState(state);
      }
      if (activeDiscountedWindow && state.plan?.available) {
        syncAdaptiveChargingWindowExecution(
          state,
          activeDiscountedWindow,
          state.plan,
          numericMetric(status.energy?.battery?.remaining_percent),
          now,
        );
        const dueSlot = adaptiveChargingSlotAt(state.plan, now);
        if (dueSlot) {
          if (liveSoc !== null && liveSoc < Number(dueSlot.targetSocPercent ?? config.adaptiveCharging.targetSocPercent)
            && !(Date.parse(state.solarHeadroomHoldUntil ?? "") > now.getTime())
            && capAdaptiveChargingSlotToRemainingTime(dueSlot, config.batteryCapabilities.maximumChargeWatts, now)) {
            recordInitialGuardWait(state, now, dueSlot.end);
          }
          recordAdaptiveChargingWindowInterruption(state, now);
        }
      }
      if (state.owner === "adaptiveCharging") {
        const interruption = preserveInterruptedAdaptiveCharge(state, now);
        finalizeAdaptiveChargeSession(state, "Charging Demand Guard interrupted Adaptive Charging", now);
        state.owner = null;
        state.activeSlot = null;
        state.activePlanCreatedAt = null;
        state.activeChargedKwh = 0;
        state.activeLastCheckedAt = null;
        if (!interruption) state.plan = null;
        if (interruption) {
          recordAdaptiveChargingWindowInterruption(state, now);
          beginAdaptiveChargingBreakerRecovery(state, adaptiveChargingLiveChargeHeadroom(status, config, state, rules), now, { demandUnavailable: telemetryGuardHolding });
        }
        appendAdaptiveChargingLog(
          state,
          interruption
            ? `Charging Demand Guard interrupted Adaptive Charging after ${interruption.deliveredWh} Wh; ${interruption.remainingWh} Wh remains`
            : "Charging Demand Guard owns battery control; adaptiveCharging is waiting",
          "guard",
          now,
        );
      }
      if (state.breakerRecovery && !demandUnavailable && (state.breakerRecovery.demandStableSince === undefined || telemetryReady)) {
        const headroom = adaptiveChargingLiveChargeHeadroom(status, config, state, rules);
        const recoveryStatus = advanceAdaptiveChargingBreakerRecovery(state, headroom, now);
        logAdaptiveChargingBreakerWait(state, headroom, recoveryStatus, now);
      }
      finalizeExpiredAdaptiveChargingWindow(state, numericMetric(status.energy?.battery?.remaining_percent), now);
      state.lastResult = { ok: true, at: now.toISOString(), skipped: "Charging Demand Guard active" };
      return writeAdaptiveChargingState(state);
    }

    if (state.activeWindowExecution?.guardInterruptionStartedAt && !state.breakerRecovery) {
      completeAdaptiveChargingWindowInterruption(state, now);
    }

    const telemetryChecks: Array<[number | null, string]> = [
      [liveSoc, "battery state of charge"],
      [liveBranchDemandW, "total circuit load"],
      [liveGridImportW, "grid import"],
    ];
    const missingTelemetry = telemetryChecks.filter(([value]) => !Number.isFinite(value)).map(([, label]) => label);
    if (missingTelemetry.length) {
      const reason = `${missingTelemetry.join(", ")} unavailable`;
      if (state.owner === "adaptiveCharging") {
        const interruption = preserveInterruptedAdaptiveCharge(state, now);
        await releaseAdaptiveCharge(
          state,
          interruption
            ? `${reason} after ${interruption.deliveredWh} Wh; ${interruption.remainingWh} Wh remains in this charge`
            : reason,
          now,
        );
      }
      if (shouldProtectDiscountedWindow && activeDiscountedWindow) {
        await ensureDiscountedWindowStandby(
          state,
          status,
          activeDiscountedWindow.end,
          `Waiting for ${missingTelemetry.join(", ")} before planned charging`,
          now,
        );
      }
      finalizeExpiredAdaptiveChargingWindow(state, liveSoc, now);
      state.lastResult = { ok: true, at: now.toISOString(), skipped: reason };
      return writeAdaptiveChargingState(state);
    }

    const refreshDecision = adaptiveChargingPlanRefreshDecision(state, config, now);
    if (refreshDecision.refresh) {
      state = await refreshAdaptivePlan(state, config, status, awayPeriods, refreshDecision, now, {
        readHistory: dependencies.readHistory,
        historicalWeather: historyStore.historicalWeather,
        solarForecastAccuracy: dependencies.solarForecastAccuracy,
        refreshBatteryLearning: dependencies.refreshBatteryLearning,
        readDemandProfileDays: dependencies.readDemandProfileDays,
        recordFuelCellPlanForecast: dependencies.recordFuelCellPlanForecast,
        recordPlanSnapshot: dependencies.recordPlanSnapshot,
        appendLog: appendAdaptiveChargingLog,
      });
    }
    if (!state.plan?.available) {
      if (state.owner === "adaptiveCharging") await releaseAdaptiveCharge(state, state.plan?.reason || "Plan is unavailable", now);
      if (shouldProtectDiscountedWindow && activeDiscountedWindow) {
        await ensureDiscountedWindowStandby(
          state,
          status,
          activeDiscountedWindow.end,
          state.plan?.reason || "The charging plan is temporarily unavailable",
          now,
        );
      }
      finalizeExpiredAdaptiveChargingWindow(state, liveSoc, now);
      state.lastResult = { ok: true, at: now.toISOString(), skipped: state.plan?.reason || "plan unavailable" };
      return writeAdaptiveChargingState(state);
    }

    const soc = liveSoc;
    if (activeDiscountedWindow) {
      syncAdaptiveChargingWindowExecution(state, activeDiscountedWindow, state.plan, soc, now, refreshDecision.refresh);
    }
    else finalizeExpiredAdaptiveChargingWindow(state, soc, now);
    const solarHeadroom = await evaluateAdaptiveSolarHeadroom(
      state,
      status,
      activeDiscountedWindow,
      soc,
      now,
      ADAPTIVE_CHARGING_BREAKER_WAIT_LOG_MS,
      executeAdaptiveChargingAction,
    );
    const {
      solarOpportunity,
      solarWindowSocDrop,
      solarWindowDischargeBudgetExceeded,
      solarResponsiveWindow,
      activeWindowTargetReached,
      liveExportNeedsHeadroom,
      solarHeadroomHold,
    } = solarHeadroom;
    const liveImportSafety = adaptiveChargingLiveImportSafety(status, rules);
    if (state.breakerRecovery && state.owner !== "adaptiveCharging" && !guardActive) {
      const recoveryHeadroom = adaptiveChargingLiveChargeHeadroom(status, config, state, rules);
      const recoveryStatus = advanceAdaptiveChargingBreakerRecovery(state, recoveryHeadroom, now);
      if (recoveryStatus.ready) {
        const recoveredAfterMs = completeAdaptiveChargingWindowInterruption(state, now);
        state.breakerRecovery = null;
        appendAdaptiveChargingLog(
          state,
          `Charging Demand Guard headroom recovered after ${Math.round(recoveredAfterMs / 1000)} seconds; the remaining charge can be replanned`,
          "resume",
          now,
        );
      }
    }
    if (explicitDiscountedBand(config, now) && liveImportSafety.available && !liveExportNeedsHeadroom) {
      await updateActiveAdaptiveChargingObjective(state, state.plan, now, executeAdaptiveChargingAction, soc);
    }
    const activeCharge = await stopOrRefreshActiveCharge(
      state,
      config,
      status,
      now,
      soc,
      activeDiscountedWindow,
      liveImportSafety,
      liveExportNeedsHeadroom,
      rules,
      {
        releaseCharge: releaseAdaptiveCharge,
        suspendInStandby: suspendAdaptiveChargeInStandby,
        executeAction: executeAdaptiveChargingAction,
        writeState: writeAdaptiveChargingState,
      },
    );
    state = activeCharge.state;
    if (activeCharge.stopped) return state;

    // All override, telemetry, SOC, tariff, and live safety stop checks above
    // must run before idle recovery can release or restart device control.
    if (liveImportSafety.available && !liveExportNeedsHeadroom) {
      await recoverIdleAdaptiveCharge(state, status, now);
    }
    const plannedSlot = explicitDiscountedBand(config, now) ? adaptiveChargingSlotAt(state.plan, now) : null;
    const slot = plannedSlot ? capAdaptiveChargingSlotToRemainingTime(
      plannedSlot,
      state.plan?.chargePerformance?.effectiveWatts ?? config.batteryCapabilities.maximumChargeWatts,
      now,
    ) : null;
    if (liveExportNeedsHeadroom && slot?.windowEnd) {
      state.solarHeadroomHoldUntil = slot.windowEnd;
      state.solarHeadroomClearChecks = 0;
    }
    const solarHeadroomHoldActive = Boolean(
      solarHeadroomHold.active
      || (state.solarHeadroomHoldUntil && new Date(state.solarHeadroomHoldUntil).getTime() > now.getTime()),
    );
    const standbyHoldActive = Boolean(
      state.standbyHoldUntil && new Date(state.standbyHoldUntil).getTime() > now.getTime(),
    );
    const slotTargetReached = slot
      && soc !== null && Number.isFinite(soc)
      && soc >= Number(slot.targetSocPercent ?? config.adaptiveCharging.targetSocPercent);
    if (slot && state.owner !== "adaptiveCharging" && !solarHeadroomHoldActive && !slotTargetReached) {
      const startingNewCharge = !state.interruptedCharge && !state.breakerRecovery;
      const startDecision = chargingStartGuard(
        status,
        config.batteryCapabilities.maximumChargeWatts,
        rules,
      );
      if (!startDecision.allowed) {
        recordInitialGuardWait(state, now, slot.end);
        await ensureDiscountedWindowStandby(
          state,
          status,
          activeDiscountedWindow?.end ?? slot.windowEnd ?? slot.end,
          startDecision.reason ?? "Charging Demand Guard blocked planned charging",
          now,
        );
        state.lastResult = {
          ok: true,
          at: now.toISOString(),
          ...(startingNewCharge && startDecision.projectedDemandW !== null ? { kind: "charging-start-demand-blocked" } : {}),
          skipped: startDecision.reason,
          ...startDecision,
        };
        return writeAdaptiveChargingState(state);
      }
      const resumeFromStandby = Boolean(state.breakerRecovery || state.interruptedCharge || standbyHoldActive);
      const headroom = adaptiveChargingLiveChargeHeadroom(status, config, state, rules);
      if (!headroom.available) {
        recordInitialGuardWait(state, now, slot.end);
        if (!state.breakerRecovery) logAdaptiveChargingInitialHeadroomWait(state, headroom, now);
        if (state.breakerRecovery) {
          const recoveryStatus = advanceAdaptiveChargingBreakerRecovery(state, headroom, now);
          logAdaptiveChargingBreakerWait(state, headroom, recoveryStatus, now);
        }
        if (activeDiscountedWindow) {
          await ensureDiscountedWindowStandby(
            state,
            status,
            activeDiscountedWindow.end,
            "Waiting for safe breaker headroom before planned charging",
            now,
          );
        }
        state.lastResult = {
          ok: true,
          at: now.toISOString(),
          ...(startingNewCharge && headroom.gridImportW > headroom.thresholdW ? { kind: "charging-start-demand-blocked" } : {}),
          skipped: "live grid import leaves insufficient breaker headroom",
          ...headroom,
        };
        return writeAdaptiveChargingState(state);
      }
      if (state.breakerRecovery) {
        const recoveryStatus = advanceAdaptiveChargingBreakerRecovery(state, headroom, now);
        if (!recoveryStatus.ready) {
          recordInitialGuardWait(state, now, slot.end);
          logAdaptiveChargingBreakerWait(state, headroom, recoveryStatus, now);
          if (activeDiscountedWindow) {
            await ensureDiscountedWindowStandby(
              state,
              status,
              activeDiscountedWindow.end,
              "Waiting for stable breaker headroom before resuming planned charging",
              now,
            );
          }
          state.lastResult = {
            ok: true,
            at: now.toISOString(),
            skipped: "waiting for stable breaker headroom",
            ...headroom,
            ...recoveryStatus,
          };
          return writeAdaptiveChargingState(state);
        }
      }
      let result;
      try {
        result = await executeAdaptiveChargeStart(slot, { resumeFromStandby });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (activeDiscountedWindow && !resumeFromStandby) {
          try {
            await ensureDiscountedWindowStandby(
              state,
              status,
              activeDiscountedWindow.end,
              "Planned charging could not start",
              now,
            );
          } catch (standbyError: unknown) {
            throw new AggregateError(
              [error, standbyError],
              `${message}; failed to prevent discounted-window discharge after the charge start failed`,
              { cause: standbyError },
            );
          }
        }
        appendAdaptiveChargingLog(
          state,
          resumeFromStandby
            ? `Failed to resume charging: ${message}; maintaining Standby operation mode`
            : `Failed to start charging: ${message}`,
          "error",
          now,
        );
        state.lastResult = { ok: false, at: now.toISOString(), error: message };
        await writeAdaptiveChargingState(state);
        throw error;
      }
      state.owner = "adaptiveCharging";
      state.activeSlot = { ...slot, deviceTargetWh: slot.targetWh } as typeof state.activeSlot;
      state.activePlanCreatedAt = state.plan?.createdAt ?? null;
      state.activeChargedKwh = 0;
      state.activeLastCheckedAt = now.toISOString();
      startAdaptiveChargeSession(state, slot as Parameters<typeof startAdaptiveChargeSession>[1], soc, now);
      state.interruptedCharge = null;
      completeAdaptiveChargingWindowInterruption(state, now);
      state.breakerRecovery = null;
      state.standbyHoldUntil = null;
      state.lastHeadroomWaitLogAt = null;
      state.lastResult = { ok: true, at: now.toISOString(), kind: "charge", slot, result };
      const startImportText = Number.isFinite(headroom.gridImportW) ? `${Math.round(headroom.gridImportW)} W` : "unavailable";
      const startThresholdText = Number.isFinite(headroom.thresholdW) ? `${Math.round(headroom.thresholdW)} W` : "unrestricted";
      const startLimitText = Number.isFinite(headroom.breakerLimitW) ? `${Math.round(headroom.breakerLimitW)} W` : "unavailable";
      appendAdaptiveChargingLog(
        state,
        `${resumeFromStandby ? "Resuming directly from Standby with" : "Starting"} ${slot.targetWh} Wh charge in ${slot.label} band at ${slot.yenPerKwh} yen/kWh; Grid Import (${startImportText}) is at or below start threshold (${startThresholdText}) from Charging Demand Guard limit (${startLimitText})`,
        "charge",
        now,
      );
    } else if (activeDiscountedWindow
      && state.owner !== "adaptiveCharging"
      && solarResponsiveWindow
      && !slotTargetReached
      && !activeWindowTargetReached) {
      await ensureSolarWindowAuto(state, status, now);
      state.lastResult = {
        ok: true,
        at: now.toISOString(),
        skipped: "observing solar-capable window before planned charging",
        solarOpportunity,
        socDropSinceWindowStart: Math.max(0, solarWindowSocDrop),
      };
    } else if (activeDiscountedWindow && state.owner !== "adaptiveCharging") {
      const reason = slot && solarHeadroomHoldActive
        ? "Planned charging is paused while solar export preserves battery headroom"
        : (slot && slotTargetReached) || activeWindowTargetReached
          ? "The discounted-window SOC target is already reached"
          : solarWindowDischargeBudgetExceeded
            ? `The solar-window discharge budget of ${ADAPTIVE_CHARGING_SOLAR_WINDOW_DISCHARGE_BUDGET_PERCENT}% SOC was reached`
            : "Waiting for the next planned charge in the discounted window";
      await ensureDiscountedWindowStandby(state, status, activeDiscountedWindow.end, reason, now);
      state.lastResult = {
        ok: true,
        at: now.toISOString(),
        skipped: slot && solarHeadroomHoldActive
          ? "solar export requires battery headroom for the rest of this window"
          : (slot && slotTargetReached) || activeWindowTargetReached
            ? "window SOC target already reached"
            : solarWindowDischargeBudgetExceeded
              ? "solar-window discharge budget reached; holding standby until planned charging is due"
              : "holding standby until planned discounted charging is due",
        ...(solarWindowDischargeBudgetExceeded ? {
          solarOpportunity,
          socDropSinceWindowStart: Math.max(0, solarWindowSocDrop),
        } : {}),
      };
    } else if (!slot && state.owner !== "adaptiveCharging") {
      state.lastResult = { ok: true, at: now.toISOString(), skipped: "no planned charge is due" };
    }
    finalizeExpiredAdaptiveChargingWindow(state, soc, now);
    return writeAdaptiveChargingState(state);
  }
}
