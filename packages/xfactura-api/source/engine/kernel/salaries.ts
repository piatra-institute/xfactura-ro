import { and, eq, inArray, sql } from 'drizzle-orm';
import { says } from 'xfactura-core/bank/text';
import type { Transaction } from '../db/database';
import { bankMovements, employees, openItems, parties, questions } from '../db/schema';
import { movementDetails } from './movement-details';
import { payAccount, payPayment, salaryPayment } from './personal';

/*
 * Which bank movements pay pay (`payPayment`), for the views that withhold it from a reader who
 * may not read pay (6 November 2026). A movement is a payment of pay when its proposal (posted,
 * approved or proposed: its latest version, unless withdrawn) books it against 421, 423, 425 or
 * 426, paying as many people as the parties of those lines. One nobody explained yet (or only by
 * a blocked proposal) is when its counterparty is an employee, by name or by the account a payment
 * of pay already went to; when money paid out, to another account than the Treasury's, says that it
 * is pay; or when a question about it offers pay that is owed. For an entry of several payments (a
 * salaries batch, `parts`), any of them is enough. It pays as many people as the employees its
 * payments are known to be of, and one when none is: with one person's pay in it, the total less
 * the other payments is that pay.
 */

const chunks = <T>(values: readonly T[], size = 400) =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );

/** A name's words, lower case and without diacritics: `POPESCU ANA` is `Ana Popescu`. */
export const nameWords = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length > 1);

/** Whether a counterparty's name is this employee's: every word of the employee's name, of two
 * words or more, is one of the counterparty's. */
export function namesEmployee(counterparty: string | null, employee: readonly string[]) {
  if (!counterparty || employee.length < 2) return false;
  const words = new Set(nameWords(counterparty));
  return employee.every((word) => words.has(word));
}

/** The company's employees' names, as `nameWords` splits them. */
export const employeeNames = async (tx: Transaction, companyId: string) =>
  (await employeesNamed(tx, companyId)).map(({ words }) => words);

async function employeesNamed(tx: Transaction, companyId: string) {
  return (
    await tx
      .select({ id: parties.id, name: parties.name })
      .from(employees)
      .innerJoin(
        parties,
        and(eq(parties.companyId, employees.companyId), eq(parties.id, employees.partyId)),
      )
      .where(eq(employees.companyId, companyId))
  ).map((row) => ({ id: row.id, words: nameWords(row.name) }));
}

type Movement = {
  id: string;
  amountMinor: bigint;
  reference: string;
  counterparty: string | null;
  counterpartyAccount: string | null;
  details: string;
};
/** Everyone a movement names: its party and, for an entry of several payments, each of theirs. */
const namedBy = (movement: Movement) => [
  movement,
  ...(movementDetails(movement.details).parts ?? []),
];

/** The movements of these a question about which offers pay that is owed, or pay not booked yet. */
async function askedAsPay(
  tx: Transaction,
  companyId: string,
  ids: readonly string[],
  employed: ReadonlySet<string>,
) {
  const offered = new Map<string, Set<string>>();
  const found = new Set<string>();
  for (const part of chunks(ids))
    for (const row of await tx
      .select({ id: questions.subjectId, params: questions.params })
      .from(questions)
      .where(
        and(
          eq(questions.companyId, companyId),
          eq(questions.kind, 'choice'),
          eq(questions.subjectKind, 'movement'),
          inArray(questions.subjectId, part),
        ),
      )) {
      const { options = [] } = JSON.parse(row.params) as { options?: { value: string }[] };
      for (const { value } of options) {
        const kept = value.replace(/^part:\d+:/, '');
        const [, item] = /^item:(.+)$/.exec(kept) ?? [];
        const [, account] = /^(?:open|account):(\d{3})/.exec(kept) ?? [];
        if (kept === 'payroll' || (account && payAccount(account))) found.add(row.id);
        const [, party] = /^(?:oldest|named):(.+)$/.exec(kept) ?? [];
        if (party && employed.has(party)) found.add(row.id);
        if (item) offered.set(item, (offered.get(item) ?? new Set()).add(row.id));
      }
    }
  for (const part of chunks([...offered.keys()]))
    for (const row of await tx
      .select({ id: openItems.id, account: openItems.controlAccount })
      .from(openItems)
      .where(and(eq(openItems.companyId, companyId), inArray(openItems.id, part))))
      if (payAccount(row.account)) for (const id of offered.get(row.id)!) found.add(id);
  return found;
}

