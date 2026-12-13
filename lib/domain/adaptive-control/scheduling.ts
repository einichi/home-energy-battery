import { ADAPTIVE_CHARGING_MIN_EXECUTABLE_CHARGE_WH, ControlConfig, SlotLike, PlanLike, StateLike } from "./shared.js";
import type { AdaptiveChargeSlot } from "../adaptive-planning.js";
import type { AdaptivePlan, AdaptivePlanWindow, InterruptedCharge } from "../adaptive-state.js";
import { discountedPlanStatus } from "../chronological-charging.js";
import { reprojectAdaptiveChargingTimeline } from "../adaptive-timeline.js";
import { finiteNumberOrNull } from "../numbers.js";

export function adaptiveChargingConfiguredActive(config: ControlConfig): boolean {
  return config.adaptiveCharging?.enabled === true && config.solarEnabled !== false && config.rateMode !== "simple";
}

export function nextLocalMidnight(now: Date = new Date()): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
}

export function adaptiveChargingSlotAt(plan: AdaptivePlan | null | undefined, now?: Date): AdaptiveChargeSlot | null;

export function adaptiveChargingSlotAt(plan: PlanLike | null | undefined, now?: Date): SlotLike | null;

export function adaptiveChargingSlotAt(plan: PlanLike | null | undefined, now: Date = new Date()): SlotLike | null {
  const time = now.getTime();
  return (plan?.slots ?? []).find((slot) => new Date(String(slot.start ?? "")).getTime() <= time && time < new Date(String(slot.end ?? "")).getTime()) ?? null;
}

export function capAdaptiveChargingSlotToRemainingTime<S extends SlotLike>(slot: S, maximumChargeWatts: unknown, now?: Date): (S & { start: string; targetWh: number }) | null;

export function capAdaptiveChargingSlotToRemainingTime(slot: SlotLike | null | undefined, maximumChargeWatts: unknown, now?: Date): SlotLike | null;

export function capAdaptiveChargingSlotToRemainingTime(slot: SlotLike | null | undefined, maximumChargeWatts: unknown, now: Date = new Date()): SlotLike | null {
  const endMs = new Date(String(slot?.end ?? "")).getTime();
  const nowMs = now.getTime();
  const maximumWatts = Number(slot?.schedulingWatts ?? maximumChargeWatts);
  if (!Number.isFinite(endMs) || endMs <= nowMs || !Number.isFinite(maximumWatts) || maximumWatts <= 0) {
    return null;
  }
  const maximumRemainingWh = Math.floor(maximumWatts * (endMs - nowMs) / 3_600_000);
  const targetWh = Math.min(
    Math.max(0, Math.round(Number(slot?.targetWh) || 0)),
    Math.max(0, maximumRemainingWh),
  );
  if (targetWh < ADAPTIVE_CHARGING_MIN_EXECUTABLE_CHARGE_WH) return null;
  const durationMs = targetWh / maximumWatts * 3_600_000;
  return {
    ...slot,
    start: new Date(Math.max(nowMs, endMs - durationMs)).toISOString(),
    targetWh,
  };
}

export function adaptiveChargingSlotIdentity(slot: SlotLike | null | undefined): string | null {
  if (!slot) return null;
  const endMs = new Date(String(slot.end ?? "")).getTime();
  const windowEndMs = new Date(String(slot.windowEnd ?? slot.end ?? "")).getTime();
  if (!Number.isFinite(endMs) || !Number.isFinite(windowEndMs)) return null;
  return JSON.stringify([
    Number.isFinite(new Date(String(slot.windowStart ?? "")).getTime()) ? new Date(String(slot.windowStart)).getTime() : null,
    windowEndMs,
    endMs,
    Number(slot.yenPerKwh),
    slot.label ?? null,
  ]);
}

export function adaptiveChargingSlotsMatch(left: SlotLike | null | undefined, right: SlotLike | null | undefined): boolean {
  if (left?.slotId && right?.slotId) return left.slotId === right.slotId;
  const leftIdentity = adaptiveChargingSlotIdentity(left);
  const rightIdentity = adaptiveChargingSlotIdentity(right);
  return leftIdentity !== null && leftIdentity === rightIdentity;
}

function slotTargetWh(slot: SlotLike): number {
  return Math.max(0, Math.round(Number(slot.targetWh) || 0));
}

function plannedWindowWh(slots: SlotLike[], window: Partial<AdaptivePlanWindow>): number {
  return slots.filter((slot) => Date.parse(slot.windowEnd ?? slot.end ?? "") === Date.parse(window.end ?? "")
    && (!slot.windowStart || !window.start || Date.parse(slot.windowStart) === Date.parse(window.start)))
    .reduce((sum, slot) => sum + slotTargetWh(slot), 0);
}

function existingUnmetKwh(unmet?: number, requested?: number, planned?: number): number {
  return Math.max(0, finiteNumberOrNull(unmet) ?? ((requested ?? 0) - (planned ?? 0)));
}

