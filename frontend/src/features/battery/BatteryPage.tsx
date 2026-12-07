import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { NavLink } from "react-router-dom";
import { useCommandLifecycle } from "../../app/providers";
import { resumeAdaptiveCharging } from "../../api/automation";
import {
  createSchedule,
  deleteSchedule,
  getBackupPreparation,
  getCommandReceipts,
  getDeviceCommand,
  getSchedules,
  setBackupPreparation,
  startBatteryAction,
  updateSchedule,
} from "../../api/battery";
import type { BatteryAction } from "../../api/battery";
import type { BackupPreparation, BatterySchedule, CommandReceipt } from "../../api/contracts";
import type { DeviceCommand } from "../../api/commands";
import { BatteryReadingNotice } from "../../components/BatteryReadingNotice";
import { CombinedEnergyChart } from "../../components/CombinedEnergyChart";
import type { TimelineOverlay } from "../../components/CombinedEnergyChart";
import { withLatestStatus } from "../../core/energy";
import { useEnergyStatus } from "../../hooks/useEnergyStatus";
import { useHistoryRange } from "../../hooks/useHistoryRange";
import { formatDateTime, formatDateTimesInText, formatMonthDay, formatPercent, formatPower, formatSoc, formatTime, formatWeekdayShort } from "../../core/format";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import { useTranslation } from "react-i18next";
import { useAwayReserve } from "../../hooks/useAwayReserve";
import { AutomationConfirmationDialog } from "../automation/AutomationConfirmationDialog";
import { AwayReserveStatus } from "../automation/AwayReserveControl";

type ReviewCommand = DeviceCommand & {
  action: BatteryAction | "backup-start" | "backup-end";
  payload: Record<string, unknown>;
};

const terminalPhases = new Set(["succeeded", "failed", "timed-out", "mismatched"]);
const actionLabels: Record<string, string> = {
  "vendor-profile": "Charging profile",
  "discharge-limit": "Reserve limit",
  "osaifu-charge-window": "Charge window",
  "osaifu-discharge-window": "Discharge window",
  "set-mode": "Operation mode",
  charge: "Manual charge",
  discharge: "Manual discharge",
};
const sourceLabels: Record<string, string> = {
  manual: "Manual control",
  schedule: "Battery schedule",
  "adaptive-charging": "Adaptive Charging",
  "charging-demand-guard": "Demand Guard",
  "backup-preparation": "Disaster Prep",
};

type EverydaySettings = {
  profile: string;
  reserve: number;
  chargeStart: number;
  chargeEnd: number;
  dischargeStart: number;
  dischargeEnd: number;
};

function sentence(value: unknown) {
  return String(value ?? "unknown").replaceAll("_", " ").replaceAll("-", " ");
}

function requestSummary(receipt: CommandReceipt) {
  const values = Object.entries(receipt.request ?? {}).map(([key, value]) => `${sentence(key)} ${String(value)}`);
  return values.length ? values.join(" · ") : "No additional value";
}

