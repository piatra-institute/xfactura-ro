import type { D406FiledTransaction } from 'xfactura-core/ro/saft/read';
import {
  balanceFields,
  fieldValue,
  type BalanceField,
  type BalanceRow,
  type BalanceValues,
} from '../compare/balances';
import type { AccountMapping, Difference, Observation } from '../compare/differences';
import { money } from './amounts';

type Context = NonNullable<Observation['context']>;
export type Attribution = NonNullable<Context['attributions']>[number];
type Movement = {
  period: number;
  account: string;
  debit: bigint | null;
  credit: bigint | null;
  attribution: Attribution;
};
const bani = (value: string | null | undefined): bigint | null => {
  const text = money(value ?? undefined);
  return text === null ? null : BigInt(text.replace('.', ''));
};
const sum = (values: (bigint | null)[]) =>
  values.reduce<bigint | null>(
    (total, value) => (total === null || value === null ? null : total + value),
    0n,
  );
const net = (debit: bigint | null, credit: bigint | null) =>
  debit === null || credit === null ? null : debit - credit;
const side = (value: bigint, debit: boolean) =>
  debit ? (value > 0n ? value : 0n) : value < 0n ? -value : 0n;
const value = (row: BalanceValues | null, field: BalanceField) =>
  row === null ? 0n : bani(fieldValue(row, field));

/** Comparison arithmetic in integer bani. The missing movements are never posted. Netting
 * against the engine's actual balance handles corrections and changes of balance side. */
export class BalanceAttribution {
  private readonly movements: Movement[] = [];

  concerns(account: string): boolean {
    return this.movements.some((movement) => movement.account === account);
  }

  refuse(
    period: number,
    transaction: D406FiledTransaction,
    mapping: AccountMapping,
    attribution: Attribution,
  ) {
    for (const line of transaction.lines) {
      const account = line.account && mapping(line.account);
      if (!account) continue;
      const amount = bani(line.amount?.amount);
      this.movements.push({
        period,
        account,
        attribution,
        debit: !line.side ? null : line.side === 'debit' ? amount : 0n,
        credit: !line.side ? null : line.side === 'credit' ? amount : 0n,
      });
    }
  }

  chain(period: number, findings: readonly Difference[], mapping: AccountMapping): string[] {
    const changes: Movement[] = [];
    for (const finding of findings) {
      const account = finding.locator.sourceAccount && mapping(finding.locator.sourceAccount);
      if (!account) continue;
      const previous = finding.kind === 'source-chain-only-previous';
      const oneSided = previous || finding.kind === 'source-chain-only-next';
      let debit: bigint | null;
      let credit: bigint | null;
      if (oneSided) {
        const pair = (previous ? finding.source : finding.engine) as {
          debit: string | null;
          credit: string | null;
        } | null;
        const change = net(bani(pair?.debit), bani(pair?.credit));
        debit = change === null ? null : previous ? -change : change;
        credit = 0n;
      } else if (finding.kind === 'source-chain-evidence') {
        debit = null;
        credit = null;
      } else if (finding.kind === 'source-chain-balance' && finding.delta !== undefined) {
        debit = finding.locator.field === 'debit' ? bani(finding.delta) : 0n;
        credit = finding.locator.field === 'credit' ? bani(finding.delta) : 0n;
      } else continue;
      changes.push({
        period,
        account,
        debit,
        credit,
        attribution: {
          reason: oneSided ? 'FILED_ACCOUNT_CHANGE' : 'AFTER_FILED_CHAIN_BREAK',
          period: finding.period,
          finding: finding.id,
          questions: [],
          class: 'source-inconsistency',
        },
      });
    }
    const accounts = [...new Set(changes.map((change) => change.account))].filter(
      (account) =>
        sum(
          changes
            .filter((change) => change.account === account)
            .map((change) => net(change.debit, change.credit)),
        ) !== 0n,
    );
    for (const change of changes)
      if (accounts.includes(change.account)) change.attribution.questions = ['filed-chain-break'];
    this.movements.push(...changes);
    return accounts;
  }

  /** Validate all six fields, including accounts and fields with no comparison finding. */
  unexplainedAccounts(rows: ReadonlyMap<string, BalanceRow>, period: number): string[] {
    return [
      ...new Set(
        this.movements.filter((item) => item.period <= period).map((item) => item.account),
      ),
    ].filter((account) => {
      const row = rows.get(account) ?? { account, period: '', source: null, engine: null };
      return this.match(row, balanceFields, period) === null;
    });
  }

  explain(item: Difference, row: BalanceRow | undefined, period: number): Context {
    if (
      !row ||
      !['balance-field', 'balance-only-source', 'balance-only-engine'].includes(item.kind)
    )
      return {};
    const fields =
      item.kind === 'balance-field'
        ? balanceFields.filter((field) => field === item.locator.field)
        : balanceFields;
    if (!fields.length) return {};
    const attributions = this.match(row, fields, period);
    if (!attributions?.length) return {};
    const refusal = attributions.find((item) => item.reason === 'REFUSED_TRANSACTION');
    return {
      cause: {
        class:
          new Set(attributions.map((item) => item.class)).size > 1
            ? 'unsupported'
            : (refusal?.class ?? 'source-inconsistency'),
        reason: refusal
          ? 'REFUSED_TRANSACTION'
          : attributions.some((item) => item.reason === 'AFTER_FILED_CHAIN_BREAK')
            ? 'AFTER_FILED_CHAIN_BREAK'
            : 'FILED_ACCOUNT_CHANGE',
      },
      attributions,
    };
  }

  private match(
    row: BalanceRow,
    fields: readonly BalanceField[],
    period: number,
  ): Attribution[] | null {
    const used = new Map<string, Attribution>();
    for (const field of fields) {
      const turnover = field === 'debitTurnover' || field === 'creditTurnover';
      const opening = field.startsWith('opening.');
      const candidates = this.movements.filter(
        (movement) =>
          movement.account === row.account &&
          (movement.attribution.reason !== 'REFUSED_TRANSACTION'
            ? !turnover && movement.period <= period
            : turnover
              ? movement.period === period
              : opening
                ? movement.period < period
                : movement.period <= period),
      );
      const contributions = candidates.map((movement) =>
        turnover
          ? field === 'debitTurnover'
            ? movement.debit
            : movement.credit
          : net(movement.debit, movement.credit),
      );
      const missing = sum(contributions);
      const engine = value(row.engine, field);
      const source = value(row.source, field);
      if (missing === null || engine === null || source === null) return null;
      let predicted: bigint;
      if (turnover) predicted = engine + missing;
      else {
        const prefix = opening ? 'opening' : 'closing';
        const engineNet = net(
          value(row.engine, `${prefix}.debit`),
          value(row.engine, `${prefix}.credit`),
        );
        if (engineNet === null) return null;
        const debit = field.endsWith('.debit');
        predicted = side(engineNet + missing, debit);
        if (
          value(row.source, `${prefix}.${debit ? 'credit' : 'debit'}`) !==
          side(engineNet + missing, !debit)
        )
          return null;
      }
      // Compare the whole field, never a partial contribution or an absolute magnitude.
      if (engine - source !== engine - predicted) return null;
      if (engine !== source)
        candidates.forEach((movement, index) => {
          if (contributions[index] !== 0n)
            used.set(JSON.stringify(movement.attribution), movement.attribution);
        });
    }
    return [...used.values()];
  }
}
