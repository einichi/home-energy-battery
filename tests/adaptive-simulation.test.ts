import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAdaptiveChargingTimelineView, planChronologicalDiscountedCharging } from "../lib/domain/adaptive-planning.js";
import { adaptiveChargingWindowSolarOpportunity } from "../lib/domain/adaptive-control.js";
import { solarWindowPolicy } from "../lib/domain/adaptive-window-policy.js";

const start = new Date(2026, 11, 1, 11).getTime();
const step = 1_800_000;
const band = { start: "11:00", end: "13:00", label: "Day", yenPerKwh: 12.6 };

function project(net: number[], initialWindowPeakSocPercent?: number, maximumTargetPercent = 80) {
  const timeline = net.map((netKwh, index) => ({
    startMs: start + index * step, endMs: start + (index + 1) * step,
    rateWindowStartMs: start, rateWindowEndMs: start + 4 * step, band,
    netKwh, solarKwh: Math.max(0, netKwh), demandW: Math.max(0, -netKwh * 2000),
    chargeCapacityKwh: 1,
  }));
  const options = { timeline, capacityKwh: 10, maximumChargeWatts: 2000, initialWindowPeakSocPercent };
  const plan = planChronologicalDiscountedCharging({
    ...options, currentStoredKwh: 5, dischargeFloorKwh: 1, maximumTargetPercent,
  });
  const view = buildAdaptiveChargingTimelineView({
    ...options, initialStoredKwh: 5, floorKwh: 1, slots: plan.slots, windows: plan.windows,
  });
  const window = plan.windows[0]!;
  assert.ok(Math.abs(view.at(-1)!.predictedEndSocPercent! - window.predictedEndSocPercent!) < 0.01);
  assert.equal(view.reduce((sum, item) => sum + item.plannedChargeWh, 0), Math.round(plan.plannedChargeKwh * 1000));
  const opportunity = adaptiveChargingWindowSolarOpportunity({ timeline: view }, window);
  assert.equal(opportunity.available, true);
  return { plan, view };
}

test("a reached target holds the window instead of scheduling a discharge and refill", () => {
  const { plan, view } = project([0.6, -1, -1, -1], undefined, 50);
  assert.equal(plan.plannedChargeKwh, 0);
  assert.ok(view.every((entry) => entry.predictedEndSocPercent === 50));
  assert.equal(solarWindowPolicy(true, 50, 50, 50).solarResponsiveWindow, false);
});

test("a solar gain raises the peak and Auto spends at most two SOC points from it", () => {
  const { view } = project([0.5, -1, -1, 0.5], undefined, 54);
  assert.equal(Math.round(view[0]!.predictedEndSocPercent!), 54);
  assert.equal(Math.round(view[1]!.predictedEndSocPercent!), 54);
  const limited = project([0.5, -1, -1, 0.5], undefined, 60);
  assert.equal(Math.round(limited.view[1]!.predictedEndSocPercent!), 53);
  assert.equal(solarWindowPolicy(true, 55, 53, 60).solarWindowDischargeBudgetExceeded, true);
});

test("replanning inside the window retains the live peak and its spent budget", () => {
  const { plan, view } = project([-1, 0.5, -1, -1], 52, 60);
  assert.equal(view[0]!.predictedEndSocPercent, 50);
  assert.equal(view[1]!.predictedEndSocPercent, 50);
  assert.equal(plan.plannedChargeKwh, 1);
  assert.equal(solarWindowPolicy(true, 52, 50, 60).solarResponsiveWindow, false);
});
