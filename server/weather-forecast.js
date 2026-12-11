'use strict';

const DEFAULT_TIME_ZONE = 'Europe/Lisbon';
const NEXT_DAY_LIMIT_MS = 26 * 60 * 60 * 1000;

function calendarFormatter(timeZone) {
  const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
  try {
    return new Intl.DateTimeFormat('en-CA', { ...options, timeZone: timeZone || DEFAULT_TIME_ZONE });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new Intl.DateTimeFormat('en-CA', { ...options, timeZone: DEFAULT_TIME_ZONE });
  }
}

function localDate(formatter, timestamp) {
  const parts = Object.fromEntries(formatter.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Highest published 3-hour precipitation estimate remaining on the local date. */
function rainForecastToday(forecast, now = Date.now(), timeZone = DEFAULT_TIME_ZONE) {
  const formatter = calendarFormatter(timeZone);
  const rainForecastDate = localDate(formatter, now);
  let peak = null;
  for (const item of Array.isArray(forecast?.list) ? forecast.list : []) {
    if (!Number.isSafeInteger(item?.dt) || !Number.isFinite(item.pop) || item.pop < 0 || item.pop > 1) continue;
    const timestamp = item.dt * 1000;
    if (timestamp < now || timestamp > now + NEXT_DAY_LIMIT_MS || localDate(formatter, timestamp) !== rainForecastDate) continue;
    peak = peak === null ? item.pop : Math.max(peak, item.pop);
  }
  return {
    rainProbability: peak === null ? null : Math.round(peak * 100),
    rainForecastDate,
    rainForecastTimeZone: formatter.resolvedOptions().timeZone
  };
}

module.exports = { rainForecastToday };
