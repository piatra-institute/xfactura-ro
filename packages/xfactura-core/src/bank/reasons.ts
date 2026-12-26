import type { MatchReason } from './match';

/*
 * Why the engine prepared a proposal, asked or waited, as a person reads it: beside the proposal
 * they approve, and on the worklist.
 */

const matched: Record<MatchReason, string> = {
  number: 'Textul plății indică numărul facturii.',
  number_part: 'Textul plății indică numărul facturii partenerului, fără serie.',
  unknown_document: 'Textul indică un document care nu este în registre.',
  other_direction: 'Factura indicată este de încasat, iar suma a fost plătită (sau invers).',
  amount: 'Suma este exact cea rămasă de decontat.',
  partial: 'Suma este mai mică decât cea rămasă de decontat.',
  balance: 'Suma acoperă exact tot ce era de decontat.',
  partner_account: 'Contul bancar este al partenerului, din plăți anterioare.',
  partner_stated_account: 'Contul bancar este cel înscris pe factura partenerului.',
  new_account:
    'Atenție: contul în care s-a plătit nu este printre cele cunoscute ale furnizorului. Verificați-l cu furnizorul înainte de aprobare.',
  account_unread:
    'Atenție: extrasul indică pentru beneficiar un cont care nu a putut fi citit. Verificați-l înainte de aprobare.',
  unknown_payee:
    'Atenție: o plată a mers într-un cont care nu este printre cele cunoscute ale salariaților, iar extrasul nu numește beneficiarul. Verificați-l înainte de aprobare.',
  other_payee: 'O plată din lot a mers către altcineva decât cel căruia i s-ar deconta totalul.',
  due: 'Dintre sumele egale ale partenerului, este singura ajunsă la scadență.',
  batch: 'Banca a înregistrat mai multe plăți împreună; fiecare a fost identificată separat.',
  partner_tax_id: 'Codul fiscal este al partenerului.',
  partner_name: 'Numele este al partenerului.',
  partner_ambiguous: 'Mai mulți parteneri se potrivesc.',
  partner_conflict: 'Datele plății indică parteneri diferiți.',
  bank_code: 'Banca indică tipul operațiunii prin codul ei.',
  bank_text: 'Banca descrie operațiunea ca fiind comision sau dobândă.',
  precedent: 'Înregistrări anterioare asemănătoare au folosit același cont.',
  words: 'Textul plății spune ce reprezintă suma.',
  words_conflict: 'Textul plății indică altceva decât registrele.',
  not_understood: 'Textul plății conține ceva ce nu a putut fi interpretat.',
  other_period: 'Textul plății indică altă dată sau altă lună decât cea a facturii.',
  partner_words: 'Cuvintele plății au mai fost confirmate de o persoană pentru acest partener.',
  more_than_number: 'Textul plății spune mai mult decât numărul facturii și numele partenerului.',
  own_account: 'Transfer între conturile companiei.',
  treasury_account: 'Contul este deschis la Trezoreria Statului.',
  budget_code: 'Contul de trezorerie corespunde acestui impozit.',
  other_tax_id: 'Textul indică altă companie.',
  excess: 'Suma este mai mare decât documentele indicate.',
  settled: 'Documentul indicat este deja decontat.',
  later_document: 'Documentul indicat are o dată ulterioară plății.',
  pending_document: 'Așteaptă înregistrarea documentului.',
  nothing_open: 'Partenerul nu are nicio sumă de decontat.',
  currency: 'Documentul este în altă monedă.',
  reversal: 'Textul indică o restituire sau o stornare.',
  template: 'Se aplică un șablon aprobat.',
};

export const reasonLabels: Readonly<Record<string, string>> = {
  ...matched,
  answer: 'Respectă răspunsul dat de o persoană.',
  partner_answer: 'Respectă răspunsul dat pentru o factură asemănătoare a aceluiași partener.',
  payroll_run: 'Statul de salarii al lunii este calculat.',
  month_end: 'Luna s-a încheiat și documentele ei sunt înregistrate.',
  // What a subject waits for.
  spv: 'Așteaptă citirea mesajelor din SPV. Dacă citirea s-a oprit, verificați conexiunea cu ANAF.',
  payroll: 'Așteaptă înregistrarea statului de salarii: salariatul nu are nicio sumă de plată.',
  partner_question: 'Așteaptă răspunsul despre altă factură a aceluiași partener.',
  earlier_tax_payment: 'Așteaptă contabilizarea plății mai vechi către buget.',
  documents: 'Așteaptă înregistrarea documentelor lunii.',
  bank: 'Așteaptă clarificarea mișcărilor bancare ale lunii.',
  transmission: 'Așteaptă încheierea termenului de transmitere în RO e-Factura.',
  authority: 'Așteaptă confirmarea autorității fiscale.',
};
