/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import { matchesOption } from '../../components/accounting/ui/fields';
import {
  dateRangeProblem,
  formally,
  formatDateTyping,
  moneyProblem,
  monthProblem,
  readDate,
  writtenWhole,
} from '../../components/accounting/ui/validation';

const format = 'Scrie data ca 17.11.2026.';
const missing = 'Ziua scrisă nu există în calendar; verifică data.';

describe('a date as typed', () => {
  test('a day written d.m.yyyy or dd.mm.yyyy is its ISO date', () => {
    expect(readDate('17.11.2026')).toEqual({ iso: '2026-11-17' });
    expect(readDate('5.1.2026')).toEqual({ iso: '2026-01-05' });
    expect(readDate('05.1.2026')).toEqual({ iso: '2026-01-05' });
    expect(readDate('31.12.2026', { isRequired: true })).toEqual({ iso: '2026-12-31' });
  });

  test('spaces around the date are ignored; inside it they are not', () => {
    expect(readDate('  17.11.2026\t')).toEqual({ iso: '2026-11-17' });
    expect(readDate('\u00a017.11.2026\u00a0')).toEqual({ iso: '2026-11-17' });
    expect(readDate('17. 11.2026')).toEqual({ problem: format });
    expect(readDate('17 11 2026')).toEqual({ problem: format });
  });

  test('an empty field is no date: refused only when one is required', () => {
    expect(readDate('')).toEqual({ iso: null });
    expect(readDate('   ')).toEqual({ iso: null });
    expect(readDate('', { isRequired: true })).toEqual({ problem: 'Completează data.' });
    expect(readDate('  ', { isRequired: true })).toEqual({ problem: 'Completează data.' });
  });

  test('part of a date is refused as it is, never completed', () => {
    for (const partial of ['17', '17.', '17.11', '17.11.', '17.11.2', '17.11.202', '.11.2026'])
      expect(readDate(partial)).toEqual({ problem: format });
  });

  test('nothing is expanded or guessed: digits without dots, a short year, other separators', () => {
    for (const typed of ['17112026', '17.11.26', '17/11/2026', '17-11-2026', '17,11,2026'])
      expect(readDate(typed)).toEqual({ problem: format });
    expect(readDate('117.11.2026')).toEqual({ problem: format });
    expect(readDate('17.11.20266')).toEqual({ problem: format });
  });

  test('a pasted ISO date is refused with the way to write it', () => {
    expect(readDate('2026-11-17')).toEqual({ problem: format });
    expect(readDate('2026-11-17', { isRequired: true })).toEqual({ problem: format });
  });

  test('a day that is not in the calendar is refused, never moved to a real one', () => {
    expect(readDate('31.02.2026')).toEqual({ problem: missing });
    expect(readDate('30.02.2028')).toEqual({ problem: missing });
    expect(readDate('31.04.2026')).toEqual({ problem: missing });
    expect(readDate('31.11.2026')).toEqual({ problem: missing });
    expect(readDate('00.11.2026')).toEqual({ problem: missing });
    expect(readDate('17.00.2026')).toEqual({ problem: missing });
    expect(readDate('17.13.2026')).toEqual({ problem: missing });
    expect(readDate('32.01.2026')).toEqual({ problem: missing });
    expect(readDate('01.01.0000')).toEqual({ problem: missing });
    expect(readDate('31.01.2026')).toEqual({ iso: '2026-01-31' });
  });

  test('29 February exists in leap years only', () => {
    expect(readDate('29.02.2028')).toEqual({ iso: '2028-02-29' });
    expect(readDate('29.02.2024')).toEqual({ iso: '2024-02-29' });
    expect(readDate('29.02.2000')).toEqual({ iso: '2000-02-29' });
    expect(readDate('29.02.2026')).toEqual({ problem: missing });
    expect(readDate('29.02.2100')).toEqual({ problem: missing });
    expect(readDate('29.02.1900')).toEqual({ problem: missing });
  });

  test('a day outside the bounds is refused with the bounds as people read them', () => {
    const year = { minValue: '2026-01-01', maxValue: '2026-12-31' };
    expect(readDate('01.01.2026', year)).toEqual({ iso: '2026-01-01' });
    expect(readDate('31.12.2026', year)).toEqual({ iso: '2026-12-31' });
    expect(readDate('01.01.2027', year)).toEqual({
      problem: 'Alege o dată între 01.01.2026 și 31.12.2026.',
    });
    expect(readDate('31.12.2025', { minValue: '2026-01-01' })).toEqual({
      problem: 'Alege o dată începând cu 01.01.2026.',
    });
    expect(readDate('01.01.2027', { maxValue: '2026-12-31' })).toEqual({
      problem: 'Alege o dată până la 31.12.2026.',
    });
    // An empty optional field stays empty whatever its bounds.
    expect(readDate('', year)).toEqual({ iso: null });
  });
});

