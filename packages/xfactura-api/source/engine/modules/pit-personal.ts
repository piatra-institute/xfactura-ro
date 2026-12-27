import type { Issue, JsonValue } from 'xfactura-core/kernel';
import type { RuleContext } from 'xfactura-core/rules';
import type { Transaction } from '../db/database';
import { maskCnps, maskCnpText } from '../kernel/personal';
import { statedFacts, type Stated } from '../kernel/pit-stated';
import { fiscalRegister, type FiscalRegisterInput } from './pit';

/*
 * What a caller who may not read personal data is shown of a year of a PFA, II or IF. What the
 * holder said of themselves (`pit.income`, `pit.choices`), and a member of an IF (`pit.member`),
 * enters the contributions and the tax, and could be worked out of them: once such a fact is
 * stated, those figures are withheld with it. What is left is computed without the fact, so that
 * nothing shown depends on it: no figure, note or blocking issue.
 */

type Register = Awaited<ReturnType<typeof fiscalRegister>>;

const withheldNote: Issue = {
  code: 'PIT_PERSONAL_WITHHELD',
  severity: 'info',
  message:
    'Calculul contribuțiilor și al impozitului cuprinde date personale ale titularului, pe care nu le puteți vedea: CAS, CASS și impozitul datorat nu sunt afișate.',
};
type Note = Pick<Issue, 'code' | 'message'>;
const masked = <Item extends Note>(notes: readonly Item[]) =>
  notes.map((note) => ({ ...note, message: maskCnpText(note.message, true) }));

/** What the preparer or the reader gives of the holder, left out. */
const withoutHolder = (given: FiscalRegisterInput): FiscalRegisterInput => {
  const { otherIncome: _, otherStatus: __, casIncome: ___, ...books } = given;
  return { ...books, declaredIncome: [] };
};

/** What the books alone say of a year, whatever its holder stated or was given with the call:
 * for a return's readers without personal data (`d212WithoutPersonal`). */
export const booksRegister = (
  tx: Transaction,
  companyId: string,
  given: FiscalRegisterInput,
  rules: RuleContext,
  stated: Stated,
) => fiscalRegister(tx, companyId, withoutHolder(given), rules, stated.withoutPersonal());

/** The contributions and the tax without the figures personal data enters. */
const withheldFigures = ({ contributions, tax }: Pick<Register, 'contributions' | 'tax'>) => ({
  contributions: contributions && {
    ...contributions,
    cumulated: null,
    cas: {
      ...contributions.cas,
      threshold: null,
      base: null,
      due: null,
      exempt: null,
      deductible: null,
    },
    cass: {
      ...contributions.cass,
      cumulated: null,
      base: null,
      due: null,
      minimumDifference: null,
      deductible: null,
    },
    cassOther: null,
  },
  tax: tax && { ...tax, taxable: null, real: null, total: null },
});

/** The fiscal register as a caller reads it. Without personal data, once the holder stated
 * something the figures count: the books' part, with the contributions and the tax withheld
 * (`redacted`), whatever the call gives; a reader who gives amounts of their own where none is
 * stated reads what comes of them. `names`: whether the members' names are shown. */
export async function registerFor(
  tx: Transaction,
  companyId: string,
  given: FiscalRegisterInput,
  rules: RuleContext,
  { personal, names }: { personal: boolean; names: boolean },
) {
  const stated = await statedFacts(tx, companyId);
  const withheld = !personal && stated.countsPersonal(given.year);
  const register = withheld
    ? await booksRegister(tx, companyId, given, rules, stated)
    : await fiscalRegister(
        tx,
        companyId,
        given,
        rules,
        personal ? stated : stated.withoutPersonal(),
      );
  const { enterprise } = register;
  const shown = {
    ...register,
    enterprise: enterprise && {
      ...enterprise,
      members: enterprise.members.map((member) => ({
        ...member,
        name: !names ? null : personal ? member.name : maskCnpText(member.name, true),
      })),
    },
  };
  if (personal) return shown;
  return {
    ...shown,
    issues: [...masked(register.issues), ...(withheld ? [withheldNote] : [])],
    ...(withheld ? { redacted: true as const, ...withheldFigures(register) } : {}),
  };
}

/** What a D212's summary keeps for such callers when personal data entered its figures: the notes
 * of the books alone. Null when none did; absent in a summary that did not keep it. */
export interface WithheldSummary {
  notes: { code: string; message: string }[];
}

/** A prepared D212's summary, as its first step keeps it, for a caller who may not read personal
 * data (`redacted`): once personal data entered its figures, the contributions, the tax, the other
 * income and the losses a member carries are withheld, and so is all that would tell of them. A
 * member's return always counts their own situation; one whose summary does not say is taken to. */
export function d212WithoutPersonal(detail: string): string {
  let summary: Record<string, JsonValue> | null;
  try {
    summary = JSON.parse(detail) as typeof summary;
  } catch {
    return maskCnpText(detail, true);
  }
  if (!summary || typeof summary !== 'object') return maskCnpText(detail, true);
  const { withheld, ...rest } = summary;
  // The option for CASS is the holder's choice; it enters no other figure.
  const option = rest.cassOption ? { cassOption: null, redacted: true } : {};
  if (withheld === null) return JSON.stringify(maskCnps({ ...rest, ...option }));
  const kept = withheld as unknown as WithheldSummary | undefined;
  const member = Boolean(rest.member);
  const register = rest.register as Record<string, JsonValue> | undefined;
  return JSON.stringify(
    maskCnps({
      ...rest,
      ...(Object.fromEntries(
        [
          'cas',
          'cass',
          'cassOther',
          'cassOtherWithheld',
          'cassOtherToPay',
          'cassOtherToRecover',
          'cassOption',
          'tax',
        ].map((key) => [key, null]),
      ) as Record<string, null>),
      declared: [],
      warnings: [],
      notes: [
        ...masked(kept?.notes ?? []),
        { code: withheldNote.code, message: withheldNote.message },
      ],
      ...(member && Array.isArray(rest.sources)
        ? {
            sources: rest.sources.map((source) => ({
              ...(source as Record<string, JsonValue>),
              carried: null,
            })),
          }
        : {}),
      // Which years' losses a member stated, and the hashes of what their returns carry.
      ...(member
        ? { filings: [], ...(register ? { register: { ...register, told: [] } } : {}) }
        : {}),
      redacted: true,
    }),
  );
}

/** Whether personal data entered a prepared D212's figures, as `d212WithoutPersonal` reads it. */
export const d212CountsPersonal = (detail: string | null | undefined): boolean => {
  if (!detail) return true;
  try {
    const summary = JSON.parse(detail) as { withheld?: unknown } | null;
    return !summary || summary.withheld !== null;
  } catch {
    return true;
  }
};
