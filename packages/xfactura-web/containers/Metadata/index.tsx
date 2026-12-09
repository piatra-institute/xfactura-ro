import {
    useEffect,
    useId,
    useMemo,
} from 'react';

import {
    Company,
    CorrectedInvoice,
    Metadata as IMetadata,
} from '@/data';

import Input, {
    MultipleChoice,
} from '@/components/Input';
import Datepicker from '@/components/Datepicker';
import LinkButton from '@/components/LinkButton';
import Subtitle from '@/components/Subtitle';

import {
    dateFieldInstant,
    dateFieldText,
    romanianDate,
} from '@/logic/dates';

import {
    DateRefusal,
    correctedInvoiceList,
    verifyInputVatNumber,
} from '@/logic/validation';

import useStore from '@/store';



/** Why the e-Factura was refused because of the corrected invoices: which reference and which
 * of its fields, when the refusal names one. */
export interface CorrectedRefusal {
    message: string;
    index?: number;
    field?: 'number' | 'issueDate';
}


function Refusal({
    id,
    message,
}: {
    id: string;
    message: string;
}) {
    return (
        <p
            id={id}
            role="alert"
            className="max-w-[400px] mb-4 mx-auto text-center text-red-400"
        >
            {message}
        </p>
    );
}


function CorrectedInvoiceRow({
    id,
    position,
    item,
    buyer,
    invoiceID,
    refusal,
    update,
    remove,
}: {
    id: string;
    position: number;
    item: CorrectedInvoice;
    buyer: Company;
    invoiceID: string;
    refusal?: CorrectedRefusal;
    update: (item: CorrectedInvoice) => void;
    remove: () => void;
}) {
    const {
        invoices,
    } = useStore();

    /** The invoices this browser holds for the same buyer, matching the number typed so far. */
    const choices = useMemo<MultipleChoice[]>(() => {
        const code = verifyInputVatNumber(buyer.vatNumber);
        const typed = item.number.trim().toLowerCase();
        if (!code) {
            return [];
        }

        return Object.values(invoices)
            .filter((invoice) => (
                invoice.id !== invoiceID
                && verifyInputVatNumber(invoice.buyer.vatNumber) === code
                && String(invoice.metadata.number).toLowerCase().includes(typed)
                && String(invoice.metadata.number) !== item.number
            ))
            .sort((a, b) => b.metadata.issueDate - a.metadata.issueDate)
            .slice(0, 10)
            .map((invoice) => ({
                id: invoice.id,
                name: String(invoice.metadata.number),
                show: `${invoice.metadata.number} · ${romanianDate(invoice.metadata.issueDate)}`,
            }));
    }, [
        invoices,
        invoiceID,
        buyer.vatNumber,
        item.number,
    ]);

    const errorID = id + '-error';
    const described = (
        field: CorrectedRefusal['field'],
    ) => {
        return refusal?.field === field
            ? {
                'aria-invalid': true,
                'aria-describedby': errorID,
            }
            : {};
    }

    return (
        <>
            <Input
                id={id + '-number'}
                text="factură corectată"
                value={item.number}
                setValue={(number) => update({
                    ...item,
                    number,
                })}
                multipleChoices={choices}
                multipleChoiceFocusable={true}
                atChoice={(choice) => {
                    if (!choice || typeof choice === 'string') {
                        return;
                    }

                    const invoice = invoices[choice.id];
                    if (!invoice) {
                        return;
                    }

                    update({
                        number: String(invoice.metadata.number),
                        issueDate: invoice.metadata.issueDate,
                    });
                }}
                inputProps={{
                    placeholder: 'SERIE-0001',
                    ...described('number'),
                }}
            />

            {refusal?.field === 'number' && (
                <Refusal
                    id={errorID}
                    message={refusal.message}
                />
            )}

            <Input
                id={id + '-date'}
                text="emisă la"
                value={dateFieldText(item.issueDate)}
                setValue={(text) => update({
                    number: item.number,
                    ...(text ? { issueDate: dateFieldInstant(text) } : {}),
                })}
                type="date"
                inputProps={{
                    style: {
                        colorScheme: 'dark',
                    },
                    ...described('issueDate'),
                }}
            />

            {refusal?.field === 'issueDate' && (
                <Refusal
                    id={errorID}
                    message={refusal.message}
                />
            )}

            <div
                className="mb-4"
            >
                <LinkButton
                    text="eliminare"
                    aria-label={`eliminare factură corectată ${item.number.trim() || position}`}
                    onClick={() => remove()}
                />
            </div>
        </>
    );
}


