// Renders a renewal draft for the reviewer to sign, in Romanian, as a review packet is rendered
// (render.ts): a PDF with the body attached as renewal.json (its canonical JSON, whose SHA-256 the
// importer records as `bodySha256`), the reviewer's fields and an empty signature field; and the
// same content as Markdown. By key and version it shows the review renewed, the horizon as found
// and as extended, and each clause with the copy its excerpt was read in (source, retrieval day,
// hash), the excerpt hash the review recorded and the one found now. The body hash is printed on
// the first page and above the signature, so the signature attests the body. The same draft and
// day give the same bytes.
import { AFRelationship } from 'pdf-lib';
import { canonical, hashOf } from '../../packages/xfactura-core/src/hash';
import type { RenewalBody } from '../../packages/xfactura-core/src/ro/reviews';
import type { Comparison, RenewalItem } from '../rules/renewal';
import { day, openPdf, pageFooters, signerPage, SIGNATURE_FIELD } from './render';

/** What the file is made from: the body to sign and the same body by key. */
export interface RenewalToSign {
  body: RenewalBody;
  items: readonly RenewalItem[];
}

/** `1 parametru`, `2 parametri`, `20 de parametri`. */
const parameters = (count: number) =>
  count === 1
    ? '1 parametru'
    : `${count}${count % 100 === 0 || count % 100 >= 20 ? ' de' : ''} parametri`;

const title = (items: readonly RenewalItem[]) =>
  items.length === 1
    ? `Reînnoirea revizuirii: ${items[0]!.key}`
    : `Reînnoirea revizuirii: ${parameters(items.length)}`;

const extension = (body: RenewalBody) => {
  const ends = [...new Set(body.horizons.map((step) => step.to))].sort();
  return ends.length
    ? `perioada verificată se prelungește până la ${ends.map(day).join(', ')}`
    : 'nicio perioadă verificată nu se prelungește';
};

const instructions = [
  'Reînnoirea nu cere un răspuns nou. Prelungește perioada verificată a unei revizuiri existente și nu schimbă nimic din ce s-a confirmat atunci: valoarea, datele, clauzele, lecturile și cazurile rămân cele din pachet.',
  'Pentru fiecare clauză sunt indicate copia actului din care s-a luat extrasul (sursa, data descărcării și amprenta copiei), amprenta extrasului din revizuire și amprenta extrasului găsit acum. Revizuirea se prelungește doar dacă, pentru toate clauzele parametrului, extrasul găsit acum are aceeași amprentă ca extrasul din revizuire.',
  'Copia trebuie să fi fost descărcată după revizuire sau după reînnoirea precedentă; altfel nu dovedește că textul a rămas același.',
  'Completați la final numele, numărul de membru CECCAR și calitatea, apoi semnați documentul în câmpul de semnătură, cu semnătura electronică calificată. Nu modificați documentul după semnare.',
  'Fișierul atașat renewal.json este reînnoirea exactă, iar amprenta lui SHA-256 este cea tipărită mai sus; semnătura dumneavoastră atestă acest fișier.',
];

const reviewText = (review: RenewalItem['review']) =>
  review
    ? `Revizuirea reînnoită: pachetul ${review.packetId}, din ${day(review.date)}, ${review.tier === 'signed' ? 'semnată de expertul contabil' : 'aprobată de contabilul partener'}.`
    : 'Parametrul nu are nicio revizuire înregistrată, deci nu are ce reînnoi.';

const horizonTexts = (item: RenewalItem) =>
  item.horizons.length
    ? item.horizons.map(
        (step) =>
          `${step.version}: verificată până la ${day(step.from)}; după reînnoire, până la ${day(step.to)}.`,
      )
    : [
        'Nicio perioadă de prelungit: reînnoirea doar confirmă extrasele într-o copie nouă a actului.',
      ];

const results: Record<Comparison, string> = {
  unchanged: 'neschimbat.',
  changed: 'schimbat; revizuirea acestui parametru nu se poate reînnoi.',
  'not shown in the review':
    'fără termen de comparație, pentru că revizuirea nu a arătat extrasul.',
  'no review record': 'fără revizuire de reînnoit.',
};

/** The lines shown under each clause. */
const clauseTexts = (item: RenewalItem, clause: RenewalItem['clauses'][number]) => ({
  heading: `${clause.clause}: ${clause.locator}, ${clause.title}.`,
  lines: [
    clause.copy
      ? `Copia citită: ${clause.source}, descărcată ${clause.copy.retrievedOn ? `la ${day(clause.copy.retrievedOn)}` : 'la o dată neînregistrată'}; SHA-256 ${clause.copy.sha256}`
      : 'Copia citită: niciuna; extrasul nu a putut fi luat din copiile înregistrate.',
    clause.recorded
      ? `Extrasul din revizuire: SHA-256 ${clause.recorded}`
      : `Extrasul din revizuire: ${item.review ? 'revizuirea nu l-a arătat.' : 'nu există.'}`,
    clause.found
      ? `Extrasul găsit acum: SHA-256 ${clause.found}`
      : 'Extrasul găsit acum: niciunul.',
    `Rezultat: ${results[clause.result]}`,
  ],
});

