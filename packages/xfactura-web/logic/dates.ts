import {
    bucharestDate,
    isLocalDate,
} from 'xfactura-core/time';



/** The Romanian calendar date of a stored instant, the one the e-Factura writes, as dd.mm.yyyy
 * whatever the browser's timezone; empty for a value that is no date, so that a list or a PDF
 * still opens (the e-Factura refuses it). */
export const romanianDate = (
    instant: number,
) => {
    const text = dateFieldText(instant);
    if (!text) {
        return '';
    }

    const [year, month, day] = text.split('-');

    return `${day}.${month}.${year}`;
}


/** What a date field (AAAA-LL-ZZ) shows for a stored instant: its Romanian calendar date; empty
 * without one, or for an instant the calendar cannot place (before 1997, or past the year 9999,
 * which no AAAA-LL-ZZ date writes). */
export const dateFieldText = (
    instant: number | undefined,
) => {
    if (typeof instant !== 'number' || !Number.isFinite(instant)) {
        return '';
    }

    try {
        const text = bucharestDate(instant) as string;

        return isLocalDate(text) ? text : '';
    } catch (error) {
        if (error instanceof RangeError) {
            return '';
        }

        throw error;
    }
}


/** A date typed in a date field, stored at midday UTC, which is the same day in Romania. */
export const dateFieldInstant = (
    text: string,
) => {
    const instant = Date.parse(text + 'T12:00:00Z');

    return Number.isFinite(instant) ? instant : undefined;
}


/** A day picked in a calendar, stored as a date field stores it. The calendar hands over the
 * browser's local midnight of the day picked: its year, month and day are the day, its instant
 * is the day before in Romania for a browser east of Romania. */
export const pickedDayInstant = (
    picked: Date,
) => {
    const year = String(picked.getFullYear()).padStart(4, '0');
    const month = String(picked.getMonth() + 1).padStart(2, '0');
    const day = String(picked.getDate()).padStart(2, '0');

    return dateFieldInstant(`${year}-${month}-${day}`);
}


/** The day a calendar shows for a stored instant: the instant's Romanian calendar date, as the
 * browser's local midnight of that day. */
export const pickerDay = (
    instant: number | undefined,
) => {
    const text = dateFieldText(instant);
    if (!text) {
        return undefined;
    }

    const [year, month, day] = text.split('-').map(Number);

    return new Date(year, month - 1, day);
}
