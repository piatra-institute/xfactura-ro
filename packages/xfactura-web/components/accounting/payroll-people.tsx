'use client';

import { useState, type FormEvent } from 'react';
import { counties } from 'xfactura-core/ro/geo';
import { isValidCnp } from 'xfactura-core/ro/identifiers';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatDate, formatMoney } from './format';
import {
  needsBirthDate,
  withoutCnp,
  type Contract,
  type Employee,
  type Terms,
} from './payroll-model';
import { useFormFocus } from './presentation';
import { failure } from './register-common';
import { Amount, Choice, Day } from './payroll-fields';
import { Button, ComboBox, NumberField, TextField } from './ui';
import { useWorkspace } from './workspace';

const healthFunds = [
  ...Object.entries(counties).map(([id, name]) => ({ id, name: `CAS ${name}` })),
  { id: 'OPSNAJ', name: 'CAS OPSNAJ' },
];
const yesNo = [
  { id: 'yes', label: 'Da' },
  { id: 'no', label: 'Nu' },
] as const;
const kinds = [
  { id: 'employment', label: 'Contract individual de muncă' },
  { id: 'mandate', label: 'Contract de mandat' },
] as const;
/** `MinimumExemption`, as Codul fiscal art. 146 alin. (5^7) describes each. */
const exemptions = [
  { id: 'none', label: 'Fără excepție' },
  { id: 'student', label: 'Elev sau student, până la 26 de ani' },
  { id: 'apprentice', label: 'Ucenic, până la 18 ani' },
  { id: 'disability', label: 'Persoană cu dizabilități, cu program redus potrivit legii' },
  { id: 'pensioner', label: 'Pensionar pentru limită de vârstă' },
  { id: 'other_contracts', label: 'Mai multe contracte, însumat cel puțin salariul minim' },
];

/** What is open among the people: a new employee, or a contract of one; a contract's `terms` are
 * those a new version starts from. */
export type OpenForm =
  { kind: 'employee' } | { kind: 'contract'; employee: Employee; contract: Contract | null } | null;
export const openerOf = (open: OpenForm) =>
  !open
    ? null
    : open.kind === 'employee'
      ? 'employee'
      : `contract:${open.contract?.contractId ?? open.employee.id}`;

/** The employees and their contracts, with the forms that add one or a new version of its terms. */
export function People({
  employees,
  contracts,
  open,
  onOpen,
}: {
  employees: readonly Employee[];
  contracts: readonly Contract[];
  open: OpenForm;
  onOpen: (open: OpenForm) => void;
}) {
  const { can } = useWorkspace();
  const area = useFormFocus(openerOf(open));
  const mayContract = can('payroll.contracts.record');
  const rows = employees.flatMap(
    (employee): { employee: Employee; contract: Contract | null }[] => {
      const own = contracts.filter(({ employeeId }) => employeeId === employee.id);
      return own.length
        ? own.map((contract) => ({ employee, contract }))
        : [{ employee, contract: null }];
    },
  );
  return (
    <section ref={area} aria-labelledby="payroll-people">
      <div className="acc-activity-head">
        <h3 id="payroll-people">Salariați și contracte</h3>
        {can('payroll.employees.record') && open?.kind !== 'employee' ? (
          <Button
            size="small"
            data-opener="employee"
            variant={employees.length ? 'secondary' : 'primary'}
            onPress={() => onOpen({ kind: 'employee' })}
          >
            Adaugă un salariat
          </Button>
        ) : null}
      </div>
      {open?.kind === 'employee' ? (
        <EmployeeForm
          onCancel={() => onOpen(null)}
          onRecorded={(employee) =>
            onOpen(mayContract ? { kind: 'contract', employee, contract: null } : null)
          }
        />
      ) : null}
      {open?.kind === 'contract' ? (
        <ContractForm
          key={openerOf(open)}
          employee={open.employee}
          contract={open.contract}
          onDone={() => onOpen(null)}
        />
      ) : null}
      {rows.length ? (
        <div className="acc-table-scroll">
          <table className="acc-register-table">
            <thead>
              <tr>
                <th scope="col" className="acc-text">
                  Salariat
                </th>
                <th scope="col" className="acc-text">
                  Contract
                </th>
                <th scope="col">Salariu de bază</th>
                <th scope="col">Ore pe zi</th>
                <th scope="col" className="acc-text">
                  Condițiile contractuale valabile din
                </th>
                <th scope="col" className="acc-text">
                  Acțiuni
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ employee, contract }) => (
                <PersonRow
                  key={contract?.contractId ?? employee.id}
                  employee={employee}
                  contract={contract}
                  onOpen={mayContract ? onOpen : null}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : open?.kind !== 'employee' ? (
        <p className="acc-empty">Nu există salariați înregistrați.</p>
      ) : null}
    </section>
  );
}