/** The movements of these that pay pay, with how many people each pays (above). */
export async function salaryMovements(
  tx: Transaction,
  companyId: string,
  movements: readonly Movement[],
): Promise<Map<string, { persons: number }>> {
  const found = new Map<string, { persons: number }>();
  if (!movements.length) return found;
  const explained = new Set<string>();
  for (const part of chunks(movements.map((movement) => `movement:${movement.id}`))) {
    const rows = await tx.all<{ subject: string; effect: string | null }>(sql`
      select p.subject_key as subject, v.effect_json as effect
      from acc_proposals p
      join acc_proposal_versions v on v.company_id = p.company_id and v.proposal_id = p.id
        and v.version = (select max(x.version) from acc_proposal_versions x
          where x.company_id = p.company_id and x.proposal_id = p.id)
      where p.company_id = ${companyId} and p.subject_key in (${sql.join(
        part.map((key) => sql`${key}`),
        sql`, `,
      )})
        and not exists (select 1 from acc_withdrawals w
          where w.company_id = p.company_id and w.proposal_id = p.id)`);
    for (const row of rows) {
      const id = row.subject.slice('movement:'.length);
      // A blocked proposal explains nothing yet: its movement is read by its counterparty.
      if (!row.effect) continue;
      explained.add(id);
      const lines = (JSON.parse(row.effect) as { lines: { account: string; partyId?: string }[] })
        .lines;
      const paid = payPayment(lines);
      if (paid && (found.get(id)?.persons ?? 0) < paid.persons) found.set(id, paid);
    }
  }
  const pending = movements.filter((movement) => !explained.has(movement.id));
  if (!pending.length) return found;
  const names = await employeesNamed(tx, companyId);
  const accounts = [
    ...new Set(
      pending.flatMap((movement) =>
        namedBy(movement).flatMap((named) => named.counterpartyAccount ?? []),
      ),
    ),
  ];
  const paidTo = new Map<string, string>();
  for (const part of chunks(accounts))
    for (const row of await tx.all<{ account: string; party: string }>(sql`
      select distinct m.counterparty_account as account, l.party_id as party from acc_bank_movements m
      join acc_proposals p on p.company_id = m.company_id and p.subject_key = 'movement:' || m.id
      join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
      join acc_lines l on l.company_id = e.company_id and l.entry_id = e.id
      where m.company_id = ${companyId}
        and m.counterparty_account in (${sql.join(
          part.map((account) => sql`${account}`),
          sql`, `,
        )})
        and substr(l.account, 1, 3) in ('421', '423', '425', '426')`))
      paidTo.set(row.account, row.party);
  // Of a batch, the account of each payment booked to pay.
  if (accounts.length)
    for (const row of await tx.all<{ details: string; input: string }>(sql`
      select m.details_json as details, v.input_json as input from acc_bank_movements m
      join acc_proposals p on p.company_id = m.company_id and p.subject_key = 'movement:' || m.id
      join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
      join acc_proposal_versions v on v.company_id = e.company_id and v.proposal_id = p.id
        and v.version = e.version
      where m.company_id = ${companyId} and json_array_length(m.details_json, '$.parts') > 1
        and exists (select 1 from acc_lines l where l.company_id = e.company_id
          and l.entry_id = e.id and substr(l.account, 1, 3) in ('421', '423', '425', '426'))`)) {
      const { parts = [] } = movementDetails(row.details);
      const { allocations = [] } = JSON.parse(row.input) as {
        allocations?: { openItem: string; part?: number }[];
      };
      const booked = new Map(
        allocations.flatMap(({ openItem, part }) => {
          const account = part && parts[part - 1]?.counterpartyAccount;
          return account && accounts.includes(account) ? [[openItem, account] as const] : [];
        }),
      );
      for (const part of chunks([...booked.keys()]))
        for (const item of await tx
          .select({ id: openItems.id, party: openItems.partyId, account: openItems.controlAccount })
          .from(openItems)
          .where(and(eq(openItems.companyId, companyId), inArray(openItems.id, part))))
          if (payAccount(item.account)) paidTo.set(booked.get(item.id)!, item.party);
    }
  const asked = await askedAsPay(
    tx,
    companyId,
    pending.map((movement) => movement.id),
    new Set(names.map(({ id }) => id)),
  );
  for (const movement of pending) {
    const persons = new Set<string>();
    let pay = asked.has(movement.id);
    for (const { counterparty, counterpartyAccount } of namedBy(movement)) {
      const paid = counterpartyAccount ? paidTo.get(counterpartyAccount) : undefined;
      const [named] = names.filter(({ words }) => namesEmployee(counterparty, words));
      if (paid !== undefined || named) pay = true;
      if (named) persons.add(named.id);
      else if (paid) persons.add(paid);
    }
    const treasury = movement.counterpartyAccount?.toUpperCase().slice(4, 8) === 'TREZ';
    if (movement.amountMinor < 0n && !treasury && says.salary(movement.reference)) pay = true;
    if (pay) found.set(movement.id, { persons: Math.max(1, persons.size) });
  }
  return found;
}

