import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AwayPeriod, AwayPeriodsView, AwayReserveStatus } from "../api/contracts";
import { App } from "./App";
import { AppProviders } from "./providers";

const config = {
  updateIntervalSeconds: 15,
  language: "en",
  solarEnabled: true,
  smartCosmoEnabled: true,
  fuelCellEnabled: true,
  rateMode: "multi",
  batteryHost: "192.0.2.10",
  meterHost: "192.0.2.20",
  solarHost: "192.0.2.30",
  fuelCellPrimaryHost: "192.0.2.40",
  fuelCellProxyHosts: ["192.0.2.41"],
  discoverySubnets: ["192.0.2.0/24"],
  circuitLabels: { 1: "Kitchen", 2: "Laundry", 3: "Office" },
  dashboardWidgets: [
    { id: "adaptiveCharging", visible: true },
    { id: "backupPreparation", visible: true },
    { id: "energySources", visible: true },
  ],
  batteryCapabilities: { usableCapacityKwh: 9.8, maximumChargeWatts: 3000 },
  adaptiveCharging: {
    enabled: false,
    latitude: 35.68,
    longitude: 139.76,
    arrayPeakKw: 5.5,
    panelTiltDegrees: 30,
    panelAzimuthDegrees: 0,
    targetSocPercent: 90,
    forecastMarginPercent: 10,
  },
  runtime: {
    uiDevelopment: true,
    simulatedDevices: true,
    externalIoDisabled: true,
  },
};

const status = {
  read_at: new Date().toISOString(),
  savings: {
    sampleCount: 2,
    totalOffPeakSavingYen: 12,
    gridOffPeakSavingYen: 5,
    batteryOffPeakSavingYen: 7,
  },
  savingsPeriods: {
    today: {
      totalOffPeakSavingYen: 12,
      gridOffPeakSavingYen: 5,
      batteryOffPeakSavingYen: 7,
    },
    lastMonth: {
      totalOffPeakSavingYen: 310,
      gridOffPeakSavingYen: 110,
      batteryOffPeakSavingYen: 200,
    },
    month: {
      totalOffPeakSavingYen: 140,
      gridOffPeakSavingYen: 50,
      batteryOffPeakSavingYen: 90,
    },
    year: {
      totalOffPeakSavingYen: 2100,
      gridOffPeakSavingYen: 800,
      batteryOffPeakSavingYen: 1300,
    },
  },
  batteryStrategy: {
    kind: "device-auto",
    title: "Device-managed operation",
    description: "No application automation currently owns the battery.",
    manualOverride: { active: false },
  },
  energy: {
    battery: {
      instant_power: { value: -720 },
      remaining_percent: { value: 68 },
      working_status: { value: "discharging" },
      operation_mode: { value: "auto" },
      vendor_profile: { value: "eco" },
    },
    solar: { instant_power: { value: 2450 } },
    fuel_cells: [
      {
        source_role: "primary",
        instant_power: { value: 510 },
        generation_status: { value: "generating" },
        hot_water_level: { value: 4 },
      },
    ],
  },
  meter: {
    branch_demand_power: { value: 3210 },
    grid_import_power: { value: 250 },
    grid_export_power: { value: 0 },
    channel_power: {
      decoded: {
        channels: [
          { channel: 1, value: 420 },
          { channel: 2, value: 900 },
          { channel: 3, value: 120 },
        ],
      },
    },
  },
};

const history = {
  samples: [
    {
      timestamp: "2026-09-12T11:00:00.000Z",
      branchDemandW: 2800,
      solarPowerW: 2200,
      fuelCellPowerW: 500,
      batteryPowerW: -400,
      stateOfChargePercent: 70,
      gridImportW: 500,
      gridExportW: 0,
      circuitPowerW: { 1: 400, 2: 850, 3: 100 },
    },
    {
      timestamp: "2026-09-12T12:00:00.000Z",
      branchDemandW: 3210,
      solarPowerW: 2450,
      fuelCellPowerW: 510,
      batteryPowerW: -720,
      stateOfChargePercent: 68,
      gridImportW: 250,
      gridExportW: 0,
      circuitPowerW: { 1: 420, 2: 900, 3: 120 },
    },
  ],
  summary: {
    sampleCount: 2,
    branchDemandKwh: 3.2,
    solarGenerationKwh: 2.4,
    fuelCellKwh: 0.5,
    gridImportKwh: 0.3,
    gridExportKwh: 0,
    batteryChargedKwh: 0.1,
    batteryDischargedKwh: 0.7,
    batteryNetKwh: -0.6,
    averageStateOfChargePercent: 69,
    solarSavingYen: 84,
    energySources: {
      peakGridKwh: 0.2,
      peakGridPercent: 5.6,
      offPeakGridKwh: 0.1,
      offPeakGridPercent: 2.8,
      solarUsedKwh: 2.4,
      solarUsedPercent: 66.7,
      fuelCellContributionKwh: 0.9,
      fuelCellContributionPercent: 25,
      totalKwh: 3.6,
    },
    circuits: [
      { channel: 1, label: "Kitchen", totalKwh: 0.4, latestWatts: 420 },
      { channel: 2, label: "Laundry", totalKwh: 0.8, latestWatts: 900 },
      { channel: 3, label: "Office", totalKwh: 0.2, latestWatts: 120 },
    ],
    dataQuality: {
      branchDemandKwh: { quality: "counter", coveragePercent: 100 },
    },
  },
};

const eneFarm = {
  configured: true,
  sampleCount: 2,
  start: "2026-09-12T00:00:00.000Z",
  end: "2026-09-12T12:00:00.000Z",
  generatedKwh: 0.5,
  gasM3: 0.22,
  electricalYieldKwhPerM3: 2.27,
  operatingSeconds: 7200,
  startCount: 1,
  averageGeneratingW: 500,
  currentState: "generating",
  timeInStateSeconds: 3600,
  lastStopAt: "2026-09-12T06:00:00.000Z",
  dataQuality: "counter",
  stateIntervals: [
    {
      start: "2026-09-12T00:00:00.000Z",
      end: "2026-09-12T06:00:00.000Z",
      state: "stopped",
      durationSeconds: 21600,
      generatedKwh: 0,
    },
    {
      start: "2026-09-12T06:00:00.000Z",
      end: "2026-09-12T12:00:00.000Z",
      state: "generating",
      durationSeconds: 21600,
      generatedKwh: 0.5,
    },
  ],
};