function PersonRow({
  employee,
  contract,
  onOpen,
}: {
  employee: Employee;
  contract: Contract | null;
  onOpen: ((open: OpenForm) => void) | null;
}) {
  const terms = contract?.versions.at(-1);
  const earlier = contract?.versions.slice(0, -1) ?? [];
  const button = (label: string, kept: Contract | null) =>
    onOpen ? (
      <Button
        size="small"
        variant="quiet"
        data-opener={openerOf({ kind: 'contract', employee, contract: kept })}
        aria-label={`${label}: ${employee.name}${terms && kept ? `, contractul ${terms.number}` : ''}`}
        onPress={() => onOpen({ kind: 'contract', employee, contract: kept })}
      >
        {label}
      </Button>
    ) : null;
  if (!contract || !terms)
    return (
      <tr>
        <td className="acc-text" data-label="Salariat">
          {employee.name}
        </td>
        <td className="acc-text" data-label="Contract" colSpan={4}>
          Fără contract
        </td>
        <td className="acc-text" data-label="Acțiuni">
          {button('Adaugă contractul', null)}
        </td>
      </tr>
    );
  return (
    <tr>
      <td className="acc-text" data-label="Salariat">
        {employee.name}
      </td>
      <td className="acc-text" data-label="Contract">
        <div>
          {terms.number}
          {terms.kind === 'mandate' ? ' · mandat' : ''}
          <span className="acc-cell-note">
            {terms.endDate
              ? `${formatDate(terms.startDate)} – ${formatDate(terms.endDate)}`
              : `din ${formatDate(terms.startDate)}`}
          </span>
          {earlier.length ? (
            <details className="acc-disclosure">
              <summary>Condiții anterioare</summary>
              <ul>
                {earlier.toReversed().map((version) => (
                  <li key={version.seq}>
                    din {formatDate(version.effectiveFrom)}: {formatMoney(version.baseSalary)},{' '}
                    {version.dailyHours} ore pe zi
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      </td>
      <td data-label="Salariu de bază">{formatMoney(terms.baseSalary)}</td>
      <td data-label="Ore pe zi">{terms.dailyHours}</td>
      <td className="acc-text" data-label="Condițiile contractuale valabile din">
        {formatDate(terms.effectiveFrom)}
      </td>
      <td className="acc-text" data-label="Acțiuni">
        {button('Modifică contractul', contract)}
      </td>
    </tr>
  );
}

/** A new employee. The CNP is typed here once: no read of the engine gives it back, and what the
 * engine says of a refusal is shown without it. */
function EmployeeForm({
  onCancel,
  onRecorded,
}: {
  onCancel: () => void;
  onRecorded: (employee: Employee) => void;
}) {
  const { invoke, act } = useWorkspace();
  const [lastName, setLastName] = useState('');
  const [firstName, setFirstName] = useState('');
  const [cnp, setCnp] = useState('');
  const [birthDate, setBirthDate] = useState<string | null>(null);
  const [healthFund, setHealthFund] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const century = needsBirthDate(cnp);
  const submit = async () => {
    setBusy(true);
    setProblem('');
    const made: { employee?: Employee } = {};
    await act(
      async () => {
        made.employee = await invoke<Employee>('payroll.employees.record', {
          lastName: lastName.trim(),
          firstName: firstName.trim(),
          cnp: cnp.trim(),
          ...(century && birthDate ? { birthDate } : {}),
          healthFund,
        });
      },
      'Salariatul a fost înregistrat.',
      (reason) => setProblem(withoutCnp(failure(reason, 'Salariatul nu a putut fi înregistrat.'))),
    );
    setBusy(false);
    if (made.employee) onRecorded(made.employee);
  };
  return (
    <form
      className="acc-activity-form"
      aria-label="Salariat nou"
      autoComplete="off"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="acc-activity-fields">
        <TextField
          label="Nume"
          value={lastName}
          onChange={setLastName}
          maxLength={100}
          validate={(value) => (value.trim() ? null : 'Completați numele.')}
        />
        <TextField
          label="Prenume"
          value={firstName}
          onChange={setFirstName}
          maxLength={100}
          validate={(value) => (value.trim() ? null : 'Completați prenumele.')}
        />
        <TextField
          label="CNP"
          value={cnp}
          onChange={setCnp}
          inputMode="numeric"
          autoComplete="off"
          maxLength={13}
          description="Se păstrează criptat. După înregistrare nu mai este afișat și nu mai poate fi schimbat."
          validate={(value) =>
            isValidCnp(value) ? null : 'CNP-ul nu este corect. Verificați cele 13 cifre.'
          }
        />
        <ComboBox
          label="Casa de asigurări de sănătate"
          options={healthFunds}
          value={healthFund}
          onChange={setHealthFund}
          placeholder="Alegeți casa de asigurări"
          isRequired
        />
        {century ? (
          <Day
            label="Data nașterii"
            value={birthDate}
            onChange={setBirthDate}
            description="CNP-ul nu arată secolul nașterii."
            isRequired
          />
        ) : null}
      </div>
      <Foot problem={problem} busy={busy} label="Înregistrează salariatul" onCancel={onCancel} />
    </form>
  );
}

function Foot({
  problem,
  busy,
  label,
  onCancel,
}: {
  problem: string;
  busy: boolean;
  label: string;
  onCancel: () => void;
}) {
  return (
    <>
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      <div className="acc-form-actions">
        <Button type="submit" variant="primary" isDisabled={busy}>
          {label}
        </Button>
        <Button variant="quiet" onPress={onCancel}>
          Renunță
        </Button>
      </div>
    </>
  );
}

/** A new contract, or a new version of its terms from a day on: what changed, over what stays. */
function ContractForm({
  employee,
  contract,
  onDone,
}: {
  employee: Employee;
  contract: Contract | null;
  onDone: () => void;
}) {
  const { invoke, act, refresh } = useWorkspace();
  const last: Terms | undefined = contract?.versions.at(-1);
  const document = useEvidenceChoice();
  const [kind, setKind] = useState<string>(last?.kind ?? 'employment');
  const [number, setNumber] = useState(last?.number ?? '');
  const [startDate, setStartDate] = useState<string | null>(last?.startDate ?? null);
  const [endDate, setEndDate] = useState<string | null>(last?.endDate ?? null);
  const [effectiveFrom, setEffectiveFrom] = useState<string | null>(null);
  const [baseSalary, setBaseSalary] = useState<string | null>(last?.baseSalary ?? null);
  const [dailyHours, setDailyHours] = useState<number | null>(last?.dailyHours ?? null);
  const [mainJob, setMainJob] = useState<string | null>(
    last ? (last.mainJob ? 'yes' : 'no') : null,
  );
  const [occupation, setOccupation] = useState(last?.occupation ?? '');
  const [dependents, setDependents] = useState<number | null>(last?.dependents ?? null);
  const [children, setChildren] = useState<number | null>(last?.childrenInSchool ?? null);
  const [exemption, setExemption] = useState<string>(last?.minimumExemption ?? 'none');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setProblem('');
    const saved = await act(
      async () => {
        const sent = !!document.file;
        const evidenceId = await document.resolve();
        try {
          await invoke('payroll.contracts.record', {
            ...(contract ? { contractId: contract.contractId } : {}),
            employeeId: employee.id,
            kind,
            number: number.trim(),
            startDate,
            ...(endDate ? { endDate } : {}),
            effectiveFrom: contract ? effectiveFrom : startDate,
            baseSalary,
            dailyHours,
            mainJob: mainJob === 'yes',
            occupation: occupation.trim(),
            dependents,
            childrenInSchool: children,
            ...(last ? { unionDues: last.unionDues } : {}),
            ...(kind === 'employment' && exemption !== 'none'
              ? { minimumExemption: exemption }
              : {}),
            ...(evidenceId ? { evidenceId } : {}),
          });
        } catch (reason) {
          // The file is kept though the contract was refused: it is offered among the documents.
          if (sent) refresh();
          throw reason;
        }
      },
      contract ? 'Modificarea contractului a fost înregistrată.' : 'Contractul a fost înregistrat.',
      (reason) => setProblem(failure(reason, 'Contractul nu a putut fi înregistrat.')),
    );
    setBusy(false);
    if (saved) onDone();
  };
  const title = contract
    ? `Modifică contractul ${last!.number} · ${employee.name}`
    : `Contract nou · ${employee.name}`;
  return (
    <form
      className="acc-activity-form"
      aria-label={title}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h4>{title}</h4>
      <div className="acc-activity-fields">
        {contract ? (
          <Day
            label="Modificarea se aplică din"
            value={effectiveFrom}
            onChange={setEffectiveFrom}
            minValue={last!.effectiveFrom}
            isRequired
          />
        ) : (
          <Choice
            label="Felul contractului"
            options={kinds}
            value={kind}
            onChange={(chosen) => chosen && setKind(chosen)}
          />
        )}
        <TextField
          label="Numărul contractului"
          value={number}
          onChange={setNumber}
          maxLength={40}
          validate={(value) => (value.trim() ? null : 'Completați numărul contractului.')}
        />
        {contract ? null : (
          <Day label="Data începerii" value={startDate} onChange={setStartDate} isRequired />
        )}
        <Day
          label="Ultima zi a contractului (opțional)"
          value={endDate}
          onChange={setEndDate}
          description={contract ? undefined : 'Numai la un contract pe durată determinată.'}
          {...(startDate ? { minValue: startDate } : {})}
        />
        <Amount
          label="Salariul de bază lunar"
          value={baseSalary}
          onChange={setBaseSalary}
          description="Suma brută, pentru norma contractului."
          isRequired
        />
        <NumberField
          label="Ore pe zi"
          value={dailyHours}
          onChange={setDailyHours}
          minValue={1}
          maxValue={8}
          isRequired
        />
        <Choice
          label="Funcția de bază"
          options={yesNo}
          value={mainJob}
          onChange={setMainJob}
          isRequired
        />
        <TextField
          label="Codul ocupației (COR)"
          value={occupation}
          onChange={setOccupation}
          inputMode="numeric"
          maxLength={6}
          validate={(value) => (/^\d{6}$/.test(value.trim()) ? null : 'Codul COR are 6 cifre.')}
        />
        <NumberField
          label="Persoane în întreținere"
          value={dependents}
          onChange={setDependents}
          minValue={0}
          maxValue={20}
          isRequired
        />
        <NumberField
          label="Copii înscriși la școală"
          value={children}
          onChange={setChildren}
          minValue={0}
          maxValue={20}
          isRequired
        />
        {kind === 'employment' ? (
          <Choice
            label="Excepția de la contribuția minimă"
            options={exemptions}
            value={exemption}
            onChange={(chosen) => chosen && setExemption(chosen)}
            className="acc-activity-wide"
          />
        ) : null}
        <EvidenceField
          choice={document}
          label={contract ? 'Actul adițional (opțional)' : 'Contractul semnat (opțional)'}
        />
      </div>
      <Foot
        problem={problem}
        busy={busy}
        label={contract ? 'Înregistrează modificarea' : 'Înregistrează contractul'}
        onCancel={onDone}
      />
    </form>
  );
}
