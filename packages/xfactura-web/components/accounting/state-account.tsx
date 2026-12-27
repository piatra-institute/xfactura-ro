'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProposalRead } from './effect-view';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { FindingText } from './finding-text';
import { formatDate, formatMinor, formatMoney, formatPeriod, todayInRomania } from './format';
import { Line } from './home';
import { SectionLink } from './navigation';
import { isIndividual } from './pfa-model';
import { isOpen } from './posting-model';
import { keepFocus, useCurrent, useFieldProblems, usePreparation } from './preparation';
import { useFormFocus } from './presentation';
import { useParties } from './reference-data';
import { NotRead } from './register-common';
import { ProposalCard } from './review';
import { StateRefusals, TaxAmounts } from './state-payments';
import {
  distributedExcess,
  distributionRound,
  distributionSubject,
  isOverdue,
  obligationName,
  overpaidHint,
  owedFirst,
  settledFrom,
  typedAmounts,
  type StatementComparison,
  type StatementRow,
  type TaxItem,
  type TaxPosition,
  type Typed,
} from './tax-model';
import { Button, Chip, DateField, Select } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace, type List } from './workspace';

/**
 * „Obligații bugetare”: what the company owes the state and may recover on a day, the payments
 * not yet distributed, and the books against ANAF's statement of the account.
 */
export default function StateAccount() {
  const { can, form, summary } = useWorkspace();
  const [chosen, setChosen] = useState<string | null>(todayInRomania);
  const [date, setDate] = useState(chosen ?? todayInRomania());
  const position = useAccountingData<TaxPosition>(
    'taxaccount.position',
    { date },
    can('taxaccount.position'),
  );
  const { parties } = useParties();
  if (!can('taxaccount.position'))
    return <p className="acc-empty">Nu aveți acces la obligațiile bugetare.</p>;
  const items = position.data?.items ?? [];
  const owed = owedFirst(items);
  const claims = items.filter((item) => item.claim);
  const authorities = [...new Set(items.map(({ authorityId }) => authorityId))];
  const authority = (id: string) =>
    authorities.length > 1 ? (parties?.find((party) => party.id === id)?.name ?? null) : null;
  // The engine's own totals, which it states for the day of its summary alone.
  const totals =
    summary.data?.date === date && !summary.loading && !position.loading ? summary.data.tax : null;
  const individual = isIndividual(form);
  // The books of a company alone take payments to the state; the form is null until it is read.
  const company = form !== null && !individual;
  return (
    <div className="acc-bank">
      <div className="acc-filters">
        <DateField
          label="Situația la"
          value={chosen}
          onChange={(day) => {
            setChosen(day);
            if (day) setDate(day);
          }}
          isRequired
        />
      </div>
      {position.error ? (
        <>
          <p role="alert" className="acc-error">
            {position.error}
          </p>
          {position.data ? null : <NotRead />}
        </>
      ) : null}
      {!position.data ? (
        position.error ? null : (
          <p className="acc-hint" aria-busy="true">
            Se încarcă obligațiile…
          </p>
        )
      ) : (
        <>
          {totals ? (
            <dl className="acc-statement acc-tax-totals" aria-label="Total">
              <Line name="Datorat" amount={formatMinor(totals.owed.minor, totals.owed.currency)} />
              <Line
                name="din care restant"
                amount={formatMinor(totals.overdue.minor, totals.overdue.currency)}
                tone={/^0*$/.test(totals.overdue.minor) ? undefined : 'danger'}
              />
              <Line
                name="De recuperat"
                amount={formatMinor(totals.claims.minor, totals.claims.currency)}
              />
              <Line name="Sold" amount={formatMinor(totals.net.minor, totals.net.currency)} total />
            </dl>
          ) : null}
          <section
            className="acc-movements"
            aria-labelledby="acc-owed-heading"
            aria-busy={position.loading}
          >
            <h2 id="acc-owed-heading">De plătit</h2>
            {individual ? (
              <p className="acc-hint">
                Impozitul pe venit și contribuțiile datorate de titular ca persoană fizică rezultă
                din declarația unică și nu sunt cuprinse aici.
              </p>
            ) : company && can('tax.pay.propose') ? (
              <p className="acc-hint">
                Plata se face din aplicația băncii. După importul extrasului, se înregistrează din{' '}
                <SectionLink section="bank">Conturi și mișcări</SectionLink>.
              </p>
            ) : null}
            {owed.length ? (
              <OwedTable items={owed} date={date} authority={authority} />
            ) : (
              <p className="acc-empty">
                Nicio obligație de plată înregistrată la {formatDate(date)}.
              </p>
            )}
          </section>
          {claims.length ? (
            <section
              className="acc-movements"
              aria-labelledby="acc-claims-heading"
              aria-busy={position.loading}
            >
              <h2 id="acc-claims-heading">De recuperat</h2>
              <ClaimsTable items={claims} authority={authority} />
              {company && claims.some((item) => item.type === 'overpaid') ? (
                <p className="acc-hint">{overpaidHint}</p>
              ) : null}
              {company
                ? authorities.flatMap((id) => {
                    const own = items.filter((item) => item.authorityId === id);
                    // The payments into the single account, and each tax paid in excess, apart.
                    return [...new Set(own.flatMap((item) => item.distributes ?? []))]
                      .toSorted((a, b) => Number(b === 'single') - Number(a === 'single'))
                      .map((of) => (
                        <Distribution
                          key={`${id}:${of}`}
                          authorityId={id}
                          authority={authority(id)}
                          excess={of === 'single' ? null : of}
                          items={own}
                          shownOn={date}
                        />
                      ));
                  })
                : null}
            </section>
          ) : null}
        </>
      )}
      <StatementSection />
    </div>
  );
}

