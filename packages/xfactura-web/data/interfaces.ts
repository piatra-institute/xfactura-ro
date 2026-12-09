export type InvoiceLineAllowance = {
    amount: number;
    reason: string;
    fixedAmount: boolean;
}

export type InvoiceLine = {
    name: string;
    price: number;
    /** NaN until typed when the register has no standard rate for the issue date. */
    vatRate: number;
    vatIncluded: boolean;
    /** Negative on a storno. */
    quantity: number;
    allowance?: InvoiceLineAllowance;
}


/** An invoice this one corrects or cancels; the issue instant as the invoicer stores dates. */
export interface CorrectedInvoice {
    number: string;
    issueDate?: number;
}


export interface Metadata {
    number: string;
    currency: string;
    issueDate: number;
    dueDate: number;
    /** Older stored invoices have none. */
    correctedInvoices?: CorrectedInvoice[];
}


export type ResponseData = {
    status: boolean;
    data?: any;
}


export type ExtractedResponse = {
    status: false;
} | {
    status: true;
    data: {
        addressBuyer: string | null;
        addressSeller: string | null;
        cityBuyer: string | null;
        citySeller: string | null;
        countryBuyer: string | null;
        countrySeller: string | null;
        countyBuyer: string | null;
        countySeller: string | null;
        currency: string | null;
        issueDate: string | null;
        dueDate: string | null;
        invoiceNumber: string | null;
        nameBuyer: string | null;
        nameSeller: string | null;
        products: {
            description: string | null;
            price: number | null;
            quantity: number | null;
            total: number | null;
            unit: string | null;
            vat: number | null;
        }[];
        vatNumberBuyer: string | null;
        vatNumberSeller: string | null;
    };
}


export interface Payment {
    productType: string;
    session: string;
}


export interface User {
    email: string;
    name: string;
    picture: string;
    intelligentActs: number;
    freeIntelligentActs: number;
    payments: Payment[];
}


export interface Company {
    vatNumber: string;
    vatPayer: boolean;
    name: string;
    address: string;
    city: string;
    county: string;
    country: string;
    contact?: string;
    IBAN?: string;
}


export interface Inventory {
    id: string;
    belongsTo: string;
    name: string;
    price: number;
    leftInStock: number;
    unit: string;
    currency: string;
    vatRate: number;
    vatIncluded: boolean;
    history: InventoryHistory[];
}

export interface InventoryHistory {
    id: string;
    date: number;
    supplier: string;
    invoice: string;
    acquisitionPrice: number;
    quantity: number;
    vatIncluded: boolean;
}


export interface Invoice {
    id: string;
    seller: Company;
    buyer: Company;
    metadata: Metadata;
    products: InvoiceLine[];
}
