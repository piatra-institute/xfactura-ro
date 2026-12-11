import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { z } from 'zod';
import type { Treatment } from 'xfactura-core/kernel';
import { parseLocalDate } from 'xfactura-core/time';
import type { ActionView } from '../../source/engine/kernel/actions';
import {
  DukIntegrator,
  type DeclarationValidator,
} from '../../source/engine/adapters/declaration-validator';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const official = DukIntegrator.available(dist) && Bun.which('java') ? test : test.skip;
const cui = '18547290';
const options = {
  declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
  caen: '6201',
  bank: 'Banca Exemplu',
  account: 'RO49AAAA1B31007593840000',
};
type Artifact = {
  id: string;
  state: string;
  xmlHash: string;
  steps: { state: string; detail: string | null; evidenceId: string | null }[];
};

/** A purchase whose tax entry deducts 22.00 lei of its 21.00 lei of VAT, which no real treatment
 * books: the return must still refuse it. */
const overDeduction: Treatment<{ reference: string }> = {
  id: 'test.overDeduction',
  version: 1,
  description: 'Achiziție de test cu TVA dedusă peste cea aferentă.',
  summary: 'Test purchase whose tax entry deducts more than its VAT.',
  input: z.object({ reference: z.string() }).strict(),
  agent: true,
  subject: (input) => `test:${input.reference}`,
  plan: () => ({}),
  evaluate: () => {
    const date = parseLocalDate('2026-10-10');
    return {
      effect: {
        schema: 'effect@1',
        date,
        journalClass: 'general',
        journalCode: 'DIVERSE',
        description: 'Achiziție de test',
        lines: [
          { account: '628', side: 'D', bani: 10000n },
          { account: '4426', side: 'D', bani: 2200n },
          { account: '5121', side: 'C', bani: 12200n },
        ],
        openItems: [],
        taxEntries: [
          {
            key: 'vat',
            tax: 'VAT',
            code: 'S-21',
            direction: 'input',
            baseBani: 10000n,
            taxBani: 2100n,
            deductibleBani: 2200n,
            taxPoint: date,
            exigibility: date,
            taxPeriod: '2026-10',
            line: 1,
            ledgerBani: 2200n,
            attributes: {},
          },
        ],
        schedules: [],
        explanation: { summary: 'test' },
      },
      issues: [],
    };
  },
};

async function company(validator?: DeclarationValidator, year = 2026, treatments?: Treatment[]) {
  const s = await scenario({
    cui,
    year,
    ...(validator ? { declarationValidator: validator } : {}),
    ...(treatments ? { treatments } : {}),
  });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: 'Exemplu Servicii SRL',
      vatId: `RO${cui}`,
      address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  const book = async (
    input: XmlInput,
    account: string,
    deduction?: 'full' | 'none' | 'limited',
  ) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${input.number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(invoiceXml({ company: cui, ...input })).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      account,
      ...(deduction ? { deduction } : {}),
    });
    // The reviewer confirms what the proposal asks to (a reduced rate, a vehicle's deduction).
    const acknowledge = proposal.issues
      .filter((issue) => issue.severity === 'ack')
      .map((issue) => issue.code);
    return s.post(await s.approve(proposal, s.reviewer, acknowledge));
  };
  const prepare = (period = '2026-10') =>
    s.invoke<Artifact>(s.owner, 'declarations.prepare', { kind: 'D300', period, options });
  return { s, book, prepare };
}

const rows = (artifact: Artifact) =>
  (JSON.parse(artifact.steps[0]!.detail!) as { rows: Record<string, number> }).rows;

/** The rows the prepared XML writes, the computed totals among them. */
const written = async (s: Scenario, artifact: Artifact) =>
  Object.fromEntries(
    [
      ...(await s.objects.get(s.company.id, artifact.xmlHash))
        .toString()
        .matchAll(/ (R\d+(?:_\d+)+)="(-?\d+)"/g),
    ].map(([, element, value]) => [element, Number(value)]),
  );

