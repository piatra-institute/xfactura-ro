import {
    calculateInvoice,
    checkInvoice,
    fromInvoicer,
    writeInvoice,
} from 'xfactura-core/einvoice';

import {
    Invoice,
} from '@/data';

import {
    previewAmounts,
} from '@/logic/financial';

import {
    downloadTextFile,
} from '@/logic/utilities';

import {
    correctedInvoiceList,
} from '@/logic/validation';



/**
 * Writes the e-Factura XML in the browser, so the invoice never leaves the device. Throws an
 * error with a Romanian message when the invoice cannot be a valid e-Factura.
 */
export const generateEinvoice = async (
    setLoadingEInvoice: (value: boolean) => void,
    setShowLoading: (value: boolean) => void,
    newInvoice: Invoice,
) => {
    setShowLoading(true);
    setLoadingEInvoice(true);

    try {
        // The corrected invoices the editor shows, so that a refusal's index names its row.
        const invoice = calculateInvoice(fromInvoicer({
            ...newInvoice,
            metadata: {
                ...newInvoice.metadata,
                correctedInvoices: correctedInvoiceList(newInvoice.metadata),
            },
        }).draft);
        const [problem] = checkInvoice(invoice);
        if (problem) {
            throw new Error(problem.message);
        }

        downloadTextFile(
            `efactura-${newInvoice.metadata.number}-${newInvoice.seller.name}-${newInvoice.buyer.name}.xml`,
            writeInvoice(invoice),
        );

        return invoice;
    } finally {
        setLoadingEInvoice(false);
        setShowLoading(false);
    }
}


/** The amount payable, computed exactly as on the e-Factura; undefined while a line is
 * incomplete. */
export const invoiceTotal = (
    invoice: Invoice,
) => {
    return previewAmounts(invoice.products)?.totals.payable;
}


/**
 * A refusal that concerns the corrected invoices (`INVOICER_CORRECTED_*` from core), to be shown
 * at their field rather than under the button: the message, and the reference and field it names
 * (core's `details`). Undefined for any other error.
 */
export const correctedInvoiceRefusal = (
    error: unknown,
): { message: string; index?: number; field?: 'number' | 'issueDate' } | undefined => {
    const { code, message, details } = (error ?? {}) as {
        code?: unknown;
        message?: unknown;
        details?: { index?: unknown; field?: unknown };
    };
    if (typeof code !== 'string' || !code.startsWith('INVOICER_CORRECTED')) {
        return;
    }

    const index = details?.index;
    const field = details?.field;

    return {
        message: String(message),
        ...(typeof index === 'number' ? { index } : {}),
        ...(field === 'number' || field === 'issueDate' ? { field } : {}),
    };
}
