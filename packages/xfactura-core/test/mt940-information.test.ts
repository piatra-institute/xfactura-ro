import { describe, expect, test } from 'bun:test';
import { entryText, informationDetails } from '../src/bank/mt940-information';
import { parseMt940 } from '../src/bank/mt940';
import {
  checkedStatements,
  entrySourceId,
  movementOf,
  statementFinancialHash,
} from '../src/bank/statement-document';
import { iban as own, mt940 } from './fixtures/bank';

/*
 * Field 86 as the layouts published for Romania write it. The party, its account and the payment's
 * text are read; what a layout does not say is left in the entry's text. Every name, account and
 * code is synthetic.
 */

/** A Romanian IBAN with valid check digits. */
function ibanOf(bank: string, account: string) {
  const bban = `${bank}${account.padStart(16, '0')}`;
  const digits = `${bban}RO00`.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  return `RO${String(98n - (BigInt(digits) % 97n)).padStart(2, '0')}${bban}`;
}
const theirs = ibanOf('BTRL', '7001');
const other = ibanOf('INGB', '7002');
const read = (text: string, amount = '-10.00') => informationDetails(text, amount, own)[0];

describe('field 86 of an MT940 entry', () => {
  test('BRD: name, account, fiscal code and text of a national payment', () => {
    const text = [
      `000+20Plata OP+30BTRLRO22X+31${theirs}`,
      '+32EXEMPLU FURNIZOR SRL+33RO18547290',
      '+23Contravaloare factura F-10+240 din 05.08.2026',
    ].join('\n');
    expect(read(text)).toEqual({
      references: { CounterpartyCui: '18547290' },
      amount: null,
      remittance: ['Contravaloare factura F-10 0 din 05.08.2026'],
      debtor: null,
      creditor: 'EXEMPLU FURNIZOR SRL',
      debtorAccount: null,
      creditorAccount: theirs,
    });
    // Money received: the same subfields name who paid.
    expect(read(text, '10.00')).toMatchObject({
      debtor: 'EXEMPLU FURNIZOR SRL',
      debtorAccount: theirs,
      creditor: null,
    });
  });

  test('BRD: a field full to its 27 characters runs on, `/` is no fiscal code, abroad 21 names', () => {
    const full = 'Factura F-100 din 05.08.202';
    expect(full).toHaveLength(27);
    expect(read(`000+20Plata+32EXEMPLU SRL+33/+23${full}+246 rest`)).toMatchObject({
      references: {},
      remittance: ['Factura F-100 din 05.08.2026 rest'],
    });
    expect(read(`000+20Plata externa+31${theirs}\n+21EXAMPLE GMBH\n+22X\n+23INV 7`)).toMatchObject({
      creditor: 'EXAMPLE GMBH',
      creditorAccount: theirs,
      remittance: ['INV 7'],
    });
  });

  test('BRD: a separator inside a text is text', () => {
    expect(read('000+20Plata+32EXEMPLU SRL+23tel +40700000000')).toMatchObject({
      remittance: ['tel +40700000000'],
    });
  });

  test('a person’s code in the fiscal code’s place is not read out of the text', () => {
    expect(read('000+20Plata+32IONESCU DAN+331800101400016+23chirie')!.references).toEqual({});
  });

  test('ING: the published example, broken across lines at the width of the field', () => {
    const text = [
      '110~20AMT SNT EUR 93874,85       ~21                           ~',
      '22EXCHANGE RATE: 0,500000 ~32RECEIVING CUSTOMER COMPANY ~33EIN',
      `DHOVEN NEDERLAND ~31${theirs} ~23ING BANK`,
      'AMSTERDAM THE NETH~25PAYMENT DETAILS LINE 01 ~26PAYMENT DETAILS',
      ' LINE 02 ~60LINE6~61     ~',
    ].join('\n');
    expect(read(text)).toMatchObject({
      creditor: 'RECEIVING CUSTOMER COMPANY EINDHOVEN NEDERLAND',
      creditorAccount: theirs,
      remittance: ['PAYMENT DETAILS LINE 01 PAYMENT DETAILS LINE 02 LINE6'],
    });
  });

  test('ING: an accounting entry and an exchange name no party, so nothing is claimed', () => {
    expect(
      informationDetails(
        '110~20AMT RCD RON 15000,00 ~\n21CHARGES IN RELATION TO OUR ~22CREDIT T ~\n25DOBANDA ~',
        '-5.00',
        own,
      ),
    ).toEqual([]);
    expect(
      informationDetails(
        '110~20DEAL DATE: 14 OCT 07 ~23USD 2000000,00 ~25EUR 2000000,00 ~28DEMO ~',
        '5.00',
        own,
      ),
    ).toEqual([]);
  });

  test('`?` subfields: 31 the account, 32 and 33 the name, `.` for nothing', () => {
    expect(
      read(`020?00Transfer?10123?20Factura F-7?21.?31${theirs}?32EXEMPLU SRL?33.`),
    ).toMatchObject({
      creditor: 'EXEMPLU SRL',
      creditorAccount: theirs,
      remittance: ['Factura F-7'],
    });
  });

  test('code words: party, references and a structured remittance', () => {
    expect(
      read(
        `/EREF/OP-2026-33//CNTP/${theirs}/BTRLRO22/Exemplu Fur\nnizor SRL/Cluj//REMI/USTD//Fact/ F-7 12\n3/`,
      ),
    ).toEqual({
      references: { EndToEndId: 'OP-2026-33' },
      amount: null,
      remittance: ['Fact/ F-7 123'],
      debtor: null,
      creditor: 'Exemplu Furnizor SRL',
      debtorAccount: null,
      creditorAccount: theirs,
    });
    expect(read('/CNTP/X/B/Nume SRL//REMI/STRD/ISO/RF18539007547034/')).toMatchObject({
      references: { CreditorReference: 'RF18539007547034' },
      creditorAccount: null,
    });
  });

  test('free text: only an IBAN that stands alone and checks is read; the rest stays text', () => {
    expect(read(`Plata catre EXEMPLU SRL ${theirs} factura 7`)).toMatchObject({
      creditor: null,
      creditorAccount: theirs,
      remittance: [],
      references: {},
    });
    const wrong = `${theirs.slice(0, -1)}${theirs.endsWith('9') ? '8' : '9'}`;
    for (const text of [
      'Comision administrare cont',
      `Transfer ${theirs} ${other}`,
      `Din contul ${own}`,
      `Plata ${wrong}`,
      'Suma 100+20 lei',
      'Ref /ALT/ ceva',
      '',
    ])
      expect(informationDetails(text, '-1.00', own)).toEqual([]);
  });
});