export function renderRenewalMarkdown(draft: RenewalToSign, generatedOn: string) {
  const bodySha256 = hashOf(draft.body);
  const lines = [
    `# ${title(draft.items)}`,
    '',
    `- Amprenta reînnoirii (SHA-256 a fișierului atașat renewal.json): \`${bodySha256}\``,
    `- Document generat de xFactura la ${day(generatedOn)}; ${parameters(draft.items.length)}; ${extension(draft.body)}.`,
    '',
    '## Ce atestați prin semnare',
    '',
    ...instructions.map((text, index) => `${index + 1}. ${text}`),
    '',
  ];
  draft.items.forEach((item, index) => {
    lines.push(
      `## Parametrul ${index + 1}: \`${item.key}\``,
      '',
      item.description,
      '',
      reviewText(item.review),
      '',
      '### Perioada verificată',
      '',
      ...horizonTexts(item).map((text) => `- ${text}`),
      '',
      '### Clauze',
      '',
    );
    for (const clause of item.clauses) {
      const shown = clauseTexts(item, clause);
      lines.push(`#### ${shown.heading}`, '', ...shown.lines.map((text) => `- ${text}`), '');
    }
  });
  lines.push(
    '## Recenzent',
    '',
    'Nume, număr de membru CECCAR, calitate și semnătura electronică calificată: în PDF.',
    '',
  );
  return lines.join('\n');
}

export async function renderRenewalPdf(draft: RenewalToSign, generatedOn: string) {
  const json = canonical(draft.body);
  const bodySha256 = hashOf(draft.body);
  const { document, font, form, layout, created } = await openPdf({
    title: title(draft.items),
    subject: `Amprenta reînnoirii: ${bodySha256}`,
    creator: 'xFactura scripts/rules/renewal.ts',
    generatedOn,
  });

  layout.text('Reînnoirea revizuirii regulilor fiscale', {
    size: 17,
    gap: 6,
    color: [0.1, 0.2, 0.45],
  });
  layout.text(title(draft.items), { size: 11.5, gap: 6 });
  layout.text(`Amprenta reînnoirii (SHA-256 a fișierului atașat renewal.json): ${bodySha256}`, {
    size: 9,
  });
  layout.text(
    `Document generat de xFactura la ${day(generatedOn)}; ${parameters(draft.items.length)}; ${extension(draft.body)}.`,
    { size: 9, gap: 8 },
  );
  layout.heading('Ce atestați prin semnare');
  instructions.forEach((text, index) => layout.text(`${index + 1}. ${text}`, { indent: 8 }));

  draft.items.forEach((item, index) => {
    layout.newPage();
    layout.text(`Parametrul ${index + 1}: ${item.key}`, {
      size: 15,
      gap: 4,
      color: [0.1, 0.2, 0.45],
    });
    layout.text(item.description, { gap: 6 });
    layout.text(reviewText(item.review), { gap: 6 });
    layout.heading('Perioada verificată');
    for (const text of horizonTexts(item)) layout.text(`• ${text}`, { indent: 8 });
    layout.heading('Clauze');
    for (const clause of item.clauses) {
      const shown = clauseTexts(item, clause);
      layout.text(shown.heading, { indent: 8 });
      shown.lines.forEach((text, line) =>
        layout.text(text, {
          indent: 16,
          size: line === shown.lines.length - 1 ? 9 : 8.5,
          color:
            line === shown.lines.length - 1
              ? clause.result === 'unchanged'
                ? [0, 0, 0]
                : [0.6, 0.2, 0.1]
              : [0.35, 0.35, 0.35],
        }),
      );
      layout.y -= 4;
    }
  });

  signerPage(
    document,
    form,
    layout,
    `Semnătura electronică calificată (câmpul „${SIGNATURE_FIELD}”). Prin semnare atestați reînnoirea de mai sus, cu amprenta ${bodySha256}.`,
  );
  pageFooters(layout, font, `Reînnoire ${bodySha256.slice(0, 12)}`);
  // Empty fields drawn with the standard font: what the reviewer types is read from the field's
  // value, whatever font their reader draws it with.
  form.updateFieldAppearances();

  await document.attach(new TextEncoder().encode(json), 'renewal.json', {
    mimeType: 'application/json',
    description: `Reînnoirea (JSON canonic; SHA-256 ${bodySha256})`,
    creationDate: created,
    modificationDate: created,
    afRelationship: AFRelationship.Source,
  });
  // Plain objects, not object streams: the importer reads attachments as declarations do.
  const bytes = await document.save({ useObjectStreams: false });
  return { bytes, bodySha256, json, lines: [...layout.drawn], missingGlyphs: [...layout.missing] };
}