async function runBatteryAction(action: BatteryAction, payload: Record<string, unknown>) {
  const started = await startBatteryAction(action, payload);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const receipt = await getDeviceCommand(started.commandId);
    if (terminalPhases.has(receipt.state)) {
      if (receipt.state !== "succeeded") {
        const error = new Error(receipt.error ?? receipt.message ?? `The command ${sentence(receipt.state)}.`) as Error & { commandState?: string };
        error.commandState = receipt.state;
        throw error;
      }
      return receipt;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const error = new Error("The command did not reach a verified result within 60 seconds.") as Error & { commandState?: string };
  error.commandState = "timed-out";
  throw error;
}

function CommandDialog({ command, close, completed }: {
  command: ReviewCommand;
  close: () => void;
  completed: () => Promise<void>;
}) {
  const { t } = useTranslation("battery");
  const { state, dispatch } = useCommandLifecycle();
  const [liveReceipt, setLiveReceipt] = useState<CommandReceipt | null>(null);
  const active = state.phase !== "idle" ? state.command.id === command.id : false;
  const dialogRef = useDialogFocus<HTMLElement>(close);
  const phase = active ? state.phase : "confirming";
  const pending = ["sending", "acknowledged", "verifying"].includes(phase);
  const run = async () => {
    dispatch({ type: "send" });
    try {
      if (command.action === "backup-start" || command.action === "backup-end") {
        const result = command.action === "backup-start"
        ? await setBackupPreparation(true, command.payload.allowDemandGuard !== false)
        : await setBackupPreparation(false);
        dispatch({ type: "observe", phase: "succeeded", at: result.lastResult?.at ?? new Date().toISOString() });
      } else {
        const started = await startBatteryAction(command.action, command.payload);
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const receipt = await getDeviceCommand(started.commandId);
          setLiveReceipt(receipt);
          if (terminalPhases.has(receipt.state)) {
            dispatch({
              type: "observe",
              phase: receipt.state as "succeeded" | "failed" | "timed-out" | "mismatched",
              message: receipt.error ?? receipt.message ?? undefined,
              at: receipt.completedAt ?? undefined,
            });
            break;
          }
          if (["sending", "acknowledged", "verifying"].includes(receipt.state)) {
            dispatch({ type: "observe", phase: receipt.state as "sending" | "acknowledged" | "verifying" });
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        if (!terminalPhases.has((await getDeviceCommand(started.commandId)).state)) {
          dispatch({ type: "observe", phase: "timed-out", message: "The command did not reach a terminal result within 60 seconds." });
        }
      }
      await completed();
    } catch (reason) {
      const error = reason as Error & { commandState?: string };
      if (error.commandState === "timed-out") dispatch({ type: "timeout", error: error.message });
      else if (error.commandState === "mismatched") dispatch({ type: "mismatch", expected: "requested state", actual: error.message });
      else dispatch({ type: "fail", error: error.message });
      await completed();
    }
  };

  return (
    <div className="modal-backdrop" role="presentation">
      <section className="command-dialog panel" role="dialog" aria-modal="true" aria-labelledby="command-title" ref={dialogRef} tabIndex={-1}>
        <p className="eyebrow">{t("physicalDeviceCommand")}</p>
        <h2 id="command-title">{command.label}</h2>
        <dl className="command-review">
          <div><dt>{t("target")}</dt><dd>{t("storageBattery")}</dd></div>
          <div><dt>{t("requestedChange")}</dt><dd>{requestSummary({ request: command.payload } as CommandReceipt)}</dd></div>
        </dl>
        <p className="impact-note">{command.impact}</p>
        {phase === "confirming" ? (
          <div className="button-row dialog-actions">
            <button className="button secondary" type="button" onClick={close}>{t("cancel")}</button>
            <button className="button primary" type="button" onClick={() => void run()}>{t("sendCommand")}</button>
          </div>
        ) : (
          <>
            <ol className="command-progress" aria-live="polite">
              {[
                ["sending", "Request sent"],
                ["acknowledged", "Device acknowledged"],
                ["verified", "Fresh readback verified"],
                ["recorded", "Activity recorded"],
              ].map(([step, label]) => {
                const eventTypes = new Set(liveReceipt?.events.map((event) => event.type) ?? []);
                const complete = step === "sending" ? eventTypes.has("sending")
                  : step === "acknowledged" ? eventTypes.has("acknowledged")
                    : step === "verified" ? phase === "succeeded"
                      : terminalPhases.has(phase);
                return <li key={step} data-state={complete ? "complete" : terminalPhases.has(phase) ? "muted" : "pending"}>{label}</li>;
              })}
            </ol>
            {phase === "succeeded" ? <p className="command-result success" role="status">{t("commandCompletedAndDeviceStateWasVerified")}</p> : null}
            {phase === "failed" || phase === "timed-out" ? <p className="command-result failure" role="alert">{formatDateTimesInText(state.phase === phase ? state.error : "Command failed")}</p> : null}
            {phase === "mismatched" ? <p className="command-result failure" role="alert">{"" + t("theDeviceAcknowledgedTheRequestButReadbackDidNotMatch") + " "}{state.phase === "mismatched" ? formatDateTimesInText(state.actual) : null}</p> : null}
            {!pending ? <button className="button" type="button" onClick={close}>{t("closeReceipt")}</button> : null}
          </>
        )}
      </section>
    </div>
  );
}

function hourOptions() {
  return Array.from({ length: 24 }, (_, hour) => {
    const label = `${String(hour).padStart(2, "0")}:00`;
    return <option key={hour} value={hour}>{label}</option>;
  });
}

function scheduleNextAt(schedule: BatterySchedule, now = new Date()) {
  if (!schedule.enabled) return null;
  if (schedule.repeat === "once") {
    const value = new Date(schedule.runAt ?? "");
    return Number.isFinite(value.getTime()) && value > now ? value : null;
  }
  if (!/^\d{2}:\d{2}$/.test(schedule.time ?? "")) return null;
  const [hour, minute] = (schedule.time ?? "").split(":").map(Number);
  const days = schedule.days?.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(now);
    candidate.setDate(now.getDate() + offset);
    candidate.setHours(hour, minute, 0, 0);
    if (days.includes(candidate.getDay()) && candidate > now) return candidate;
  }
  return null;
}

function schedulePreviousAt(schedule: BatterySchedule, now = new Date()) {
  if (!schedule.enabled) return null;
  if (schedule.repeat === "once") {
    const value = new Date(schedule.runAt ?? "");
    return Number.isFinite(value.getTime()) && value <= now && value.getTime() >= now.getTime() - 86_400_000 ? value : null;
  }
  if (!/^\d{2}:\d{2}$/.test(schedule.time ?? "")) return null;
  const [hour, minute] = (schedule.time ?? "").split(":").map(Number);
  const days = schedule.days?.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
  for (let offset = 0; offset >= -7; offset -= 1) {
    const candidate = new Date(now);
    candidate.setDate(now.getDate() + offset);
    candidate.setHours(hour, minute, 0, 0);
    if (days.includes(candidate.getDay()) && candidate <= now && candidate.getTime() >= now.getTime() - 86_400_000) return candidate;
  }
  return null;
}

function scheduleRecurrence(schedule: BatterySchedule) {
  if (schedule.repeat === "once") return `Once · ${formatDateTime(schedule.runAt)}`;
  const labels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const days = schedule.days?.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
  return `${days.length === 7 ? "Every day" : days.map((day) => labels[day]).join(", ")} · ${schedule.time}`;
}

function scheduleOccurrencesForDay(schedule: BatterySchedule, day: Date) {
  if (!schedule.enabled) return [];
  const dayStart = new Date(day);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);

  if (schedule.repeat === "once") {
    const occurrence = new Date(schedule.runAt ?? "");
    return Number.isFinite(occurrence.getTime()) && occurrence >= dayStart && occurrence < dayEnd ? [occurrence] : [];
  }
  if (!/^\d{2}:\d{2}$/.test(schedule.time ?? "")) return [];
  const days = schedule.days?.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6];
  if (!days.includes(dayStart.getDay())) return [];
  const [hour, minute] = (schedule.time ?? "").split(":").map(Number);
  const occurrence = new Date(dayStart);
  occurrence.setHours(hour, minute, 0, 0);
  return [occurrence];
}