const Opening = ({ item }: { item: TaxItem }) =>
  item.opening === 'unitemized' ? (
    <Chip tone="warning">Sold preluat, nedefalcat</Chip>
  ) : item.opening === 'itemized' ? (
    <Chip>Preluat la deschidere</Chip>
  ) : null;

type Named = { authority: (id: string) => string | null };

function OwedTable({ items, date, authority }: { items: TaxItem[]; date: string } & Named) {
  return (
    <div className="acc-ledger-frame">
      <table className="acc-ledger-table" aria-labelledby="acc-owed-heading">
        <thead>
          <tr>
            <th scope="col">Obligație</th>
            <th scope="col">Cont</th>
            <th scope="col">Perioadă</th>
            <th scope="col">Scadență</th>
            <th scope="col">Se plătește în</th>
            <th scope="col" className="acc-numeric">
              Sold
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.openItem} data-obligation={item.type}>
              <td data-label="Obligație">
                <div className="acc-tax-name">
                  <span>{obligationName(item)}</span>
                  {authority(item.authorityId) ? (
                    <span className="acc-treasury-meta">{authority(item.authorityId)}</span>
                  ) : null}
                  <Opening item={item} />
                </div>
              </td>
              <td data-label="Cont">{item.account}</td>
              <td data-label="Perioadă">{item.period ? formatPeriod(item.period) : null}</td>
              <td data-label="Scadență">
                {item.due === null ? (
                  'Nu reiese din registre'
                ) : (
                  <div className="acc-tax-name">
                    <span className="acc-nowrap">{formatDate(item.due)}</span>
                    {isOverdue(item, date) ? <Chip tone="danger">Restantă</Chip> : null}
                  </div>
                )}
              </td>
              <td data-label="Se plătește în">
                {item.singleAccount ? 'Contul unic' : 'Cont distinct'}
              </td>
              <td data-label="Sold" className="acc-numeric">
                <span>
                  {formatMoney(item.balance)}
                  {item.balanceCurrency ? (
                    <span className="acc-effect-currency">
                      {formatMoney(item.balanceCurrency, 'EUR')}
                    </span>
                  ) : null}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ClaimsTable({ items, authority }: { items: TaxItem[] } & Named) {
  return (
    <div className="acc-ledger-frame">
      <table className="acc-ledger-table" aria-labelledby="acc-claims-heading">
        <thead>
          <tr>
            <th scope="col">Creanță</th>
            <th scope="col">Cont</th>
            <th scope="col">Perioadă</th>
            <th scope="col" className="acc-numeric">
              Sold
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.openItem} data-claim={item.type}>
              <td data-label="Creanță">
                <div className="acc-tax-name">
                  <span>{obligationName(item)}</span>
                  {authority(item.authorityId) ? (
                    <span className="acc-treasury-meta">{authority(item.authorityId)}</span>
                  ) : null}
                  <Opening item={item} />
                </div>
              </td>
              <td data-label="Cont">{item.account}</td>
              <td data-label="Perioadă">{item.period ? formatPeriod(item.period) : null}</td>
              <td data-label="Sold" className="acc-numeric">
                {formatMoney(item.balance)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The payments to an authority not yet distributed, or what was paid in excess into one tax's own
 * account, which settles that tax alone (`excess`): the proposal that waits for a person, or the
 * form that prepares one. The one place it is started.
 */
function Distribution({
  authorityId,
  authority,
  excess,
  items,
  shownOn,
}: {
  authorityId: string;
  /** Its name, when there are several. */
  authority: string | null;
  excess: string | null;
  items: TaxItem[];
  shownOn: string;
}) {
  const { can } = useWorkspace();
  const mayPropose = can('tax.distribute.propose') && can('proposals.preview');
  const proposals = useAccountingData<ProposalRead[]>(
    'proposals.list',
    { subject: distributionSubject(authorityId), withInput: true, limit: 200 },
    can('proposals.list'),
    true,
  );
  const [open, setOpen] = useState(false);
  const area = useFormFocus(open);
  const heading = useRef<HTMLHeadingElement>(null);
  const made = useRef(false);
  // The proposal just prepared takes the form's place: the focus goes to its heading.
  useEffect(() => {
    if (!made.current || proposals.loading) return;
    made.current = false;
    heading.current?.focus();
  }, [proposals.loading]);
  const waiting = (proposals.data ?? []).filter(
    (proposal) => isOpen(proposal) && distributedExcess(proposal.subject) === excess,
  );
  // What the single account's payments settle depends on the day chosen in the form.
  const settles = !excess || settledFrom(items, excess).length > 0;
  const offered = mayPropose && !!proposals.data && !waiting.length;
  if (!proposals.error && !waiting.length && !offered) return null;
  const title = [
    excess
      ? obligationName({ type: 'excess', category: null, distributes: excess })
      : 'Distribuirea plăților',
    authority,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section ref={area} aria-label={title} aria-busy={proposals.loading}>
      <h3 ref={heading} tabIndex={-1} className="acc-opened-heading">
        {title}
      </h3>
      {proposals.error ? (
        <p role="alert" className="acc-error">
          {proposals.error}
        </p>
      ) : null}
      {waiting.map((proposal) => (
        <ProposalCard
          key={`${proposal.id}:${proposal.version}:${proposal.effectHash}`}
          proposal={proposal}
          available={!proposals.loading && !proposals.error}
          titled={false}
        />
      ))}
      {!offered ? null : !settles ? (
        <p className="acc-hint">
          Suma stinge numai obligații de același fel, iar la {formatDate(shownOn)} nu este
          înregistrată niciuna. Compensarea cu alte obligații sau restituirea se face prin decizia
          ANAF (art. 167 și 168 din Codul de procedură fiscală).
        </p>
      ) : open ? (
        <DistributionForm
          authorityId={authorityId}
          excess={excess}
          title={title}
          shownOn={shownOn}
          proposals={proposals.data ?? []}
          onCancel={() => setOpen(false)}
          onPrepared={() => {
            made.current = true;
            heading.current?.focus();
            setOpen(false);
          }}
        />
      ) : (
        <Button data-opener isDisabled={proposals.loading} onPress={() => setOpen(true)}>
          {excess ? 'Stinge obligații' : 'Distribuie plățile'}
        </Button>
      )}
    </section>
  );
}

const bases = [
  { id: 'order', label: 'Ordinea legală' },
  { id: 'statement', label: 'Fișa pe plătitor' },
] as const;

function DistributionForm({
  authorityId,
  excess,
  title,
  shownOn,
  proposals,
  onCancel,
  onPrepared,
}: {
  authorityId: string;
  excess: string | null;
  title: string;
  shownOn: string;
  proposals: readonly ProposalRead[];
  onCancel: () => void;
  onPrepared: () => void;
}) {
  const document = useEvidenceChoice();
  const { busy, refusals, clear, changed, prepare } = usePreparation('tax.distribute');
  const [date, setDate] = useState<string | null>(shownOn);
  const [basis, setBasis] = useState<string>('order');
  const [amounts, setAmounts] = useState<Typed>({});
  const [unstated, setUnstated] = useState(false);
  const fields = useFieldProblems<'evidenceId'>();
  const byStatement = basis === 'statement';
  // What is owed on the day of the distribution, whatever day the screen shows.
  const position = useAccountingData<TaxPosition>(
    'taxaccount.position',
    { authorityId, date },
    byStatement && !!date,
  );
  const settleable = settledFrom(position.data?.items ?? [], null).filter(
    (item) => item.due === null || !date || item.due <= date,
  );
  const submit = async () => {
    clear();
    const settled = typedAmounts(settleable, amounts);
    const complete = fields.check({
      evidenceId: byStatement && !document.chosen && 'Alegeți fișa pe plătitor.',
    });
    setUnstated(byStatement && !settled.length);
    if (!complete || !date || (byStatement && !settled.length)) return;
    const prepared = await prepare(document, (evidenceId) => ({
      authorityId,
      date,
      round: distributionRound(proposals, authorityId, date, excess),
      ...(excess ? { excessOf: excess } : {}),
      ...(byStatement ? { statement: { evidenceId, settled } } : {}),
    }));
    if (prepared) onPrepared();
  };
  const resend = useCurrent(() => {
    if (busy) return;
    keepFocus(fields.form.current);
    void submit();
  });
  return (
    <>
      <form
        ref={fields.form}
        tabIndex={-1}
        className="acc-activity-form"
        aria-label={title}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="acc-activity-fields">
          <DateField
            label="Data distribuirii"
            value={date}
            onChange={(day) => {
              setDate(day);
              clear();
            }}
            isRequired
          />
          {excess ? null : (
            <Select
              label="Baza distribuirii"
              options={bases}
              value={basis}
              onChange={(id) => {
                if (id) setBasis(id);
                setUnstated(false);
                clear();
              }}
            />
          )}
          {byStatement ? (
            <EvidenceField
              choice={document}
              label="Document"
              placeholder="Fișa pe plătitor"
              problem={fields.of('evidenceId')}
              onChange={() => {
                fields.changed('evidenceId');
                changed('statement.evidenceId');
              }}
            />
          ) : null}
        </div>
        {byStatement && position.error ? (
          <p role="alert" className="acc-error">
            {position.error}
          </p>
        ) : byStatement && !position.loading && !settleable.length ? (
          <p className="acc-hint">
            Nicio obligație care se plătește în contul unic nu este scadentă la această dată.
          </p>
        ) : null}
        {byStatement && settleable.length ? (
          <TaxAmounts
            legend="Sume stinse"
            hint="Numai sumele care nu figurează încă în registre ca stinse; restul rămâne nedistribuit."
            items={settleable}
            amounts={amounts}
            onChange={(openItem) => (amount) => {
              setAmounts((current) => ({ ...current, [openItem]: amount }));
              setUnstated(false);
              clear();
            }}
          />
        ) : null}
        {unstated ? (
          <p role="alert" className="acc-error">
            Completați cel puțin o sumă stinsă.
          </p>
        ) : null}
        <div className="acc-form-actions">
          <Button
            type="submit"
            variant="primary"
            isDisabled={busy || (byStatement && (position.loading || !settleable.length))}
          >
            Pregătește distribuirea
          </Button>
          <Button variant="quiet" onPress={onCancel}>
            Renunță
          </Button>
        </div>
      </form>
      <StateRefusals refusals={refusals} onAnswered={resend} />
    </>
  );
}

type StatementDocument = {
  id: string;
  number: string | null;
  date: string;
  /** The document that corrects it, which is the one compared. */
  supersededBy: string | null;
};

/** ANAF's statement of the account against the books on its day; nothing without a statement. */
function StatementSection() {
  const { can } = useWorkspace();
  const readable = can('taxaccount.reconcile') && can('documents.list');
  const documents = useAccountingData<List<StatementDocument>>(
    'documents.list',
    { kinds: ['tax.statement'] },
    readable,
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const statements = (documents.data?.items ?? []).filter((item) => !item.supersededBy);
  const documentId = statements.some(({ id }) => id === chosen) ? chosen : null;
  const comparison = useAccountingData<StatementComparison>(
    'taxaccount.reconcile',
    documentId ? { documentId } : {},
    readable && statements.length > 0,
  );
  if (documents.error)
    return (
      <p role="alert" className="acc-error">
        {documents.error}
      </p>
    );
  if (!statements.length) return null;
  const read = comparison.data;
  // A difference under a leu matches, and is explained all the same.
  const explained = (read?.items ?? []).filter((row) => row.explanations.length);
  const equal = (read?.items.length ?? 0) - explained.length;
  return (
    <section
      className="acc-movements"
      aria-labelledby="acc-statement-heading"
      aria-busy={comparison.loading}
    >
      <h2 id="acc-statement-heading">
        Fișa pe plătitor{read ? ` la ${formatDate(read.asOf)}` : ''}
      </h2>
      {statements.length > 1 ? (
        <div className="acc-filters">
          <Select
            label="Fișa"
            options={statements
              .toSorted((a, b) => b.date.localeCompare(a.date))
              .map(({ id, date, number }) => ({
                id,
                label: [formatDate(date), number].filter(Boolean).join(' · '),
              }))}
            value={documentId ?? read?.documentId ?? null}
            onChange={setChosen}
          />
        </div>
      ) : null}
      {comparison.error ? (
        <p role="alert" className="acc-error">
          {comparison.error}
        </p>
      ) : null}
      {!read ? (
        comparison.error ? null : (
          <p className="acc-hint" aria-busy="true">
            Se compară cu registrele…
          </p>
        )
      ) : (
        <>
          {explained.length ? <Differences rows={explained} /> : null}
          {!explained.length ? (
            <p>Registrele concordă cu fișa.</p>
          ) : equal ? (
            <p className="acc-hint">
              {equal === 1
                ? 'Încă o poziție concordă.'
                : `Alte ${equal}${equal >= 20 ? ' de' : ''} poziții concordă.`}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

const Differences = ({ rows }: { rows: StatementRow[] }) => (
  <div className="acc-ledger-frame">
    <table className="acc-ledger-table" aria-labelledby="acc-statement-heading">
      <thead>
        <tr>
          <th scope="col">Obligație</th>
          <th scope="col">Perioadă</th>
          <th scope="col" className="acc-numeric">
            Conform fișei
          </th>
          <th scope="col" className="acc-numeric">
            Conform registrelor
          </th>
          <th scope="col" className="acc-numeric">
            Diferență
          </th>
        </tr>
      </thead>
      {rows.map((row, index) => (
        <tbody key={index} className="acc-tax-difference">
          <tr>
            <td data-label="Obligație">
              {row.label}
              {row.kind === 'accessory' ? ' (accesorii)' : ''}
            </td>
            <td data-label="Perioadă">{row.period ? formatPeriod(row.period) : null}</td>
            <td data-label="Conform fișei" className="acc-numeric">
              {formatMoney(row.statement)}
            </td>
            <td data-label="Conform registrelor" className="acc-numeric">
              {formatMoney(row.books)}
            </td>
            <td data-label="Diferență" className="acc-numeric">
              {formatMoney(row.difference)}
            </td>
          </tr>
          <tr className="acc-ledger-detail">
            <td colSpan={5}>
              {row.explanations.map(({ code, message }) => (
                <FindingText key={code} message={message} />
              ))}
            </td>
          </tr>
        </tbody>
      ))}
    </table>
  </div>
);
