export type XmlInput = {
  /** The company's CUI (default 12345678); the counterparty is 87654321. */
  company?: string;
  direction?: 'purchase' | 'sale';
  date?: string;
  taxPointDate?: string;
  /** BT-72, the date of the supply. */
  deliveryDate?: string;
  category?: string;
  rate?: string;
  tax?: string;
  gross?: string;
  net?: string;
  originalNumber?: string;
  originalDate?: string;
  /** Who is paid in the supplier's place (BG-10). */
  payee?: { name: string; id?: string };
  number?: string;
  currency?: string;
  credit?: boolean;
  /** The counterparty's country (default RO) and fiscal code (default 87654321). */
  country?: string;
  counterparty?: string;
  /** Several standard-rated categories, one line each, instead of `rate` (the totals are still
   * `net`, `tax` and `gross`). */
  taxes?: { rate: string; net: string; tax: string }[];
  /** The lines, when they are not one per category (a final invoice's negative advance line),
   * each with its note (BT-127), its quantity (BT-129, one unit when omitted) and the invoices it
   * references itself (a line BillingReference). */
  lines?: {
    rate: string;
    net: string;
    name?: string;
    note?: string;
    quantity?: string;
    references?: string[];
  }[];
  /** The invoices the document references (BG-3), instead of `originalNumber`. */
  references?: { number: string; date?: string }[];
  /** Allowances on the document (BG-20); `lineNet` is then the lines' sum (BT-106). */
  allowances?: { rate: string; amount: string; reason: string }[];
  lineNet?: string;
  /** An invoice note (BT-22), e.g. the mention «TVA la încasare». */
  note?: string;
  /** What the invoice states beside its amounts: the due date (BT-9), the payment reference
   * (BT-83), the payee's account (BT-84), the parties' addresses (BG-5, BG-8). */
  dueDate?: string;
  paymentReference?: string;
  iban?: string;
  supplierAddress?: { street: string; city: string; county?: string; postalCode?: string };
  customerAddress?: { street: string; city: string; county?: string; postalCode?: string };
};
// Synthetic document bytes and all amounts are independent of the production calculator.
export function invoiceXml(input: XmlInput = {}) {
  const date = input.date ?? '2026-10-01',
    category = input.category ?? 'S',
    rate = input.rate ?? '21',
    tax = input.tax ?? '21.00',
    gross = input.gross ?? '121.00',
    net = input.net ?? '100.00',
    currency = input.currency ?? 'RON';
  const company = input.company ?? '12345678';
  const counterparty = input.counterparty ?? '87654321';
  const sale = input.direction === 'sale';
  const categories = input.taxes ?? [{ rate, net, tax }];
  const supplierId = sale ? company : counterparty;
  const customerId = sale ? counterparty : company;
  const party = (role: string, id: string, country = 'RO', at?: XmlInput['supplierAddress']) =>
    `<cac:${role}><cac:Party><cac:PartyName><cbc:Name>Companie ${id}</cbc:Name></cac:PartyName><cac:PostalAddress>${at ? `<cbc:StreetName>${at.street}</cbc:StreetName><cbc:CityName>${at.city}</cbc:CityName>${at.postalCode ? `<cbc:PostalZone>${at.postalCode}</cbc:PostalZone>` : ''}${at.county ? `<cbc:CountrySubentity>${at.county}</cbc:CountrySubentity>` : ''}` : ''}<cac:Country><cbc:IdentificationCode>${country}</cbc:IdentificationCode></cac:Country></cac:PostalAddress><cac:PartyLegalEntity><cbc:RegistrationName>Companie ${id}</cbc:RegistrationName><cbc:CompanyID>${id}</cbc:CompanyID></cac:PartyLegalEntity></cac:Party></cac:${role}>`;
  const root = input.credit ? 'CreditNote' : 'Invoice';
  const line = input.credit ? 'CreditNoteLine' : 'InvoiceLine';
  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
<cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:efactura.mfinante.ro:CIUS-RO:1.0.1</cbc:CustomizationID>
<cbc:ID>${input.number ?? 'INV-1'}</cbc:ID><cbc:IssueDate>${date}</cbc:IssueDate>${input.dueDate && !input.credit ? `<cbc:DueDate>${input.dueDate}</cbc:DueDate>` : ''}<cbc:${input.credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'}>${input.credit ? '381' : '380'}</cbc:${input.credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'}>${input.note ? `<cbc:Note>${input.note}</cbc:Note>` : ''}<cbc:DocumentCurrencyCode>${currency}</cbc:DocumentCurrencyCode>
${input.taxPointDate ? `<cbc:TaxPointDate>${input.taxPointDate}</cbc:TaxPointDate>` : ''}
${(input.references ?? (input.credit || input.originalNumber ? [{ number: input.originalNumber ?? 'INV-ORIGINAL', date: input.originalDate }] : [])).map((reference) => `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${reference.number}</cbc:ID>${reference.date ? `<cbc:IssueDate>${reference.date}</cbc:IssueDate>` : ''}</cac:InvoiceDocumentReference></cac:BillingReference>`).join('')}
${party('AccountingSupplierParty', supplierId, sale ? 'RO' : input.country, input.supplierAddress)}${party('AccountingCustomerParty', customerId, sale ? input.country : 'RO', input.customerAddress)}
${input.payee ? `<cac:PayeeParty>${input.payee.id ? `<cac:PartyIdentification><cbc:ID>${input.payee.id}</cbc:ID></cac:PartyIdentification>` : ''}<cac:PartyName><cbc:Name>${input.payee.name}</cbc:Name></cac:PartyName></cac:PayeeParty>` : ''}
${input.deliveryDate ? `<cac:Delivery><cbc:ActualDeliveryDate>${input.deliveryDate}</cbc:ActualDeliveryDate></cac:Delivery>` : ''}
${input.iban || input.paymentReference || (input.credit && input.dueDate) ? `<cac:PaymentMeans><cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>${input.credit && input.dueDate ? `<cbc:PaymentDueDate>${input.dueDate}</cbc:PaymentDueDate>` : ''}${input.paymentReference ? `<cbc:PaymentID>${input.paymentReference}</cbc:PaymentID>` : ''}${input.iban ? `<cac:PayeeFinancialAccount><cbc:ID>${input.iban}</cbc:ID></cac:PayeeFinancialAccount>` : ''}</cac:PaymentMeans>` : ''}
${(input.allowances ?? []).map((item) => `<cac:AllowanceCharge><cbc:ChargeIndicator>false</cbc:ChargeIndicator><cbc:AllowanceChargeReason>${item.reason}</cbc:AllowanceChargeReason><cbc:Amount currencyID="${currency}">${item.amount}</cbc:Amount><cac:TaxCategory><cbc:ID>${category}</cbc:ID><cbc:Percent>${item.rate}</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory></cac:AllowanceCharge>`).join('')}
<cac:TaxTotal><cbc:TaxAmount currencyID="${currency}">${tax}</cbc:TaxAmount>${categories.map((item) => `<cac:TaxSubtotal><cbc:TaxableAmount currencyID="${currency}">${item.net}</cbc:TaxableAmount><cbc:TaxAmount currencyID="${currency}">${item.tax}</cbc:TaxAmount><cac:TaxCategory><cbc:ID>${category}</cbc:ID>${category === 'O' ? '<cbc:TaxExemptionReasonCode>VATEX-EU-O</cbc:TaxExemptionReasonCode>' : `<cbc:Percent>${item.rate}</cbc:Percent>`}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal>`).join('')}</cac:TaxTotal>
<cac:LegalMonetaryTotal><cbc:LineExtensionAmount currencyID="${currency}">${input.lineNet ?? net}</cbc:LineExtensionAmount><cbc:TaxExclusiveAmount currencyID="${currency}">${net}</cbc:TaxExclusiveAmount><cbc:TaxInclusiveAmount currencyID="${currency}">${gross}</cbc:TaxInclusiveAmount>${
    input.allowances
      ? `<cbc:AllowanceTotalAmount currencyID="${currency}">${input.allowances
          .map((item) => Number(item.amount))
          .reduce((a, b) => a + b, 0)
          .toFixed(2)}</cbc:AllowanceTotalAmount>`
      : ''
  }<cbc:PayableAmount currencyID="${currency}">${gross}</cbc:PayableAmount></cac:LegalMonetaryTotal>
${(input.lines ?? categories).map((item, index) => `<cac:${line}><cbc:ID>${index + 1}</cbc:ID>${'note' in item && item.note ? `<cbc:Note>${item.note}</cbc:Note>` : ''}<cbc:${input.credit ? 'CreditedQuantity' : 'InvoicedQuantity'} unitCode="HUR">${'quantity' in item && item.quantity ? item.quantity : item.net.startsWith('-') ? '-1' : '1'}</cbc:${input.credit ? 'CreditedQuantity' : 'InvoicedQuantity'}><cbc:LineExtensionAmount currencyID="${currency}">${item.net}</cbc:LineExtensionAmount>${'references' in item && item.references ? item.references.map((number) => `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${number}</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>`).join('') : ''}<cac:Item><cbc:Name>${'name' in item && item.name ? item.name : 'Servicii documentate'}</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>${category}</cbc:ID>${category === 'O' ? '' : `<cbc:Percent>${item.rate}</cbc:Percent>`}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item><cac:Price><cbc:PriceAmount currencyID="${currency}">${'quantity' in item && item.quantity ? (Number(item.net) / Number(item.quantity)).toFixed(2) : item.net.replace(/^-/, '')}</cbc:PriceAmount></cac:Price></cac:${line}>`).join('')}
</${root}>`;
}