function updatePlanSlots(
  plan: PlanLike,
  slots: SlotLike[],
  reductionIsUnmet: boolean,
  observedSoc?: { atMs: number; percent: number },
): PlanLike {
  const previousSlots = plan.slots ?? [];
  const previousChargeWh = previousSlots.reduce((sum, slot) => sum + slotTargetWh(slot), 0);
  const plannedChargeWh = slots.reduce((sum, slot) => sum + slotTargetWh(slot), 0);
  const plannedChargeKwh = plannedChargeWh / 1000;
  const chargeToStoredRatio = Math.min(1.5, Math.max(0.5, Number(plan.batteryModel?.chargeToStoredRatio) || 1));
  const unmetChargeKwh = existingUnmetKwh(plan.unmetChargeKwh, plan.requiredGridChargeKwh, plan.plannedChargeKwh)
    + (reductionIsUnmet ? Math.max(0, previousChargeWh - plannedChargeWh) / 1000 : 0);
  const requiredGridChargeKwh = plannedChargeKwh + unmetChargeKwh;
  const timeline = plan.timeline?.length ? reprojectAdaptiveChargingTimeline(plan, slots, observedSoc) : plan.timeline;
  const endingSoc = timeline?.at(-1)?.predictedEndSocPercent;
  const sunsetMs = Date.parse(plan.targetSunset ?? "");
  const sunsetSoc = timeline?.find((entry) => Date.parse(entry.start) <= sunsetMs
    && sunsetMs < Date.parse(entry.end))?.predictedEndSocPercent;
  const toStoredKwh = (soc: number) => soc / 100 * (plan.batteryModel?.capacityKwh ?? 0);
  return {
    ...plan,
    ...(plan.available !== undefined ? discountedPlanStatus({ plannedChargeKwh, requiredGridChargeKwh, unmetChargeKwh }) : {}),
    slots,
    timeline,
    plannedChargeKwh,
    plannedStoredChargeKwh: plannedChargeKwh * chargeToStoredRatio,
    requiredGridChargeKwh,
    unmetChargeKwh,
    unmetStoredChargeKwh: unmetChargeKwh * chargeToStoredRatio,
    ...(endingSoc == null ? {} : { expectedEndStoredKwh: toStoredKwh(endingSoc) }),
    ...(sunsetSoc == null ? {} : { expectedSunsetSocPercent: sunsetSoc }),
    windows: plan.windows?.map((window) => {
      const chargeWh = plannedWindowWh(slots, window);
      const chargeKwh = chargeWh / 1000;
      const unmetKwh = existingUnmetKwh(window.unmetChargeKwh, window.requestedChargeKwh, window.plannedChargeKwh)
        + (reductionIsUnmet ? Math.max(0, plannedWindowWh(previousSlots, window) - chargeWh) / 1000 : 0);
      const windowStartMs = Date.parse(window.planningStart ?? window.start ?? "");
      const windowEndMs = Date.parse(window.planningEnd ?? window.end ?? "");
      const startSoc = timeline?.find((entry) => Date.parse(entry.start) <= windowStartMs
        && windowStartMs < Date.parse(entry.end))?.predictedStartSocPercent;
      const endSoc = timeline?.find((entry) => Date.parse(entry.start) < windowEndMs
        && windowEndMs <= Date.parse(entry.end))?.predictedEndSocPercent;
      return {
        ...window,
        plannedChargeKwh: chargeKwh,
        plannedStoredChargeKwh: chargeKwh * chargeToStoredRatio,
        requestedChargeKwh: chargeKwh + unmetKwh,
        unmetChargeKwh: unmetKwh,
        unmetStoredChargeKwh: unmetKwh * chargeToStoredRatio,
        ...(startSoc == null ? {} : { predictedStartSocPercent: startSoc, storedAtStartKwh: toStoredKwh(startSoc) }),
        ...(endSoc == null ? {} : { predictedEndSocPercent: endSoc, predictedEndStoredKwh: toStoredKwh(endSoc) }),
      };
    }),
  };
}

export function consumeCompletedAdaptiveChargingSlot<P extends PlanLike>(plan: P, completedSlot: SlotLike, now?: Date, observedSocPercent?: number | null): P;

export function consumeCompletedAdaptiveChargingSlot(plan: PlanLike | null, completedSlot: SlotLike | null, now?: Date, observedSocPercent?: number | null): PlanLike | null;

export function consumeCompletedAdaptiveChargingSlot(
  plan: PlanLike | null,
  completedSlot: SlotLike | null,
  now?: Date,
  observedSocPercent?: number | null,
): PlanLike | null {
  if (!plan?.slots || !completedSlot) return plan;
  const slots = plan.slots.filter((slot) => !adaptiveChargingSlotsMatch(slot, completedSlot));
  if (slots.length === plan.slots.length) return plan;
  const observedSoc = now && observedSocPercent != null ? { atMs: now.getTime(), percent: observedSocPercent } : undefined;
  return updatePlanSlots(plan, slots, false, observedSoc);
}

