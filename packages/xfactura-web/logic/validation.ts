import {
    Company,
    CorrectedInvoice,
    InvoiceLine,
    Metadata,

    countyMap,
    countryMap,
} from '../data';

import {
    dateFieldText,
} from './dates';



export const normalizeDiacritics = (
    value: string,
) => {
    if (!value) {
        return '';
    }

    return value
        .replace(/ă/g, 'a')
        .replace(/â/g, 'a')
        .replace(/î/g, 'i')
        .replace(/ș/g, 's')
        .replace(/ş/g, 's')
        .replace(/ț/g, 't')
        .replace(/ţ/g, 't');
}


export const normalizeCountyString = (
    value: string,
) => {
    if (!value) {
        return '';
    }

    const normalizedValue = value
        .trim()
        .toLowerCase()
        .replace(/ /g, '')
        .replace(/-/g, '')
        .replace(/mun\.?(icipiul?)?/i, '');

    return normalizeDiacritics(normalizedValue);
}

export const normalizeUserCounty = (
    userCounty: string,
    userCountry: string,
) => {
    const normalizedUserCounty = normalizeCountyString(userCounty);

    for (const [key, value] of Object.entries(countyMap)) {
        const normalizedKey = normalizeCountyString(key);

        if (normalizedKey === normalizedUserCounty) {
            return normalizeUserCountry(userCountry) + '-' + value;
        }
    }
}

export const normalizeUserCity = (
    userCity: string,
    userCounty: string,
) => {
    const normalizedUserCounty = normalizeCountyString(userCounty);

    if (normalizedUserCounty === 'bucuresti') {
        const match = userCity
            .trim()
            .toLowerCase()
            .match(/sector? (\d)/i);
        if (match) {
            return 'SECTOR' + match[1];
        }
    }

    return userCity;
}

export const normalizeUserCountry = (
    value: string,
) => {
    const normalizedValue = normalizeDiacritics(
        toNormalCase(value),
    );
    const country = countryMap[normalizedValue];

    return country || 'RO';
}


export const checkValidParty = (party: Company) => {
    const validName = party.name.length > 0;
    const validVatNumber = party.vatNumber.length > 0;
    const validCounty = party.county.length > 0 && !!normalizeUserCounty(party.county, party.country);
    const validCity = party.city.length > 0;
    const validAddress = party.address.length > 0;

    return (
        validName &&
        validVatNumber &&
        validCounty &&
        validCity &&
        validAddress
    );
}


/** A storno line has a negative quantity; a rate the register did not give must be typed.
 * Older records hold some quantities as text. */
export const checkValidLine = (line: InvoiceLine) => {
    const quantity = Number(line.quantity);
    const validName = line.name.length > 0;
    const validQuantity = Number.isFinite(quantity) && quantity !== 0;
    const validPrice = line.price > 0;
    const validRate = Number.isFinite(line.vatRate) && line.vatRate >= 0;

    return (
        validName &&
        validQuantity &&
        validPrice &&
        validRate
    );
}


/** The number and the currency are typed; the dates are checked when the PDF or the e-Factura is
 * asked for (`checkInvoiceDates`), so that a stored date that is no date is said at its field
 * rather than leaving the buttons disabled. */
export const checkValidMetadata = (metadata: Metadata) => {
    const validNumber = metadata.number.length > 0;
    const validCurrency = metadata.currency.length > 0;

    return (
        validNumber &&
        validCurrency
    );
}


/**
 * The corrected invoices a stored record names, as the editor, the PDF and the e-Factura read
 * them: the entries that are objects with a text number. A stored record may hold anything here
 * (no list, `null` entries), which names no invoice.
 */
export const correctedInvoiceList = (
    metadata: Metadata,
): CorrectedInvoice[] => {
    const list: unknown = metadata.correctedInvoices;
    if (!Array.isArray(list)) {
        return [];
    }

    return list.filter((item): item is CorrectedInvoice => (
        typeof item === 'object'
        && item !== null
        && typeof (item as { number?: unknown }).number === 'string'
    ));
}


