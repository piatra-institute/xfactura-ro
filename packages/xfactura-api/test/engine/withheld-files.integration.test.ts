import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { LocalObjectStore } from '../../source/engine/adapters/object-store';
import type { Actor } from '../../source/engine/kernel/commands';
import { cnpMask } from '../../source/engine/kernel/personal';
import type { TextLayer } from '../../source/engine/modules/evidence';
import { FakeEFactura } from './fakes/efactura';
import { camt, camtEntry, iban, mt940, mtEmpty } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { pdfDocument, show } from './fixtures/pdf';
import { vatBooks } from './fixtures/vat-carry';
import { journal, scenario, type Scenario } from './scenario';

// A file a document was recorded from says what the document says and more: whoever may not read
// personal data is not given one that prints a CNP, whatever part of it does. No assertion prints
// a CNP.

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** A synthetic CNP with a valid control digit. */
function cnpOf(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}
const cnp = cnpOf('180010140001');
const supplier = '14399840';

async function company() {
  const fake = new FakeEFactura();
  const s = await scenario({ efactura: fake, clock: () => fake.now });
  open.push(s);
  const agentOf = async (scopes: string[]) => {
    const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
      name: 'Cititor',
      expiresAt: new Date(fake.now + 86_400_000).toISOString(),
      scopes,
    });
    return s.engine.agents.authenticate(token, s.company.id);
  };
  const reads = [
    'evidence.read',
    'evidence.list',
    'documents.get',
    'documents.supersede',
    'bank.recordStatement',
    'spv.importArchive',
  ];
  const personal = s.engine.operations
    .grantable()
    .find((item) => item.effect === 'read' && item.dataClasses.includes('personal'))!;
  return {
    s,
    fake,
    /** Its reads cover no personal data. */
    narrow: await agentOf(reads),
    /** Its reads cover personal data. */
    entitled: await agentOf([...reads, personal.id]),
  };
}
type Company = Awaited<ReturnType<typeof company>>;

const fileOf = async (
  s: Scenario,
  filename: string,
  mediaType: string,
  bytes: Uint8Array | string,
) =>
  (
    await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename,
      mediaType,
      base64: Buffer.from(bytes).toString('base64'),
    })
  ).id;
const xml = (input: XmlInput = {}) =>
  invoiceXml({ date: '2026-03-05', counterparty: supplier, ...input });
const archive = (invoice: string) =>
  zipSync({
    '5001.xml': strToU8(invoice),
    'semnatura_5001.xml': strToU8('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>'),
  });

type Listed = { id: string; filename: string | null; dataClasses: string[]; redacted?: true };
/** How a read ends: `read`, or the refusal's code and the classes it names. */
const outcome = async (s: Scenario, reading: Promise<unknown>) => {
  const refusal = await s.refused(reading);
  if (!refusal) return 'read';
  const { missing } = refusal.details as { missing: string[] };
  return `${refusal.code} ${missing.join(',')}`;
};
const refused = 'EVIDENCE_CLASS personal';
const outcomeOf = (s: Scenario, id: string) => outcome(s, s.engine.evidence.read(s.viewer, id));
/** Who is given a file: whole to people (the download), as text to agents. */
const readers = async ({ s, narrow, entitled }: Company, id: string) => {
  const text = (actor: Actor) => outcome(s, s.invoke(actor, 'evidence.read', { id, mode: 'text' }));
  const whole = (actor: Actor) => outcome(s, s.engine.evidence.read(actor, id));
  return {
    owner: [await text(s.owner), await whole(s.owner)],
    viewer: [await text(s.viewer), await whole(s.viewer)],
    narrow: await text(narrow),
    entitled: await text(entitled),
  };
};
const everyone = {
  owner: ['read', 'read'],
  viewer: ['read', 'read'],
  narrow: 'read',
  entitled: 'read',
};
const entitledOnly = { ...everyone, viewer: [refused, refused], narrow: refused };

