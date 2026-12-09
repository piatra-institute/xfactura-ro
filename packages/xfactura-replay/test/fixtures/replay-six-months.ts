import type { D406 } from 'xfactura-core/ro/saft/d406';
import { createHash } from 'node:crypto';
import { readD406 } from 'xfactura-core/ro/saft/read';
import type { CompanyFiling } from '../../src/mapping/corpus';
import { line, marker, replayModel, vat } from './replay-books';

/** Invented, minimal D406 payloads with independently stated balances and movements. */
export function sixMonthFilings() {
  const models: D406[] = [];
  for (let month = 1; month <= 6; month++) {
    const transactions: D406['journals'][number]['transactions'] =
      month === 1
        ? [
            {
              id: 'ZERO-PLAIN-PRIVATE',
              date: '2026-01-07',
              description: 'Notă fără mișcare inventată',
              lines: [line('Z1', '628', 'debit', '0.00')],
            },
            {
              id: 'ZERO-TAX-PRIVATE',
              date: '2026-01-08',
              description: 'Notă fiscală zero inventată',
              lines: [
                line('Z2', '4426', 'debit', '0.00', { tax: [marker('308302')] }),
                line('Z3', '401', 'credit', '0.00'),
              ],
            },
          ]
        : month === 2
          ? [
              {
                id: 'MISSING-TAX-PRIVATE',
                date: '2026-02-09',
                description: 'Achiziție inventată fără explicația TVA',
                lines: [
                  line('P1', '628', 'debit', '83.17'),
                  line('P2', '4426', 'debit', '17.43'),
                  line('P3', '401', 'credit', '100.60'),
                ],
              },
            ]
          : month === 3
            ? [
                {
                  id: 'AMBIGUOUS-PRIVATE',
                  date: '2026-03-10',
                  description: 'Achiziție inventată cu două citiri',
                  lines: [
                    line('A1', '628', 'debit', '49.37', { tax: [vat('308302', '49.37', '0.00')] }),
                    line('A2', '462', 'credit', '49.37'),
                  ],
                },
              ]
            : month === 4
              ? [
                  {
                    id: 'PAYMENT-PRIVATE',
                    date: '2026-04-11',
                    description: 'Plată inventată',
                    lines: [
                      line('S1', '462', 'debit', '49.37'),
                      line('S2', '5311', 'credit', '49.37'),
                    ],
                  },
                ]
              : [];
    const model = replayModel(
      month,
      {},
      { customer: '0', supplier: '0' },
      {
        journals: [{ id: 'J', type: 'J', description: 'Jurnal inventat', transactions }],
        salesInvoices: [],
        purchaseInvoices: [],
        payments: [],
      },
    );
    model.customers = [];
    model.suppliers = [];
    const openings: Record<string, string> = {
      '1012': '-731.47',
      '5311': month <= 4 ? '731.47' : '684.47',
      '401': month <= 2 ? '0' : '-100.60',
      '4426': month <= 2 ? '0' : '17.43',
      '628': month <= 2 ? '0' : month === 3 ? '83.17' : '132.54',
      '462': month === 4 ? '-49.37' : '0',
      '8039': '46.82',
      '6028': '0',
    };
    model.accounts = Object.entries(openings).map(([code, opening]) => ({
      code,
      description: `Cont inventat ${code}`,
      opening,
    }));
    models.push(model);
  }
  const filings: CompanyFiling[] = models.map((model, index) => {
    const month = index + 1;
    const closing: Record<string, string> = {
      '1012': '-731.47',
      '5311': month < 4 ? '731.47' : month === 4 ? '682.10' : '684.47',
      '401': month < 2 ? '0' : '-100.60',
      '4426': month < 2 ? '0' : '17.43',
      '628': month < 2 ? '0' : month === 2 ? '83.17' : '132.54',
      '462': month === 3 ? '-49.37' : '0',
      '8039': '46.82',
      '6028': '0',
    };
    const tag = (name: string, value: string | number) => `<${name}>${value}</${name}>`;
    const balance = (name: string, value: string) =>
      tag(`${name}${value.startsWith('-') ? 'Credit' : 'Debit'}Balance`, value.replace(/^-/, ''));
    const accounts = model.accounts
      .filter((item) => month < 5 || item.code !== '462')
      .map((item) =>
        tag(
          'Account',
          tag('AccountID', item.code) +
            tag('StandardAccountID', item.code) +
            tag('AccountDescription', item.description) +
            balance('Opening', item.opening) +
            balance('Closing', closing[item.code]!),
        ),
      )
      .join('');
    const transactions = model.journals[0]!.transactions.map((transaction) =>
      tag(
        'Transaction',
        tag('TransactionID', transaction.id) +
          tag('Period', month) +
          tag('PeriodYear', 2026) +
          tag('TransactionDate', transaction.date) +
          tag('GLPostingDate', transaction.date) +
          tag('Description', transaction.description) +
          transaction.lines
            .map((line) =>
              tag(
                'TransactionLine',
                tag('RecordID', line.id) +
                  tag('AccountID', line.account) +
                  tag(
                    line.side === 'debit' ? 'DebitAmount' : 'CreditAmount',
                    tag('Amount', line.amount),
                  ) +
                  (line.tax ?? [])
                    .map((tax) =>
                      tag(
                        'TaxInformation',
                        tag('TaxType', tax.type) +
                          tag('TaxCode', tax.code) +
                          (tax.base === undefined ? '' : tag('TaxBase', tax.base)) +
                          tag('TaxAmount', tag('Amount', tax.amount)),
                      ),
                    )
                    .join(''),
              ),
            )
            .join(''),
      ),
    ).join('');
    const days = [31, 28, 31, 30, 31, 30][index];
    const xml = new TextEncoder().encode(
      `<AuditFile xmlns="mfp:anaf:dgti:d406:declaratie:v1"><Header><Company><RegistrationNumber>${model.company.cui}</RegistrationNumber><Name>${model.company.name}</Name></Company><DefaultCurrencyCode>RON</DefaultCurrencyCode><SelectionCriteria><SelectionStartDate>2026-0${month}-01</SelectionStartDate><SelectionEndDate>2026-0${month}-${days}</SelectionEndDate></SelectionCriteria></Header><MasterFiles><GeneralLedgerAccounts>${accounts}</GeneralLedgerAccounts></MasterFiles><GeneralLedgerEntries><Journal><JournalID>J</JournalID>${transactions}</Journal></GeneralLedgerEntries></AuditFile>`,
    );
    return { xml, filed: readD406(xml), sha256: createHash('sha256').update(xml).digest('hex') };
  });
  return filings;
}

export const sixMonthReadings = [
  {
    kind: 'tax-line-unexplained',
    reference: '2026-02-01/J/MISSING-TAX-PRIVATE',
    line: 1,
    taxCode: '301104',
    reason: 'Citire sintetică a notei fără cod.',
    statedBy: 'Contabil Inventat',
  },
  {
    kind: 'tax-code-ambiguous',
    reference: '2026-03-01/J/AMBIGUOUS-PRIVATE',
    taxCode: '308302',
    code: 'EX-IN',
    reason: 'Citire sintetică a operațiunii scutite.',
    statedBy: 'Contabil Inventat',
  },
] as const;
