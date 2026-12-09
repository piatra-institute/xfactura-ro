import Line from '@/components/Line';
import LinkButton from '@/components/LinkButton';
import Subtitle from '@/components/Subtitle';

import {
    InvoiceLine,
} from '@/data';

import {
    previewAmounts,
} from '@/logic/financial';

import {
    formatAmount,
} from '@/logic/utilities';



export default function Lines({
    data,
    setLines,
    addNewLine,
    currency,
}: {
    data: InvoiceLine[];
    setLines: (lines: InvoiceLine[]) => void;
    addNewLine: () => void;
    currency: string;
}) {
    // #region handlers
    const updateLineItem = (
        index: number,
        type: string,
        value: string | boolean | any,
    ) => {
        const newLines = data.map((line, idx) => {
            if (idx === index) {
                const parsedValue = typeof value === 'string' &&
                    (type === 'price' || type === 'quantity' || type === 'vatRate')
                    ? parseFloat(value.replace(',', '.'))
                    : value;

                return {
                    ...line,
                    [type]: parsedValue,
                };
            }

            return {
                ...line,
            };
        });

        setLines(newLines);
    }

    const updateLine = (
        index: number,
        lineData: InvoiceLine,
    ) => {
        const newLines = data.map((line, idx) => {
            if (idx === index) {
                return lineData;
            }

            return line;
        });

        setLines(newLines);
    }

    const removeLine = (
        index: number,
    ) => {
        const newLines = data.filter((_, idx) => index !== idx);
        setLines(newLines);
    }
    // #endregion handlers


    // #region amounts
    /** Every amount shown is computed by core as on the e-Factura: the invoice's totals, and
     * each line's value with its VAT as if invoiced alone. */
    const totals = previewAmounts(data)?.totals;
    const lineTotals = data.map((line) => previewAmounts([line])?.totals.taxInclusive);
    // #endregion amounts


    // #region render
    return (
        <div
            className="p-2 md:p-8"
        >
            <div
                className='grid place-content-center mb-4'
            >
                <Subtitle
                    text="produse & servicii"
                />
            </div>

            <ul
                className="grid md:place-content-center p-2"
            >
                {data.length === 0 && (
                    <div
                        className="text-center"
                    >
                        niciun produs
                    </div>
                )}

                {data.map((line, index) => {
                    return (
                        <Line
                            key={'line' + index}
                            data={line}
                            index={index}
                            total={lineTotals[index]}
                            updateLine={updateLine}
                            updateLineItem={updateLineItem}
                            removeLine={removeLine}
                            currency={currency}
                        />
                    );
                })}
            </ul>

            <div
                className="grid mb-6 md:mb-0 md:place-content-center p-2 md:p-8"
            >
                <LinkButton
                    text="adăugare produs/serviciu"
                    onClick={() => addNewLine()}
                />
            </div>

            <dl
                className="grid md:place-content-center p-2 md:p-8"
            >
                <div className="flex justify-between my-2 min-w-[250px]">
                    <dt>
                        total fără TVA
                    </dt>

                    <dd>
                        {formatAmount(totals?.taxExclusive, currency)}
                    </dd>
                </div>

                <div className="flex justify-between my-2 min-w-[250px]">
                    <dt>
                        total TVA
                    </dt>

                    <dd>
                        {formatAmount(totals?.tax, currency)}
                    </dd>
                </div>

                <div className="flex justify-between my-2 min-w-[250px]">
                    <dt>
                        total
                    </dt>

                    <dd>
                        {formatAmount(totals?.payable, currency)}
                    </dd>
                </div>
            </dl>
        </div>
    );
    // #endregion render
}