describe('the archive an e-Factura message came in', () => {
  test('is withheld as the invoice in it is', async () => {
    const made = await company();
    const { s, fake } = made;
    fake.deliver('12345678', xml({ number: 'F-1', counterparty: cnp }));
    fake.deliver('12345678', xml({ number: 'F-2' }));
    await s.invoke(s.owner, 'spv.sync', {
      from: '2026-03-10T00:00:00Z',
      to: new Date(fake.now).toISOString(),
    });
    const uploaded = await fileOf(
      s,
      '5002.zip',
      'application/zip',
      archive(xml({ number: 'F-3', counterparty: cnp })),
    );
    await s.invoke(s.owner, 'spv.importArchive', { evidenceId: uploaded });
    const files = await s.list<Listed>(s.owner, 'evidence.list');
    const seen = await s.list<Listed>(s.viewer, 'evidence.list');
    const ends: Record<string, unknown> = {};
    for (const file of files.filter((item) => item.filename!.endsWith('.zip'))) {
      const { bytes } = await s.engine.evidence.read(s.owner, file.id);
      const text = Object.values(unzipSync(bytes))
        .map((member) => strFromU8(member))
        .join('');
      const number = /<cbc:ID>(F-\d)</.exec(text)![1]!;
      ends[number] = {
        ...(await readers(made, file.id)),
        listed: seen.find((item) => item.id === file.id)!.redacted ?? false,
      };
    }
    expect(ends).toEqual({
      'F-1': { ...entitledOnly, listed: true },
      'F-2': { ...everyone, listed: false },
      'F-3': { ...entitledOnly, listed: true },
    });
  });

  test('is withheld for what its XML says beyond the invoice, and so is a known sale’s copy', async () => {
    const made = await company();
    const { s } = made;
    const imported = async (name: string, invoice: string) => {
      const id = await fileOf(s, name, 'application/zip', archive(invoice));
      return {
        id,
        ...(await s.invoke<{ outcome: string }>(s.owner, 'spv.importArchive', { evidenceId: id })),
      };
    };
    const noted = await imported('n.zip', xml({ number: 'F-4', note: `Chiriaș CNP ${cnp}` }));
    expect(await readers(made, noted.id)).toEqual({
      ...everyone,
      // Its text mode gives none of an archive's bytes: only the whole file says anything.
      viewer: ['read', refused],
    });
    // The books hold the sale from its own XML; ANAF's copy, another file, is its message's alone.
    const sale = xml({ number: 'V-1', direction: 'sale', counterparty: cnp });
    await s.invoke(s.owner, 'invoices.import', {
      evidenceId: await fileOf(s, 'V-1.xml', 'application/xml', sale),
    });
    const copy = await imported('v.zip', `${sale}\n`);
    expect(copy.outcome).toBe('matched');
    const files = await s.list<Listed>(s.owner, 'evidence.list');
    const seen = await s.list<Listed>(s.viewer, 'evidence.list');
    const member = files.filter((item) => item.filename === '5001.xml').at(-1)!;
    expect(await readers(made, member.id)).toEqual(entitledOnly);
    expect(seen.find((item) => item.id === member.id)!.redacted).toBe(true);
  });

  test('its XML is known by its bytes under any name, and a name alone tells nothing', async () => {
    const made = await company();
    const { s } = made;
    const sale = xml({ number: 'V-2', direction: 'sale', counterparty: cnp });
    await s.invoke(s.owner, 'invoices.import', {
      evidenceId: await fileOf(s, 'V-2.xml', 'application/xml', sale),
    });
    // The person kept the copy before, under a name of theirs, and the archive names it so too.
    const copy = `${sale}\n`;
    const kept = await fileOf(s, 'factura.xml', 'application/xml', copy);
    const evidenceId = await fileOf(
      s,
      'copie.zip',
      'application/zip',
      zipSync({ 'factura.xml': strToU8(copy) }),
    );
    const { outcome } = await s.invoke<{ outcome: string }>(s.owner, 'spv.importArchive', {
      evidenceId,
    });
    expect(outcome).toBe('matched');
    const other = await fileOf(s, 'factura.xml', 'application/xml', xml({ number: 'X-1' }));
    expect(await readers(made, kept)).toEqual(entitledOnly);
    expect(await readers(made, other)).toEqual(everyone);
  });

  test('its outcome quotes ANAF without a CNP, to an agent that may not read one', async () => {
    const { s, narrow, entitled } = await company();
    const report = (index: number) =>
      zipSync({
        [`${index}.xml`]: strToU8(
          `<header xmlns="mfp:anaf:dgti:efactura:mesajEroriFactuta:v1" Index_incarcare="${index}"><Error errorMessage="Cumpărătorul CNP ${cnp} nu este valid"/></header>`,
        ),
      });
    const details = async (actor: Actor, evidenceId: string) => {
      const input = { evidenceId };
      // The first call records the message, the second finds it.
      const read = async () =>
        (await s.invoke<{ detail: string }>(actor, 'spv.importArchive', input)).detail;
      return [await read(), await read()].map((detail) => {
        expect(detail).toContain('Cumpărătorul CNP');
        return detail.includes(cnp);
      });
    };
    const file = (index: number) => fileOf(s, `${index}.zip`, 'application/zip', report(index));
    expect(await details(narrow, await file(7001))).toEqual([false, false]);
    expect(await details(entitled, await file(7002))).toEqual([true, true]);
    expect(await details(s.owner, await file(7003))).toEqual([true, true]);
  });

  test('one that is damaged is refused without the CNP its member is named by', async () => {
    const world = await company();
    const { s, narrow } = world;
    const name = `CNP ${cnp}.xml`;
    const id = await fileOf(
      s,
      'arhiva.zip',
      'application/zip',
      zipSync({ [name]: strToU8('<Invoice') }),
    );
    const said = async (actor: Actor) =>
      (await s.refused(s.invoke(actor, 'spv.importArchive', { evidenceId: id })))!;
    const [whole, masked] = [await said(s.owner), await said(narrow)];
    expect(whole.message.startsWith(name)).toBe(true);
    expect(masked.message === whole.message.replace(cnp, cnpMask)).toBe(true);
    expect(masked.code).toBe(whole.code);
  });

  test('is withheld for a member’s name or its signature', async () => {
    const made = await company();
    const { s } = made;
    const cases = {
      name: { [`semnatura ${cnp}.xml`]: '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>' },
      signature: {
        's.xml': `<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"><KeyInfo>CNP ${cnp}</KeyInfo></Signature>`,
      },
      binary: { 's.p7s': `\u0001\u0000Ion Exemplu CNP ${cnp}\u0000` },
      none: { 's.p7s': '\u0001\u0000Ion Exemplu\u0000' },
    };
    for (const [name, members] of Object.entries(cases)) {
      const evidenceId = await fileOf(
        s,
        `${name}.zip`,
        'application/zip',
        zipSync({
          'f.xml': strToU8(xml({ number: `S-${name}` })),
          ...Object.fromEntries(
            Object.entries(members).map(([path, text]) => [path, strToU8(text)]),
          ),
        }),
      );
      const { outcome } = await s.invoke<{ outcome: string }>(s.owner, 'spv.importArchive', {
        evidenceId,
      });
      expect([name, outcome, await outcomeOf(s, evidenceId)]).toEqual([
        name,
        'created',
        name === 'none' ? 'read' : refused,
      ]);
    }
  });
});