export default function Metadata({
    metadata,
    buyer,
    invoiceID,
    correctedError,
    dateError,
    updateMetadata,
    updateDate,
} : {
    metadata: IMetadata;
    buyer: Company;
    invoiceID: string;
    /** Why the e-Factura or the PDF was refused, when the corrected invoices are the cause. */
    correctedError?: CorrectedRefusal;
    /** Why the e-Factura or the PDF was refused, when the issue or the due date is the cause. */
    dateError?: Extract<DateRefusal, { field: 'issueDate' | 'dueDate' }>;
    updateMetadata: (
        type: keyof IMetadata,
        value: IMetadata[keyof IMetadata],
    ) => void;
    updateDate: (
        kind: 'issueDate' | 'dueDate',
        timestamp: number,
    ) => void;
}) {
    const baseID = useId();
    const rowID = (index: number) => `${baseID}-corrected-${index}`;
    const errorID = correctedError?.index !== undefined && correctedError.field
        ? rowID(correctedError.index) + '-error'
        : baseID + '-corrected-error';

    const corrected = correctedInvoiceList(metadata);

    const updateCorrected = (
        items: CorrectedInvoice[],
    ) => {
        updateMetadata('correctedInvoices', items);
    }


    /** The refusal is shown at the field, above the button that was pressed. */
    useEffect(() => {
        if (correctedError) {
            document.getElementById(errorID)?.scrollIntoView({
                behavior: 'smooth',
                block: 'center',
            });
        }
    }, [
        correctedError,
        errorID,
    ]);


    return (
        <div
            className="md:max-w-[500px] mx-auto grid md:place-content-center p-4"
        >
            <Subtitle
                text="metadata"
            />

            <Input
                text="număr"
                value={metadata.number}
                setValue={(value) => updateMetadata('number', value)}
                inputProps={{
                    placeholder: 'SERIE-0001',
                }}
            />

            <Input
                text="monedă"
                value={metadata.currency}
                setValue={(value) => updateMetadata('currency', value)}
                inputProps={{
                    placeholder: 'RON | EUR | USD',
                }}
                multipleChoices={['RON', 'EUR', 'USD']}
                atChoice={(value) => {
                    if (typeof value === 'string') {
                        updateMetadata('currency', value);
                    }
                }}
                multipleChoiceFocusable={true}
            />

            {/* Keyed by the date, so a date set from outside the picker, as a storno's, shows. */}
            <Datepicker
                key={'issue' + metadata.issueDate}
                text="emitere"
                atSelect={(value) => updateDate('issueDate', value)}
                defaultValue={metadata.issueDate}
                error={dateError?.field === 'issueDate' ? dateError.message : undefined}
            />

            <Datepicker
                key={'due' + metadata.dueDate}
                text="scadență"
                atSelect={(value) => updateDate('dueDate', value)}
                defaultValue={metadata.dueDate}
                error={dateError?.field === 'dueDate' ? dateError.message : undefined}
            />

            <div
                className="mt-4"
            >
                {corrected.map((item, index) => (
                    <CorrectedInvoiceRow
                        key={'corrected' + index}
                        id={rowID(index)}
                        position={index + 1}
                        item={item}
                        refusal={correctedError?.index === index ? correctedError : undefined}
                        buyer={buyer}
                        invoiceID={invoiceID}
                        update={(value) => updateCorrected(
                            corrected.map((other, otherIndex) => otherIndex === index ? value : other),
                        )}
                        remove={() => updateCorrected(
                            corrected.filter((_, otherIndex) => otherIndex !== index),
                        )}
                    />
                ))}

                <LinkButton
                    text="adăugare factură corectată"
                    onClick={() => updateCorrected([
                        ...corrected,
                        {
                            number: '',
                        },
                    ])}
                />

                {correctedError && (correctedError.index === undefined || !correctedError.field) && (
                    <p
                        id={errorID}
                        role="alert"
                        className="max-w-[400px] mt-4 mx-auto text-center text-red-400"
                    >
                        {correctedError.message}
                    </p>
                )}
            </div>
        </div>
    );
}
