import { order, syntheticAccount } from '../compare/differences';

export type QuestionKind =
  | 'zero-transaction'
  | 'tax-line-unexplained'
  | 'tax-code-ambiguous'
  | 'filed-chain-break'
  | `refused:${string}`;
export type OpenQuestion = {
  kind: QuestionKind;
  periods: string[];
  transactions: number;
  accounts: string[];
};
export type QuestionOccurrence = {
  kind: QuestionKind;
  period: string;
  subject?: string;
  accounts: string[];
};
/** Human wording stays with the private transaction record; summaries expose the kind only. */
export const privateQuestion = (kind: QuestionKind) => ({
  kind,
  question:
    (
      {
        'zero-transaction': 'Ce reprezintă notele contabile ale căror linii au toate sumele zero?',
        'tax-line-unexplained': 'Ce cod fiscal explică linia de TVA a acestei note?',
        'tax-code-ambiguous':
          'Care dintre citirile permise ale codului fiscal descrie această notă?',
        'filed-chain-break':
          'De ce diferă soldul final declarat de soldul inițial al perioadei următoare?',
      } as Partial<Record<QuestionKind, string>>
    )[kind] ?? 'Ce informații sau corecții permit preluarea acestei note refuzate?',
});
export const synthetics = (accounts: Iterable<string>) =>
  [...new Set([...accounts].flatMap((account) => syntheticAccount(account) ?? []))].sort(order);

/** One counts-only question per kind. Private subjects deduplicate transactions across fields. */
export function summarizeQuestions(occurrences: readonly QuestionOccurrence[]): OpenQuestion[] {
  return [...new Set(occurrences.map((item) => item.kind))].sort(order).map((kind) => {
    const own = occurrences.filter((item) => item.kind === kind);
    return {
      kind,
      periods: [...new Set(own.map((item) => item.period))].sort(order),
      transactions: new Set(own.flatMap((item) => item.subject ?? [])).size,
      accounts: synthetics(own.flatMap((item) => item.accounts)),
    };
  });
}

export function refusalQuestions(code: string): QuestionKind[] {
  return [...new Set(code.split('+'))].map((part): QuestionKind =>
    part === 'TAX_LINE_UNEXPLAINED'
      ? 'tax-line-unexplained'
      : part === 'TAX_CODE_AMBIGUOUS'
        ? 'tax-code-ambiguous'
        : `refused:${part}`,
  );
}