describe('a file a document was recorded from', () => {
  const imported = async (s: Scenario, number: string, invoice: string) => {
    const id = await fileOf(s, `${number}.xml`, 'application/xml', invoice);
    await s.invoke(s.owner, 'invoices.import', { evidenceId: id });
    return id;
  };
  const listedOf = async (s: Scenario, id: string) =>
    (await s.list<Listed>(s.viewer, 'evidence.list')).find((item) => item.id === id)!;

  test('an e-Factura that prints a CNP anywhere is refused, and listed so when a recorded fact does', async () => {
    const made = await company();
    const { s } = made;
    const line = { rate: '21', net: '100.00' };
    const cases: Record<string, [invoice: string, redacted: boolean]> = {
      description: [
        xml({ number: 'T-1', lines: [{ ...line, name: `Chirie Ion Exemplu, CNP ${cnp}` }] }),
        true,
      ],
      payee: [xml({ number: 'T-2', payee: { name: 'Ion Exemplu', id: cnp } }), true],
      // The reading of an invoice leaves these out: they are found when the file is opened.
      note: [xml({ number: 'T-3', note: `Chiriaș Ion Exemplu, CNP ${cnp}` }), false],
      comment: [
        xml({ number: 'T-4' }).replace('<cac:TaxTotal>', `<!-- ${cnp} --><cac:TaxTotal>`),
        false,
      ],
    };
    for (const [name, [invoice, redacted]] of Object.entries(cases)) {
      const id = await imported(s, name, invoice);
      expect([name, await readers(made, id)]).toEqual([name, entitledOnly]);
      expect([name, (await listedOf(s, id)).redacted ?? false]).toEqual([name, redacted]);
    }
    // As the XML's reader sees it, though no run of digits is written.
    for (const [index, written] of [
      `&#x${cnp.charCodeAt(0).toString(16)};${cnp.slice(1)}`,
      `&#${'0'.repeat(40)}${cnp.charCodeAt(0)};${cnp.slice(1)}`,
      `${cnp.slice(0, 6)}<!-- x -->${cnp.slice(6)}`,
      `${cnp.slice(0, 6)}<![CDATA[${cnp.slice(6)}]]>`,
    ].entries()) {
      const id = await imported(
        s,
        `written-${index}`,
        xml({ number: `T-6${index}`, note: `Pentru ${written}` }),
      );
      expect([index, await readers(made, id)]).toEqual([index, entitledOnly]);
    }
    const note = await imported(
      s,
      'line-note',
      xml({ number: 'T-5', lines: [{ ...line, note: `Pentru ${cnp}` }] }),
    );
    expect(await readers(made, note)).toEqual(entitledOnly);
  });

  test('an article’s code and a line’s own id are none, whatever their digits', async () => {
    const made = await company();
    const { s } = made;
    const codes = xml({ number: 'E-1' })
      .replace(
        '<cac:ClassifiedTaxCategory>',
        `<cac:SellersItemIdentification><cbc:ID>${cnp}</cbc:ID></cac:SellersItemIdentification>
        <cac:StandardItemIdentification><cbc:ID schemeID="0160">${cnp}</cbc:ID></cac:StandardItemIdentification>
        <cac:CommodityClassification><cbc:ItemClassificationCode listID="STI">${cnp}</cbc:ItemClassificationCode></cac:CommodityClassification><cac:ClassifiedTaxCategory>`,
      )
      .replace('<cac:InvoiceLine><cbc:ID>1<', `<cac:InvoiceLine><cbc:ID>${cnp}<`);
    const id = await imported(s, 'E-1', codes);
    expect(await readers(made, id)).toEqual(everyone);
    expect((await listedOf(s, id)).redacted).toBeUndefined();
    const [document] = await s.list<{ id: string }>(s.owner, 'documents.list', {
      kinds: ['invoice.received'],
    });
    const { body } = await s.invoke<{ body: { lines: { id: string }[] } }>(
      s.viewer,
      'documents.get',
      { id: document!.id },
    );
    expect(body.lines[0]!.id === cnp).toBe(true);
    // A comment beside the code is no code.
    const beside = codes
      .replace('<cbc:ID>E-1<', '<cbc:ID>E-2<')
      .replace(
        '</cac:SellersItemIdentification>',
        `<!-- ${cnp} --></cac:SellersItemIdentification>`,
      );
    expect(await readers(made, await imported(s, 'E-2', beside))).toEqual(entitledOnly);
  });

  const body = {
    number: 'P-1',
    issueDate: '2026-03-05',
    currency: 'RON',
    supplier: { name: 'Furnizor SRL', taxId: `RO${supplier}`, country: 'RO' },
    customer: { name: 'Pilot SRL', taxId: 'RO12345678', country: 'RO' },
    lines: [{ description: 'Servicii', net: '100.00', vatCategory: 'S', vatRate: '21' }],
    taxes: [{ base: '100.00', tax: '21.00', category: 'S', rate: '21' }],
    totals: { net: '100.00', tax: '21.00', gross: '121.00' },
  };
  const recorded = async (s: Scenario, name: string, type: string, bytes: Uint8Array | string) => {
    const evidenceId = await fileOf(s, name, type, bytes);
    const document = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
      evidenceId,
      kind: 'invoice.received',
      body: { ...body, number: name },
      citations: {},
    });
    return { evidenceId, documentId: document.id };
  };
  const printing = (seed: string) =>
    pdfDocument([
      { content: show(72, 780, `Factura ${seed}`) },
      { content: show(72, 780, `Beneficiar Ion Exemplu, CNP ${cnp}`) },
    ]);

  const accountOf = async (s: Scenario) =>
    (
      await s.invoke<{ id: string }>(s.owner, 'treasury.createAccount', {
        kind: 'bank',
        name: 'Cont RON',
        iban,
        currency: 'RON',
        ledgerAccount: '5121',
        openedOn: '2026-01-01',
      })
    ).id;
  /** A statement every figure of which cites this text on the printed CNP's line. */
  const statementCiting = (text: string) => {
    const citation = { page: 2, line: 1, text };
    return {
      number: '1',
      from: '2026-02-01',
      to: '2026-02-28',
      opening: { amount: '0.00', citation },
      closing: { amount: '10.00', citation },
      entries: [{ date: '2026-02-03', amount: '10.00', description: 'Încasare', citation }],
    };
  };

  test('a PDF’s line nobody extracted is found, and no citation tells what it says', async () => {
    const made = await company();
    const { s, narrow } = made;
    const { evidenceId, documentId } = await recorded(s, 'a.pdf', 'application/pdf', printing('a'));
    expect(await readers(made, evidenceId)).toEqual(entitledOnly);
    expect((await listedOf(s, evidenceId)).redacted).toBeUndefined();
    // A fragment of a line is a citation of it: the right one and a wrong one end alike.
    const cited = (text: string) =>
      s.refused(
        s.invoke(narrow, 'documents.supersede', {
          documentId,
          body: { ...body, number: 'a.pdf' },
          citations: { 'supplier.name': { page: 2, line: 1, text } },
        }),
      );
    const right = await cited(`CNP ${cnp.slice(0, 6)}`);
    expect(right?.code).toBe('EVIDENCE_CLASS');
    expect(await cited('CNP 299999')).toEqual(right);
    expect(
      await s.refused(
        s.invoke(narrow, 'bank.recordStatement', {
          evidenceId,
          accountId: await accountOf(s),
          statement: statementCiting(`CNP ${cnp.slice(0, 6)}`),
        }),
      ),
    ).toEqual(right);
  });

  test('a reading that fails for a time gives nothing, and what was checked is what is given', async () => {
    const made = await company();
    const { s, narrow } = made;
    const { evidenceId, documentId } = await recorded(s, 't.pdf', 'application/pdf', printing('t'));
    const accountId = await accountOf(s);
    const calls = {
      text: () => s.invoke(narrow, 'evidence.read', { id: evidenceId, mode: 'text' }),
      document: () =>
        s.invoke(narrow, 'documents.supersede', {
          documentId,
          body: { ...body, number: 't.pdf' },
          citations: { 'supplier.name': { page: 2, line: 1, text: `CNP ${cnp.slice(0, 6)}` } },
        }),
      statement: () =>
        s.invoke(narrow, 'bank.recordStatement', {
          evidenceId,
          accountId,
          statement: statementCiting(`CNP ${cnp.slice(0, 6)}`),
        }),
    };
    const reader = s.engine.evidence as unknown as { derive: () => Promise<TextLayer> };
    const kept = spyOn(LocalObjectStore.prototype, 'getDerivative').mockResolvedValue(undefined);
    try {
      for (const reason of ['timeout', 'failed'] as const)
        for (const [name, call] of Object.entries(calls)) {
          const derive = spyOn(reader, 'derive').mockResolvedValueOnce({
            format: 'pdf',
            encoding: null,
            extractor: null,
            pageCount: null,
            pages: [],
            failure: { reason, limit: null },
          });
          const refusal = await s.refused(call());
          expect([name, reason, refusal?.code, derive.mock.calls.length]).toEqual([
            name,
            reason,
            'EVIDENCE_CLASS',
            1,
          ]);
          expect(refusal?.message).toContain('Încercați din nou mai târziu');
          derive.mockRestore();
        }
      // A caller given the text reads it once too.
      const derive = spyOn(reader, 'derive');
      expect(
        await outcome(s, s.invoke(s.owner, 'evidence.read', { id: evidenceId, mode: 'text' })),
      ).toBe('read');
      const clean = await recorded(
        s,
        'c.pdf',
        'application/pdf',
        pdfDocument([{ content: show(72, 780, 'Factura') }]),
      );
      derive.mockClear();
      expect(
        await outcome(s, s.invoke(narrow, 'evidence.read', { id: clean.evidenceId, mode: 'text' })),
      ).toBe('read');
      expect(derive.mock.calls.length).toBe(1);
      derive.mockRestore();
    } finally {
      kept.mockRestore();
    }
  });

  test('a PDF that cannot be read is not given whole; a photo and a scan are, as before', async () => {
    const made = await company();
    const { s } = made;
    const locked = pdfDocument([{ content: show(72, 700, 'Secret') }], { encrypted: true });
    const { evidenceId } = await recorded(s, 'l.pdf', 'application/pdf', locked);
    expect(await readers(made, evidenceId)).toEqual({ ...everyone, viewer: ['read', refused] });
    expect((await s.refused(s.engine.evidence.read(s.viewer, evidenceId)))?.message).toContain(
      'nu a putut fi citit',
    );
    const photo = await recorded(
      s,
      'f.jpg',
      'image/jpeg',
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1]),
    );
    const scan = await recorded(
      s,
      's.pdf',
      'application/pdf',
      pdfDocument([{ content: '0 g 0 0 595 842 re f' }]),
    );
    for (const file of [photo, scan])
      expect(await readers(made, file.evidenceId)).toEqual(everyone);
  });
});