describe('a date written whole', () => {
  test('is a day, month and four-digit year with dots, whether or not the day exists', () => {
    expect(writtenWhole('17.11.2026')).toBe(true);
    expect(writtenWhole(' 31.02.2026 ')).toBe(true);
    expect(writtenWhole('17.11')).toBe(false);
    expect(writtenWhole('17.11.26')).toBe(false);
    expect(writtenWhole('2026-11-17')).toBe(false);
    expect(writtenWhole('')).toBe(false);
  });
});

/** Keys pressed one at a time at the end of a date field's text, `⌫` for Backspace, and every
 * text the field shows on the way. */
function press(keys: string, start = '') {
  const shown: string[] = [];
  let text = start;
  for (const key of keys) {
    text = formatDateTyping(text, key === '⌫' ? text.slice(0, -1) : text + key);
    shown.push(text);
  }
  return shown;
}

describe('a date as it is typed', () => {
  test('digits alone take their dots after a whole day and a whole month', () => {
    expect(press('17112026')).toEqual([
      '1',
      '17.',
      '17.1',
      '17.11.',
      '17.11.2',
      '17.11.20',
      '17.11.202',
      '17.11.2026',
    ]);
    expect(readDate(press('17112026').at(-1)!)).toEqual({ iso: '2026-11-17' });
  });

  test('a dot typed after a whole day or month is not doubled', () => {
    expect(press('17.11.2026').at(-1)).toBe('17.11.2026');
  });

  test('a day or a month of one digit stays one when the person types its dot', () => {
    expect(press('5.1.2026')).toEqual([
      '5',
      '5.',
      '5.1',
      '5.1.',
      '5.1.2',
      '5.1.20',
      '5.1.202',
      '5.1.2026',
    ]);
    expect(readDate('5.1.2026')).toEqual({ iso: '2026-01-05' });
  });

  test('a slash, a hyphen, a comma or a space is shown as a dot', () => {
    expect(press('5/1/2026').at(-1)).toBe('5.1.2026');
    expect(press('5-1-2026').at(-1)).toBe('5.1.2026');
    expect(press('5,1,2026').at(-1)).toBe('5.1.2026');
    expect(press('5 1 2026').at(-1)).toBe('5.1.2026');
    expect(press('17/11/2026').at(-1)).toBe('17.11.2026');
  });

  test('a separator with nothing before it, or in the year, is not shown', () => {
    expect(press('.')).toEqual(['']);
    expect(press('17..')).toEqual(['1', '17.', '17.', '17.']);
    expect(press('17.11.20/26').at(-1)).toBe('17.11.2026');
  });

  test('anything else is shown as typed, for readDate to refuse', () => {
    expect(press('17a')).toEqual(['1', '17.', '17.a']);
    expect(press('17112026' + '7').at(-1)).toBe('17.11.20267');
    expect(readDate('17.11.20267')).toEqual({ problem: format });
  });

  test('deleting the dot the field put deletes the digit before it, so deleting never stops', () => {
    expect(formatDateTyping('17.', '17')).toBe('1');
    expect(formatDateTyping('17.11.', '17.11')).toBe('17.1');
    expect(formatDateTyping('5.11.', '5.11')).toBe('5.1');
    // A dot the person typed after one digit goes alone.
    expect(formatDateTyping('5.', '5')).toBe('5');
    expect(formatDateTyping('17.5.', '17.5')).toBe('17.5');
    // Every Backspace from a whole date shortens the text, down to nothing.
    const shown = press('⌫'.repeat(10), '17.11.2026');
    expect(shown).toEqual([
      '17.11.202',
      '17.11.20',
      '17.11.2',
      '17.11.',
      '17.1',
      '17.',
      '1',
      '',
      '',
      '',
    ]);
    // Typed again after deleting, the dots come back where they belong.
    expect(press('7', '1')).toEqual(['17.']);
    expect(press('1', '17.1')).toEqual(['17.11.']);
  });

  test('an edit inside the text is left as typed', () => {
    expect(formatDateTyping('17.11.2026', '1.11.2026', false)).toBe('1.11.2026');
    expect(formatDateTyping('17.11.2026', '127.11.2026', false)).toBe('127.11.2026');
    expect(formatDateTyping('17.11.2026', '17/11.2026', false)).toBe('17/11.2026');
    expect(formatDateTyping('17', '177', false)).toBe('177');
  });

  test('a date pasted whole shows with dots; any other paste stays as it was pasted', () => {
    for (const pasted of ['17.11.2026', '17/11/2026', '17-11-2026', '17112026', ' 17,11,2026 '])
      expect(formatDateTyping('', pasted)).toBe('17.11.2026');
    expect(formatDateTyping('', '5/1/2026')).toBe('5.1.2026');
    // Pasted over a whole date the field held, as a selection replaced.
    expect(formatDateTyping('31.01.2026', '28/02/2026')).toBe('28.02.2026');
    expect(formatDateTyping('17.', '17.11.2026')).toBe('17.11.2026');
    for (const pasted of ['2026-11-17', '17.11.26', '1711', '17.11'])
      expect(formatDateTyping('', pasted)).toBe(pasted);
    expect(readDate(formatDateTyping('', '2026-11-17'))).toEqual({ problem: format });
  });

  test('a selection at the end replaced by one character is typed after what stays', () => {
    expect(formatDateTyping('17.11.2026', '3')).toBe('3');
    expect(formatDateTyping('17.11.2026', '17.0')).toBe('17.0');
    expect(formatDateTyping('17.11.2026', '17.1')).toBe('17.1');
  });
});

