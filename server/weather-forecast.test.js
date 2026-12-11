'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rainForecastToday } = require('./weather-forecast');

const reading = (date, pop) => ({ dt: Date.parse(date) / 1000, pop });

test('today includes later slots from today and excludes tomorrow and elapsed slots', () => {
  const forecast = { list: [
    reading('2026-11-24T06:00:00Z', 0.9),
    reading('2026-11-24T09:00:00Z', 0.15),
    reading('2026-11-24T12:00:00Z', 0.2),
    reading('2026-11-24T15:00:00Z', 0.1),
    reading('2026-11-24T18:00:00Z', 0.15),
    reading('2026-11-24T21:00:00Z', 0.45),
    reading('2026-11-25T00:00:00Z', 0.95)
  ] };
  assert.deepEqual(rainForecastToday(forecast, Date.parse('2026-11-24T07:30:00Z')), {
    rainProbability: 45,
    rainForecastDate: '2026-11-24',
    rainForecastTimeZone: 'Europe/Lisbon'
  });
});

test('the date follows the configured location through the Lisbon summer midnight boundary', () => {
  const now = Date.parse('2026-07-18T22:56:00Z');
  const forecast = { list: [
    reading('2026-07-18T22:59:00Z', 0.02),
    reading('2026-07-18T23:00:00Z', 0.84)
  ] };
  const local = rainForecastToday(forecast, now, 'Europe/Lisbon');
  assert.equal(local.rainProbability, 2);
  assert.equal(local.rainForecastDate, '2026-07-18');
  const nextDay = rainForecastToday(forecast, Date.parse('2026-07-18T23:00:00Z'), 'Europe/Lisbon');
  assert.equal(nextDay.rainProbability, 84);
  assert.equal(nextDay.rainForecastDate, '2026-07-19');
});

test('no forecast is distinct from a valid zero percent reading', () => {
  const now = Date.parse('2026-11-24T20:00:00Z');
  const invalid = { list: [null, { pop: 0.8 }, reading('2026-11-24T21:00:00Z', 88), reading('2026-11-25T00:00:00Z', 1)] };
  assert.equal(rainForecastToday(invalid, now).rainProbability, null);
  const dry = { list: [...invalid.list, reading('2026-11-24T21:00:00Z', 0)] };
  assert.equal(rainForecastToday(dry, now).rainProbability, 0);
});