/** The subjects of these (`movement:<id>`) that are payments of pay (`salaryMovements`). */
export async function salarySubjects(
  tx: Transaction,
  companyId: string,
  subjects: readonly string[],
): Promise<Set<string>> {
  const ids = [
    ...new Set(
      subjects.flatMap((subject) =>
        subject.startsWith('movement:') ? [subject.slice('movement:'.length)] : [],
      ),
    ),
  ];
  const rows: Movement[] = [];
  for (const part of chunks(ids))
    rows.push(
      ...(await tx
        .select({
          id: bankMovements.id,
          amountMinor: bankMovements.amountMinor,
          reference: bankMovements.reference,
          counterparty: bankMovements.counterparty,
          counterpartyAccount: bankMovements.counterpartyAccount,
          details: bankMovements.details,
        })
        .from(bankMovements)
        .where(and(eq(bankMovements.companyId, companyId), inArray(bankMovements.id, part)))),
    );
  return new Set(
    [...(await salaryMovements(tx, companyId, rows)).keys()].map((id) => `movement:${id}`),
  );
}

/** A subject that is an id alone: a bank movement's, a document's, the entry a reversal undoes. */
const idSubject = /^(?:movement|document|reverse):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The subject of a proposal that pays pay, to a reader who may not read pay: one that names a
 * partner or holds a typed reference (`journal:general:<reference>`, `cash:…:<partner>:<number>`)
 * may say whose pay it is, so the proposal's own id stands for it. */
export const salarySubject = (subject: string, proposalId: string) =>
  idSubject.test(subject) ? subject : `proposal:${proposalId}`;