describe('a file no document was recorded from', () => {
  // An agent imports and records such files, so it reads them; a viewer only reads the books.
  const viewerRefused = { ...everyone, viewer: [refused, refused] };
  const statement = (text: string) => mt940.replace('Factura INV-1\nDetalii continuate', text);

  test('is refused to a viewer when its text prints a CNP, whatever its format', async () => {
    const made = await company();
    const { s } = made;
    const csv = (text: string) => `Data;Suma;Detalii\n05.10.2026;-100,00;${text}\n`;
    const transfer = (text: string) =>
      camt({ entries: camtEntry({ amount: '100.00', bankRef: 'P-1', text }) });
    const cases: Record<string, [filename: string, mediaType: string, bytes: string]> = {
      mt940: ['a.sta', 'text/plain', statement(`Plata Ion Exemplu CNP ${cnp}`)],
      // The bank breaks the line inside the number, or between two of its subfields.
      broken: ['b.sta', 'text/plain', statement(`Plata ${cnp.slice(0, 8)}\n${cnp.slice(8)}`)],
      windows: [
        'c.sta',
        'application/octet-stream',
        statement(`Plata ${cnp.slice(0, 8)}\n${cnp.slice(8)}`).replaceAll('\n', '\r\n'),
      ],
      subfields: [
        'd.sta',
        'text/plain',
        statement(`000+20Plata+25${cnp.slice(0, 9)}+26${cnp.slice(9)}`),
      ],
      camt: ['e.xml', 'application/xml', transfer(`Plata Ion Exemplu CNP ${cnp}`)],
      csv: ['f.csv', 'text/csv', csv(`Plata Ion Exemplu ${cnp}`)],
      blank: ['l.sta', 'text/plain', statement(`Plata ${cnp.slice(0, 9)}\n\n${cnp.slice(9)}`)],
      texts: [
        'm.xml',
        'application/xml',
        camt({
          entries: camtEntry({
            amount: '100.00',
            bankRef: 'P-1',
            details: `<NtryDtls><TxDtls><RmtInf><Ustrd>${cnp.slice(0, 9)}</Ustrd>\n<Ustrd>${cnp.slice(9)}</Ustrd></RmtInf></TxDtls></NtryDtls>`,
          }),
        }),
      ],
      line: ['n.xml', 'application/xml', transfer(`${cnp.slice(0, 9)}\n${cnp.slice(9)}`)],
      code: ['o.xml', 'application/xml', transfer(`${cnp.slice(0, 9)}&#10;${cnp.slice(9)}`)],
    };
    for (const [name, file] of Object.entries(cases))
      expect([name, await readers(made, await fileOf(s, ...file))]).toEqual([name, viewerRefused]);
    const pdf = await fileOf(
      s,
      'g.pdf',
      'application/pdf',
      pdfDocument([{ content: show(72, 780, `Beneficiar Ion Exemplu, CNP ${cnp}`) }]),
    );
    expect(await readers(made, pdf)).toEqual(viewerRefused);

    const plain: typeof cases = {
      mt940: ['h.sta', 'text/plain', mt940],
      camt: ['i.xml', 'application/xml', camt()],
      csv: ['j.csv', 'text/csv', csv('Factura INV-1')],
      // Outside a bank's own text numbers on two lines are two numbers.
      lines: ['k.txt', 'text/plain', `Cod ${cnp.slice(0, 8)}\n${cnp.slice(8)}`],
    };
    for (const [name, file] of Object.entries(plain))
      expect([name, await readers(made, await fileOf(s, ...file))]).toEqual([name, everyone]);
  });

  test('stays refused to a viewer once the statement is imported, and its movements masked', async () => {
    const made = await company();
    const { s } = made;
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont RON',
      iban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    // A NUL in another entry leaves the file without a text of its own; its import reads it.
    const id = await fileOf(
      s,
      'extras.sta',
      'text/plain',
      statement(`Plata Ion Exemplu CNP ${cnp}`).replace('Comision bancar', 'Comision\0bancar'),
    );
    expect(await readers(made, id)).toEqual(everyone);
    await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId: s.year.id });
    expect(await readers(made, id)).toEqual(viewerRefused);
    const movements = await s.list<{ reference: string }>(s.viewer, 'bank.movements');
    const shown = JSON.stringify(movements);
    expect(shown).toContain(`Plata Ion Exemplu CNP ${cnpMask}`);
    expect(shown.includes(cnp)).toBe(false);
  });

  test('an e-Factura archive that recorded no document is refused to a viewer for what it prints', async () => {
    const made = await company();
    const { s } = made;
    const report = (index: number, message: string) =>
      zipSync({
        [`${index}.xml`]: strToU8(
          `<header xmlns="mfp:anaf:dgti:efactura:mesajEroriFactuta:v1" Index_incarcare="${index}"><Error errorMessage="${message}"/></header>`,
        ),
      });
    const names = await fileOf(s, '8001.zip', 'application/zip', report(8001, `CNP ${cnp}`));
    const none = await fileOf(s, '8002.zip', 'application/zip', report(8002, 'Eroare'));
    for (const evidenceId of [names, none])
      await s.invoke(s.owner, 'spv.importArchive', { evidenceId });
    // Its text mode gives none of an archive's bytes: only the whole file says anything.
    expect(await readers(made, names)).toEqual({ ...everyone, viewer: ['read', refused] });
    expect(await readers(made, none)).toEqual(everyone);
  });

  test('is refused to a viewer whole when nobody can tell what it prints', async () => {
    const made = await company();
    const id = await fileOf(made.s, 'extras.pdf', 'application/pdf', '%PDF-1.7\nstricat');
    expect((await readers(made, id)).viewer).toEqual(['read', refused]);
  });
});