const energyReport = {
  start: "2026-08-13T00:00:00.000Z",
  end: "2026-09-13T00:00:00.000Z",
  bucket: "day",
  totals: {
    key: "total",
    label: "Selected period",
    start: "2026-08-13T00:00:00.000Z",
    end: "2026-09-13T00:00:00.000Z",
    branchDemandKwh: 84,
    solarGenerationKwh: 42,
    gridImportKwh: 39,
    gridExportKwh: 8,
    fuelCellKwh: 12,
    totalOffPeakSavingYen: 640,
    gridOffPeakSavingYen: 240,
    batteryOffPeakSavingYen: 400,
    solarSavingYen: 1470,
    co2SavingKg: 17.8,
    solarCoveragePercent: 50,
    peakDemandW: 5200,
  },
  buckets: [
    {
      key: "2026-09-11",
      label: "2026-09-11",
      start: "2026-09-11T00:00:00.000Z",
      end: "2026-09-12T00:00:00.000Z",
      branchDemandKwh: 3,
      solarGenerationKwh: 1.2,
      gridImportKwh: 1.5,
      gridExportKwh: 0.1,
      fuelCellKwh: 0.5,
      peakDemandW: 4100,
      sampleCount: 48,
      dataQuality: { branchDemandKwh: { coveragePercent: 100 } },
    },
    {
      key: "2026-09-12",
      label: "2026-09-12",
      start: "2026-09-12T00:00:00.000Z",
      end: "2026-09-13T00:00:00.000Z",
      branchDemandKwh: 3.3,
      branchDemandDeltaKwh: 0.3,
      branchDemandDeltaPercent: 10,
      solarGenerationKwh: 1.6,
      gridImportKwh: 1.4,
      gridExportKwh: 0.2,
      fuelCellKwh: 0.6,
      peakDemandW: 4300,
      sampleCount: 48,
      dataQuality: { branchDemandKwh: { coveragePercent: 98 } },
    },
  ],
  features: {
    solarEnabled: true,
    smartCosmoEnabled: true,
    fuelCellEnabled: true,
  },
  meta: { recordsRead: 96, resolution: "30-minute" },
};
const eneFarmReport = {
  start: energyReport.start,
  end: energyReport.end,
  bucket: "day",
  estimateNotice: "All costs and savings are estimates.",
  totals: {
    key: "total",
    label: "Selected period",
    generatedKwh: 12,
    gasM3: 5,
    electricalYieldKwhPerM3: 2.4,
    operatingSeconds: 72000,
    startCount: 5,
    estimatedGasCost: { marginalCostYen: 810 },
    carbon: { electricityOnlyBalanceKg: 1.2 },
  },
  buckets: [
    {
      key: "2026-09-12",
      label: "2026-09-12",
      generatedKwh: 0.6,
      gasM3: 0.25,
      electricalYieldKwhPerM3: 2.4,
      operatingSeconds: 3600,
      startCount: 1,
      estimatedGasCost: { marginalCostYen: 42 },
      carbon: { electricityOnlyBalanceKg: 0.08 },
    },
  ],
};
const notifications = {
  config: {
    enabled: false,
    channels: [
      {
        id: "primary-email",
        type: "smtp",
        enabled: true,
        settings: {
          host: "",
          port: 587,
          security: "starttls",
          username: "",
          from: "",
          recipients: [],
        },
      },
    ],
    triggers: {
      deviceOffline: { enabled: true, cooldownMinutes: 60 },
      lowBattery: {
        enabled: false,
        cooldownMinutes: 120,
        thresholdPercent: 20,
      },
    },
  },
  passwordConfigured: true,
  deliveries: [
    {
      at: "2026-09-12T12:00:00.000Z",
      ok: false,
      event: { title: "Battery unavailable", type: "deviceOffline" },
      attempts: [{ channelId: "primary-email", ok: false, error: "Connection refused" }],
    },
  ],
};

const schedules = [
  {
    id: "schedule-1",
    name: "Overnight Eco",
    action: "vendor-profile",
    payload: { mode: "eco" },
    repeat: "daily",
    days: [0, 1, 2, 3, 4, 5, 6],
    time: "02:00",
    enabled: true,
    lastResult: { ok: true, at: "2026-09-12T02:00:00.000Z" },
  },
  {
    id: "schedule-2",
    name: "Reserve before morning",
    action: "discharge-limit",
    payload: { percent: 40 },
    repeat: "daily",
    days: [0, 1, 2, 3, 4, 5, 6],
    time: "02:00",
    enabled: true,
  },
];

const automationStart = new Date(Date.now() - 30 * 60_000);
const automationMiddle = new Date(Date.now() + 30 * 60_000);
const automationEnd = new Date(Date.now() + 90 * 60_000);
const adaptiveCharging = {
  enabled: true,
  available: true,
  paused: false,
  owner: "adaptiveCharging",
  activeSlot: {
    start: automationStart.toISOString(),
    end: automationMiddle.toISOString(),
    targetWh: 1200,
    targetSocPercent: 82,
  },
  forecast: {
    fetchedAt: new Date().toISOString(),
    ageMs: 120_000,
    stale: false,
  },
  plan: {
    available: true,
    reason: "Charging now uses the least expensive available window before forecast household demand.",
    targetSunset: automationEnd.toISOString(),
    currentSocPercent: 68,
    targetSocPercent: 90,
    expectedSunsetSocPercent: 88,
    predictedSolarKwh: 3.2,
    predictedDemandKwh: 5.8,
    predictedFuelCellKwh: 1.1,
    predictedSurplusKwh: 0.4,
    plannedChargeKwh: 1.2,
    windows: [{
      start: automationStart.toISOString(),
      end: automationMiddle.toISOString(),
      label: "Night",
      guardDeliverability: {
        learned: true,
        sampleCount: 6,
        deliveryFactor: 0.75,
        interruptionReserveMs: 15 * 60_000,
      },
    }],
    demandHistory: {
      recordedDayCount: 12,
      validDayCount: 9,
      recentComparableDayCount: 7,
      seasonalComparableDayCount: 2,
    },
    slots: [
      {
        start: automationStart.toISOString(),
        end: automationMiddle.toISOString(),
        targetWh: 1200,
        targetSocPercent: 82,
      },
    ],
    timeline: [
      {
        start: automationStart.toISOString(),
        end: automationMiddle.toISOString(),
        demandW: 1800,
        solarW: 0,
        plannedChargeWh: 1200,
        discounted: true,
        rateLabel: "Night",
      },
      {
        start: automationMiddle.toISOString(),
        end: automationEnd.toISOString(),
        demandW: 2100,
        solarW: 900,
        plannedChargeWh: 0,
        discounted: false,
      },
    ],
  },
  batteryModel: {
    version: 3,
    status: "learning",
    charge: { acceptedObservationCount: 4, distinctDays: 2 },
    discharge: { acceptedObservationCount: 3, distinctDays: 2 },
    power: { sampleCount: 48, sessionCount: 2 },
  },
  solarForecastAccuracy: {
    learned: false,
    sampleCount: 3,
    outcomes: [
      {
        targetDate: "2026-09-12",
        predictedKwh: 3.4,
        planningKwh: 3.1,
        actualKwh: 3.0,
        errorKwh: -0.4,
      },
    ],
  },
  fuelCellForecastOutcomes: [
    {
      targetStart: automationStart.toISOString(),
      start: automationStart.toISOString(),
      end: automationMiddle.toISOString(),
      medianW: 500,
      actualKwh: 0.22,
      influence: "planning",
    },
  ],
  windowSummaries: [
    {
      key: "window-1",
      windowStart: automationStart.toISOString(),
      windowEnd: automationMiddle.toISOString(),
      label: "Night",
      plannedWh: 1200,
      deliveredWh: 1100,
      estimatedDeliveryWh: 50,
      startSocPercent: 68,
      endSocPercent: 81,
      targetSocPercent: 82,
      unmetWh: 100,
      interruptionCount: 2,
      guardInterruptedMs: 15 * 60_000,
    },
  ],
  log: [
    {
      at: new Date().toISOString(),
      kind: "plan",
      message: "Selected the discounted charging window.",
    },
  ],
};
const automationRules = [
  {
    id: "guard-1",
    name: "Charging demand guard",
    type: "backup-demand-guard",
    enabled: true,
    conditions: {
      breakerAmps: 40,
      breakerVoltage: 100,
      reserveAmps: 5,
      restoreBelowAmps: 30,
      restoreDelaySeconds: 300,
    },
    state: { awaitingRestore: false },
    log: [
      {
        at: new Date(Date.now() - 60_000).toISOString(),
        kind: "monitoring",
        message: "Breaker headroom is within the configured limit.",
      },
    ],
  },
];
const awayPeriods: AwayPeriodsView = {
  periods: [
    {
      id: "away-1",
      from: automationEnd.toISOString(),
      until: new Date(automationEnd.getTime() + 86_400_000).toISOString(),
      status: "scheduled",
      source: "scheduled",
    },
  ],
  active: null,
  next: {
    id: "away-1",
    from: automationEnd.toISOString(),
    until: new Date(automationEnd.getTime() + 86_400_000).toISOString(),
    status: "scheduled",
    source: "scheduled",
  },
  state: "home",
  returnBufferMinutes: 30,
};
const automationReceipts = [
  {
    commandId: "automation-command-1",
    action: "set-mode",
    source: "adaptive-charging",
    request: { mode: "charging" },
    state: "mismatched",
    requestedAt: new Date(Date.now() - 120_000).toISOString(),
    completedAt: new Date(Date.now() - 90_000).toISOString(),
    message: "Charging request was acknowledged but readback remained Standby",
    events: [],
  },
];