describe('what a payer writes is not what the bank says', () => {
  test('an IBAN in free text is a word of its own, of money paid out only', () => {
    for (const text of [`Plata XE${theirs}`, `Ref ${theirs}12345`, `Ref 7${theirs}`])
      expect(informationDetails(text, '-1.00', own)).toEqual([]);
    for (const text of [`Catre ${theirs}, factura 7`, `Plata\n${theirs}\nfactura`])
      expect(read(text)).toMatchObject({ creditorAccount: theirs });
    // The bank breaks a long line anywhere.
    expect(read(`Plata ${theirs.slice(0, 9)}\n${theirs.slice(9)} factura`)).toMatchObject({
      creditorAccount: theirs,
    });
    expect(informationDetails(`Va rugam restituiti in ${theirs}`, '1.00', own)).toEqual([]);
  });

  test('a party written inside the remittance or a reference is nobody’s', () => {
    const fake = `/CNTP/${other}/X/FALS/`;
    const real = `/CNTP/${theirs}/BIC/EXEMPLU SRL/CLUJ/`;
    expect(read(`${real}/REMI/USTD//plata ${fake}`)).toMatchObject({
      creditor: 'EXEMPLU SRL',
      creditorAccount: theirs,
    });
    expect(read(`/EREF/1//REMI/USTD//plata ${fake}`)).toMatchObject({
      creditor: null,
      creditorAccount: null,
    });
    // Two before the remittance: which one is the bank's is not known.
    expect(read(`/EREF/1${fake}${real}/REMI/USTD//x/`)).toMatchObject({
      creditor: null,
      creditorAccount: null,
    });
    expect(read(`020?00Plata?20x?31${other}?32FALS?31${theirs}?32EXEMPLU SRL`)).toMatchObject({
      creditor: null,
      creditorAccount: null,
    });
  });
});

