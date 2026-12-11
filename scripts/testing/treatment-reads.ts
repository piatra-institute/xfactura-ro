import { expect } from 'bun:test';
import path from 'node:path';
import { predictionProjector } from '../../packages/xfactura-api/source/engine/modules/templates';
import type { ActionView } from '../../packages/xfactura-api/source/engine/kernel/actions';
import { invoiceXml } from '../../packages/xfactura-api/test/engine/fixtures/invoice';
import { scenario } from '../../packages/xfactura-api/test/engine/scenario';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import { openBooksReadOnly } from '../rules/keys-used';

/**
 * Reads that leave no record, which the integration files do not reach: a treatment previewed
 * (`proposals.preview` stores nothing), the micro-enterprise tax of the review's example, and a
 * run of the worker's `templates.predictions` projector, which stores a status only. Returns
 * what each read, by the name the operation table gives it.
 */
export async function treatmentReads(): Promise<Record<string, string[]>> {
  const base = roRegister();
  const reads = new Set<string>();
  const register = new ParameterRegister(
    base.keys().map((key) => base.definition(key)),
    base.versions,
    { onRead: (key) => void reads.add(key) },
  );
  const cui = '18547290';
  const s = await scenario({ cui, register });
  try {
    for (const [axis, value] of [
      ['vat.status', 'normal_vat'],
      ['income_tax', 'micro'],
    ])
      await s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
    const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    const imported = async (xml: string, number: string) => {
      const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: `${number}.xml`,
        mediaType: 'application/xml',
        base64: Buffer.from(xml).toString('base64'),
      });
      return s.invoke<{ id: string; partyId: string }>(s.owner, 'invoices.import', {
        evidenceId,
      });
    };
    const sale = await imported(
      invoiceXml({
        company: cui,
        number: 'V-1',
        direction: 'sale',
        date: '2026-11-10',
        net: '10000.00',
        tax: '2100.00',
        gross: '12100.00',
      }),
      'V-1',
    );
    await s.book('invoices.recognize', { documentId: sale.id, account: '704' });

    reads.clear();
    await s.invoke(s.owner, 'proposals.preview', {
      treatment: 'tax.micro',
      input: { quarter: '2026-Q4', date: '2026-12-31', authorityId: anaf.id },
    });
    const preview = [...reads];
    expect(preview).toContain('ro.micro.rate');

    // A template for one supplier's invoices, then the worker's projector predicts the next one.
    const first = await imported(
      invoiceXml({ company: cui, number: 'F-1', date: '2026-11-03' }),
      'F-1',
    );
    await s.book('invoices.recognize', { documentId: first.id, account: '628' });
    const request = await s.invoke<ActionView>(s.owner, 'templates.request', {
      name: 'Servicii recurente',
      scope: {
        treatment: 'invoices.recognize',
        partyId: first.partyId,
        documentKind: 'invoice.received',
      },
      mapping: { account: '628' },
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    const executed = await s.invoke<ActionView>(s.reviewer, 'actions.execute', {
      id: request.id,
    });
    const { templateId } = executed.result as { templateId: string };
    const next = await imported(
      invoiceXml({ company: cui, number: 'F-2', date: '2026-12-03' }),
      'F-2',
    );
    reads.clear();
    await predictionProjector(s.db, s.engine.templates).project(s.company.id, []);
    const predictions = [...reads];
    const books = openBooksReadOnly(path.join(s.directory, 'books.db'));
    const made = books
      .query('SELECT source_key, status FROM acc_template_predictions WHERE template_id = ?')
      .values(templateId);
    books.close();
    expect(made).toContainEqual([`document:${next.id}`, 'predicted']);
    expect(predictions.length).toBeGreaterThan(0);
    return { 'proposals.preview': preview, 'templates.predictions': predictions };
  } finally {
    await s.dispose();
  }
}
