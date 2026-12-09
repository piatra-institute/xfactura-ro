import {
    invoicerAmounts,
} from 'xfactura-core/einvoice';

import {
    resolveParameter,
    type ParameterDefinition,
} from 'xfactura-core/rules';

import {
    vatDefinitions,
    vatVersions,
} from 'xfactura-core/ro/vat';

import {
    bucharestDate,
} from 'xfactura-core/time';

import {
    InvoiceLine,

    emptyInvoiceLine,
} from '@/data';



const vatRate = vatDefinitions.find(
    (definition) => definition.key === 'ro.vat.rate',
) as ParameterDefinition<string>;

/**
 * The standard VAT rate (category S) the register gives for an issue date, resolved in preview
 * mode; undefined when no version covers the date, and the rate is then typed. The invoicer
 * records no supply date, so the issue date selects the version on the chargeability axis.
 */
export const standardVatRate = (
    issueDate: number,
) => {
    if (!Number.isFinite(issueDate)) {
        return;
    }

    const resolution = resolveParameter(vatRate, vatVersions, {
        axis: 'vat_chargeability_date',
        date: bucharestDate(issueDate),
        scope: { category: 'S' },
        mode: 'preview',
    });

    return resolution.ok ? Number(resolution.value) : undefined;
}


/** A new line at the standard rate in force on the issue date, or without a rate to type. */
export const newInvoiceLine = (
    issueDate: number,
): InvoiceLine => {
    return {
        ...emptyInvoiceLine,
        vatRate: standardVatRate(issueDate) ?? NaN,
    };
}


/**
 * The amounts of the lines as the e-Factura computes them, for the screen, the list and the
 * PDF; undefined while a line is incomplete. Names and allowance reasons enter no amount, so a
 * blank one does not hide the amounts.
 */
export const previewAmounts = (
    lines: InvoiceLine[],
) => {
    try {
        return invoicerAmounts(lines.map((line) => ({
            ...line,
            name: line.name.trim() || '–',
            allowance: line.allowance && {
                ...line.allowance,
                reason: line.allowance.reason.trim() || '–',
            },
        })));
    } catch {
        return;
    }
}