describe('what the new reading leaves as it was', () => {
  test('an entry’s text, identity and the statement’s hash do not read the parsed field', () => {
    const year = { from: '2026-01-01', to: '2026-12-31' };
    const structured = mt940.replace(
      /:86:[^\n]*/,
      `:86:000+20Plata+31${theirs}+32EXEMPLU SRL+23F-7`,
    );
    const [statement] = checkedStatements(parseMt940(structured, year), year);
    const entry = statement!.entries.find((item) => item.details.length)!;
    expect(entry.reference).toStartWith(`000+20Plata+31${theirs}`);
    const bare = {
      ...statement!,
      entries: statement!.entries.map((item) => ({ ...item, details: [] })),
    };
    expect(statementFinancialHash(bare)).toBe(statementFinancialHash(statement!));
    expect(entrySourceId(bare, { ...entry, details: [] })).toBe(entrySourceId(statement!, entry));
    expect(movementOf(entry)).toMatchObject({
      counterparty: 'EXEMPLU SRL',
      counterpartyAccount: theirs,
      parts: [],
    });
  });
});

describe('what a field 86 says the money is', () => {
  test('is read without its layout, with the bank’s own words apart', () => {
    expect(entryText('000+20COMISION+23Comision op 14', ['Comision op 14'])).toEqual({
      text: 'COMISION\nComision op 14',
      description: 'COMISION',
      accountUnread: false,
    });
    // A plain transfer says nothing of what it is for; a return does.
    expect(entryText('000+20Plata OP+23Factura 14', ['Factura 14']).text).toBe('Factura 14');
    expect(entryText('000+20Retur plata+23Factura 14', ['Factura 14']).text).toBe(
      'Retur plata\nFactura 14',
    );
    expect(entryText('805?00Comision?20administrare', ['administrare']).description).toBe(
      'Comision',
    );
  });
  test('and says when the account it states cannot be read', () => {
    const unread = (text: string) => entryText(text).accountUnread;
    expect(unread('000+20Plata+23Factura 1+31US12345678901234+32A SRL')).toBe(true);
    expect(unread(`000+20Plata+23Factura 1+31${theirs}+31${other}+32A SRL`)).toBe(true);
    expect(unread(`000+20Plata+23Factura 1+31${theirs}+32A SRL`)).toBe(false);
    expect(unread('000+20Plata+23Factura 1+31.+32A SRL')).toBe(false);
    expect(unread('/CNTP/US12345678901234/BIC/A SRL/X//REMI/USTD//Factura 1/')).toBe(true);
    expect(unread(`/CNTP/${theirs}/BIC/A SRL/X//REMI/USTD//Factura 1/`)).toBe(false);
    expect(unread('Factura 1')).toBe(false);
  });
  test('ING’s accounting entries are told by its reference; anything else is left whole', () => {
    const text = '110~20AMT SNT RON 5,00~21ADMINISTRARE CONT~25COMISION';
    expect(entryText(text, [], 'AC123').description).toBe('COMISION ADMINISTRARE CONT');
    expect(entryText(text, [], 'PA123')).toEqual({ text, description: null, accountUnread: false });
    for (const other of ['Comision bancar', '000 Comision', '', '000+20Comision+32A SRL+32B SRL'])
      expect(entryText(other)).toEqual({ text: other, description: null, accountUnread: false });
    const returned = '/RTRN/AC04//REMI/Factura 14';
    expect(entryText(returned, ['Factura 14']).text).toBe(returned);
    expect(entryText('/EREF/A1/REMI/Factura 14', ['Factura 14']).text).toBe('Factura 14');
  });
});
