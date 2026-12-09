import {
    Invoice,
    InvoiceLine,
} from '@/data';

import {
    seriesParser,
} from '@/logic/series';

import useStore, {
    useVolatileStore,
} from '@/store';



/** The value with its sign reversed. Older records hold some quantities as decimal text,
 * which reads back as the same number. */
const negate = (
    value: number | string,
) => {
    return -Number(String(value).trim().replace(',', '.'));
}


/** A line returned in full: its quantity, and a fixed allowance with it, change sign. A
 * percentage allowance follows the line's sign by itself. */
const returnedLine = (
    line: InvoiceLine,
): InvoiceLine => {
    return {
        ...line,
        quantity: negate(line.quantity),
        ...(line.allowance && line.allowance.fixedAmount
            ? {
                allowance: {
                    ...line.allowance,
                    amount: negate(line.allowance.amount),
                },
            }
            : {}),
    };
}


/**
 * The storno of an invoice, a new invoice issued at `now`: the same seller and buyer, every line
 * returned in full and the original named as the corrected invoice. Lines can then be removed or
 * their quantities reduced for a partial return.
 */
export const stornoInvoice = (
    original: Invoice,
    number: string,
    now: number,
): Invoice => {
    return {
        id: '',
        seller: {
            ...original.seller,
        },
        buyer: {
            ...original.buyer,
        },
        metadata: {
            number,
            currency: original.metadata.currency,
            issueDate: now,
            dueDate: now,
            correctedInvoices: [
                {
                    number: String(original.metadata.number),
                    issueDate: original.metadata.issueDate,
                },
            ],
        },
        products: original.products.map(returnedLine),
    };
}


/** Opens the storno of an invoice as the new invoice, numbered next in the series for the
 * person to confirm. */
export const useStorno = () => {
    const {
        lastInvoiceSeries,
    } = useStore();

    const {
        setNewInvoiceSeller,
        setNewInvoiceBuyer,
        setNewInvoiceMetadata,
        setNewInvoiceLines,
        setShowMenu,
    } = useVolatileStore();

    return (
        original: Invoice,
    ) => {
        const storno = stornoInvoice(
            original,
            seriesParser(lastInvoiceSeries)?.nextSeries ?? '',
            Date.now(),
        );

        setNewInvoiceSeller(storno.seller);
        setNewInvoiceBuyer(storno.buyer);
        setNewInvoiceMetadata(storno.metadata);
        setNewInvoiceLines(storno.products);
        setShowMenu(false);
        window.scrollTo(0, 0);
    };
}
