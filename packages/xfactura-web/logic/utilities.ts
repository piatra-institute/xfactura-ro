export const downloadBlob = (
    filename: string,
    blob: Blob,
) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);

    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}


export function downloadTextFile(
    fileName: string,
    text: string,
    type = 'application/xml',
) {
    const blob = new Blob(
        [
            text,
        ],
        {
            type,
        },
    );

    downloadBlob(
        fileName,
        blob,
    );
}


export const defocus = () => {
    const focusedElement = document.activeElement;
    if (focusedElement && typeof (focusedElement as any).blur === 'function') {
        (focusedElement as any).blur();
    }
}


export const getDateFormat = (
    timestamp: number,
) => {
    const date = new Date(timestamp);
    return date.toISOString().split('T')[0];
}


/** A negative amount keeps its minus sign, as a storno writes it. Decimal text from core is
 * formatted as written, without passing through floating point. */
export const formatNumber = (
    value: number | Intl.StringNumericLiteral,
    currency = 'RON',
) => {
    if (typeof value === 'number' && isNaN(value)) {
        return '';
    }

    const properties: Intl.NumberFormatOptions = {
        style: 'currency',
        maximumFractionDigits: 2,
        minimumFractionDigits: 2,
    };

    try {
        const formatter = new Intl.NumberFormat('ro-RO', {
            currency,
            ...properties,
        });
        const formated = formatter.format(value);

        return formated;
    } catch (error) {
        const formatter = new Intl.NumberFormat('ro-RO', {
            currency: 'RON',
            ...properties,
        });
        const formated = formatter.format(value);

        return formated;
    }
}


/** An amount computed by core, formatted; „–” while it cannot be computed. */
export const formatAmount = (
    value: string | undefined,
    currency = 'RON',
) => {
    if (value === undefined) {
        return '–';
    }

    return formatNumber(value as Intl.StringNumericLiteral, currency);
}


/** What a number field shows for a stored value: nothing while it is not a number. */
export const numberText = (
    value: number | string | null | undefined,
) => {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : '';
    }

    return typeof value === 'string' ? value : '';
}


export const logger = (
    type: 'log' | 'error' | 'warn' | 'info',
    ...args: any[]
) => {
    switch (type) {
        case 'log':
            console.log(...args);
            break;
        case 'error':
            console.error(...args);
            break;
        case 'warn':
            console.warn(...args);
            break;
        case 'info':
            console.info(...args);
            break;
    }
}


export function debounce(
    callback: any,
    delay = 2000,
) {
    let timer: any;

    return (...args: any) => {
        return new Promise((resolve, reject) => {
            clearTimeout(timer);

            timer = setTimeout(() => {
                try {
                    let output = callback(...args);
                    resolve(output);
                } catch (err) {
                    reject(err);
                }
            }, delay);
        });
    }
}


export const styleTrim = (
    style: string,
) => {
    return style
        .replace(/\s+|\n/g, ' ')
        .trim();
}
