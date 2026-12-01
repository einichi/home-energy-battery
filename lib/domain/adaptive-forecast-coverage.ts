import type { ApplicationConfig } from "../contracts/configuration.js";
import type { SolarForecast } from "./solar-forecast.js";
import { planningSunsetWithDiscountedWindow } from "./solar-forecast.js";
import { discountedBandOccurrences, discountedHorizonEndMs } from "./tariffs.js";

type TariffConfig = Pick<ApplicationConfig, "rateBands" | "standardRateYenPerKwh">;

/** Coverage must reach the next recharge opportunity after the target sunset.
 * Otherwise a truncated forecast would underestimate the energy needed between
 * charging windows. Freshness alone cannot establish this.
 */
export function adaptiveForecastCoverage(config: TariffConfig, forecast: Partial<Pick<SolarForecast, "hours" | "days">> | null | undefined, now = new Date()) {
  const hours = forecast?.hours ?? [];
  const endMs = Date.parse(hours.at(-1)?.timestamp ?? "");
  const availableThrough = Number.isFinite(endMs) ? new Date(endMs).toISOString() : null;
  const sunset = planningSunsetWithDiscountedWindow(config, { days: forecast?.days ?? [] }, now);
  const sunsetEnd = sunset ? discountedHorizonEndMs(config, sunset.timestamp) : NaN;
  const nextWindow = discountedBandOccurrences(config, now, 72 * 3_600_000)
    .find((window) => Date.parse(window.start) >= sunsetEnd);
  const requiredMs = nextWindow ? Date.parse(nextWindow.start) : sunsetEnd;
  const requiredThrough = Number.isFinite(requiredMs) ? new Date(requiredMs).toISOString() : null;
  const validHours = hours.length >= 2 && Date.parse(hours[0].timestamp) <= now.getTime()
    && hours.every((hour, index) => Number.isFinite(Date.parse(hour.timestamp))
      && Number.isFinite(hour.tiltedIrradianceWm2) && hour.tiltedIrradianceWm2 >= 0
      && (index === 0 || Date.parse(hour.timestamp) - Date.parse(hours[index - 1].timestamp) === 3_600_000));
  let reason: string | null = null;
  if (!validHours || endMs <= now.getTime()) {
    reason = "Solar forecast does not contain continuous hourly coverage beyond the current time.";
  } else if (!sunset || !nextWindow) {
    reason = "Solar forecast does not cover a target sunset and the following discounted charging opportunity.";
  } else if (endMs < requiredMs) {
    reason = `Solar forecast is available through ${availableThrough}, but planning requires coverage through ${requiredThrough}, the next discounted charging opportunity after the target sunset.`;
  }
  return { available: reason === null, availableThrough, requiredThrough, reason };
}

export function coverageRefreshDue(config: TariffConfig, forecast: SolarForecast | null, now: Date, normalRefreshMs: number): boolean {
  if (!forecast) return true;
  const age = now.getTime() - Date.parse(forecast.fetchedAt);
  if (!Number.isFinite(age) || age >= normalRefreshMs) return true;
  // Seek a longer model run before losing usable coverage, without fetching
  // every automation tick when the provider still has only a short run.
  return age >= 15 * 60_000
    && !adaptiveForecastCoverage(config, forecast, new Date(now.getTime() + normalRefreshMs)).available;
}