function ScheduleCalendar({ schedules, conflicts }: { schedules: BatterySchedule[]; conflicts: Set<string> }) {
  const { t } = useTranslation("battery");
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Array.from({ length: 7 }, (_, offset) => {
    const date = new Date(today);
    date.setDate(date.getDate() + offset);
    return date;
  });
  const occurrenceCount = days.reduce((total, day) => total + schedules.reduce(
    (dayTotal, schedule) => dayTotal + scheduleOccurrencesForDay(schedule, day).length,
    0,
  ), 0);

  return (
    <section className="schedule-calendar" aria-labelledby="schedule-calendar-heading">
      <div className="section-heading">
        <div><p className="eyebrow">{t("calendar")}</p><h3 id="schedule-calendar-heading">{t("sevenDayPlan")}</h3></div>
        {occurrenceCount ? <span className="sample-count">{occurrenceCount} {" " + t("planned") + " "}{occurrenceCount === 1 ? "change" : "changes"}</span> : null}
      </div>
      {occurrenceCount ? <><div className="schedule-calendar-scroll">
        <div className="schedule-calendar-grid">
          {days.map((day) => {
            const occurrences = schedules.flatMap((schedule) => scheduleOccurrencesForDay(schedule, day).map((at) => ({ schedule, at })))
              .sort((left, right) => left.at.getTime() - right.at.getTime());
            return (
              <article className="schedule-calendar-day" key={day.toISOString()}>
                <header><strong>{formatWeekdayShort(day)}</strong><span>{formatMonthDay(day)}</span></header>
                <ol>
                  {occurrences.map(({ schedule, at }) => <li key={`${schedule.id}:${at.toISOString()}`} data-conflict={conflicts.has(schedule.id) || undefined}><time dateTime={at.toISOString()}>{formatTime(at)}</time><strong>{schedule.name}</strong><span>{actionLabels[schedule.action] ?? sentence(schedule.action)}</span></li>)}
                </ol>
              </article>
            );
          })}
        </div>
      </div>
      <p className="calendar-note">{t("conflictingTimesAreHighlightedInTheScheduleListBelow")}</p></> : <p className="empty-copy">{t("noScheduledChangesInTheNextSevenDays")}</p>}
    </section>
  );
}

function recurringWindow(startHour: number, endHour: number, label: string, tone: "charge" | "discharge", now = new Date()): TimelineOverlay[] {
  const overlays: TimelineOverlay[] = [];
  for (let offset = -1; offset <= 0; offset += 1) {
    const start = new Date(now);
    start.setDate(now.getDate() + offset);
    start.setHours(startHour, 0, 0, 0);
    const end = new Date(start);
    end.setHours(endHour, 0, 0, 0);
    if (endHour <= startHour) end.setDate(end.getDate() + 1);
    overlays.push({ start: start.toISOString(), end: end.toISOString(), label, tone });
  }
  return overlays;
}

