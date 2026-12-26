import { RuleContext, type ParameterRegister } from '../../../rules';
import { addDays, type LocalDate } from '../../../time';
import { halfYearReport } from '../../annual/half-year';
import { obligationDue } from '../../obligations';
import type { CaseOutcome, ReviewCase, ReviewSpec } from '../types';

/*
 * Readings of the annual statements the texts leave open (src/ro/annual): a company's
 * deadline, 31 May or the 150 days the accounting law had before OUG nr. 138/2024, and who
 * reports at 30 June. Each case runs the engine's code on a fixed year.
 */

const rulesOf = (register: ParameterRegister) => new RuleContext(register, 'preview');
const year = (value: number) => ({
  start: `${value}-01-01` as LocalDate,
  end: `${value}-12-31` as LocalDate,
});

function deadlineCase(title: string, facts: string, reportingYear: number): ReviewCase {
  return {
    title,
    facts,
    run(register) {
      const period = year(reportingYear);
      const due = obligationDue('S1003', period, rulesOf(register));
      const engine: CaseOutcome = {
        summary: `Termen: ${due.due}`,
        lines: [`31 mai al anului următor: ${due.nominal} → ${due.due}`],
      };
      const days = addDays(period.end, 150);
      const alternative: CaseOutcome = {
        summary: `Termen: ${days}, mutat dacă este zi nelucrătoare`,
        lines: [`A 150-a zi de la încheierea exercițiului: ${days}.`],
      };
      return { engine, alternative };
    },
  };
}

export const statementsDeadlineSpec: ReviewSpec = {
  key: 'ro.deadline.S1003',
  kind: 'interpretation',
  act: 'OUG138/2024',
  minutes: 15,
  readings: {
    engine:
      'O societate reglementată de Legea nr. 31/1990 cu exercițiul egal cu anul calendaristic depune situațiile financiare până la 31 mai inclusiv a anului următor: art. 36 alin. (1) lit. a) din Legea contabilității, modificat prin OUG nr. 138/2024, la fel ca OMF nr. 2.036/2025 pentru exercițiul 2025.',
    alternative:
      'Termenul rămâne de 150 de zile de la încheierea exercițiului, ca în textul Legii contabilității publicat de ANAF, neactualizat după OUG nr. 138/2024.',
  },
  question:
    'Pentru o societate cu exercițiul egal cu anul calendaristic, termenul situațiilor financiare anuale este 31 mai, iar cele 150 de zile se aplică doar celor cu exercițiu financiar diferit de anul calendaristic?',
  context: ['L82/1991:art.36(1)(a)'],
  cases: [
    deadlineCase(
      'Exercițiul 2025',
      'Situațiile financiare ale unei SRL pentru exercițiul încheiat la 31.12.2025; 30 mai 2026 este sâmbătă, 31 mai duminică, 1 iunie zi liberă.',
      2025,
    ),
    deadlineCase(
      'Exercițiul 2026, fără ordin publicat',
      'Situațiile financiare ale unei SRL pentru exercițiul încheiat la 31.12.2026; ordinul ministrului pentru 2026 nu este publicat, termenul este cel din lege.',
      2026,
    ),
    deadlineCase(
      'Exercițiul 2027, urmat de un an bisect',
      'Situațiile financiare ale unei SRL pentru exercițiul încheiat la 31.12.2027: a 150-a zi este 29 mai 2028, cu două zile înainte de 31 mai.',
      2027,
    ),
  ],
  gaps: [
    'Aceeași regulă se aplică microentităților (S1005) și entităților mici (S1003).',
    'Mutarea termenului dintr-o zi nelucrătoare urmează art. 36 alin. (1^1) din Legea contabilității; zilele libere legale sunt cele din calendarul aplicației.',
    'Un exercițiu financiar diferit de anul calendaristic nu este acoperit: aplicația nu listează situațiile lui financiare.',
  ],
};

function halfYearCase(
  title: string,
  facts: string,
  reportingYear: number,
  turnover: string,
  rate: string,
): ReviewCase {
  return {
    title,
    facts,
    run(register) {
      const bani = BigInt(Math.round(Number(turnover) * 100));
      const decision = halfYearReport(
        reportingYear,
        {
          previousNetTurnover: bani,
          rate: { rate, date: `${reportingYear - 1}-12-31` },
          excluded: null,
        },
        rulesOf(register),
      );
      const engine: CaseOutcome = {
        summary:
          decision.status === 'required'
            ? `Se întocmește, până la ${decision.due}`
            : 'Nu se întocmește',
        lines: decision.lines,
      };
      // The alternative: a reporting obligation kept every year, at 1.000.000 € and 30 June.
      const limit = 1_000_000 * Number(rate);
      const alternative: CaseOutcome = {
        summary: Number(turnover) > limit ? 'Se întocmește' : 'Nu se întocmește',
        lines: [`Pragul de 1.000.000 € aplicat și în ${reportingYear}: ${limit.toFixed(2)} lei.`],
      };
      return { engine, alternative };
    },
  };
}

export const halfYearSpec: ReviewSpec = {
  key: 'ro.halfyear.report',
  kind: 'interpretation',
  act: 'OMF1194/2025',
  minutes: 10,
  readings: {
    engine:
      'Raportarea la 30 iunie există doar în anii în care ministrul o cere prin ordin: în 2025 pentru cifra de afaceri netă a anului precedent peste 1.000.000 €, în 2026 deloc, căci ordinul nu a fost emis și ANAF nu publică S1027–S1050.',
    alternative:
      'Raportarea la 30 iunie este o obligație anuală pentru cei peste 1.000.000 €, și în lipsa ordinului pentru 2026.',
  },
  question:
    'Pentru 30 iunie 2026, în lipsa unui ordin al ministrului finanțelor și a formularelor ANAF S1027–S1050, este corect că nicio entitate nu întocmește raportarea contabilă semestrială?',
  context: [],
  cases: [
    halfYearCase(
      '2025, peste prag',
      'Cifra de afaceri netă 2024: 5.200.000 lei; curs ipotetic al EUR la 31.12.2024: 4,9741 lei.',
      2025,
      '5200000',
      '4.9741',
    ),
    halfYearCase(
      '2025, sub prag',
      'Cifra de afaceri netă 2024: 4.800.000 lei; curs ipotetic al EUR la 31.12.2024: 4,9741 lei.',
      2025,
      '4800000',
      '4.9741',
    ),
    halfYearCase(
      '2026, peste prag, fără ordin',
      'Cifra de afaceri netă 2025: 5.200.000 lei; curs ipotetic 5,0800 lei/€.',
      2026,
      '5200000',
      '5.0800',
    ),
  ],
  gaps: [
    'Comunicatul Ministerului Finanțelor privind renunțarea la raportarea din 2026 nu a fost citit pe site-ul ministerului; lectura se sprijină pe lipsa ordinului și a formularelor din pagina ANAF.',
    'Cursurile din cazuri sunt ipotetice; în aplicație cursul BNR valabil la încheierea exercițiului precedent se ia din cursurile importate.',
  ],
};
