'use client';

import AccountSheet from './account-sheet';
import Assets from './assets';
import CashInventory from './cash-inventory';
import CashJournal from './cash-journal';
import FiscalRegister from './fiscal-register';
import Inventory from './inventory';
import Journal from './journal';
import JournalEntryView from './journal-entry';
import { useAccountingNavigation } from './navigation';
import Payroll from './payroll';
import { isIndividual, type EntityForm } from './pfa-model';
import { RecordNames } from './record-names';
import { EntryDetail, MonthChoice, NotRead, useRegisterMonth } from './register-common';
import { EntryReversal } from './reversal';
import Stock from './stock';
import TrialBalance from './trial-balance';
import VatJournals from './vat-journals';
import { useWorkspace } from './workspace';

/**
 * Each register, the operation it rests on, whether it is read for a month, and whose books
 * it belongs to: a company's double entry, or the single entry of a PFA, an II or an IF. The
 * journal entries behind a single-entry register stay readable, under their own name.
 */
const registers = [
  {
    id: 'incasari',
    label: 'Încasări și plăți',
    operation: 'pfa.journal',
    monthly: false,
    books: 'single',
  },
  {
    id: 'fiscal',
    label: 'Evidența fiscală',
    operation: 'pfa.fiscalRegister',
    monthly: false,
    books: 'single',
  },
  {
    id: 'inventar-pfa',
    label: 'Registrul-inventar',
    operation: 'pfa.inventory',
    monthly: false,
    books: 'single',
  },
  {
    id: 'balanta',
    label: 'Balanța de verificare',
    operation: 'ledger.trialBalance',
    monthly: true,
    books: 'double',
  },
  {
    id: 'fisa',
    label: 'Fișa contului',
    operation: 'ledger.generalLedger',
    monthly: true,
    books: 'double',
  },
  { id: 'jurnal', label: 'Registrul jurnal', operation: 'ledger.journal', monthly: true },
  { id: 'tva', label: 'Jurnale de TVA', operation: 'vat.journal', monthly: false },
  {
    id: 'inventar',
    label: 'Registrul inventar',
    operation: 'ledger.inventoryRegister',
    monthly: true,
    books: 'double',
  },
  { id: 'stocuri', label: 'Stocuri', operation: 'stock.register', monthly: true },
  { id: 'mijloace', label: 'Mijloace fixe', operation: 'assets.list', monthly: false },
  // Pay is personal data: the register is for those who prepare it, not for everyone who reads.
  { id: 'salarii', label: 'Salarii', operation: 'payroll.runs.prepare', monthly: true },
] as const;
type RegisterId = (typeof registers)[number]['id'];

/** The filters that belong to one register's own view; choosing another register drops them. */
export const registerReset = {
  registerEntry: null,
  registerEntryDate: null,
  reversalOf: null,
  stockItem: null,
  stockWarehouse: null,
  registerAsset: null,
  payrollRun: null,
  entry: null,
};

/** The registers of a legal form's books that a person may read, as tabs, and the one the address
 * selects; none until the form is known. An IF has no employees, so no payroll. */
export function registerTabs(
  can: (operation: string) => boolean,
  requested: string | null,
  form: EntityForm | null,
) {
  const single = isIndividual(form);
  const visible = registers.filter(
    (register) =>
      form !== null &&
      can(register.operation) &&
      (!('books' in register) || (register.books === 'single') === single) &&
      !(register.id === 'salarii' && form === 'if'),
  );
  const active = visible.find((register) => register.id === requested) ?? visible[0];
  return {
    items: visible.map(({ id, label }) => ({
      id,
      label: id === 'jurnal' && single ? 'Note contabile' : label,
    })),
    active: active?.id ?? null,
  };
}

export default function Registers() {
  return (
    <RecordNames>
      <RegisterView />
    </RecordNames>
  );
}

function RegisterView() {
  const { year, can, form, formError } = useWorkspace();
  const { params } = useAccountingNavigation();
  const { month, first, last } = useRegisterMonth();
  const active = registers.find(
    (register) => register.id === registerTabs(can, params.get('register'), form).active,
  );
  const entryId = params.get('registerEntry');
  // A journal entry being written (`entry=new`) or the proposal it became (`entry=<id>`).
  const writing = active?.id === 'jurnal' ? params.get('entry') : null;
  if (formError) return <NotRead />;
  return !year || !month || !first || !last || !form ? (
    <p aria-busy="true">Se încarcă registrele…</p>
  ) : !active ? (
    <p className="acc-empty">Niciun registru disponibil pentru rolul dumneavoastră.</p>
  ) : writing ? (
    <JournalEntryView entry={writing} />
  ) : entryId ? (
    <EntryDetail entryId={entryId} entryDate={params.get('registerEntryDate')} month={month}>
      <EntryReversal
        key={entryId}
        entryId={entryId}
        date={params.get('reversalOf') === entryId ? params.get('registerEntryDate') : null}
      />
    </EntryDetail>
  ) : (
    <>
      {active.monthly ? <MonthChoice month={month} first={first} last={last} /> : null}
      <Register id={active.id} month={month} />
    </>
  );
}

function Register({ id, month }: { id: RegisterId; month: string }) {
  switch (id) {
    case 'incasari':
      return <CashJournal />;
    case 'fiscal':
      return <FiscalRegister />;
    case 'inventar-pfa':
      return <CashInventory />;
    case 'balanta':
      return <TrialBalance month={month} />;
    case 'fisa':
      return <AccountSheet month={month} />;
    case 'jurnal':
      return <Journal month={month} />;
    case 'tva':
      return <VatJournals month={month} />;
    case 'inventar':
      return <Inventory month={month} />;
    case 'stocuri':
      return <Stock month={month} />;
    case 'mijloace':
      return <Assets />;
    case 'salarii':
      return <Payroll month={month} />;
  }
}
