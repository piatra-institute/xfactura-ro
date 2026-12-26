/*
 * The order recorded facts take effect in, and the facts another one keeps from applying.
 *
 * The rule: on a day, the fact that holds is the last by effective date, then by recording, of
 * those effective by then, except that a `micro` gives way to a `profit` of an earlier day of its
 * year recorded after it, unless a `micro` recorded after that profit, effective from the profit's
 * day to the first one's, undid it. A correction counts as recorded where the fact it replaces was.
 *
 * Profit tax runs from the first day of the quarter micro was left in (art. 52 alin. (1)), and no
 * company returns to micro within the year (art. 48 alin. (2^1)): one set up on 5 August, micro
 * from then, that leaves in September records profit from 1 July. Each fact keeps its own date.
 */

/** A recorded fact, with its place in the order the facts were recorded. */
export type RecordedFact = {
  axis: string;
  value: string;
  effectiveFrom: string;
  /** When it was itself recorded: unique, growing. */
  seq: number;
  /** For a correction, the `seq` of the first fact of its chain, whose place it keeps. */
  place?: number;
};

const sameYear = (a: { effectiveFrom: string }, b: { effectiveFrom: string }) =>
  a.effectiveFrom.slice(0, 4) === b.effectiveFrom.slice(0, 4);

const quarterOf = ({ effectiveFrom }: { effectiveFrom: string }) =>
  Math.ceil(Number(effectiveFrom.slice(5, 7)) / 3);

/** By place, two corrections of one fact by their own recording. */
const byPlace = (a: RecordedFact, b: RecordedFact) =>
  (a.place ?? a.seq) - (b.place ?? b.seq) || a.seq - b.seq;

/** The facts no correction replaced, each correction with the place of the fact its chain began
 * with. */
export function standingFacts<
  Fact extends RecordedFact & { id: string; supersedesId: string | null },
>(recorded: readonly Fact[]): Fact[] {
  const known = new Map(recorded.map((fact) => [fact.id, fact]));
  const replaced = new Set(recorded.map((fact) => fact.supersedesId));
  return recorded
    .filter((fact) => !replaced.has(fact.id))
    .map((fact) => {
      let first = fact;
      for (;;) {
        const before = first.supersedesId ? known.get(first.supersedesId) : undefined;
        if (!before) break;
        first = before;
      }
      return first === fact ? fact : { ...fact, place: first.seq };
    });
}

/** Whether a `micro` gives way to a `profit`, by the rule above. One itself recorded after the
 * profit undid it on its own day. */
function givesWay<Fact extends RecordedFact>(micro: Fact, profit: Fact, facts: readonly Fact[]) {
  return (
    micro.axis === 'income_tax' &&
    profit.axis === 'income_tax' &&
    micro.value === 'micro' &&
    profit.value === 'profit' &&
    sameYear(micro, profit) &&
    profit.effectiveFrom < micro.effectiveFrom &&
    !facts.some(
      (undo) =>
        undo.axis === 'income_tax' &&
        undo.value === 'micro' &&
        byPlace(undo, profit) > 0 &&
        undo.effectiveFrom >= profit.effectiveFrom &&
        undo.effectiveFrom <= micro.effectiveFrom,
    )
  );
}

/**
 * Standing facts, given in any order, in the order they take effect: the fact that holds on a day
 * is the last of the list effective by then. A `profit` comes right after the last `micro` that
 * gives way to it; only `profit` facts and other such `micro` lie between its day and that one.
 */
export function inEffectOrder<Fact extends RecordedFact>(facts: readonly Fact[]): Fact[] {
  const dated = [...facts].sort((a, b) =>
    a.effectiveFrom < b.effectiveFrom ? -1 : a.effectiveFrom > b.effectiveFrom ? 1 : byPlace(a, b),
  );
  const ordered = [...dated];
  // The last profit first, so that several behind one `micro` keep their own order.
  for (const profit of [...dated].reverse()) {
    const last = ordered.map((fact) => givesWay(fact, profit, dated)).lastIndexOf(true);
    if (last < 0) continue;
    ordered.splice(ordered.indexOf(profit), 1);
    ordered.splice(last, 0, profit);
  }
  return ordered;
}

/**
 * The facts another one keeps from applying where whoever recorded them may not know it, from
 * facts in effect order. Either the fact stops at a later day of its year, where a different value
 * recorded before it starts; or it never applies: a `micro` that gives way to a `profit`, or a
 * correction whose place comes before a different value of the same day. Recording either value
 * again, each from its own day (one that stops, from the day it does), settles it.
 */
export function hiddenFacts<Fact extends RecordedFact>(
  facts: readonly Fact[],
): { fact: Fact; by: Fact }[] {
  return facts.flatMap((fact) => {
    const others = facts.filter((item) => item.axis === fact.axis);
    const holds = (day: string) => others.filter((item) => item.effectiveFrom <= day).at(-1)!;
    const own = holds(fact.effectiveFrom);
    if (own !== fact) {
      const hidden =
        own.value !== fact.value &&
        (own.effectiveFrom < fact.effectiveFrom
          ? // Recorded twice from its day, the profit tax is confirmed.
            others.filter(
              (item) => item.effectiveFrom === own.effectiveFrom && givesWay(fact, item, others),
            ).length < 2
          : own.seq < fact.seq);
      return hidden ? [{ fact, by: own }] : [];
    }
    const next = others
      .filter((item) => item.effectiveFrom > fact.effectiveFrom && sameYear(item, fact))
      .map((item) => item.effectiveFrom)
      .sort()[0];
    const by = next ? holds(next) : fact;
    return by.value !== fact.value && by.seq < fact.seq ? [{ fact, by }] : [];
  });
}

/**
 * Whether a value follows another within the year as the law has it: micro left from a quarter's
 * first day (art. 52 alin. (1)), or the quarter left for the month from a month's first day (art.
 * 322 alin. (7)). The earlier value recorded last is then the year's history, not a correction; so
 * is a `micro` that began in the quarter it was left in and gives way to its profit tax.
 */
export const ordinaryChange = ({ fact, by }: { fact: RecordedFact; by: RecordedFact }) =>
  fact.axis === 'income_tax'
    ? fact.value === 'micro' &&
      by.value === 'profit' &&
      /-(01|04|07|10)-01$/.test(by.effectiveFrom) &&
      (by.effectiveFrom >= fact.effectiveFrom || quarterOf(by) === quarterOf(fact))
    : fact.axis === 'vat.period' &&
      fact.value === 'quarterly' &&
      by.value === 'monthly' &&
      by.effectiveFrom.endsWith('-01');
