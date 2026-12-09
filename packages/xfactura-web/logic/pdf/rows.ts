import type {
    Metadata,
} from '../../data/interfaces';

import {
    romanianDate,
} from '../dates';

import {
    correctedInvoiceList,
} from '../validation';



/** The PDF's metadata table, label and value; dates are the ones the e-Factura writes. */
export const metadataRows = (
    metadata: Metadata,
): [string, string][] => {
    return [
        ['Număr', String(metadata.number)],
        ['Emitere', romanianDate(metadata.issueDate)],
        ['Scadență', romanianDate(metadata.dueDate)],
        ['Moneda', metadata.currency],
        ...correctedInvoiceList(metadata).map((corrected): [string, string] => [
            'Factură corectată',
            typeof corrected.issueDate === 'number' && Number.isFinite(corrected.issueDate)
                ? `${corrected.number} din ${romanianDate(corrected.issueDate)}`
                : corrected.number,
        ]),
    ];
}
