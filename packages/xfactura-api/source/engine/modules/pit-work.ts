import { DomainError } from 'xfactura-core/errors';
import { questionIssue, questionOf } from 'xfactura-core/questions/kinds';
import { memberSubject, statedKindIds } from 'xfactura-core/ro/pit';
import type { RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import type { ProfitWorkItem, Withheld } from '../kernel/work';
import { causeFromQuestion, idLabel, periodLabel } from '../kernel/work-names';
import { statedFacts } from '../kernel/pit-stated';
import {
  filedForAll,
  filedReturns,
  firstBooksYear,
  openRegisterIssues,
  type OpenIssue,
} from './pit';
import { filingMembers } from './pit-stated';

/** What an issue about a whole year is about, so that each is its own item: a year's purchases
 * are asked about too. */
const yearSubjects: Record<string, string> = {
  PIT_ASSETS_UNCARDED: 'assetCards',
  PIT_VEHICLES_PER_PERSON: 'vehicles',
};

const stated: readonly string[] = statedKindIds;

/** An issue, with its message for a caller who may not read who the members are. */
type PitIssue = OpenIssue & { unnamed?: string };

/** What a caller who may not read personal data is told of what one member's part of a year waits
 * on: their losses are theirs. `subject` tells the item apart by the member's place. */
function memberWithheld(issue: PitIssue, year: number): (Withheld & { subject: Subject }) | null {
  if (issue.member === undefined) return null;
  const about = questionOf(issue)?.subject.id.split('/') ?? [String(year)];
  return {
    classes: ['personal'],
    message: `Partea unui membru din rezultatul anului ${about[0]} așteaptă o clarificare; detaliile sunt date personale, pe care nu le puteți vedea.`,
    details: { year },
    labels: { year: periodLabel('An') },
    causes: [],
    subject: { kind: 'memberPart', id: `${about.slice(0, 2).join('/')}/${issue.member}` },
    next: [{ operation: 'questions.answer', by: 'human', inputHint: {} }],
  };
}
type Subject = { kind: string; id: string };

/** The members whose situation nobody stated for a year their return is not filed for. */
async function openMembers(tx: Transaction, companyId: string, year: number) {
  // A year before the books has no return here.
  if (((await firstBooksYear(tx, companyId)) ?? year) > year) return [];
  const members = await filingMembers(tx, companyId, year);
  if (!members) return [];
  if (await filedForAll(tx, companyId, year)) return [];
  const facts = await statedFacts(tx, companyId);
  const issues: PitIssue[] = [];
  const waits = (whose: string) =>
    `Declarația unică pe ${year} a ${whose} are nevoie de situația lui față de CAS și CASS, pe care profilul întreprinderii familiale nu o cuprinde.`;
  for (const { partyId, name } of members)
    if (!facts.member(year, partyId) && !(await filedReturns(tx, companyId, partyId)).has(year))
      issues.push({
        ...questionIssue('PIT_MEMBER_STATUS', waits(`membrului ${name}`), {
          kind: 'pit.member',
          subject: memberSubject(year, partyId),
          params: { name },
        }),
        unnamed: waits('unui membru'),
      });
  return issues;
}

/** What a year of a PFA, II or IF waits on. A year without its rules is listed as a rule gap;
 * nothing is asked for it here. */
async function openIssues(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  year: number,
  ended: boolean,
): Promise<PitIssue[]> {
  try {
    return [
      ...(await openRegisterIssues(tx, companyId, rules, year, ended)),
      ...(ended ? await openMembers(tx, companyId, year) : []),
    ];
  } catch (error) {
    if (error instanceof DomainError) return [];
    throw error;
  }
}

/** The questions about an ended year only a person can answer (core `ro/pit/stated.ts`), for the
 * review of its end: they stop its D212, not the close of its books. */
export async function openYearFacts(
  tx: Transaction,
  companyId: string,
  rules: RuleContext,
  year: number,
) {
  return (await openIssues(tx, companyId, rules, year, true)).flatMap((issue) => {
    const request = questionOf(issue);
    return request && stated.includes(request.kind)
      ? [
          {
            message: issue.message,
            unnamed: issue.unnamed,
            request,
            withheld: memberWithheld(issue, year),
          },
        ]
      : [];
  });
}

/**
 * What the fiscal register of a PFA, II or IF waits on (`pfa.fiscalRegister`), for this year and
 * the one before: the questions about expenses whose deductible part depends on a fact nobody
 * stated, purchases of fixed assets booked as expenses or without a card, and means of transport
 * without a fiscal basis, the year's facts only a person can state (a norm, the attribution of the
 * accounts, an average euro rate: a warning while the year runs), and, once it ended, each member's
 * situation for CAS and CASS while their return is not filed. One item for each entry, vehicle,
 * asset or fact, however many years it touches.
 */
export async function pitWork(
  tx: Transaction,
  companyId: string,
  today: LocalDate,
  rules: RuleContext,
): Promise<ProfitWorkItem[]> {
  const items = new Map<string, ProfitWorkItem>();
  const current = Number(today.slice(0, 4));
  /** Whether the year before has items of its own: what it waits on is said there. */
  let before = false;
  for (const year of [current - 1, current]) {
    const issues = await openIssues(tx, companyId, rules, year, year < current);
    for (const issue of issues) {
      const request = questionOf(issue);
      if (
        before &&
        issue.code === 'PIT_PRIOR_YEAR' &&
        request?.subject.id.startsWith(`${current - 1}/`)
      )
        continue;
      const { assetId } = (issue.details ?? {}) as { assetId?: string };
      const { entryId } = (issue.details ?? {}) as { entryId?: string };
      const subject =
        request?.subject ??
        (assetId
          ? { kind: 'asset', id: assetId }
          : entryId
            ? { kind: 'entry', id: entryId }
            : { kind: yearSubjects[issue.code] ?? 'year', id: String(year) });
      const kind = assetId ? ('asset.fiscalMissing' as const) : ('pit.open' as const);
      const key = `${kind}|${subject.kind}:${subject.id}`;
      if (items.has(key)) continue;
      const withheld = memberWithheld(issue, year);
      items.set(key, {
        kind,
        subject,
        severity: year === current && request && stated.includes(request.kind) ? 'warn' : 'block',
        year,
        message: issue.message,
        ...(issue.unnamed === undefined ? {} : { unnamed: issue.unnamed }),
        ...(withheld ? { withheld } : {}),
        ...(request ? { causes: [causeFromQuestion(request, issue.message)] } : {}),
        details: { year, code: issue.code, ...(assetId ? { assetId } : {}) },
        labels: {
          year: periodLabel('An'),
          ...(assetId ? { assetId: idLabel('Mijloc fix', 'asset') } : {}),
        },
        next: request
          ? [
              { operation: 'questions.ask', by: 'agent', inputHint: { ...request } },
              { operation: 'questions.answer', by: 'human', inputHint: {} },
            ]
          : assetId
            ? [{ operation: 'assets.recordFiscal', by: 'agent', inputHint: { assetId } }]
            : entryId
              ? [
                  {
                    operation: 'proposals.propose',
                    by: 'agent',
                    inputHint: { treatment: 'ledger.reverse', input: { entryId } },
                  },
                ]
              : issue.code === 'PIT_ASSETS_UNCARDED'
                ? [{ operation: 'assets.register', by: 'agent', inputHint: {} }]
                : [{ operation: 'pfa.fiscalRegister', by: 'agent', inputHint: { year } }],
      });
    }
    before = items.size > 0;
  }
  return [...items.values()];
}
