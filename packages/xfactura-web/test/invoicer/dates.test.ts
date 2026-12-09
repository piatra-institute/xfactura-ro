/// <reference types="bun" />
import { expect, test } from 'bun:test';
import { pickedDayInstant, pickerDay, romanianDate } from '../../logic/dates';

/** Runs with the process in a timezone, as a browser there would. */
function inZone(zone: string, run: () => void) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

/** A local date's year, month and day, as a calendar shows it. */
const shown = (date: Date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()];

test('a day picked in a calendar is stored as that day in Romania, east or west of it', () => {
  for (const zone of ['Asia/Tokyo', 'America/New_York', 'Europe/Bucharest', 'UTC'])
    inZone(zone, () => {
      // The calendar hands over local midnight: in Tokyo still 30 September in Romania.
      const picked = new Date(2026, 9, 1);
      const instant = pickedDayInstant(picked)!;
      expect(romanianDate(instant)).toBe('01.10.2026');
      expect(shown(pickerDay(instant)!)).toEqual([2026, 10, 1]);
    });
  inZone('Asia/Tokyo', () => {
    expect(romanianDate(new Date(2026, 9, 1).getTime())).toBe('30.09.2026');
  });
});

test('a calendar opens a stored instant on its Romanian day, whatever the browser timezone', () => {
  // As older builds stored them: 1 October at 00:30 and 31 October at 20:30 in Romania.
  const issued = Date.parse('2026-09-30T21:30:00Z');
  const due = Date.parse('2026-10-31T18:30:00Z');
  inZone('America/New_York', () => {
    expect(shown(new Date(issued))).toEqual([2026, 9, 30]);
    expect(shown(pickerDay(issued)!)).toEqual([2026, 10, 1]);
    expect(shown(pickerDay(due)!)).toEqual([2026, 10, 31]);
  });
  inZone('Asia/Tokyo', () => {
    expect(shown(new Date(due))).toEqual([2026, 11, 1]);
    expect(shown(pickerDay(issued)!)).toEqual([2026, 10, 1]);
    expect(shown(pickerDay(due)!)).toEqual([2026, 10, 31]);
  });
});

test('a value that is no date shows nothing rather than stopping the list or the PDF', () => {
  expect(romanianDate(Number.NaN)).toBe('');
  expect(romanianDate(0)).toBe('');
  expect(pickerDay(undefined)).toBeUndefined();
});
