import {
    useState,
    useEffect,
} from 'react';

import {
    Invoice,
    Company,
    Metadata as IMetadata,
    InvoiceLine,
} from '@/data';

import Party from '@/components/Party';
import Lines from '@/components/Lines';
import GenerateButton from '@/components/GenerateButton';
import PureButton from '@/components/PureButton';

import Metadata, {
    CorrectedRefusal,
} from '@/containers/Metadata';

import {
    DateRefusal,
    checkInvoiceDates,
    checkValidParty,
    checkValidLine,
    checkValidMetadata,
} from '@/logic/validation';

import {
    correctedInvoiceRefusal,
} from '@/logic/einvoice';

import {
    newInvoiceLine,
} from '@/logic/financial';

import {
    generatePdf,
} from '@/logic/pdf';



export default function InvoiceItem({
    data,
    editing,
    updateSeller,
    updateBuyer,
    updateMetadata,
    updateDate,
    updateProducts,
    generateEinvoice,
}: {
    data: Invoice;
    editing?: boolean;
    updateSeller: (data: Company) => void;
    updateBuyer: (data: Company) => void;
    updateMetadata: (
        type: keyof IMetadata,
        value: IMetadata[keyof IMetadata],
    ) => void;
    updateDate: (
        kind: 'issueDate' | 'dueDate',
        timestamp: number,
    ) => void;
    updateProducts: (data: InvoiceLine[]) => void;
    generateEinvoice: (
        setLoadingEInvoice: (value: boolean) => void,
    ) => Promise<unknown>;
}) {
    // #region state
    const [
        loadingEInvoice,
        setLoadingEInvoice,
    ] = useState(false);

    const [
        validData,
        setValidData,
    ] = useState(false);

    const [
        einvoiceError,
        setEinvoiceError,
    ] = useState('');

    const [
        correctedError,
        setCorrectedError,
    ] = useState<CorrectedRefusal | undefined>();

    const [
        dateError,
        setDateError,
    ] = useState<Extract<DateRefusal, { field: 'issueDate' | 'dueDate' }> | undefined>();
    // #endregion state


    // #region effects
    /** valid data */
    useEffect(() => {
        const validSeller = checkValidParty(data.seller);
        const validBuyer = checkValidParty(data.buyer);
        const validMetadata = checkValidMetadata(data.metadata);
        const validLines = data.products.every(checkValidLine);

        const validData = (
            validSeller &&
            validBuyer &&
            validMetadata &&
            validLines
        );

        setValidData(validData);
    }, [
        data,
        data.seller,
        data.buyer,
        data.metadata,
        data.products,
    ]);

    /** A refusal about the corrected invoices lasts until they change. */
    useEffect(() => {
        setCorrectedError(undefined);
    }, [
        data.metadata.correctedInvoices,
    ]);

    /** A refusal about the issue or the due date lasts until a date is picked. */
    useEffect(() => {
        setDateError(undefined);
    }, [
        data.metadata.issueDate,
        data.metadata.dueDate,
    ]);
    // #endregion effects


    // #region handlers
    /** Refuses, at its field, a date the PDF or the e-Factura cannot write; true when it did. */
    const refuseDates = () => {
        const refusal = checkInvoiceDates(data.metadata);
        if (!refusal) {
            return false;
        }

        if (refusal.field === 'correctedInvoices') {
            setCorrectedError({
                message: refusal.message,
                index: refusal.index,
                field: 'issueDate',
            });
        } else {
            setDateError(refusal);
        }

        return true;
    }
    // #endregion handlers


    // #region render
    return (
        <>
            <div
                className="grid items-center m-auto px-2 md:px-0 md:justify-center md:flex md:items-start"
            >
                <Party
                    kind="seller"
                    title="furnizor"
                    data={data.seller}
                    setParty={updateSeller}
                    editing={editing}
                />

                <Party
                    kind="buyer"
                    title="cumpărător"
                    data={data.buyer}
                    setParty={updateBuyer}
                    editing={editing}
                    issueDate={data.metadata.issueDate}
                />
            </div>

            <Metadata
                metadata={data.metadata}
                buyer={data.buyer}
                invoiceID={data.id}
                correctedError={correctedError}
                dateError={dateError}
                updateMetadata={updateMetadata}
                updateDate={updateDate}
            />

            <Lines
                data={data.products}
                setLines={updateProducts}
                addNewLine={() => {
                    updateProducts([
                        ...data.products,
                        newInvoiceLine(data.metadata.issueDate),
                    ]);
                }}
                currency={data.metadata.currency}
            />

            <GenerateButton
                loadingEInvoice={loadingEInvoice}
                validData={validData}
                error={einvoiceError}
                generateEinvoice={() => {
                    setEinvoiceError('');
                    setCorrectedError(undefined);
                    setDateError(undefined);
                    if (refuseDates()) {
                        return;
                    }

                    generateEinvoice(setLoadingEInvoice).catch((error: Error) => {
                        const refusal = correctedInvoiceRefusal(error);
                        if (refusal) {
                            setCorrectedError(refusal);
                        } else {
                            setEinvoiceError(error.message);
                        }
                    });
                }}
            />

            <PureButton
                text="export pdf"
                atClick={() => {
                    if (!refuseDates()) {
                        generatePdf(data);
                    }
                }}
                disabled={!validData}
            />
        </>
    );
    // #endregion render
}