export function BatteryPage({ view = "status" }: { view?: "status" | "schedules" | "backup" }) {
  const { t } = useTranslation("battery");
  const { t: tAutomation } = useTranslation("automation");
  const { config, status, batteryReadings, loadingState, manualRefreshing, refresh } = useEnergyStatus();
  const { reserve: awayReserve, refresh: refreshAwayReserve } = useAwayReserve();
  const { history: batteryHistory, loading: batteryHistoryLoading, refresh: refreshBatteryHistory } = useHistoryRange(24 * 60 * 60_000);
  const { state, dispatch } = useCommandLifecycle();
  const [receipts, setReceipts] = useState<CommandReceipt[]>([]);
  const [schedules, setSchedules] = useState<BatterySchedule[]>([]);
  const [backup, setBackup] = useState<BackupPreparation | null>(null);
  const [backupAllowDemandGuard, setBackupAllowDemandGuard] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewCommand | null>(null);
  const [resumeReview, setResumeReview] = useState(false);
  const [resumeResult, setResumeResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [profile, setProfile] = useState("eco");
  const [reserve, setReserve] = useState(20);
  const [chargeTarget, setChargeTarget] = useState(500);
  const [chargeStart, setChargeStart] = useState(1);
  const [chargeEnd, setChargeEnd] = useState(5);
  const [dischargeStart, setDischargeStart] = useState(7);
  const [dischargeEnd, setDischargeEnd] = useState(23);
  const everydayBaseline = useRef<EverydaySettings | null>(null);
  const everydayDirtyRef = useRef(false);
  const [everydayDirty, setEverydayDirty] = useState(false);
  const [everydaySaving, setEverydaySaving] = useState(false);
  const [everydayResult, setEverydayResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [scheduleName, setScheduleName] = useState("Battery schedule");
  const [scheduleAction, setScheduleAction] = useState<BatteryAction>("set-mode");
  const [scheduleValue, setScheduleValue] = useState("auto");
  const [scheduleRepeat, setScheduleRepeat] = useState<"daily" | "once">("daily");
  const [scheduleDays, setScheduleDays] = useState([0, 1, 2, 3, 4, 5, 6]);
  const [scheduleTime, setScheduleTime] = useState("02:00");
  const [scheduleRunAt, setScheduleRunAt] = useState("");
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleReview, setScheduleReview] = useState(false);

  const loadOperations = useCallback(async () => {
    try {
      const [receiptData, scheduleData, backupData] = await Promise.all([
        getCommandReceipts(), getSchedules(), getBackupPreparation(),
      ]);
      setReceipts(receiptData.receipts);
      setSchedules(scheduleData);
      setBackup(backupData);
      setLoadError(null);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : "Battery operations could not be loaded");
    }
  }, []);

  // API state initializes and refreshes the editable controls on this operational page.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadOperations(); }, [loadOperations]);
  useEffect(() => {
    if (everydayDirtyRef.current) return;
    const previous = everydayBaseline.current ?? { profile: "eco", reserve: 20, chargeStart: 1, chargeEnd: 5, dischargeStart: 7, dischargeEnd: 23 };
    const settings = status?.settings;
    const currentProfile = settings?.mode?.decoded?.mode ?? settings?.mode?.mode ?? status?.energy?.battery?.vendor_profile?.value;
    const nextProfile = currentProfile ? String(currentProfile) : previous.profile;
    const currentReserve = settings?.discharge_limit?.decoded?.percent;
    const nextReserve = typeof currentReserve === "number" ? currentReserve : previous.reserve;
    const currentCharge = settings?.osaifu_charge_window?.decoded;
    const nextChargeStart = typeof currentCharge?.start_hour === "number" ? currentCharge.start_hour : previous.chargeStart;
    const nextChargeEnd = typeof currentCharge?.end_hour === "number" ? currentCharge.end_hour : previous.chargeEnd;
    const currentDischarge = settings?.osaifu_discharge_window?.decoded;
    const nextDischargeStart = typeof currentDischarge?.start_hour === "number" ? currentDischarge.start_hour : previous.dischargeStart;
    const nextDischargeEnd = typeof currentDischarge?.end_hour === "number" ? currentDischarge.end_hour : previous.dischargeEnd;
    setProfile(nextProfile);
    setReserve(nextReserve);
    setChargeStart(nextChargeStart);
    setChargeEnd(nextChargeEnd);
    setDischargeStart(nextDischargeStart);
    setDischargeEnd(nextDischargeEnd);
    everydayBaseline.current = { profile: nextProfile, reserve: nextReserve, chargeStart: nextChargeStart, chargeEnd: nextChargeEnd, dischargeStart: nextDischargeStart, dischargeEnd: nextDischargeEnd };
  }, [status]);

  const battery = status?.energy?.battery;
  const strategy = status?.batteryStrategy;
  const manualOverride = strategy?.manualOverride;
  const canResumeAdaptive = config?.adaptiveCharging?.enabled === true
    && manualOverride?.active === true && Boolean(manualOverride.until)
    && strategy?.kind !== "backup-preparation";
  const schedulesDisabled = config?.adaptiveCharging?.enabled === true;
  const chartSamples = useMemo(() => withLatestStatus(batteryHistory.samples, status), [batteryHistory.samples, status]);
  const host = status?.hosts?.battery ?? config?.batteryHost ?? "Configured storage battery";
  const timelineOverlays = useMemo<TimelineOverlay[]>(() => [
    ...recurringWindow(chargeStart, chargeEnd, `Osaifu charge ${chargeStart}:00–${chargeEnd}:00`, "charge"),
    ...recurringWindow(dischargeStart, dischargeEnd, `Osaifu discharge ${dischargeStart}:00–${dischargeEnd}:00`, "discharge"),
    ...(schedulesDisabled ? [] : schedules).flatMap((schedule) => {
      const previous = schedulePreviousAt(schedule);
      return previous ? [{ start: previous.toISOString(), label: schedule.name, tone: "schedule" as const }] : [];
    }),
  ], [chargeStart, chargeEnd, dischargeStart, dischargeEnd, schedules, schedulesDisabled]);
  const conflictingScheduleIds = useMemo(() => {
    const conflicts = new Set<string>();
    if (schedulesDisabled) return conflicts;
    for (let left = 0; left < schedules.length; left += 1) for (let right = left + 1; right < schedules.length; right += 1) {
      const a = schedules[left];
      const b = schedules[right];
      const sameDailyTime = a.enabled && b.enabled && a.repeat === "daily" && b.repeat === "daily" && a.time === b.time
        && (a.days?.length ? a.days : [0, 1, 2, 3, 4, 5, 6]).some((day) => (b.days?.length ? b.days : [0, 1, 2, 3, 4, 5, 6]).includes(day));
      const sameOnceTime = a.enabled && b.enabled && a.repeat === "once" && b.repeat === "once" && a.runAt === b.runAt;
      if (sameDailyTime || sameOnceTime) { conflicts.add(a.id); conflicts.add(b.id); }
    }
    return conflicts;
  }, [schedules, schedulesDisabled]);
  const openReview = (command: Omit<ReviewCommand, "id" | "target">) => {
    setResumeResult(null);
    const next = { ...command, id: `${command.action}:${Date.now()}`, target: "battery" as const };
    dispatch({ type: "review", command: next });
    setReview(next);
  };
  const closeReview = () => {
    if (["sending", "acknowledged", "verifying"].includes(state.phase)) return;
    dispatch({ type: "reset" });
    setReview(null);
  };
  const completed = async () => {
    refreshAwayReserve();
    refresh();
    refreshBatteryHistory();
    await loadOperations();
  };
  const closeResumeReview = useCallback(() => setResumeReview(false), []);
  const resume = async () => {
    try {
      await resumeAdaptiveCharging();
      setResumeResult({ ok: true, message: tAutomation("adaptiveChargingResumed") });
    } catch (reason) {
      setResumeResult({ ok: false, message: reason instanceof Error ? formatDateTimesInText(reason.message) : tAutomation("adaptiveChargingResumeFailed") });
    } finally {
      refresh();
    }
  };
  const changeEverydaySetting = (change: () => void) => {
    everydayDirtyRef.current = true;
    change();
    setEverydayDirty(true);
    setEverydayResult(null);
  };
  const saveEverydayControls = async () => {
    const baseline = everydayBaseline.current;
    if (!baseline || !everydayDirty) return;
    const current: EverydaySettings = { profile, reserve, chargeStart, chargeEnd, dischargeStart, dischargeEnd };
    const changes: Array<{ action: BatteryAction; payload: Record<string, unknown> }> = [];
    if (current.profile !== baseline.profile) changes.push({ action: "vendor-profile", payload: { mode: current.profile } });
    if (current.reserve !== baseline.reserve) changes.push({ action: "discharge-limit", payload: { percent: current.reserve } });
    if (current.chargeStart !== baseline.chargeStart || current.chargeEnd !== baseline.chargeEnd) changes.push({ action: "osaifu-charge-window", payload: { startHour: current.chargeStart, endHour: current.chargeEnd } });
    if (current.dischargeStart !== baseline.dischargeStart || current.dischargeEnd !== baseline.dischargeEnd) changes.push({ action: "osaifu-discharge-window", payload: { startHour: current.dischargeStart, endHour: current.dischargeEnd } });
    setResumeResult(null);
    setEverydaySaving(true);
    setEverydayResult(null);
    try {
      for (const change of changes) await runBatteryAction(change.action, change.payload);
      everydayBaseline.current = current;
      everydayDirtyRef.current = false;
      setEverydayDirty(false);
      setEverydayResult({ ok: true, message: `${changes.length} ${changes.length === 1 ? "change" : "changes"} saved and verified on the battery.` });
      await completed();
    } catch (reason) {
      setEverydayResult({ ok: false, message: formatDateTimesInText(reason instanceof Error ? reason.message : "The changes could not be verified.") });
      await loadOperations();
    } finally {
      setEverydaySaving(false);
    }
  };
  const schedulePayload = useMemo<Record<string, unknown>>(() => {
    if (scheduleAction === "set-mode" || scheduleAction === "vendor-profile") return { mode: scheduleValue };
    if (scheduleAction === "discharge-limit") return { percent: Number(scheduleValue) || 20 };
    if (scheduleAction === "charge" || scheduleAction === "discharge") return { targetWh: Number(scheduleValue) || 500 };
    if (scheduleAction === "osaifu-discharge-window") return { startHour: dischargeStart, endHour: dischargeEnd };
    return { startHour: chargeStart, endHour: chargeEnd };
  }, [scheduleAction, scheduleValue, chargeStart, chargeEnd, dischargeStart, dischargeEnd]);
  const submitSchedule = async (event: FormEvent) => {
    event.preventDefault();
    if (schedulesDisabled) return;
    if (!scheduleReview) {
      setScheduleReview(true);
      return;
    }
    setScheduleBusy(true);
    try {
      await createSchedule({
        name: scheduleName,
        action: scheduleAction,
        payload: schedulePayload,
        repeat: scheduleRepeat,
        ...(scheduleRepeat === "daily" ? { days: scheduleDays, time: scheduleTime } : { runAt: scheduleRunAt }),
        enabled: true,
      });
      setScheduleReview(false);
      setLoadError(null);
      await loadOperations();
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Schedule could not be saved");
    } finally {
      setScheduleBusy(false);
    }
  };
  const scheduleTimingSummary = scheduleRepeat === "daily"
    ? t("at {time} on {days}", { time: scheduleTime, days: scheduleDays.map((day) => t(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day])).join(", ") })
    : t("once at {date}", { date: formatDateTime(scheduleRunAt) });
  const scheduleReviewText = t("{name} will run {action} with {values} {timing}.", {
    name: scheduleName,
    action: actionLabels[scheduleAction] ?? sentence(scheduleAction),
    values: Object.values(schedulePayload).join(" → "),
    timing: scheduleTimingSummary,
  });

  return (
    <main className="page battery-page">
      <header className="page-heading">
        <div><p className="eyebrow">{t("operate")}</p><h1>{t(view === "status" ? "Battery" : view === "schedules" ? "Battery schedules" : "Disaster Prep")}</h1><p>{t(view === "status" ? "Status, deliberate controls, and verified outcomes." : view === "schedules" ? "Plan recurring or one-time changes and review execution results." : "Temporarily prioritize stored energy so the battery is ready for an outage.")}</p></div>
        <span className="live-state"><i />{t(status ? "Device {value}" : sentence(loadingState), { value: t(host) })}</span>
      </header>
      <nav className="battery-navigation" aria-label={t("batterySections")}><NavLink to="/battery" end>{t("statusControl")}</NavLink><NavLink to="/battery/schedules">{t("schedules")}</NavLink><NavLink to="/battery/backup">{t("disasterPrep")}</NavLink></nav>
      <AwayReserveStatus reserve={awayReserve} link />
      {backup?.active ? <div className="backup-banner" role="status">{"" + t("disasterPrepIsActiveProfile") + " "}{sentence(backup.currentProfile)}</div> : null}
      {loadError ? <div className="status-banner" role="alert">{loadError}</div> : null}

      {view === "status" ? <>
      <section className="battery-hero panel">
        <div>
          <p className="eyebrow">{t("currentState")}</p>
          <strong className="battery-soc">{formatSoc(batteryReadings?.soc?.value ?? null)}</strong>
          <BatteryReadingNotice reading={batteryReadings?.soc} />
          <p>{t("{state} · {power}", { state: sentence(batteryReadings?.workingStatus?.value), power: formatPower(battery?.instant_power?.value ?? null) })}
            <BatteryReadingNotice reading={batteryReadings?.workingStatus} />
          </p>
        </div>
        {batteryReadings?.socError ? <p className="status-banner" role="alert">{batteryReadings.socError}</p> : null}
        <dl className="battery-state-grid">
          <div><dt>{t("verifiedOperationMode")}</dt><dd>{sentence(batteryReadings?.operationMode?.value)}<BatteryReadingNotice reading={batteryReadings?.operationMode} /></dd></div>
          <div><dt>{t("chargingProfile")}</dt><dd>{sentence(batteryReadings?.profile?.value)}<BatteryReadingNotice reading={batteryReadings?.profile} /></dd></div>
          <div><dt>{t("reserve")}</dt><dd>{formatPercent(batteryReadings?.reserve?.value)}<BatteryReadingNotice reading={batteryReadings?.reserve} /></dd></div>
          <div><dt>{t("latestContact")}</dt><dd>{batteryReadings?.lastContactAt ? formatTime(batteryReadings.lastContactAt) : t("common:Unavailable")}</dd></div>
        </dl>
      </section>

      <section className="panel strategy-panel">
        <div><p className="eyebrow">{t("currentStrategy")}</p><h2>{t(strategy?.title ?? "Determining ownership")}</h2><p>{formatDateTimesInText(t(strategy?.description ?? "Waiting for current automation and override state."))}</p></div>
        <div className="strategy-actions">
          {manualOverride?.active ? <strong>{manualOverride.until ? t("manualOverrideUntil", { time: formatDateTime(manualOverride.until) }) : t("manualOverrideUntilChanged")}</strong> : <span>{t("noManualOverride")}</span>}
          {canResumeAdaptive ? <button className="button primary" type="button" disabled={manualRefreshing || everydaySaving || resumeReview} onClick={() => { setResumeReview(true); setResumeResult(null); }}>{tAutomation("resumeAdaptiveCharging")}</button> : null}
          {resumeResult ? <span className={`inline-save-result ${resumeResult.ok ? "success" : "failure"}`} role={resumeResult.ok ? "status" : "alert"}>{resumeResult.message}</span> : null}
        </div>
      </section>
      {resumeReview ? <AutomationConfirmationDialog confirmation={{ title: tAutomation("resumeAdaptiveCharging"), impact: tAutomation("resumeAdaptiveChargingImpact"), confirmLabel: tAutomation("confirmResumeAutomation"), run: resume }} close={closeResumeReview} /> : null}

      <section className="panel battery-timeline-panel">
        <div className="history-toolbar"><div><p className="eyebrow">{t("last24Hours")}</p><h2>{t("batteryPowerStateOfChargeAndPlannedWindows")}</h2></div><button className="quiet-button" type="button" onClick={refreshBatteryHistory}>{t("refresh")}</button></div>
        {batteryHistoryLoading && !chartSamples.length ? <div className="chart-empty">{t("loadingBatteryHistory")}</div> : <CombinedEnergyChart samples={chartSamples} selected={["batteryPowerW", "stateOfChargePercent"]} reservePercent={reserve} overlays={timelineOverlays} label="Last 24 hours of battery power and state of charge with reserve and command windows" />}
      </section>

      <div className="battery-workspace">
        <section className="panel control-panel">
          <div className="section-heading"><div><p className="eyebrow">{t("everydayControls")}</p><h2>{t("profileAndReserve")}</h2></div></div>
          <label className="field"><span>{t("chargingProfile")}</span><select value={profile} onChange={(event) => changeEverydaySetting(() => setProfile(event.target.value))}><option value="eco">{t("eco")}</option><option value="osaifu">{t("osaifu")}</option><option value="backup">{t("backup")}</option></select></label>
          <label className="field"><span>{t("minimumReserve")}</span><select value={reserve} onChange={(event) => changeEverydaySetting(() => setReserve(Number(event.target.value)))}>{Array.from({ length: 11 }, (_, step) => { const label = `${step * 10}%`; return <option key={step} value={step * 10}>{label}</option>; })}</select></label>
          <details className="advanced-controls"><summary>{t("osaifuTimeWindows")}</summary>
            <div className="window-row"><span>{t("charge")}</span><select aria-label="Charge start" value={chargeStart} onChange={(event) => changeEverydaySetting(() => setChargeStart(Number(event.target.value)))}>{hourOptions()}</select><span>{t("to")}</span><select aria-label="Charge end" value={chargeEnd} onChange={(event) => changeEverydaySetting(() => setChargeEnd(Number(event.target.value)))}>{hourOptions()}</select></div>
            <div className="window-row"><span>{t("discharge")}</span><select aria-label="Discharge start" value={dischargeStart} onChange={(event) => changeEverydaySetting(() => setDischargeStart(Number(event.target.value)))}>{hourOptions()}</select><span>{t("to")}</span><select aria-label="Discharge end" value={dischargeEnd} onChange={(event) => changeEverydaySetting(() => setDischargeEnd(Number(event.target.value)))}>{hourOptions()}</select></div>
          </details>
          <button className="button primary" type="button" disabled={!everydayDirty || everydaySaving} onClick={() => void saveEverydayControls()}>{everydaySaving ? "Saving…" : "Save changes"}</button>
          {everydayResult ? <p className={`inline-save-result ${everydayResult.ok ? "success" : "failure"}`} role={everydayResult.ok ? "status" : "alert"}>{formatDateTimesInText(everydayResult.message)}</p> : null}
        </section>

        <section className="panel control-panel manual-panel">
          <div className="section-heading"><div><h2>{t("manualOperation")}</h2></div></div>
          <div className="manual-content"><p className="section-copy">{t("commandsTemporarilyOverrideTheCurrentStrategyAndAreVerifac04d0")}</p>
          <label className="field"><span>{t("optionalEnergyTarget")}</span><div className="input-suffix"><input type="number" min="0" step="100" value={chargeTarget} onChange={(event) => setChargeTarget(Number(event.target.value))} /><span>{t("wh")}</span></div></label>
          <div className="command-grid">
            <button className="button primary" type="button" onClick={() => openReview({ action: "charge", label: "Start manual charging", payload: { targetWh: chargeTarget }, impact: "Manual charging may pause Adaptive Charging and increase grid demand." })}>{t("charge")}</button>
            <button className="button" type="button" onClick={() => openReview({ action: "discharge", label: "Start manual discharging", payload: { targetWh: chargeTarget }, impact: "Manual discharging may pause Adaptive Charging and reduce stored backup energy." })}>{t("discharge")}</button>
            <button className="button" type="button" onClick={() => openReview({ action: "set-mode", label: "Put battery in Standby", payload: { mode: "standby" }, impact: "Standby stops normal charging and discharging until another strategy changes the mode." })}>{t("standby")}</button>
            <button className="button secondary" type="button" onClick={() => openReview({ action: "set-mode", label: "Return battery to Auto", payload: { mode: "auto" }, impact: "Auto returns operation-mode control to the battery after any active override permits it." })}>{t("returnToAuto")}</button>
          </div>
          </div>
        </section>
      </div>
      </> : null}

      {view === "backup" ?
      <section className="panel backup-panel">
        <div className="backup-state"><strong>{t(backup?.active ? "Active" : "Inactive")}</strong><span>{backup?.active ? t("sinceValue", { value: backup.startedAt ? formatDateTime(backup.startedAt) : t("recently") }) : t("normalAutomationCanOperate")}</span></div>
        {!backup?.active ? <label className="guard-choice"><input type="checkbox" checked={backupAllowDemandGuard} onChange={(event) => setBackupAllowDemandGuard(event.target.checked)} /><span>{t("allowDemandGuardToRetainBreakerProtection")}</span></label> : null}
        <button className={`button${backup?.active ? " secondary" : " primary"}`} type="button" onClick={() => openReview({ action: backup?.active ? "backup-end" : "backup-start", label: backup?.active ? "Stop Disaster Prep" : "Start Disaster Prep", payload: { allowDemandGuard: backupAllowDemandGuard, reserve }, impact: backup?.active ? "Stopping restores the battery profile that was active before Disaster Prep began. Adaptive Charging will then recalculate before normal operation resumes." : `Disaster Prep switches the battery to its backup profile and pauses Adaptive Charging so stored energy is prioritized for an outage. ${awayReserve?.ownsReserve ? t("awayReserveBackupImpact", { percent: awayReserve.previousPercent }) : `Your ${reserve}% reserve remains unchanged.`} Demand Guard will ${backupAllowDemandGuard ? "remain available for breaker protection" : "pause"}. All of these temporary changes are reversed when Disaster Prep is stopped.` })}>{t(backup?.active ? "Stop" : "Start")}</button>
      </section> : null}

      {view === "schedules" ?
      <section className="panel schedules-panel">
        <div className="section-heading"><div><p className="eyebrow">{t("plannedChanges")}</p><h2>{t("schedules")}</h2></div><span className="sample-count">{schedules.length} {" " + t("configured") + ""}</span></div>
        {schedulesDisabled ? <div className="automation-disabled-note" role="status"><strong>{t("schedulesAreDisabledWhileAdaptiveChargingIsOn")}</strong><span>{t("yourSavedSchedulesAreRetainedForReferenceButTheyWillNotR77591e")}</span></div> : null}
        <ScheduleCalendar schedules={schedulesDisabled ? [] : schedules} conflicts={conflictingScheduleIds} />
        <form className="schedule-form" onSubmit={(event) => void submitSchedule(event)}>
          <fieldset className="schedule-form-fields" disabled={schedulesDisabled}>
          <label className="field"><span>{t("scheduleName")}</span><input value={scheduleName} onChange={(event) => setScheduleName(event.target.value)} required /></label>
          <label className="field"><span>{t("1When")}</span><span className="paired-fields"><select aria-label="Schedule repeat" value={scheduleRepeat} onChange={(event) => setScheduleRepeat(event.target.value as "daily" | "once")}><option value="daily">{t("daily")}</option><option value="once">{t("once")}</option></select>{scheduleRepeat === "daily" ? <input aria-label="Schedule time" type="time" value={scheduleTime} onChange={(event) => setScheduleTime(event.target.value)} required /> : <input aria-label="Schedule date and time" type="datetime-local" value={scheduleRunAt} onChange={(event) => setScheduleRunAt(event.target.value)} required />}</span></label>
          <label className="field"><span>{t("2Action")}</span><select value={scheduleAction} onChange={(event) => { const action = event.target.value as BatteryAction; setScheduleAction(action); setScheduleValue(action === "vendor-profile" ? "eco" : action === "discharge-limit" ? "20" : action === "charge" || action === "discharge" ? "500" : "auto"); }}><option value="set-mode">{t("operationMode")}</option><option value="vendor-profile">{t("chargingProfile")}</option><option value="discharge-limit">{t("reserveLimit")}</option><option value="osaifu-charge-window">{t("chargeWindow")}</option><option value="osaifu-discharge-window">{t("dischargeWindow")}</option><option value="charge">{t("charge")}</option><option value="discharge">{t("discharge")}</option></select></label>
          <label className="field"><span>{t("3Value")}</span>{scheduleAction === "set-mode" ? <select value={scheduleValue} onChange={(event) => setScheduleValue(event.target.value)} aria-label="Schedule value"><option value="auto">{t("auto")}</option><option value="standby">{t("standby")}</option><option value="charging">{t("charging")}</option><option value="discharging">{t("discharging")}</option></select> : scheduleAction === "vendor-profile" ? <select value={scheduleValue} onChange={(event) => setScheduleValue(event.target.value)} aria-label="Schedule value"><option value="eco">{t("eco")}</option><option value="osaifu">{t("osaifu")}</option><option value="backup">{t("backup")}</option></select> : scheduleAction.includes("window") ? <span className="compact-window">{scheduleAction === "osaifu-charge-window" ? `${chargeStart}:00–${chargeEnd}:00` : `${dischargeStart}:00–${dischargeEnd}:00`}</span> : <input type="number" min="0" step={scheduleAction === "discharge-limit" ? 10 : 100} value={scheduleValue} onChange={(event) => setScheduleValue(event.target.value)} aria-label="Schedule value" />}</label>
          <button className={`button${scheduleReview ? " primary" : ""}`} disabled={scheduleBusy} type="submit">{scheduleBusy ? "Saving…" : scheduleReview ? "Confirm schedule" : "4 · Review schedule"}</button>
          {scheduleRepeat === "daily" ? <fieldset className="schedule-days"><legend>{t("runOn")}</legend>{["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label, day) => <label key={label}><input type="checkbox" checked={scheduleDays.includes(day)} onChange={(event) => setScheduleDays((days) => event.target.checked ? [...days, day].sort() : days.filter((item) => item !== day))} /><span>{label}</span></label>)}</fieldset> : null}
          </fieldset>
        </form>
         {scheduleReview ? <div className="schedule-review-note" role="status"><span><strong>{t("review")}</strong> {scheduleReviewText}</span><button className="quiet-button" type="button" onClick={() => setScheduleReview(false)}>{t("edit")}</button></div> : null}
        <div className="schedule-list">
          {schedules.map((schedule) => { const next = schedulesDisabled ? null : scheduleNextAt(schedule); return <article key={schedule.id}><div><strong>{schedule.name}</strong><span>{t("{action} · {recurrence}", { action: actionLabels[schedule.action] ?? sentence(schedule.action), recurrence: scheduleRecurrence(schedule) })}</span><small>{schedulesDisabled ? "Paused by Adaptive Charging" : `Next run: ${next ? formatDateTime(next) : schedule.enabled ? "No future occurrence" : "Disabled"}`}</small>{schedule.lastResult ? <small data-ok={schedule.lastResult.ok}>{schedule.lastResult.ok ? `Last run succeeded${schedule.lastResult.at ? ` · ${formatDateTime(schedule.lastResult.at)}` : ""}` : formatDateTimesInText(`Last run failed: ${schedule.lastResult.error}`)}</small> : null}{conflictingScheduleIds.has(schedule.id) ? <p className="schedule-conflict">{t("conflictsWithAnotherEnabledScheduleAtThisTime")}</p> : null}</div><div className="button-row"><button className="quiet-button" disabled={schedulesDisabled} title={schedulesDisabled ? "Adaptive Charging must be turned off before changing schedule status" : undefined} type="button" onClick={() => { void updateSchedule(schedule.id, { enabled: !schedule.enabled }).then(loadOperations).catch((error) => setLoadError(error instanceof Error ? error.message : "Schedule could not be updated")); }}>{schedule.enabled ? "Disable" : "Enable"}</button><button className="quiet-button danger" type="button" onClick={() => { void deleteSchedule(schedule.id).then(loadOperations).catch((error) => setLoadError(error instanceof Error ? error.message : "Schedule could not be deleted")); }}>{t("delete")}</button></div></article>; })}
        </div>
      </section> : null}

      <section className="panel receipts-panel">
        <div className="section-heading"><div><p className="eyebrow">{t("auditTrail")}</p><h2>{t("recentCommandReceipts")}</h2></div><button className="quiet-button" type="button" onClick={() => void loadOperations()}>{t("refresh")}</button></div>
        <div className="receipt-list">
          {receipts.map((receipt) => <article key={receipt.commandId}><i data-state={receipt.state} /><div><strong>{actionLabels[receipt.action] ?? sentence(receipt.action)}</strong><span>{t("{summary} · {source}", { summary: requestSummary(receipt), source: sourceLabels[receipt.source] ?? sentence(receipt.source) })}</span><small>{receipt.completedAt || receipt.requestedAt ? formatDateTime(receipt.completedAt ?? receipt.requestedAt) : "Time unavailable"}{receipt.durationMs !== null && receipt.durationMs !== undefined ? ` · ${receipt.durationMs} ms` : ""}</small>{receipt.error ? <p className="receipt-error">{formatDateTimesInText(receipt.error)}</p> : null}</div><b data-state={receipt.state}>{sentence(receipt.state)}</b></article>)}
          {!receipts.length ? <p className="empty-copy">{t("noDeviceCommandsHaveBeenRecordedSinceCommandReceiptsWere184247")}</p> : null}
        </div>
      </section>
      {review ? <CommandDialog command={review} close={closeReview} completed={completed} /> : null}
    </main>
  );
}
