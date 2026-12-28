'use client';

import { useEffect, useState } from 'react';
import type { ProposalRead } from './effect-view';
import { formatMonth } from './format';
import { useAccountingNavigation } from './navigation';
import {
  monthState,
  payrollSubject,
  roundName,
  runStatus,
  type Contract,
  type Employee,
  type Run,
  type RunStatus,
} from './payroll-model';
import { PayrollMonth } from './payroll-month';
import { People, type OpenForm } from './payroll-people';
import { RunIssues, RunLines } from './payroll-run';
import type { BookedEntry } from './posting-model';
import { useOpenedHeading } from './presentation';
import { State } from './register-common';
import { Button } from './ui';
import { readPages, useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

const statuses: Record<RunStatus, string> = {
  booked: 'Înregistrat',
  corrected: 'Înregistrat, apoi corectat',
  superseded: 'Înlocuit de un calcul nou',
  blocked: 'Cu probleme de rezolvat',
  computed: 'Calculat, neînregistrat',
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Bookings = { proposals: ProposalRead[]; entries: BookedEntry[] };

/** A month's payroll proposals with the entries of those posted, kept on screen while read again. */
function useBookings(month: string, enabled: boolean) {
  const { invoke, version } = useWorkspace();
  const [result, setResult] = useState<{
    month: string;
    version: number;
    read: Bookings | null;
    error: string;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const read = async (): Promise<Bookings> => {
      const proposals = await readPages<ProposalRead>(invoke, 'proposals.list', {
        subject: payrollSubject(month),
        withInput: true,
        limit: 200,
      });
      const entries = await Promise.all(
        proposals.flatMap(({ entry }) =>
          entry ? [invoke<BookedEntry>('ledger.entry', { entryId: entry.id })] : [],
        ),
      );
      return { proposals, entries };
    };
    read()
      .then((read) => {
        if (active) setResult({ month, version, read, error: '' });
      })
      .catch((reason: unknown) => {
        if (active)
          setResult((previous) => ({
            month,
            version,
            read: previous?.month === month ? previous.read : null,
            error:
              reason instanceof Error
                ? reason.message
                : 'Înregistrările salariilor nu au putut fi citite.',
          }));
      });
    return () => {
      active = false;
    };
  }, [invoke, month, version, enabled]);
  const shown = result?.month === month ? result : null;
  return {
    read: shown?.read ?? null,
    error: shown?.error ?? '',
    current: shown?.version === version && !shown.error,
  };
}

/**
 * „Salarii”: the employees and their contracts, the month chosen above from its questions to its
 * booking, and each computation of it. Only a person who may compute a payroll reaches it
 * (`registers.tsx`): pay is not shown to a viewer.
 */
export default function Payroll({ month }: { month: string }) {
  const { can } = useWorkspace();
  const { params } = useAccountingNavigation();
  const employees = useAccountingData<Employee[]>('payroll.employees.list', {}, true, true);
  const contracts = useAccountingData<Contract[]>('payroll.contracts.list', {}, true, true);
  const runs = useAccountingData<Run[]>('payroll.runs.list', {}, true, true);
  const bookings = useBookings(month, can('proposals.list') && can('ledger.entry'));
  const [open, setOpen] = useState<OpenForm>(null);
  const error = employees.error || contracts.error || runs.error || bookings.error;
  const runId = params.get('payrollRun') ?? '';
  const { proposals = [], entries = [] } = bookings.read ?? {};
  const loaded = employees.data && contracts.data && runs.data;
  const state = monthState(month, runs.data ?? [], proposals, entries);
  return (
    <section className="acc-payroll">
      <h2>Salarii</h2>
      <State loading={!(loaded && bookings.read) && !error} error={error} />
      {loaded && employees.data && contracts.data && runs.data ? (
        <>
          <People
            employees={employees.data}
            contracts={contracts.data}
            open={open}
            onOpen={setOpen}
          />
          {employees.data.length && bookings.read ? (
            <PayrollMonth
              key={month}
              month={month}
              employees={employees.data}
              contracts={contracts.data}
              state={state}
              current={
                !employees.unavailable &&
                !contracts.unavailable &&
                !runs.unavailable &&
                bookings.current
              }
              onOpenPerson={setOpen}
            />
          ) : null}
          {bookings.read ? (
            <Runs
              runs={runs.data.filter((run) => run.month === month)}
              statusOf={(run) => runStatus(run, state)}
            />
          ) : null}
        </>
      ) : null}
      {runId && can('payroll.runs.get') ? <Sheet runId={runId} /> : null}
    </section>
  );
}

/** Every computation of the month, the latest first. */
function Runs({ runs, statusOf }: { runs: readonly Run[]; statusOf: (run: Run) => RunStatus }) {
  const { can } = useWorkspace();
  const { filter } = useAccountingNavigation();
  if (!runs.length) return null;
  return (
    <section aria-labelledby="payroll-runs">
      <h3 id="payroll-runs">State de plată</h3>
      <div className="acc-table-scroll">
        <table className="acc-register-table">
          <thead>
            <tr>
              <th scope="col" className="acc-text">
                Calcul
              </th>
              <th scope="col" className="acc-text">
                Stare
              </th>
              <th scope="col">Zile lucrătoare</th>
              <th scope="col" className="acc-text">
                Detalii
              </th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <td className="acc-text" data-label="Calcul">
                  {capital(roundName(run.round))}
                </td>
                <td className="acc-text" data-label="Stare">
                  {statuses[statusOf(run)]}
                </td>
                <td data-label="Zile lucrătoare">{run.workingDays}</td>
                <td className="acc-text" data-label="Detalii">
                  {can('payroll.runs.get') ? (
                    <Button
                      size="small"
                      variant="quiet"
                      aria-label={`Deschide statul de plată ${formatMonth(run.month)}, ${roundName(run.round)}, ${statuses[statusOf(run)].toLowerCase()}`}
                      onPress={() => filter({ payrollRun: run.id })}
                    >
                      Deschide
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** One computation, as it was made. */
function Sheet({ runId }: { runId: string }) {
  const { filter } = useAccountingNavigation();
  const detail = useAccountingData<Run>('payroll.runs.get', { runId });
  const run = detail.data;
  const heading = useOpenedHeading(Boolean(run));
  return (
    <section>
      <h3 ref={heading} tabIndex={-1} className="acc-opened-heading">
        Stat de plată{run ? ` ${formatMonth(run.month)}, ${roundName(run.round)}` : ''}
      </h3>
      <State loading={detail.loading && !run} error={detail.error} />
      {run ? (
        <>
          <RunLines run={run} />
          <RunIssues run={run} />
        </>
      ) : null}
      <Button onPress={() => filter({ payrollRun: null })}>Închide statul de plată</Button>
    </section>
  );
}