const backtestRun = {
  id: "backtest-1",
  engineVersion: 1,
  modelId: "adaptive-planner",
  modelVersion: "1",
  status: "complete",
  range: "90d",
  mode: "both",
  startedAt: "2026-09-12T12:00:00.000Z",
  completedAt: "2026-09-12T12:00:01.000Z",
  periodStart: "2026-06-14T12:00:00.000Z",
  periodEnd: "2026-09-12T12:00:00.000Z",
  planCount: 4,
  evaluablePlanCount: 3,
  excludedPlanCount: 1,
  exactReplayPlanCount: 3,
  notes: ["Unknown periods are excluded rather than guessed."],
  components: {
    solar: { sampleCount: 3, meanAbsoluteErrorKwh: 0.4, meanBiasKwh: -0.1 },
    demand: { sampleCount: 3, meanAbsoluteErrorKwh: 0.5, meanBiasKwh: 0.2 },
    fuelCell: { sampleCount: 3, meanAbsoluteErrorKwh: 0.1, meanBiasKwh: 0 },
  },
  asOperated: { evaluablePlans: 3, targetMetPercent: 66.7, reserveViolationCount: 1, totalGridCostYen: 900, averageGridCostYen: 300 },
  modelOnly: { evaluablePlans: 3, targetMetPercent: 100, reserveViolationCount: 0, totalGridCostYen: 750, averageGridCostYen: 250 },
  seasonal: [],
  error: null,
};

function localDateTimeForTest(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function mockApi(
  commandState: "succeeded" | "mismatched" = "succeeded",
  adaptiveEnabled = false,
  adaptiveOverride: Record<string, unknown> = {},
  awayView: AwayPeriodsView = awayPeriods,
  language: "en" | "ja" = "en",
  configOverride: Record<string, unknown> = {},
  reserveOverride: Partial<AwayReserveStatus> = {},
) {
  let reserve: AwayReserveStatus = { enabled: false, phase: "idle", ownsReserve: false, previousPercent: null,
    windowFrom: null, windowUntil: null, lastError: null, retryAt: null, ...reserveOverride };
  let discoveryMode: "active" | "broadcast" = "broadcast";
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/discovery/jobs") && init?.method === "POST") {
      discoveryMode = JSON.parse(String(init.body)).mode;
    }
    if (url.endsWith("/api/away-reserve")) {
      if (init?.method === "PATCH") reserve = { ...reserve, enabled: JSON.parse(String(init.body)).enabled };
      return { ok: true, status: 200, json: async () => reserve } as Response;
    }
    const body = url.includes("/api/reports/energy?")
      ? energyReport
      : url.includes("/api/reports/ene-farm?")
        ? eneFarmReport
        : url.endsWith("/api/notifications")
          ? notifications
          : url.endsWith("/api/history/stats")
            ? {
                sizeBytes: 2048,
                sampleCount: 96,
                daysRecorded: 2,
                rollups: { interval: 48, daily: 2 },
                schemaVersion: 7,
              }
            : url.endsWith("/api/database-backups")
              ? { schemaVersion: 7, operation: { busy: false }, backups: [] }
              : url.endsWith("/api/discovery/jobs") && init?.method === "POST"
                ? {
                    id: "discovery-1",
                    status: "running",
                    phase: "active-scan",
                    scanned: 0,
                    total: 10,
                    found: 0,
                    network: { scanSubnets: ["10.250.0.0/24"] },
                  }
                : url.endsWith("/api/discovery/jobs/discovery-1")
                  ? {
                      id: "discovery-1",
                      status: "complete",
                      phase: "complete",
                      scanned: 10,
                      total: 10,
                      found: discoveryMode === "broadcast" ? 2 : 0,
                      network: { scanSubnets: ["10.250.0.0/24"] },
                      result: {
                        discovered: discoveryMode === "broadcast"
                          ? [
                              { host: "192.0.2.50", roles: ["Battery"] },
                              { host: "10.250.0.135", roles: ["Smart Cosmo / home power meter", "Ene-Farm"] },
                            ]
                          : [],
                        suggestedConfig: discoveryMode === "broadcast" ? { batteryHost: "192.0.2.50", language: "ja" } : {},
                        broadcastUnavailable: discoveryMode === "broadcast",
                      },
                    }
                  : url.endsWith("/api/config")
                    ? {
                        ...config,
                        ...configOverride,
                        language,
                        adaptiveCharging: {
                          ...config.adaptiveCharging,
                          enabled: adaptiveEnabled,
                          ...((configOverride.adaptiveCharging as Record<string, unknown>) ?? {}),
                        },
                      }
                    : url.includes("/api/history/summary?")
                      ? history.summary
                    : url.includes("/api/history?")
                      ? history
                      : url.includes("/api/ene-farm?")
                        ? eneFarm
                        : url.endsWith("/api/backtests")
                          ? init?.method === "POST"
                            ? backtestRun
                            : { models: [{ id: "adaptive-planner", version: "1", label: "Current Adaptive Charging planner" }], runs: [], scheduling: "manual" }
                        : url.endsWith("/api/adaptive-charging")
                          ? {
                              ...adaptiveCharging,
                              enabled: adaptiveEnabled,
                              available: adaptiveEnabled,
                              ...adaptiveOverride,
                            }
                          : url.endsWith("/api/automation-rules")
                            ? automationRules
                            : url.endsWith("/api/away-periods")
                              ? awayView
                              : url.includes("/api/command-receipts")
                                ? { receipts: automationReceipts }
                                : url.includes("/api/device-commands/command-1")
                                  ? {
                                      commandId: "command-1",
                                      action: "charge",
                                      source: "manual",
                                      request: { targetWh: 500 },
                                      state: commandState,
                                      requestedAt: new Date().toISOString(),
                                      completedAt: new Date().toISOString(),
                                      message: commandState === "succeeded" ? "charge was verified" : "expected charging, observed standby",
                                      error: commandState === "mismatched" ? "expected charging, observed standby" : null,
                                      events: [
                                        {
                                          eventKey: "command:command-1:sending",
                                          at: new Date().toISOString(),
                                          type: "sending",
                                        },
                                        {
                                          eventKey: "command:command-1:acknowledged",
                                          at: new Date().toISOString(),
                                          type: "acknowledged",
                                        },
                                        {
                                          eventKey: `command:command-1:${commandState}`,
                                          at: new Date().toISOString(),
                                          type: commandState,
                                        },
                                      ],
                                    }
                                  : url.endsWith("/api/schedules") && (!init?.method || init.method === "GET")
                                    ? schedules
                                    : url.endsWith("/api/backup-preparation")
                                      ? {
                                          active: false,
                                          phase: "inactive",
                                          allowDemandGuard: true,
                                          log: [],
                                        }
                                      : url.endsWith("/api/device-commands") && init?.method === "POST"
                                        ? {
                                            commandId: "command-1",
                                            commandState: "requested",
                                          }
                                        : init?.method === "POST"
                                          ? {
                                              commandId: "command-1",
                                              commandState: "succeeded",
                                              completedAt: new Date().toISOString(),
                                              acknowledged: true,
                                              verified: true,
                                            }
                                          : status;
    return { ok: true, status: 200, json: async () => body } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/**
 * Stateful Demand Guard restore route: the POST clears the pending guard exactly
 * like the backend, instead of falling through to the generic POST success stub.
 */
function mockApiWithGuardRestore(options: { triggered?: boolean; fail?: boolean; deferred?: boolean } = {}) {
  const fetchMock = mockApi();
  const originalFetch = fetchMock.getMockImplementation()!;
  let awaitingRestore = options.triggered !== false;
  let restoreRequests = 0;
  let rulesServed = 0;
  let releaseRestore: (() => void) | undefined;
  const rules = () => automationRules.map((rule) => ({ ...rule, state: { ...rule.state, awaitingRestore } }));
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/automation-rules/restore") && init?.method === "POST") {
      restoreRequests += 1;
      if (options.fail) return { ok: false, status: 500, json: async () => ({ error: "Device readback mismatch: expected auto" }) } as Response;
      if (options.deferred) await new Promise<void>((resolve) => { releaseRestore = () => resolve(); });
      awaitingRestore = false;
      return { ok: true, status: 200, json: async () => rules() } as Response;
    }
    if (url.endsWith("/api/automation-rules")) {
      return {
        ok: true,
        status: 200,
        json: async () => {
          rulesServed += 1;
          return rules();
        },
      } as Response;
    }
    return originalFetch(input, init);
  });
  return { fetchMock, restoreRequests: () => restoreRequests, rulesServed: () => rulesServed, release: () => releaseRestore?.() };
}

afterEach(() => vi.unstubAllGlobals());