describe('D300 from the books', () => {
  test('collected VAT by rate, purchases with all their VAT, and the VAT deducted, in whole lei', async () => {
    const { book, prepare } = await company();
    await book(
      { number: 'V-1', direction: 'sale', net: '1000.40', tax: '210.08', gross: '1210.48' },
      '704',
    );
    await book({ number: 'F-1', net: '500.00', tax: '105.00', gross: '605.00' }, '628');
    await book({ number: 'F-2', net: '100.00', tax: '21.00', gross: '121.00' }, '623', 'none');
    const prepared = await prepare();
    expect(prepared.state).toBe('prepared');
    expect(rows(prepared)).toEqual({ R9_1: 1000, R9_2: 210, R22_1: 600, R22_2: 126, R28_2: 105 });
  });

  test('rd. 31 sums the deduction of each row of rd. 30 rounded as that row: rounding alone never takes it above rd. 30', async () => {
    const { s, book, prepare } = await company();
    // 10.40 lei of VAT on rd. 24 and 5.40 lei on rd. 25, both deducted: 10 + 5 lei, where the
    // 15.80 lei deducted rounded once would be 16.
    await book({ number: 'F-21', net: '49.52', tax: '10.40', gross: '59.92' }, '628');
    await book({ number: 'F-11', rate: '11', net: '49.09', tax: '5.40', gross: '54.49' }, '628');
    const prepared = await prepare();
    expect(prepared.state).toBe('prepared');
    expect(rows(prepared)).toEqual({ R22_1: 50, R22_2: 10, R23_1: 49, R23_2: 5, R28_2: 15 });
    expect(await written(s, prepared)).toMatchObject({ R27_2: 15, R28_2: 15 });
  });

  test("a vehicle's half deduction: rd. 31 holds its row's deducted share rounded, plus the other rows'", async () => {
    const { s, book, prepare } = await company();
    // rd. 24: fuel for a car not used only for the business, 5.20 of its 10.40 lei deducted
    // (art. 298), and 2.10 lei deducted in full: 7.30 lei deducted on the row, 7 lei; rd. 25: 5.40
    // lei, 5 lei. The 12.70 lei deducted rounded once would be 13.
    await book({ number: 'F-CAR', net: '49.52', tax: '10.40', gross: '59.92' }, '6022', 'limited');
    await book({ number: 'F-21', net: '10.00', tax: '2.10', gross: '12.10' }, '628');
    await book({ number: 'F-11', rate: '11', net: '49.09', tax: '5.40', gross: '54.49' }, '628');
    const prepared = await prepare();
    expect(rows(prepared)).toEqual({ R22_1: 60, R22_2: 13, R23_1: 49, R23_2: 5, R28_2: 12 });
    expect(await written(s, prepared)).toMatchObject({ R27_2: 18, R28_2: 12 });
  });

  test('an entry deducting more than its VAT is still refused (D300_DEDUCTED)', async () => {
    const { s, prepare } = await company(undefined, 2026, [overDeduction]);
    await s.book('test.overDeduction', { reference: 'F-OVER' });
    expect((await s.refused(prepare()))?.code).toBe('D300_DEDUCTED');
  });

  test("carries the previous return's negative balance unless a refund was requested", async () => {
    const accept: DeclarationValidator = {
      id: 'validator de test',
      validate: async () => ({ ok: true, messages: [] }),
      pdf: async () => ({ ok: false, messages: [] }),
    };
    for (const refundRequested of [false, true]) {
      const { s, book } = await company(accept);
      await book(
        { number: 'F-5', date: '2026-09-10', net: '30000.00', tax: '6300.00', gross: '36300.00' },
        '628',
      );
      const september = await s.invoke<Artifact>(s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: '2026-09',
        options: { ...options, refundRequested },
      });
      const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: september.id,
      });
      await s.invoke(s.reviewer, 'actions.approve', {
        id: request.id,
        previewHash: request.previewHash,
      });
      await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
      await book({ number: 'V-5', direction: 'sale', date: '2026-10-05' }, '704');
      // October carries September's 6,300 lei unless refunded: carrying it forward is the
      // company's choice (art. 303 alin. (7)).
      const october = await s.invoke<Artifact>(s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: '2026-10',
        options: { ...options, refundRequested: false },
      });
      if (refundRequested) expect(rows(october).R38_2).toBeUndefined();
      else expect(rows(october).R38_2).toBe(6300);
      expect(
        (
          await s.refused(
            s.invoke(s.owner, 'declarations.prepare', {
              kind: 'D300',
              period: '2026-10',
              options: { ...options, previous: { negative: 5 } },
            }),
          )
        )?.code,
      ).toBe('PREVIOUS_KNOWN');
    }
  });

  test('refuses the wrong VAT period, a period before the books and a period without a format', async () => {
    const { s, book, prepare } = await company();
    await book({ number: 'V-2', direction: 'sale' }, '704');
    expect((await s.refused(prepare('2026-Q4')))?.code).toBe('VAT_PERIOD');
    expect((await s.refused(prepare('2025-06')))?.code).toBe('DECLARATION_BEFORE_BOOKS');
    const historical = await company(undefined, 2025);
    expect((await historical.s.refused(historical.prepare('2025-06')))?.code).toBe('FORMAT_GAP');
  });

  official(
    "passes ANAF's validator, is authorized on its exact XML and exports the PDF to sign",
    async () => {
      const { s, book, prepare } = await company(new DukIntegrator(dist));
      await book({ number: 'V-3', direction: 'sale' }, '704');
      await book({ number: 'F-3', net: '50.00', tax: '10.50', gross: '60.50' }, '628');
      const prepared = await prepare();
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
      const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: prepared.id,
      });
      await s.invoke(s.reviewer, 'actions.approve', {
        id: request.id,
        previewHash: request.previewHash,
      });
      await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
      const exported = await s.invoke<Artifact & { steps: { state: string }[] }>(
        s.owner,
        'declarations.pdf',
        {
          artifactId: prepared.id,
        },
      );
      expect(exported.state).toBe('exported_for_signing');
      // The company signs ANAF's PDF; a signer appends its signature as an incremental update.
      const pdf = (await s.engine.evidence.read(s.owner, exported.steps.at(-1)!.evidenceId!)).bytes;
      const signed = new Uint8Array([
        ...pdf,
        ...new TextEncoder().encode(
          '\n9000 0 obj\n<< /Type /Sig /ByteRange [0 0 0 0] /Contents <00> >>\nendobj\n%%EOF\n',
        ),
      ]);
      const { id: signedId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: 'D300-semnat.pdf',
        mediaType: 'application/pdf',
        base64: Buffer.from(signed).toString('base64'),
      });
      await s.invoke(s.owner, 'declarations.importSigned', {
        artifactId: prepared.id,
        evidenceId: signedId,
      });
    },
    120_000,
  );
});