describe('a date against its bounds', () => {
  test('a day within the bounds, or no day, can be submitted', () => {
    expect(dateRangeProblem('2027-03-01', { minValue: '2027-01-01' })).toBe('');
    expect(dateRangeProblem(null, { minValue: '2027-01-01' })).toBe('');
  });

  test('a day outside the bounds is refused in Romanian, with the bounds as people read them', () => {
    expect(dateRangeProblem('2026-11-17', { minValue: '2027-01-01' })).toBe(
      'Alege o dată începând cu 01.01.2027.',
    );
    expect(dateRangeProblem('2028-01-01', { maxValue: '2027-12-31' })).toBe(
      'Alege o dată până la 31.12.2027.',
    );
    expect(dateRangeProblem('2026-11-17', { minValue: '2027-01-01', maxValue: '2027-12-31' })).toBe(
      'Alege o dată între 01.01.2027 și 31.12.2027.',
    );
  });
});

describe('a month field', () => {
  test('a month within its bounds can be submitted', () => {
    expect(monthProblem('2026-11', { minValue: '2026-01', maxValue: '2026-12' })).toBe('');
    expect(monthProblem(null)).toBe('');
  });

  test('a value outside its bounds, however it was set, is refused', () => {
    expect(monthProblem('2026-11', { minValue: '2027-01' })).toBe(
      'Alege o lună începând cu ianuarie 2027.',
    );
    expect(monthProblem('2028-01', { maxValue: '2027-12' })).toBe(
      'Alege o lună până la decembrie 2027.',
    );
    expect(monthProblem('2026-11', { minValue: '2027-01', maxValue: '2027-12' })).toBe(
      'Alege o lună între ianuarie 2027 și decembrie 2027.',
    );
  });

  test('a value that is not a month, or a missing required month, is refused', () => {
    expect(monthProblem('2026-13')).toBe('Luna aleasă nu este o lună validă.');
    expect(monthProblem('not-a-month')).toBe('Luna aleasă nu este o lună validă.');
    expect(monthProblem('', { isRequired: true })).toBe('Alege luna.');
  });
});

describe('a money field', () => {
  test('an amount, or an optional empty field, can be submitted', () => {
    expect(moneyProblem('1.234,56')).toBe('');
    expect(moneyProblem('')).toBe('');
    expect(moneyProblem('1.234', 'JPY')).toBe('');
  });

  test('a required empty field and text that is not an amount are refused', () => {
    expect(moneyProblem('  ', 'RON', true)).toBe('Completează suma.');
    expect(moneyProblem('1.2.3')).toBe('Scrie suma ca 1.234,56, cu cel mult două zecimale.');
    expect(moneyProblem('12,5', 'JPY')).toBe('Scrie suma ca 1.234, fără zecimale.');
  });
});

describe('a combobox option', () => {
  test('matches what is typed by code and by name, ignoring case and diacritics', () => {
    expect(matchesOption('5121 Conturi la bănci în lei', '512')).toBe(true);
    expect(matchesOption('5121 Conturi la bănci în lei', 'banci')).toBe(true);
    expect(matchesOption('5121 Conturi la bănci în lei', 'CONTURI lei')).toBe(true);
    expect(matchesOption('4111 Clienți', 'furn')).toBe(false);
  });
});

test('an amount below zero is refused only where the field says so', () => {
  expect(moneyProblem('-5', 'RON', false, true)).toBe('Suma nu poate fi negativă.');
  expect(moneyProblem('5', 'RON', false, true)).toBe('');
  expect(moneyProblem('-5')).toBe('');
});

test('a refusal said in the formal address', () => {
  expect(formally(moneyProblem('', 'RON', true))).toBe('Completați suma.');
  expect(formally(moneyProblem('abc'))).toMatch(/^Scrieți /);
  expect(formally('Ziua scrisă nu există în calendar; verifică data.')).toBe(
    'Ziua scrisă nu există în calendar; verificați data.',
  );
});
