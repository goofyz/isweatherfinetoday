import { DateTime } from 'luxon';
import { URL_HOUR_FORECAST_SOURCE } from '../config.js';
import { getJson } from '../request-helper.js';
import logger from '../logger.js';
import { setHourForecast, getHourForecast, deleteCacheByPattern } from '../redis-client.js';
import { toDouble, toInt } from '../helpers.js';

const HK = 'Asia/Hong_Kong';
const MAX_HOURS_MS = 2 * 24 * 60 * 60 * 1000;
const ALL = ['cch', 'hka', 'hko', 'hks', 'jkb', 'lfs', 'pen', 'sek', 'sha', 'skg', 'tkl', 'tpo', 'tun', 'ty1', 'wgl', 'ssh'];

async function fetchJsonForCode(code) {
  const url = URL_HOUR_FORECAST_SOURCE.replace('%{code}', code.toUpperCase());
  return getJson(url);
}

function parseLastModified(ts) {
  const s = String(ts ?? '').trim();
  if (!s || s.length < 14) return DateTime.now().setZone('Asia/Hong_Kong');
  return DateTime.fromFormat(s, 'yyyyMMddHHmmss', { zone: 'Asia/Hong_Kong' });
}

function extractDayForecast(json) {
  const dayData = [];
  const currentMidnight = DateTime.now().setZone('Asia/Hong_Kong').startOf('day');
  const list = json?.DailyForecast ?? [];
  for (const f of list) {
    const day = toInt(f.ForecastDate);
    const data = { day, rain: String(f.ForecastChanceOfRain ?? ''), weather: String(f.ForecastDailyWeather ?? '') };
    const dayInDate = DateTime.fromFormat(String(day), 'yyyyMMdd', { zone: 'Asia/Hong_Kong' }).startOf('day');
    if (dayInDate >= currentMidnight && dayInDate <= currentMidnight.plus({ days: 3 })) dayData.push(data);
  }
  return { daily: [...dayData].sort((a, b) => a.day - b.day) };
}

function parseForecastHourToLuxon(raw) {
  const s = String(raw);
  let dt;
  if (s.length === 12) dt = DateTime.fromFormat(`${s}+08:00`, 'yyyyMMddHHmmZZ');
  else if (s.length <= 11) dt = DateTime.fromFormat(`${s.padEnd(10, '0')}+08:00`, 'yyyyMMddHHZZ');
  else dt = DateTime.fromFormat(`${s}+08:00`, 'yyyyMMddHHmmssZZ');
  if (!dt?.isValid) return null;
  return dt;
}

function isValidWeather(w) {
  const s = String(w ?? '').trim();
  return s !== '' && s !== '0';
}

function latestSavedWeatherAtOrBefore(savedWeather, hour) {
  let bestHour = -Infinity;
  let bestWeather = null;
  for (const [savedHour, w] of savedWeather) {
    if (savedHour <= hour && savedHour > bestHour) {
      bestHour = savedHour;
      bestWeather = w;
    }
  }
  return bestWeather;
}

function extractHourForecast(json, previousHourly = []) {
  const allForecastData = [];
  const currentTime = DateTime.now().setZone('Asia/Hong_Kong');
  const list = json?.HourlyWeatherForecast ?? [];

  const savedWeather = new Map();
  for (const p of Array.isArray(previousHourly) ? previousHourly : []) {
    if (p && isValidWeather(p.weather)) savedWeather.set(p.hour, String(p.weather));
  }

  // ForecastWeather is only on some hours (about every 3 hours). Carry it forward.
  // Resolve weather from earlier hours only (never from a later hour):
  // 1) fresh ForecastWeather
  // 2) carried value from an earlier hour in this pass
  // 3) nearest saved Redis weather at or before this hour
  // 4) leave as "0"
  let weather = 0;
  const firstHour = list.length ? toInt(list[0].ForecastHour) : null;
  if (firstHour != null) {
    const seed = latestSavedWeatherAtOrBefore(savedWeather, firstHour);
    if (seed != null) weather = seed;
  }

  for (const f of list) {
    const hourRaw = f.ForecastHour;
    const hour = toInt(hourRaw);
    if (f.ForecastWeather != null) weather = f.ForecastWeather;
    else if (!isValidWeather(weather)) {
      const saved = latestSavedWeatherAtOrBefore(savedWeather, hour);
      if (saved != null) weather = saved;
    }
    const data = {
      hour,
      temperature: toDouble(f.ForecastTemperature),
      humidity: toDouble(f.ForecastRelativeHumidity),
      wind_direction: toInt(f.ForecastWindDirection),
      wind_speed: toDouble(f.ForecastWindSpeed),
      weather: String(weather),
    };
    const hourInDate = parseForecastHourToLuxon(String(hourRaw));
    if (!hourInDate) continue;
    const endRange = currentTime.plus({ milliseconds: MAX_HOURS_MS });
    if (hourInDate > currentTime && hourInDate <= endRange) allForecastData.push(data);
  }

  return { hourly: [...allForecastData].sort((a, b) => a.hour - b.hour) };
}

async function updateData(code) {
  // console.log(`Weather.Hour.Forecast - get ${code} hour data`);
  let json;
  try {
    json = await fetchJsonForCode(code);
  } catch (e) {
    logger.error('hour_forecast_fetch', code, e);
    return;
  }

  let previous = null;
  try {
    previous = await getHourForecast(code);
  } catch (e) {
    logger.error('hour_forecast_read_previous', code, e);
  }

  const allHourForecast = extractHourForecast(json, previous?.hourly);
  const allDayForecast = extractDayForecast(json);

  const allData = {
    updated_at: parseLastModified(json.LastModified).toJSDate().toISOString(),
    ...allHourForecast,
    ...allDayForecast,
  };

  await setHourForecast(code, allData);
}

export async function runHourForecastUpdater() {
  logger.info(`Weather.Hour.Forecast - start`);
  for (const code of ALL) await updateData(code);
  await deleteCacheByPattern('api:hour_forecast*');
  logger.info(`Weather.Hour.Forecast - end`);
}