/** An invoice's facts, a scan and an image, none of which prints a CNP. */
const facts = {
  number: 'N-1',
  issueDate: '2026-03-05',
  currency: 'RON',
  supplier: { name: 'Furnizor SRL', taxId: `RO${supplier}`, country: 'RO' },
  customer: { name: 'Pilot SRL', taxId: 'RO12345678', country: 'RO' },
  lines: [{ description: 'Servicii', net: '100.00', vatCategory: 'S', vatRate: '21' }],
  taxes: [{ base: '100.00', tax: '21.00', category: 'S', rate: '21' }],
  totals: { net: '100.00', tax: '21.00', gross: '121.00' },
};
const scan = pdfDocument([{ content: '0 g 0 0 595 842 re f' }]);
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('a file’s name that holds a CNP', () => {
  const holds = (value: unknown) => JSON.stringify(value).includes(cnp);
  /** An agent granted every read of no personal data, and these writes. */
  const narrowOf = async (s: Scenario, writes: string[] = []) => {
    const kinds = ['personal', 'payroll', 'health'];
    const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
      name: 'Cititor',
      expiresAt: s.expiresIn(1),
      scopes: [
        ...s.engine.operations
          .grantable()
          .filter(
            (item) =>
              item.effect === 'read' && !item.dataClasses.some((kind) => kinds.includes(kind)),
          )
          .map((item) => item.id),
        ...writes,
      ],
    });
    return s.engine.agents.authenticate(token, s.company.id);
  };
  /** Every read of the engine a caller may make with these inputs or none: which print the CNP. */
  const printing = async (s: Scenario, actor: Actor, inputs: Record<string, unknown[]>) => {
    const found: string[] = [];
    let answered = 0;
    for (const operation of s.engine.operations.all()) {
      if (operation.effect !== 'read') continue;
      for (const input of inputs[operation.id] ?? [{}])
        try {
          const read = await s.invoke(actor, operation.id, input);
          answered++;
          if (holds(read)) found.push(operation.id);
        } catch (error) {
          const { message, details } = error as { message: string; details?: unknown };
          if (holds([message, details])) found.push(`${operation.id} refused`);
        }
    }
    expect(answered).toBeGreaterThan(20);
    return [...new Set(found)].sort();
  };

  test('is masked wherever a file is named to whoever may not read personal data', async () => {
    const s = await scenario({ clock: () => Date.UTC(2026, 10, 10, 10) });
    open.push(s);
    const narrow = await narrowOf(s, ['bank.import']);
    const name = (what: string, extension: string) => `${what} CNP ${cnp}.${extension}`;
    const unused = await fileOf(s, name('nota', 'txt'), 'text/plain', 'Nota');
    const photo = await fileOf(s, name('poza', 'png'), 'image/png', png);
    const recorded = await fileOf(s, name('contract', 'pdf'), 'application/pdf', scan);
    const document = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
      evidenceId: recorded,
      kind: 'invoice.received',
      body: { ...facts, issueDate: '2026-10-05' },
      citations: {},
    });
    const entry = await s.book(
      'ledger.general',
      journal(unused, [
        { account: '5311', side: 'D', amount: '10.00' },
        { account: '581', side: 'C', amount: '10.00' },
      ]),
    );
    const spare = await fileOf(s, name('neciti', 'txt'), 'text/plain', 'Necitit');
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont RON',
      iban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    const statement = (what: string, from: string, to: string, amount: string) =>
      fileOf(s, name(what, 'sta'), 'text/plain', mtEmpty(from, to, amount, what));
    const bank = (actor: Actor, evidenceId: string) =>
      s.invoke(actor, 'bank.import', { evidenceId, financialYearId: s.year.id });
    await bank(s.owner, await statement('A', '261001', '261010', '1000,00'));
    const over = await statement('B', '261005', '261015', '1000,00');
    const later = await statement('C', '261020', '261025', '900,00');

    const files = [unused, photo, recorded, spare];
    const inputs = {
      'evidence.read': [
        ...files.flatMap((id) => ['meta', 'text'].map((mode) => ({ id, mode }))),
        { id: photo, mode: 'image' },
      ],
      'evidence.get': files.map((id) => ({ id })),
      'documents.get': [{ id: document.id }],
      'ledger.entry': [{ entryId: entry.entry!.id }],
      'work.list': [{ kinds: ['evidence.unused'] }],
    };
    const everywhere = [
      'evidence.get',
      'evidence.list',
      'evidence.read',
      'ledger.entry',
      'work.list',
    ];
    expect(await printing(s, s.owner, inputs)).toEqual(expect.arrayContaining(everywhere));
    expect(await printing(s, s.reviewer, inputs)).toEqual(expect.arrayContaining(everywhere));
    expect(await printing(s, s.viewer, inputs)).toEqual([]);
    expect(await printing(s, narrow, inputs)).toEqual([]);
    const { filename } = await s.engine.evidence.read(s.viewer, unused);
    expect(filename).toBe('nota CNP *************.txt');

    // Another statement's file, named in a refusal and in a warning.
    for (const [actor, whole] of [
      [narrow, false],
      [s.owner, true],
    ] as const) {
      const overlap = await s.refused(bank(actor, over));
      expect(overlap?.code).toBe('BANK_STATEMENT_OVERLAP');
      expect(holds(overlap)).toBe(whole);
    }
    const warned = await bank(narrow, later);
    expect(JSON.stringify(warned)).toContain('lipsesc extrase');
    expect(holds(warned)).toBe(false);
  });

  test('is masked in a proposal, an entry and a month’s close that quote it', async () => {
    const books = await vatBooks();
    const { s } = books;
    open.push(s);
    const opening = await books.opening([
      { account: '121', side: 'D', amount: '98.76' },
      { account: '473', side: 'C', amount: '98.76' },
    ]);
    const evidenceId = await fileOf(s, `sold CNP ${cnp}.pdf`, 'application/pdf', scan);
    const input = {
      ...books.carryInput(opening),
      unitemized: [{ side: 'C', amount: '98.76', evidenceId }],
    };
    const proposal = await s.propose('vat.carryDeferred', input);
    expect(holds(proposal.issues)).toBe(true);
    const narrow = await narrowOf(s);
    const inputs = { 'proposals.get': [{ id: proposal.id }] };
    expect(await printing(s, s.owner, inputs)).toContain('proposals.get');
    expect(await printing(s, s.viewer, inputs)).toEqual([]);
    expect(await printing(s, narrow, inputs)).toEqual([]);
    await s.post(
      await s.approve(
        proposal,
        s.reviewer,
        proposal.issues.map((issue) => issue.code),
      ),
    );
    const close = await s.close('2026-01');
    expect(holds(close)).toBe(true);
    const later = { ...inputs, 'actions.get': [{ id: close.id }] };
    expect(await printing(s, s.viewer, later)).toEqual([]);
    expect(await printing(s, narrow, later)).toEqual([]);
  });
});
