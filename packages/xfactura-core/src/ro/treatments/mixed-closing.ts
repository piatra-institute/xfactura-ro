import type { Issue, MixedClosing } from '../../kernel';
import { formatMoney } from '../../money';
import { questionIssue, type QuestionRequest } from '../../questions/kinds';

const lei = (bani: bigint) => formatMoney(bani, 'RON');

/** The question that settles which lines of the note close classes 6 and 7. */
export const closingQuestion = (note: MixedClosing): QuestionRequest => ({
  kind: 'closing.lines',
  subject: { kind: 'entry', id: note.entryId },
  params: {
    number: note.number,
    date: note.date,
    lines: note.lines.map((item) => ({
      line: item.line,
      account: item.account,
      side: item.side,
      amount: lei(item.bani),
    })),
  },
});

export const closingMessage = (note: MixedClosing) =>
  `Nota nr. ${note.number} din ${note.date} închide venituri și cheltuieli în 121, dar cuprinde și alte înregistrări, iar sumele nu corespund: liniile care par a fi de închidere dau un rezultat de ${lei(note.closing)} lei, iar în 121 s-au înregistrat pentru ele ${lei(note.moved)} lei. Nu se poate stabili cât din notă este închidere, deci nici cât sunt veniturile și cheltuielile. Stornați nota și înregistrați separat închiderea și celelalte operațiuni, sau precizați care linii sunt de închidere (întrebarea closing.lines).`;

/** What stops everything computed from the turnover of classes 6 and 7 of such a note. */
export const closingIssue = (note: MixedClosing): Issue =>
  questionIssue('CLOSING_MIXED', closingMessage(note), closingQuestion(note));