describe("React application shell", () => {
  it("shows the planning failure returned by a recalculation instead of only HTTP 503", async () => {
    const reason = "JMA forecast failed (Open-Meteo returned incomplete hourly solar forecast data).";
    const fetchMock = mockApi("succeeded", true);
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => String(input).endsWith("/api/adaptive-charging/recalculate")
      ? Promise.resolve({ ok: false, status: 503, json: async () => ({ available: false, reason }) } as Response)
      : originalFetch(input, init));
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    const recalculate = await screen.findByRole("button", { name: "Recalculate plan" });
    await waitFor(() => expect(recalculate).toBeEnabled());
    fireEvent.click(recalculate);
    expect(await screen.findByText(reason)).toBeVisible();
    expect(screen.queryByText("Request failed with HTTP 503")).not.toBeInTheDocument();
  });

  it("shows usable forecast coverage independently from the plan horizon", async () => {
    mockApi("succeeded", true, { forecast: { ...adaptiveCharging.forecast, coverage: {
      available: true, availableThrough: automationEnd.toISOString(), requiredThrough: automationMiddle.toISOString(), reason: null,
    } } });
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    expect(await screen.findByText(/^Forecast available through/)).toBeVisible();
    expect(screen.getByRole("heading", { name: /^Charge until/ })).toBeVisible();
  });

  it("shows the Previous Runs forecast source while Adaptive Charging remains available", async () => {
    mockApi("succeeded", true, { forecast: { ...adaptiveCharging.forecast, source: "previous-runs" } });
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Open-Meteo Previous Runs" })).toBeVisible();
    expect(screen.getByRole("heading", { name: /^Charge until/ })).toBeVisible();
  });

  it("explains a forecast outage before offering a charge from the previous plan", async () => {
    const reason = "The connection to Open-Meteo timed out.";
    mockApi("succeeded", true, {
      available: false,
      reason,
      planningBlock: { kind: "forecast", title: "Waiting for solar forecast", reason },
      lastForecastError: { at: new Date().toISOString(), error: reason },
      forecast: { ...adaptiveCharging.forecast, stale: true },
    });
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Waiting for solar forecast" })).toBeVisible();
    expect(screen.getByText(reason)).toBeVisible();
    expect(screen.getByText(/Last successful forecast/)).toBeVisible();
    expect(screen.queryByRole("heading", { name: /^Charge until/ })).not.toBeInTheDocument();
  });

  it("keeps battery details visible during power-only polls and flags a failed reading until it recovers", async () => {
    const readAt = new Date().toISOString();
    const complete = {
      ...status,
      read_at: readAt,
      hosts: { battery: config.batteryHost },
      energy: {
        ...status.energy,
        battery: { ...status.energy.battery, remaining_percent: { value: 68, acquired_at: readAt } },
      },
      settings: { discharge_limit: { available: true, decoded: { percent: 30 } } },
    };
    const pending = {
      read_at: readAt,
      hosts: complete.hosts,
      statusDetailsPending: true,
      energy: { battery: { instant_power: { value: 1400 } } },
    };
    let response: unknown = complete;
    const fetchMock = mockApi();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => String(input).endsWith("/api/status")
      ? Promise.resolve({ ok: true, status: 200, json: async () => response } as Response)
      : originalFetch(input, init));
    render(<MemoryRouter initialEntries={["/"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    const panel = within((await screen.findByRole("heading", { name: "Battery" })).closest("article")!);
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(await panel.findByText("68%")).toBeVisible();
    expect(panel.getByText("30%")).toBeVisible();

    response = pending;
    fireEvent.click(refresh);
    expect(await panel.findByText("1.4 kW")).toBeVisible();
    expect(panel.getByText("68%")).toBeVisible();
    expect(panel.getByText("auto")).toBeVisible();
    expect(panel.getByText("30%")).toBeVisible();
    expect(panel.queryByText(/Stale/)).not.toBeInTheDocument();

    response = {
      ...complete,
      energy: {
        ...complete.energy,
        battery: { ...complete.energy.battery, remaining_percent: { value: null }, operation_mode: { value: "standby" } },
      },
    };
    fireEvent.click(refresh);
    expect(await panel.findByText("standby")).toBeVisible();
    expect(panel.getByText("68%")).toBeVisible();
    expect(panel.getByText(/Stale · last read/)).toHaveAttribute("datetime", readAt);
    expect(panel.getByText("30%")).toBeVisible();

    response = pending;
    fireEvent.click(refresh);
    expect(await panel.findByText("1.4 kW")).toBeVisible();
    expect(panel.getByText(/Stale · last read/)).toBeVisible();
    fireEvent.click(screen.getAllByRole("link", { name: "Battery" })[0]);
    const batteryPage = within((await screen.findByText("Verified operation mode")).closest("section")!);
    expect(batteryPage.getByText("68%")).toBeVisible();
    expect(batteryPage.getByText(/Stale · last read/)).toHaveAttribute("datetime", readAt);
    expect(batteryPage.getByText("standby")).toBeVisible();
    expect(batteryPage.getByText("30%")).toBeVisible();

    response = {
      ...complete,
      energy: { ...complete.energy, battery: { ...complete.energy.battery, remaining_percent: { value: 69 } } },
    };
    expect(await batteryPage.findByText("69%", {}, { timeout: 3000 })).toBeVisible();
    expect(batteryPage.queryByText(/Stale/)).not.toBeInTheDocument();
  });

  it("saves the global Away reserve preference from the Away schedule", async () => {
    const fetchMock = mockApi();
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    const toggle = await screen.findByRole("checkbox", { name: "Use 0% minimum reserve while away" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/away-reserve", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ enabled: true }) })));
    await waitFor(() => expect(toggle).toBeChecked());
    expect(screen.getByText(/Restoring the setting does not recharge the battery/)).toBeVisible();
  });

  it("shows Away reserve ownership and its settings link on the Battery page", async () => {
    mockApi("succeeded", false, {}, awayPeriods, "en", {}, { enabled: true, phase: "active", ownsReserve: true, previousPercent: 20 });
    render(<MemoryRouter initialEntries={["/battery"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    expect(await screen.findByText("Reserve: 0% · Restore to 20% on return")).toBeVisible();
    expect(screen.getByRole("link", { name: "Manage Away reserve settings" })).toHaveAttribute("href", "/automation#away-summary-heading");
  });

  it("keeps a failed preference save visible after refreshing its current state", async () => {
    const fetchMock = mockApi();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => String(input).endsWith("/api/away-reserve") && init?.method === "PATCH"
      ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: "Could not save reserve" }) } as Response)
      : original(input, init));
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    const toggle = await screen.findByRole("checkbox", { name: "Use 0% minimum reserve while away" });
    await waitFor(() => expect(toggle).toBeEnabled()); fireEvent.click(toggle);
    expect(await screen.findByText("Could not save reserve")).toBeVisible();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).not.toBeChecked(); expect(screen.getByText("Could not save reserve")).toBeVisible();
  });

  it("keeps a failed reserve restoration visible", async () => {
    mockApi("succeeded", false, {}, awayPeriods, "en", {}, { enabled: true, phase: "restoring", ownsReserve: true, previousPercent: 20, lastError: "Battery offline" });
    render(<MemoryRouter initialEntries={["/automation"]}><AppProviders><App /></AppProviders></MemoryRouter>);
    expect(await screen.findByText(/Away reserve needs attention: Battery offline/)).toBeVisible();
    expect(screen.getByText("Restoring the previous minimum reserve of 20%…")).toBeVisible();
  });

  it("renders the next charging window as a localized human-readable range", async () => {
    const fetchMock = mockApi();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/status")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({
          ...status,
          batteryStrategy: {
            ...status.batteryStrategy,
            nextAction: {
              action: "charge",
              title: "Charge",
              reason: "Charging is planned during a discounted period.",
              at: "2026-09-20T18:59:48.945Z",
              endAt: "2026-09-20T20:00:00.000Z",
              href: "/automation",
            },
          },
        }) } as Response);
      }
      return originalFetch(input, init);
    });
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    const heading = await screen.findByRole("heading", { name: /Charge .*–/ });
    expect(heading).not.toHaveTextContent("T18:59:48.945Z");
    expect(screen.queryByText(/2026-09-20T18:59:48.945Z/)).not.toBeInTheDocument();
  });

  it.each(["/", "/automation"])("shows the breaker hold and slot end instead of the elapsed start on %s", async (path) => {
    const start = new Date(Date.now() - 13 * 60_000).toISOString();
    const endAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const fetchMock = mockApi("succeeded", true, {
      owner: null, activeSlot: null,
      plan: { ...adaptiveCharging.plan, slots: [{ start, end: endAt, targetWh: 2_717 }] },
    });
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input).endsWith("/api/status")
      ? { ok: true, status: 200, json: async () => ({ ...status, batteryStrategy: {
        ...status.batteryStrategy,
        nextAction: {
          action: "wait-for-headroom", title: "Waiting for breaker headroom",
          reason: "Charging can start once there is enough breaker headroom.", endAt, href: "/automation",
        },
      } }) } as Response
      : originalFetch(input, init));
    render(<MemoryRouter initialEntries={[path]}><AppProviders><App /></AppProviders></MemoryRouter>);

    expect(await screen.findByRole("heading", { name: "Waiting for breaker headroom" })).toBeVisible();
    expect(screen.getByText("Charging can start once there is enough breaker headroom.")).toBeVisible();
    expect(screen.getByText(/Current charging slot ends at/)).toBeVisible();
  });

  it("never exposes ISO timestamps embedded in status prose", async () => {
    const fetchMock = mockApi();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/status")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({
          ...status,
          batteryStrategy: {
            ...status.batteryStrategy,
            kind: "away",
            description: "Away assumptions remain active until 2026-09-27T07:00:00.000Z.",
          },
        }) } as Response);
      }
      return originalFetch(input, init);
    });
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findAllByText(/Away assumptions remain active until/)).not.toHaveLength(0);
    expect(screen.queryByText(/2026-09-27T07:00:00.000Z/)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });

  it("localizes navigation and controls without bilingual labels", async () => {
    mockApi("succeeded", false, {}, awayPeriods, "ja");
    render(
      <MemoryRouter initialEntries={["/battery/backup"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "停電対策", level: 1 })).toBeVisible();
    expect(screen.getByRole("link", { name: "停電対策" })).toBeVisible();
    expect(screen.queryByText("Disaster Prep / 停電対策")).not.toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute("lang", "ja");
    expect(screen.getByRole("link", { name: "メインコンテンツへ移動" })).toHaveAttribute("href", "#main-content");
  });

  it("consolidates historical analysis into Reports with one-day custom investigation", async () => {
    const fetchMock = mockApi();
    render(
      <MemoryRouter initialEntries={["/reports"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Reports" })).toBeVisible();
    expect(await screen.findByRole("img", { name: /Energy use, solar generation/ })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Period comparison" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Estimated savings breakdown" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Costs & savings" }));
    expect(await screen.findByText("¥2,110")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Ene-Farm" }));
    expect(await screen.findByRole("heading", { name: "Ene-Farm detail" })).toBeVisible();
    expect(screen.getByText("12 kWh")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Period"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-09-10" } });
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-09-10" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => {
      const url = String(input);
      return url.includes("/api/reports/energy?") && url.includes("2026-09-10");
    })).toBe(true));
  });

  it("routes System administration by task and saves equipment without device commands", async () => {
    const fetchMock = mockApi();
    render(
      <MemoryRouter initialEntries={["/system/equipment"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "System" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Installed equipment" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Smart Cosmo circuits" })).toBeVisible();
    expect(screen.getByLabelText("Circuit 1 label")).toBeVisible();
    expect(screen.getByLabelText("Battery address")).toHaveValue("192.0.2.10");
    expect(screen.getByLabelText("Battery address")).not.toHaveAttribute("placeholder");
    expect(screen.getByLabelText("Discovery subnets")).toHaveValue("192.0.2.0/24");
    expect(screen.getByLabelText("Discovery subnets")).toHaveAttribute("placeholder", "192.168.1.0/24");
    fireEvent.click(screen.getByRole("button", { name: "Save equipment" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/config", expect.objectContaining({ method: "PUT" })));
    const equipmentResult = await screen.findByText("Equipment settings saved.");
    expect(equipmentResult).toBeVisible();
    expect(equipmentResult.closest(".form-footer")).toContainElement(screen.getByRole("button", { name: "Save equipment" }));
    fireEvent.click(screen.getByRole("button", { name: "Broadcast discovery" }));
    expect(await screen.findByText("Checking subnet before broadcast")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith("/api/discovery/jobs", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ mode: "broadcast" }),
    }));
    expect(screen.queryByText("active-scan")).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeVisible();
    expect(await screen.findByText("Discovery complete")).toBeVisible();
    expect(screen.getByText("192.0.2.50", { selector: "strong" })).toBeVisible();
    expect(screen.getByText("Subnet scan targeted 10.250.0.0/24")).toBeVisible();
    expect(screen.getByText("Broadcast discovery couldn’t finish. Results are from direct checks.")).toBeVisible();
    expect(screen.getByText(/Ene-Farm proxy/)).toBeVisible();
    expect(screen.queryByText(/10 of 10 subnet addresses checked/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply reviewed suggestions" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/config", expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ batteryHost: "192.0.2.50" }),
    })));
    expect(await screen.findByText("Discovered equipment suggestions applied.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Active subnet scan" }));
    expect(await screen.findByText("Scanning subnet addresses")).toBeVisible();
    expect(await screen.findByText("No devices detected")).toBeVisible();
    expect(screen.queryByText("This scan suggests no configuration changes.")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Circuit 1 label"), {
      target: { value: "Kitchen" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save circuits" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/config",
        expect.objectContaining({
          method: "PUT",
          body: expect.stringContaining('"Kitchen"'),
        }),
      ),
    );
    const circuitResult = await screen.findByText("Circuit settings saved.");
    expect(circuitResult.closest(".form-footer")).toContainElement(screen.getByRole("button", { name: "Save circuits" }));
  });

  it("shows notification parameters, secret state, and durable delivery outcomes", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/system/notifications"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Email notifications" })).toBeVisible();
    expect(screen.getByText("Password stored")).toBeVisible();
    expect(screen.getByRole("combobox", { name: /^Port/ })).toHaveValue("587");
    expect(screen.getByRole("option", { name: "25 — SMTP / STARTTLS" })).toBeVisible();
    expect(screen.getByRole("option", { name: "465 — Implicit TLS" })).toBeVisible();
    expect(screen.getByRole("option", { name: "587 — Submission / STARTTLS" })).toBeVisible();
    expect(screen.getByText("Use 465 with TLS; 25 and 587 normally use STARTTLS.")).toBeVisible();
    expect(screen.getByLabelText("deviceOffline cooldown")).toHaveValue(60);
    expect(screen.getByLabelText("Low battery threshold")).toHaveValue(20);
    expect(screen.getByRole("heading", { name: "Recent deliveries" })).toBeVisible();
    expect(screen.getByText(/Failed · Battery unavailable/)).toBeVisible();
    expect(screen.getByText("Connection refused")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send test email" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save notifications" }));
    const result = await screen.findByText("Notification settings saved.");
    expect(result.closest(".form-footer")).toContainElement(screen.getByRole("button", { name: "Save notifications" }));
  });

  it("places rate-setting confirmations beside the form that was saved", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/system/rates"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Save rates" }));
    const result = await screen.findByText("Rate and emissions settings saved.");
    expect(result.closest(".form-footer")).toContainElement(screen.getByRole("button", { name: "Save rates" }));
  });

  it("reviews retention maintenance before removing historical records", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/system/data"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Storage health" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save retention" }));
    const retentionResult = await screen.findByText("Retention policy saved.");
    expect(retentionResult.closest(".form-footer")).toContainElement(screen.getByRole("button", { name: "Save retention" }));
    fireEvent.click(screen.getByRole("button", { name: "Run maintenance now" }));
    expect(screen.getByRole("dialog", { name: "Run retention maintenance now?" })).toBeVisible();
    expect(screen.getByText(/Records older than the values shown/)).toBeVisible();
  });

  it("renders a simulator banner and read-only overview from the API", async () => {
    mockApi();

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/No production devices/)).toBeVisible();
    expect(await screen.findAllByText("68%")).not.toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Home energy overview" })).toBeVisible();
    const latestContact = screen.getByText("Latest contact").nextElementSibling;
    expect(latestContact).toHaveTextContent(/\d{2}:\d{2}/);
    expect(latestContact).not.toHaveTextContent("2026");
    expect(screen.queryByRole("button", { name: /charge|discharge|backup/i })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Energy outcomes" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Open reports →" })).toHaveAttribute("href", "/reports");
    expect(screen.getByRole("img", { name: /Today energy history/ })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Current measurements" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Circuits consuming most power" })).toBeVisible();
    const topCircuits = screen.getByRole("heading", { name: "Circuits consuming most power" }).closest("section");
    expect(topCircuits).toHaveTextContent(/Laundry/);
    expect(topCircuits).toHaveTextContent(/900 W/);
    expect(topCircuits?.querySelector("li:first-child")).toHaveTextContent(/Laundry/);
  });

  it("does not treat a low Ene-Farm hot-water level as an attention item", async () => {
    const fetchMock = mockApi();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/status")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({
          ...status,
          alerts: [],
          energy: {
            ...status.energy,
            fuel_cells: status.energy.fuel_cells.map((fuelCell) => ({
              ...fuelCell,
              hot_water_level: { value: 1 },
            })),
          },
        }) } as Response);
      }
      return originalFetch(input, init);
    });

    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Home energy overview" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Needs attention" })).not.toBeInTheDocument();
    expect(screen.queryByText("Ene-Farm hot-water level is low")).not.toBeInTheDocument();
  });

  it("consolidates current and calendar-today energy detail on Overview", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Home energy overview" })).toBeVisible();
    expect(await screen.findByRole("img", { name: /Today energy history/ })).toBeVisible();
    expect(screen.getByRole("group", { name: /Visible metrics/ })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "Solar" })).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "Solar" }));
    expect(screen.getByRole("checkbox", { name: "Solar" })).not.toBeChecked();
    expect(screen.queryByLabelText("Chart series")).not.toBeInTheDocument();
    expect(screen.getAllByText("Kitchen").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "All circuits →" })).toHaveAttribute("href", "#today-circuits");
    expect(screen.getByText(/minimum coverage 100%/)).toBeVisible();
    expect(screen.getAllByText("3.2 kWh").length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "Circuit history" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Edit labels" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Rename/ })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Kitchen", level: 3 })).toBeVisible();
    expect(screen.getByRole("img", { name: "Kitchen circuit power history" })).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Circuit" })).not.toBeInTheDocument();
    const officeRow = screen.getAllByText("Office").find((element) => element.closest("tr"))!.closest("tr")!;
    expect(officeRow).toHaveAttribute("tabindex", "0");
    fireEvent.click(officeRow.querySelector("td")!);
    expect(officeRow).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { name: "Office", level: 3 })).toBeVisible();
    expect(screen.getByRole("img", { name: "Office circuit power history" })).toBeVisible();
    const kitchenRow = screen.getAllByText("Kitchen").find((element) => element.closest("tr"))!.closest("tr")!;
    fireEvent.keyDown(kitchenRow, { key: "Enter" });
    expect(screen.getByRole("heading", { name: "Kitchen", level: 3 })).toBeVisible();
    const circuitTable = screen.getByRole("button", { name: /Power now/ }).closest("table")!;
    expect(circuitTable.querySelector("tbody tr:first-child")).toHaveTextContent("Laundry");
    fireEvent.click(screen.getByRole("button", { name: /Circuit/ }));
    expect(circuitTable.querySelector("tbody tr:first-child")).toHaveTextContent("Kitchen");
    expect(screen.getByRole("heading", { name: "Ene-Farm Activity" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: /^Ene-Farm$/ })).not.toBeInTheDocument();
    expect(screen.getByText("Current state")).toBeVisible();
    expect(screen.getByText("Electricity generated")).toBeVisible();
    expect(screen.queryByRole("button", { name: /charge|discharge|backup/i })).not.toBeInTheDocument();
  });

  it("applies a Reports period to raw history and aggregated comparisons", async () => {
    const fetchMock = mockApi();
    render(
      <MemoryRouter initialEntries={["/reports"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("img", { name: /Energy use, solar generation/ })).toBeVisible();
    const originalFetch = fetchMock.getMockImplementation()!;
    let resolveHistory!: (response: Response) => void;
    let deferNextHistory = true;
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (deferNextHistory && String(input).includes("/api/history?")) {
        deferNextHistory = false;
        return new Promise<Response>((resolve) => { resolveHistory = resolve; });
      }
      return originalFetch(input, init);
    });

    fireEvent.change(screen.getByLabelText("Period"), { target: { value: "7d" } });
    expect(document.querySelector(".period-results")).toHaveAttribute("aria-busy", "true");
    await waitFor(() => expect(fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes("/api/history?")).length).toBeGreaterThan(1));
    const historyRequest = fetchMock.mock.calls.map(([input]) => String(input)).findLast((url) => url.includes("/api/history?"));
    expect(historyRequest).toBeDefined();
    const requestedUrl = new URL(historyRequest!, "http://localhost");
    expect(new Date(requestedUrl.searchParams.get("end")!).getTime() - new Date(requestedUrl.searchParams.get("start")!).getTime()).toBe(7 * 24 * 60 * 60_000);

    await act(async () => resolveHistory({ ok: true, status: 200, json: async () => ({ ...history, summary: { ...history.summary, branchDemandKwh: 7.7 } }) } as Response));
    await waitFor(() => expect(document.querySelector(".period-results")).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByRole("heading", { name: "Power flows and storage" })).toBeVisible();
  });

  it("restores source composition, Ene-Farm activity, and three off-peak savings views on Overview", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Energy Sources" })).toBeVisible();
    expect(screen.getByRole("img", { name: /Peak grid 5.6%/ })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Today at a glance" })).toBeVisible();
    expect(screen.getAllByText("Today", { exact: true }).length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "Ene-Farm Activity" })).toBeVisible();
    expect(
      await screen.findByRole("group", {
        name: "Ene-Farm operating states for today",
      }),
    ).toBeVisible();
    const stoppedInterval = screen.getByRole("img", {
      name: /Stopped\. Start .* Finish .* Duration 6h 0m 0s/,
    });
    fireEvent.pointerEnter(stoppedInterval);
    expect(screen.getByRole("tooltip")).toHaveTextContent(/Stopped/);
    expect(screen.getByRole("tooltip")).toHaveTextContent(/6h 0m 0s/);
    fireEvent.pointerLeave(stoppedInterval);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Estimated Off-Peak Savings" })).toBeVisible();
    expect(screen.queryByText("Last month")).not.toBeInTheDocument();
    expect(screen.queryByText("Month to date")).not.toBeInTheDocument();
    expect(screen.queryByText("Year to date")).not.toBeInTheDocument();
    expect(screen.getByText("¥12")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Grid use" }));
    expect(screen.getByText("¥5")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Battery charging" }));
    expect(screen.getByText("¥7")).toBeVisible();
  });

  it("returns unknown routes to the React overview", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/removed-route"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Home energy overview" })).toBeVisible();
  });

  it("turns Automation into one explainable control center", async () => {
    const fetchMock = mockApi("succeeded", true);
    render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Automation" })).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Learning" })).toBeVisible();
    expect(screen.getByRole("heading", { name: /Charge until/ })).toBeVisible();
    expect(screen.getByText(/least expensive available window/)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Active protections" })).toBeVisible();
    expect(screen.getByLabelText("Today and tonight automation plan")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Away schedule" })).toBeVisible();
    expect(screen.getByText("Uses 75% delivery reliability from 6 comparable windows with a 15-minute interruption reserve.")).toBeVisible();
    expect(screen.getByText("Selected the discounted charging window.")).toBeVisible();
    expect(screen.getByText("Charging request was acknowledged but readback remained Standby")).toBeVisible();
    expect(screen.getByText("Readback mismatch")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Performance" }));
    expect(screen.getByRole("heading", { name: "Forecast and control performance" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Historical model" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Charging-window outcomes" })).toBeVisible();
    expect(screen.getByText("9", { selector: "dd" })).toBeVisible();
    expect(screen.getByText("1.1 kWh")).toBeVisible();
    expect(screen.getByText("100 Wh short")).toBeVisible();
    expect(screen.getByText("2 interruptions · 15 min unavailable")).toBeVisible();
    expect(screen.getByText("3 days recorded")).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Forecast backtesting" })).toBeVisible();
    expect(screen.getByText("No backtest has been run yet.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Run backtest" }));
    expect(await screen.findByText("3/4")).toBeVisible();
    expect(screen.getByText("67%")).toBeVisible();
    expect(screen.getByText("100%")).toBeVisible();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/backtests", expect.objectContaining({ method: "POST" })));
    fireEvent.click(screen.getByRole("button", { name: "Configuration" }));
    expect(screen.getByRole("heading", { name: "Setup checklist" })).toBeVisible();
    expect(screen.getByText("6/6 ready")).toBeVisible();
    expect(screen.getByRole("link", { name: /Open rate settings/ })).toHaveAttribute("href", "/system/rates");
    expect(screen.getByText("Off-peak electricity pricing")).toBeVisible();
    expect(screen.queryByText("Multi-rate electricity pricing")).not.toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /Review planning settings/ })[0]).toHaveAttribute("href", "#adaptive-settings");
    expect(screen.getByRole("heading", { name: "Adaptive Charging configuration" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Demand Guard configuration" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Review and save" }));
    expect(screen.getByRole("dialog", { name: "Apply Adaptive Charging settings" })).toBeVisible();
    expect(screen.getByText(/control battery charging after the next plan/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save and recalculate" }));
    expect(await screen.findByText(/settings saved.*fresh plan has been queued/i)).toBeVisible();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/config",
        expect.objectContaining({
          method: "PUT",
          body: expect.stringContaining("maximumChargeWatts"),
        }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save Demand Guard" }));
    expect(screen.getByRole("dialog", { name: "Enable Demand Guard" })).toBeVisible();
    expect(screen.getByText(/place the battery in Standby/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Enable protection" }));
    expect(await screen.findByText("Demand Guard settings saved.")).toBeVisible();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/automation-rules/guard-1",
        expect.objectContaining({
          method: "PATCH",
          body: expect.stringContaining("restoreDelaySeconds"),
        }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Plan" }));
    fireEvent.click(screen.getByRole("button", { name: "Recalculate plan" }));
    expect(await screen.findByText("Plan recalculated successfully.")).toBeVisible();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/adaptive-charging/recalculate", expect.objectContaining({ method: "POST" })));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Save period" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/away-periods/away-1", expect.objectContaining({ method: "PATCH" })));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByText("Remove this period?")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/away-periods/away-1", expect.objectContaining({ method: "DELETE" })));

    fireEvent.click(screen.getByRole("button", { name: "Away now" }));
    expect(screen.getByText(/Confirm when you expect to return/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Start Away period" }));
    expect(await screen.findByText(/Away period saved and plan recalculation queued/)).toBeVisible();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/away-periods",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"source":"manual"'),
        }),
      ),
    );
  });

  it("accepts one off-peak rate window as sufficient for Automation", async () => {
    mockApi("succeeded", false, {}, awayPeriods, "en", { rateMode: "offPeak" });
    render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Configuration" }));
    const prerequisite = screen.getByText("Off-peak electricity pricing").closest("li");
    expect(prerequisite).toHaveAttribute("data-ready", "true");
    expect(screen.getByText(/One discounted off-peak window is enough/)).toBeVisible();
  });

  it("restores charging control on Overview with duplicate protection", async () => {
    const api = mockApiWithGuardRestore({ deferred: true });
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    const restore = await screen.findByRole("button", { name: "Return to Auto now" });
    expect(restore).toBeVisible();
    expect(restore).toHaveAttribute("aria-describedby");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();

    fireEvent.click(restore);
    expect(await screen.findByRole("button", { name: "Restoring…" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Restoring…" }));
    expect(api.restoreRequests()).toBe(1);

    await act(async () => {
      api.release();
    });

    expect(await screen.findByRole("button", { name: "Auto restored" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Return to Auto now" })).toBeNull();
    expect(api.fetchMock).toHaveBeenCalledWith("/api/automation-rules/restore", expect.objectContaining({ method: "POST" }));
  });

  it("keeps a failed Demand Guard restoration actionable with the backend error", async () => {
    const api = mockApiWithGuardRestore({ fail: true });
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Return to Auto now" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    fireEvent.click(screen.getByText("Technical details"));
    expect(screen.getByText("Device readback mismatch: expected auto")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry restoration" })).toBeEnabled();
    expect(api.restoreRequests()).toBe(1);
  });

  it("offers the same immediate restoration in Automation Active protections", async () => {
    mockApiWithGuardRestore();
    render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Active protections" })).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: "Return to Auto now" }));
    expect(await screen.findByRole("button", { name: "Auto restored" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Return to Auto now" })).toBeNull();
  });

  it("never offers Demand Guard restoration on Battery", async () => {
    mockApiWithGuardRestore();
    render(
      <MemoryRouter initialEntries={["/battery"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Battery" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Return to Auto now" })).toBeNull();
  });

  it("hides the restore action while the guard is only monitoring", async () => {
    const api = mockApiWithGuardRestore({ triggered: false });
    const overview = render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    await waitFor(() => expect(api.rulesServed()).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: "Return to Auto now" })).toBeNull();
    overview.unmount();

    const automation = render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Active protections" })).toBeVisible();
    expect(await screen.findByText(/headroom before intervention/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Return to Auto now" })).toBeNull();
    automation.unmount();
  });

  it("uses consistent Overview visibility names and direct mobile destinations", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/system/preferences"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Application preferences" })).toBeVisible();
    expect(screen.getByText("Adaptive charging")).toBeVisible();
    expect(screen.getByText("Disaster prep")).toBeVisible();
    expect(screen.getByText("Energy sources")).toBeVisible();
    expect(
      screen.queryByText("Energy Sources", {
        selector: ".widget-visibility-grid span",
      }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Reports" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: /Settings|System/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "More" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
    const result = await screen.findByText("Preferences saved.");
    expect(result.closest(".form-footer")).toContainElement(screen.getByRole("button", { name: "Save preferences" }));
  });

  it("reviews the impact before resuming paused automation", async () => {
    const fetchMock = mockApi("succeeded", true, {
      paused: true,
      pausedUntil: null,
      owner: null,
    });
    render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Paused" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(screen.getByRole("dialog", { name: "Resume Adaptive Charging" })).toBeVisible();
    expect(screen.getByText(/may resume control of battery charging/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume automation" }));
    expect(await screen.findByText(/fresh plan has been queued/i)).toBeVisible();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/adaptive-charging/resume", expect.objectContaining({ method: "POST" })));
  });

  it("resumes Adaptive Charging from the battery strategy after confirmation", async () => {
    const fetchMock = mockApi("succeeded", true);
    const originalFetch = fetchMock.getMockImplementation()!;
    const resumePath = "/api/adaptive-charging/resume";
    const pauseEndsAt = new Date(Date.now() + 60_000).toISOString();
    let paused = true;
    let rejected = true;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith(resumePath)) {
        if (rejected) return { ok: false, status: 503, json: async () => ({ error: "Resume temporarily unavailable" }) } as Response;
        paused = false;
        return { ok: true, status: 200, json: async () => ({ ...adaptiveCharging, paused: false, pausedUntil: null }) } as Response;
      }
      if (String(input).endsWith("/api/status")) {
        return { ok: true, status: 200, json: async () => ({
          ...status,
          batteryStrategy: {
            kind: "manual", title: "Manual control",
            description: paused ? "A manual battery action paused Adaptive Charging." : "The latest direct battery command remains in effect.",
            manualOverride: { active: true, until: paused ? pauseEndsAt : null },
          },
        }) } as Response;
      }
      return originalFetch(input, init);
    });
    render(<MemoryRouter initialEntries={["/battery"]}><AppProviders><App /></AppProviders></MemoryRouter>);

    const resumeLabel = "Resume Adaptive Charging";
    const resume = await screen.findByRole("button", { name: resumeLabel });
    fireEvent.click(resume);
    const dialog = screen.getByRole("dialog", { name: resumeLabel });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fetchMock).not.toHaveBeenCalledWith(resumePath, expect.anything());

    fireEvent.click(resume);
    fireEvent.click(screen.getByRole("button", { name: "Resume automation" }));
    expect(await screen.findByText("Resume temporarily unavailable")).toHaveAttribute("role", "alert");
    await waitFor(() => expect(resume).toBeEnabled());

    rejected = false;
    fireEvent.click(resume);
    fireEvent.click(screen.getByRole("button", { name: "Resume automation" }));
    expect(await screen.findByText("Adaptive Charging resumed. A fresh plan has been queued.")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: resumeLabel })).not.toBeInTheDocument());
    expect(screen.getByText("Until changed")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(resumePath, expect.objectContaining({ method: "POST" }));
    expect(fetchMock).not.toHaveBeenCalledWith("/api/device-commands", expect.objectContaining({ method: "POST" }));
  });

  it.each([
    ["an untimed manual override", "manual", null],
    ["active Disaster Prep", "backup-preparation", new Date(Date.now() + 60_000).toISOString()],
  ])("hides the battery resume control during %s", async (_label, kind, until) => {
    const fetchMock = mockApi("succeeded", true);
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => String(input).endsWith("/api/status")
      ? { ok: true, status: 200, json: async () => ({ ...status, batteryStrategy: {
        ...status.batteryStrategy, kind, title: "Override active", manualOverride: { active: true, until },
      } }) } as Response
      : originalFetch(input, init));
    render(<MemoryRouter initialEntries={["/battery"]}><AppProviders><App /></AppProviders></MemoryRouter>);

    expect(await screen.findByRole("heading", { name: "Override active" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume Adaptive Charging" })).not.toBeInTheDocument();
  });

  it.each([
    [
      "Running",
      {
        paused: false,
        available: true,
        batteryModel: { ...adaptiveCharging.batteryModel, status: "active" },
      },
    ],
    [
      "Degraded",
      {
        paused: false,
        available: false,
        reason: "Forecast service unavailable",
        batteryModel: { ...adaptiveCharging.batteryModel, status: "active" },
      },
    ],
  ])("reports the %s automation master state", async (label, adaptiveOverride) => {
    mockApi("succeeded", true, adaptiveOverride);
    render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: label })).toBeVisible();
  });

  it("extends an active Away period and provides a fast Back home action", async () => {
    const active: AwayPeriod = {
      id: "away-active",
      from: new Date(Date.now() - 60_000).toISOString(),
      until: new Date(Date.now() + 3_600_000).toISOString(),
      status: "active",
      source: "manual",
    };
    const fetchMock = mockApi(
      "succeeded",
      true,
      {},
      {
        periods: [active],
        active,
        next: null,
        state: "away",
        returnBufferMinutes: 30,
      },
    );
    render(
      <MemoryRouter initialEntries={["/automation"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Away now", { selector: "strong" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Extend" }));
    fireEvent.change(screen.getByLabelText("Away until"), {
      target: { value: localDateTimeForTest(new Date(Date.now() + 7_200_000)) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save extension" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/away-periods/away-active/extend", expect.objectContaining({ method: "POST" })));
    fireEvent.click(screen.getByRole("button", { name: "Back home" }));
    expect(await screen.findByText(/Home state restored/)).toBeVisible();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/away-periods/away-active/back-home", expect.objectContaining({ method: "POST" })));
  });

  it("keeps physical battery changes behind review and reports verified completion", async () => {
    const fetchMock = mockApi();
    render(
      <MemoryRouter initialEntries={["/battery"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "Battery" })).toBeVisible();
    expect(
      await screen.findByRole("img", {
        name: /battery power and state of charge/,
      }),
    ).toBeVisible();
    expect(screen.getByRole("heading", { name: "Device-managed operation" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Charge" }));
    expect(screen.getByRole("dialog", { name: "Start manual charging" })).toBeVisible();
    expect(screen.getByText(/pause Adaptive Charging/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Send command" }));

    expect(await screen.findByText(/device state was verified/i)).toBeVisible();
    expect(screen.getByText("Request sent").closest("li")).toHaveAttribute("data-state", "complete");
    expect(screen.getByText("Device acknowledged").closest("li")).toHaveAttribute("data-state", "complete");
    expect(screen.getByText("Fresh readback verified").closest("li")).toHaveAttribute("data-state", "complete");
    expect(screen.getByText("Activity recorded").closest("li")).toHaveAttribute("data-state", "complete");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/device-commands", expect.objectContaining({ method: "POST" })));
    fireEvent.click(screen.getByRole("button", { name: "Close receipt" }));
    fireEvent.click(screen.getByRole("link", { name: "Schedules" }));
    expect(await screen.findByRole("heading", { name: "Battery schedules" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Seven-day plan" })).toBeVisible();
    expect(screen.getAllByText("Overnight Eco").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Conflicts with another enabled schedule/)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /Review schedule/ }));
    expect(screen.getByText(/^Review:/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Confirm schedule" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/schedules", expect.objectContaining({ method: "POST" })));
    fireEvent.click(screen.getByRole("link", { name: "Disaster Prep" }));
    expect(await screen.findByRole("heading", { name: "Disaster Prep", level: 1 })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(screen.getByRole("dialog", { name: "Start Disaster Prep" })).toBeVisible();
    expect(screen.getByText(/temporary changes are reversed/i)).toBeVisible();
  });

  it("never presents a readback mismatch as command success", async () => {
    mockApi("mismatched");
    render(
      <MemoryRouter initialEntries={["/battery"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    await screen.findByRole("heading", { name: "Battery" });
    fireEvent.click(screen.getByRole("button", { name: "Charge" }));
    fireEvent.click(screen.getByRole("button", { name: "Send command" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/readback did not match/i);
    expect(screen.queryByText(/device state was verified/i)).not.toBeInTheDocument();
    expect(screen.getByText("Device acknowledged").closest("li")).toHaveAttribute("data-state", "complete");
    expect(screen.getByText("Fresh readback verified").closest("li")).toHaveAttribute("data-state", "muted");
    expect(screen.getByRole("button", { name: "Close receipt" })).toBeEnabled();
  });

  it("saves everyday controls directly and clearly confirms success", async () => {
    const fetchMock = mockApi();
    render(
      <MemoryRouter initialEntries={["/battery"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    await screen.findByRole("heading", { name: "Battery" });
    fireEvent.change(screen.getByLabelText("Minimum reserve"), {
      target: { value: "30" },
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(/saved and verified on the battery/i)).toBeVisible();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/device-commands",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("discharge-limit"),
        }),
      ),
    );
  });

  it("makes schedule suspension explicit while Adaptive Charging is enabled", async () => {
    mockApi("succeeded", true);
    render(
      <MemoryRouter initialEntries={["/battery/schedules"]}>
        <AppProviders>
          <App />
        </AppProviders>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Schedules are disabled while Adaptive Charging is on/)).toBeVisible();
    expect(screen.getAllByText("Paused by Adaptive Charging")).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Review schedule/ })).toBeDisabled();
    expect(screen.getAllByRole("button", { name: "Disable" })[0]).toBeDisabled();
    expect(screen.getByText("No scheduled changes in the next seven days.")).toBeVisible();
  });

  it("keeps five direct destinations in phone navigation", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/reports"]}>
        <AppProviders><App /></AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
    expect(screen.getAllByRole("navigation", { name: "Primary" }).at(-1)?.querySelectorAll("a")).toHaveLength(5);
    const mobileNav = screen.getAllByRole("navigation", { name: "Primary" }).at(-1)!;
    expect(mobileNav.querySelector('a[href="/"]')).toHaveTextContent("Home");
    expect(mobileNav.querySelector('a[href="/reports"]')).toHaveTextContent("Reports");
    expect(mobileNav.querySelector('a[href="/system"]')).toHaveTextContent("Settings");
  });

  it("provides focused Ene-Farm historical reporting", async () => {
    mockApi();
    render(
      <MemoryRouter initialEntries={["/reports"]}>
        <AppProviders><App /></AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Ene-Farm" }));
    expect(await screen.findByRole("heading", { name: "Ene-Farm Activity" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Ene-Farm detail" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Power flows and storage" })).not.toBeInTheDocument();
  });

  it("keeps slow daily summaries in a loading state instead of showing false zeroes", async () => {
    mockApi();
    const baseFetch = globalThis.fetch;
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/history?")) await summaryGate;
      return baseFetch(input, init);
    }));
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppProviders><App /></AppProviders>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Loading source composition…")).toBeVisible();
    expect(screen.getByText("Loading today's energy outcomes…")).toBeVisible();
    expect(screen.queryByText("Est. solar saving", { selector: "dt" })).not.toBeInTheDocument();
    releaseSummary();
    expect(await screen.findByText("Est. solar saving", { selector: "dt" })).toBeVisible();
  });
});