export function preserveInterruptedAdaptiveCharge(state: StateLike, now: Date = new Date()): InterruptedCharge | null {
  const activeSlot = state.activeSlot;
  const targetWh = Math.max(0, Math.round(Number(activeSlot?.targetWh) || 0));
  if (!activeSlot || !targetWh) return null;
  const deliveredWh = Math.max(
    0,
    Math.min(targetWh, Math.round(Number(state.activeChargedKwh || 0) * 1000)),
  );
  const remainingWh = Math.max(0, targetWh - deliveredWh);
  if (state.plan) {
    let changed = false;
    const slots = (state.plan.slots ?? []).flatMap((slot) => {
      if (!adaptiveChargingSlotsMatch(slot, activeSlot)) return [slot];
      const targetWh = Math.min(slotTargetWh(slot), remainingWh);
      if (targetWh === slotTargetWh(slot)) return [slot];
      changed = true;
      const startMs = Math.max(Date.parse(slot.start ?? ""), now.getTime());
      return targetWh > 0 && startMs < Date.parse(slot.end ?? "")
        ? [{ ...slot, start: new Date(startMs).toISOString(), targetWh }]
        : [];
    });
    if (changed) {
      const soc = finiteNumberOrNull(state.activeChargeSession?.latestSocPercent);
      const observedSoc = soc === null ? undefined : { atMs: now.getTime(), percent: soc };
      state.plan = updatePlanSlots(state.plan, slots, false, observedSoc);
    }
  }
  const interruption = remainingWh > 0 ? {
    slotId: activeSlot.slotId ?? null,
    slotStart: typeof activeSlot.start === "string" ? activeSlot.start : null,
    slotEnd: typeof activeSlot.end === "string" ? activeSlot.end : null,
    windowStart: typeof (activeSlot.windowStart ?? activeSlot.start) === "string" ? String(activeSlot.windowStart ?? activeSlot.start) : null,
    windowEnd: typeof (activeSlot.windowEnd ?? activeSlot.end) === "string" ? String(activeSlot.windowEnd ?? activeSlot.end) : null,
    remainingWh,
    deliveredWh,
    interruptedAt: now.toISOString(),
  } : null;
  state.interruptedCharge = interruption;
  return interruption;
}

export function applyInterruptedChargeCap<P extends PlanLike, I extends Partial<InterruptedCharge>>(plan: P, interruption: I, maximumChargeWatts: unknown, now?: Date): { plan: P; interruption: I | null };

export function applyInterruptedChargeCap(plan: PlanLike | null, interruption: Partial<InterruptedCharge> | null, maximumChargeWatts: unknown, now?: Date): { plan: PlanLike | null; interruption: Partial<InterruptedCharge> | null };

export function applyInterruptedChargeCap(plan: PlanLike | null, interruption: Partial<InterruptedCharge> | null, maximumChargeWatts: unknown, now: Date = new Date()): { plan: PlanLike | null; interruption: Partial<InterruptedCharge> | null } {
  if (!plan || !interruption) return { plan, interruption: null };
  const interruptedEnd = new Date(String(interruption.slotEnd ?? "")).getTime();
  if (!Number.isFinite(interruptedEnd) || interruptedEnd <= now.getTime()) {
    return { plan, interruption: null };
  }
  const remainingWh = Math.max(0, Math.round(Number(interruption.remainingWh) || 0));
  let matched = false;
  let changed = false;
  const slots = (plan.slots ?? []).map((slot) => {
    const sameSlot = interruption.slotId && slot.slotId
      ? interruption.slotId === slot.slotId
      : new Date(String(slot.end ?? "")).getTime() === interruptedEnd;
    if (!sameSlot) return slot;
    matched = true;
    const targetWh = Math.min(slotTargetWh(slot), remainingWh);
    if (!targetWh) {
      changed = true;
      return null;
    }
    const endMs = new Date(String(slot.end ?? "")).getTime();
    const maximumWatts = Number(slot.schedulingWatts ?? maximumChargeWatts);
    const durationMs = Number.isFinite(maximumWatts) && maximumWatts > 0
      ? targetWh / maximumWatts * 3_600_000
      : endMs - new Date(String(slot.start ?? "")).getTime();
    const start = new Date(Math.max(Date.parse(slot.start ?? ""), endMs - durationMs)).toISOString();
    if (targetWh === slotTargetWh(slot) && start === slot.start) return slot;
    changed = true;
    return {
      ...slot,
      start,
      targetWh,
    };
  }).filter((slot): slot is SlotLike => slot !== null);
  return {
    plan: changed ? updatePlanSlots(plan, slots, true) : plan,
    interruption: matched ? { ...interruption, remainingWh } : null,
  };
}

export function adaptiveChargingSlotEndKey(state: StateLike | null | undefined): string | null {
  if (state?.owner !== "adaptiveCharging" || !state.activeSlot) return null;
  const endMs = new Date(String(state.activeSlot.end ?? "")).getTime();
  if (!Number.isFinite(endMs)) return null;
  return JSON.stringify([
    state.activeSlot.start ?? null,
    state.activeSlot.end,
    state.activePlanCreatedAt ?? null,
  ]);
}

export function adaptiveChargingSlotEndDelayMs(state: StateLike, now: Date = new Date()): number | null {
  if (!adaptiveChargingSlotEndKey(state)) return null;
  return Math.max(0, new Date(String(state.activeSlot?.end ?? "")).getTime() - now.getTime());
}