/** Why a date of the invoice cannot be written, and the field it belongs to: the issue or the due
 * date, or the date of the corrected invoice at `index` in `correctedInvoiceList`. */
export type DateRefusal =
    | { field: 'issueDate' | 'dueDate'; message: string }
    | { field: 'correctedInvoices'; index: number; message: string };


/**
 * The first date the PDF and the e-Factura cannot write, as a calendar date in Romania: the issue
 * date, the due date, then the date of each corrected invoice that has one (a positive invoice's
 * reference may have none). A stored record may hold any value, which the list still shows as
 * empty; the PDF would print it empty and the e-Factura refuses it.
 */
export const checkInvoiceDates = (
    metadata: Metadata,
): DateRefusal | undefined => {
    if (!dateFieldText(metadata.issueDate)) {
        return {
            field: 'issueDate',
            message: 'Data emiterii nu este validă: alegeți-o din calendar.',
        };
    }

    if (!dateFieldText(metadata.dueDate)) {
        return {
            field: 'dueDate',
            message: 'Data scadenței nu este validă: alegeți-o din calendar.',
        };
    }

    for (const [index, corrected] of correctedInvoiceList(metadata).entries()) {
        if (corrected.issueDate === undefined || corrected.issueDate === null) {
            continue;
        }

        if (!dateFieldText(corrected.issueDate)) {
            const name = corrected.number.trim() || String(index + 1);

            return {
                field: 'correctedInvoices',
                index,
                message: `Data facturii corectate ${name} nu este validă: completați-o din nou.`,
            };
        }
    }

    return;
}


export const normalizeVatNumber = (
    vatNumber: string | null | undefined,
    vatPayer: boolean,
) => {
    if (!vatNumber) {
        return '';
    }

    let value = vatNumber
        .toUpperCase()
        .replace(/\s/g, '');

    if (value.startsWith('RO')) {
        return value;
    }

    if (vatPayer) {
        return 'RO' + value;
    }

    return value;
}


export const toNormalCase = (
    value: string,
) => {
    const letters = [];
    const chars = [...value];

    for (const [idx, letter] of chars.entries()) {
        if (idx === 0) {
            letters.push(letter.toUpperCase());
            continue;
        }

        const previousChar = chars[idx - 1];
        if (previousChar === ' ' || previousChar === '-') {
            letters.push(letter.toUpperCase());
            continue;
        } else {
            letters.push(letter.toLowerCase());
        }
    }

    return letters.join('').trim();
}


export const normalizePartyName = (
    value: string,
) => {
    return toNormalCase(value)
        .trim()
        .replace(/S.r.l.$/, 'SRL')
        .replace(/Srl$/, 'SRL')
        .replace(/S.a.$/, 'SA')
        .replace(/Sa$/, 'SA');
}


export const normalizePartyCity = (
    value: string,
) => {
    return value.replace('Mun. ', '');
}


export const normalizePartyCounty = (
    value: string,
) => {
    return toNormalCase(value);
}


export const verifyPartyData = (
    data: Company,
) => {
    try {
        return typeof data.vatNumber === 'string'
            && data.vatNumber
            && data.vatNumber.length > 5
            && typeof data.name === 'string'
            && data.name
            && typeof data.country === 'string'
            && data.country
            && typeof data.county === 'string'
            && data.county
            && typeof data.city === 'string'
            && data.city
            && typeof data.address === 'string'
            && data.address
    } catch (error) {
        return false;
    }
}


export const isObject = (
    value: any,
) => {
    return typeof value === 'object'
        && value !== null
        && !Array.isArray(value);
}



export const verifyInputVatNumber = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value
        .toUpperCase()
        .trim()
        .replace(/\s/g, '')
        .replace('RO', '');
}

export const verifyInputUserName = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserCountry = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserCounty = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserCity = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserAddress = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserInvoiceNumber = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserCurrency = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value;
}

export const verifyInputUserDate = (
    value: string | null | undefined,
) => {
    if (typeof value !== 'string') {
        return Date.now();
    }

    try {
        const date = new Date(value);

        if (isNaN(date.getTime())) {
            return Date.now();
        }

        return date.getTime();
    } catch (error) {
        return Date.now();
    }
}
