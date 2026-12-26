import { DomainError } from 'xfactura-core/errors';
import { questionOf } from 'xfactura-core/questions/kinds';
import type { RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import type { ProfitWorkItem } from '../kernel/work';
import { causeFromQuestion, idLabel, periodLabel } from '../kernel/work-names';
import { openRegisterIssues } from './pit';

/** What an issue about a whole year is about, so that each is its own item: a year's purchases
 * are asked about too. */
const yearSubjects: Record<string, string> = {
  PIT_ASSETS_UNCARDED: 'assetCards',
  PIT_VEHICLES_PER_PERSON: 'vehicles',
};

/**
 * What the fiscal register of a PFA, II or IF waits on (`pfa.fiscalRegister`), for this year and
 * the one before: the questions about expenses whose deductible part depends on a fact nobody
 * stated, purchases of fixed assets booked as expenses or without a card, and means of transport
 * without a fiscal basis. One item for each entry, vehicle or asset, however many years it touches.
 */
export async function pitWork(
  tx: Transaction,
  companyId: string,
  today: LocalDate,
  rules: RuleContext,
): Promise<ProfitWorkItem[]> {
  const items = new Map<string, ProfitWorkItem>();
  const current = Number(today.slice(0, 4));
  for (const year of [current - 1, current]) {
    let issues;
    try {
      issues = await openRegisterIssues(tx, companyId, rules, year);
    } catch (error) {
      // A year without its rules is listed as a rule gap; nothing is asked for it here.
      if (error instanceof DomainError) continue;
      throw error;
    }
    for (const issue of issues) {
      const request = questionOf(issue);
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
      items.set(key, {
        kind,
        subject,
        severity: 'block',
        year,
        message: issue.message,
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
  }
  return [...items.values()];
}