/** The entries of these that pay pay, with how many people each pays, from their lines. */
export async function salaryEntries(
  tx: Transaction,
  companyId: string,
  entryIds: readonly string[],
): Promise<Map<string, { persons: number }>> {
  const found = new Map<string, { persons: number }>();
  for (const part of chunks([...new Set(entryIds)])) {
    if (!part.length) continue;
    const rows = await tx.all<{ entry: string; account: string; party: string | null }>(sql`
      select l.entry_id as entry, l.account as account, l.party_id as party from acc_lines l
      where l.company_id = ${companyId} and l.entry_id in (${sql.join(
        part.map((id) => sql`${id}`),
        sql`, `,
      )})
        and (substr(l.account, 1, 3) in ('421', '423', '425', '426')
          or substr(l.account, 1, 3) in ('512', '531'))`);
    for (const [entry, lines] of Map.groupBy(rows, (row) => row.entry)) {
      const paid = payPayment(
        lines.map((line) => ({ account: line.account, partyId: line.party })),
      );
      if (paid) found.set(entry, paid);
    }
  }
  return found;
}

/** The effect lines of these proposals, at the version named or, without one, the latest. */
async function effectLines(
  tx: Transaction,
  companyId: string,
  named: readonly { proposalId: string; version?: number | undefined }[],
) {
  const found = new Map<string, { account: string; partyId?: string }[]>();
  for (const part of chunks([...new Set(named.map((item) => item.proposalId))]))
    if (part.length)
      for (const row of await tx.all<{
        proposal: string;
        version: number | bigint;
        effect: string;
      }>(
        sql`select v.proposal_id as proposal, v.version as version, v.effect_json as effect
          from acc_proposal_versions v
          where v.company_id = ${companyId} and v.effect_json is not null
            and v.proposal_id in (${sql.join(
              part.map((id) => sql`${id}`),
              sql`, `,
            )})
          order by v.proposal_id, v.version`,
      )) {
        const wanted = named.find((item) => item.proposalId === row.proposal);
        if (wanted?.version !== undefined && wanted.version !== Number(row.version)) continue;
        found.set(row.proposal, (JSON.parse(row.effect) as { lines: [] }).lines);
      }
  return found;
}

/**
 * A reviewed action's preview as a reader who may not read pay sees it, where it lists bookings
 * one by one: a batch's members (`proposals.batch`) and a template's backtest examples
 * (`templates.request`). A member that pays pay is `Plată salarii`, without its amount when it
 * pays one person; an example, without its inputs. A batch's totals per account stand, as the
 * trial balance's do.
 */
export async function previewWithoutPay(
  tx: Transaction,
  companyId: string,
  operation: string,
  preview: unknown,
): Promise<unknown> {
  const value = preview as Record<string, unknown> | null;
  if (operation === 'proposals.batch' && Array.isArray(value?.members)) {
    type Member = { proposalId: string; version: number; subject: string | null };
    const members = value.members as Member[];
    const lines = await effectLines(tx, companyId, members);
    const subjects = await salarySubjects(
      tx,
      companyId,
      members.flatMap((member) => member.subject ?? []),
    );
    return {
      ...value,
      members: members.map((member) => {
        const paid =
          payPayment(lines.get(member.proposalId) ?? []) ??
          (member.subject && subjects.has(member.subject) ? { persons: 1 } : null);
        return paid
          ? {
              ...member,
              subject: member.subject && salarySubject(member.subject, member.proposalId),
              description: salaryPayment,
              ...(paid.persons > 1 ? {} : { amount: null }),
              redacted: true,
            }
          : member;
      }),
    };
  }
  const backtest = value?.backtest as { examples?: unknown[] } | undefined;
  if (operation === 'templates.request' && Array.isArray(backtest?.examples)) {
    type Example = { proposalId: string; subject: string };
    const examples = backtest.examples as Example[];
    const lines = await effectLines(tx, companyId, examples);
    const subjects = await salarySubjects(
      tx,
      companyId,
      examples.map((example) => example.subject),
    );
    return {
      ...value,
      backtest: {
        ...backtest,
        examples: examples.map((example) =>
          payPayment(lines.get(example.proposalId) ?? []) || subjects.has(example.subject)
            ? {
                ...example,
                subject: salarySubject(example.subject, example.proposalId),
                posted: null,
                template: null,
                redacted: true,
              }
            : example,
        ),
      },
    };
  }
  return preview;
}
