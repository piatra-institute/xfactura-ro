'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { isValidCnp } from 'xfactura-core/ro/identifiers';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { FindingText } from './finding-text';
import { formatInterval, formatMoney } from './format';
import {
  asksProgramme,
  careOf,
  draftKeys,
  emptyBenefit,
  emptyCertificate,
  emptyEntry,
  isAccident,
  isInfectious,
  medicalOf,
  withHeldCnps,
  type Absence,
  type Benefit,
  type BenefitDraft,
  type CertificateDraft,
  type EntryDraft,
  type ItemDraft,
  type RunIssue,
  type YesNo,
} from './payroll-model';
import { failure } from './register-common';
import { Amount, Choice, Day } from './payroll-fields';
import { Button, IconButton, icons, NumberField, TextField } from './ui';
import { useWorkspace } from './workspace';

const yesNo = [
  { id: 'yes', label: 'Da' },
  { id: 'no', label: 'Nu' },
];
const itemKinds = [
  { id: 'salary', label: 'Salariu de bază' },
  { id: 'bonus', label: 'Primă sau spor' },
  { id: 'leave', label: 'Indemnizație de concediu de odihnă' },
  { id: 'meal_vouchers', label: 'Tichete de masă' },
  { id: 'holiday_vouchers', label: 'Vouchere de vacanță' },
];
/** `d112PrescriptionPlaces`, as D112's Nomenclator 8 names them. */
const places = [
  { id: 'family_doctor', label: 'Medicul de familie' },
  { id: 'hospital', label: 'Spitalul' },
  { id: 'ambulatory', label: 'Ambulatoriul de specialitate' },
  { id: 'cas', label: 'Casa de asigurări de sănătate' },
];
const occasions = [
  { id: 'religious_holiday', label: 'Paște, Crăciun sau altă sărbătoare religioasă' },
  { id: 'march_8', label: '8 martie' },
  { id: 'june_1', label: '1 iunie' },
  { id: 'other', label: 'Altă ocazie' },
];
const recipients = [
  { id: 'employee', label: 'Salariatul' },
  { id: 'child', label: 'Un copil minor' },
];
const percents = [
  { id: '55', label: '55%' },
  { id: '65', label: '65%' },
  { id: '75', label: '75%' },
];

function YesNoField({
  label,
  value,
  onChange,
  description,
}: {
  label: string;
  value: YesNo;
  onChange: (value: YesNo) => void;
  description?: string;
}) {
  return (
    <Choice
      label={label}
      options={yesNo}
      value={value}
      onChange={(chosen) => onChange(chosen as YesNo)}
      description={description}
      isRequired
    />
  );
}
/** A text of the certificate that the engine needs in a given form. */
const matching = (pattern: RegExp, problem: string) => (value: string) =>
  pattern.test(value.trim()) ? null : problem;

/**
 * What differs in a contract's month from its terms: the days, the amounts, and what the answers
 * about absences and benefits need beside them. An answer changed while the form is open changes
 * only its own part. What is typed is kept by the screen until the month is computed; the CNP a
 * certificate names is never shown again.
 */
export function EntryForm({
  title,
  draft,
  absences,
  benefits,
  issues,
  onTyped,
  onKeep,
  onCancel,
}: {
  title: string;
  /** What it starts from: as typed before, or as an earlier computation was made. */
  draft: EntryDraft | undefined;
  /** The medical absences and the benefits entered on this contract. */
  absences: readonly Absence[];
  benefits: readonly Benefit[];
  /** What the engine said of this contract in the computation in force. */
  issues: readonly RunIssue[];
  /** Each change, before it is kept. */
  onTyped: (draft: EntryDraft) => void;
  onKeep: (draft: EntryDraft) => void;
  onCancel: () => void;
}) {
  const { refresh } = useWorkspace();
  const medical = medicalOf(absences).filter(({ code }) => code);
  const medicalKeys = draftKeys(medical);
  const benefitKeys = draftKeys(benefits);
  const [start] = useState(draft ?? emptyEntry);
  const [given, setGiven] = useState<EntryDraft>(() => ({
    ...start,
    // A CNP typed before is held, never shown again: the field starts empty.
    certificates: Object.fromEntries(
      Object.entries(start.certificates).map(([key, certificate]) => [
        key,
        { ...certificate, careCnp: '' },
      ]),
    ),
  }));
  const [untouched] = useState(given);
  const typed = useRef(onTyped);
  useEffect(() => {
    typed.current = onTyped;
  });
  useEffect(() => {
    if (given !== untouched) typed.current(withHeldCnps(given, start));
  }, [given, start]);
  const decision = useEvidenceChoice(start.decisionEvidenceId);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const next = useRef(1 + Math.max(0, ...given.items.map(({ key }) => Number(key))));
  const set = (change: Partial<EntryDraft>) => setGiven((kept) => ({ ...kept, ...change }));
  const setItem = (key: string, change: Partial<ItemDraft>) =>
    setGiven((kept) => ({
      ...kept,
      items: kept.items.map((item) => (item.key === key ? { ...item, ...change } : item)),
    }));
  const said = (...codes: string[]) => issues.some(({ code }) => codes.includes(code));
  const certificates = medicalKeys.map((key) => given.certificates[key] ?? emptyCertificate);
  // What the law leaves open is asked only where the engine asked it, or where it was answered.
  const asksUnder26 = said('YOUNG_TO_DECIDE') || given.under26 !== null;
  const asksRelief = said('RELIEF_UNSETTLED', 'RELIEF_DECIDED') || given.relief !== null;
  const asksPercent =
    said('SICK_TIER', 'SICK_RECALCULATION', 'SICK_DECIDED') ||
    certificates.some(({ percent }) => percent !== null);
  const asksLostDay =
    said('SICK_LOST_DAY', 'SICK_DECIDED') || certificates.some(({ lostDay }) => lostDay !== null);
  const asksProlonged =
    said('SICK_PROLONGED', 'SICK_RECALCULATION') ||
    certificates.some(({ prolongedTo }) => prolongedTo !== null);
  const decided =
    given.relief !== null || certificates.some(({ percent, lostDay }) => percent || lostDay);
  const submit = async () => {
    if (decided && !decision.chosen) {
      setProblem('Alegeți documentul deciziei.');
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      const sent = !!decision.file;
      const evidenceId = decided ? await decision.resolve() : null;
      if (sent) refresh();
      // Only what still stands in the answers: a certificate or a benefit taken out of them goes.
      onKeep(
        withHeldCnps(
          {
            ...given,
            decisionEvidenceId: evidenceId,
            certificates: Object.fromEntries(
              medicalKeys.map((key, index) => [key, certificates[index]!]),
            ),
            benefits: Object.fromEntries(
              benefitKeys.map((key) => [key, given.benefits[key] ?? emptyBenefit]),
            ),
          },
          start,
        ),
      );
    } catch (reason) {
      setProblem(failure(reason, 'Documentul nu a putut fi păstrat.'));
      setBusy(false);
    }
  };
  return (
    <form
      className="acc-activity-form"
      aria-label={title}
      autoComplete="off"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h4>{title}</h4>
      {issues.length ? (
        <div className="acc-filing-note">
          {issues.map(({ message }) => (
            <FindingText key={message} message={message} blocks />
          ))}
        </div>
      ) : null}
      <div className="acc-activity-fields">
        <NumberField
          label="Zile active (opțional)"
          value={given.activeDays}
          onChange={(activeDays) => set({ activeDays })}
          minValue={0}
          maxValue={23}
          description="Numai pentru o lună incompletă: zilele lucrate și cele de concediu de odihnă."
        />
        <NumberField
          label="Din care zile de concediu de odihnă (opțional)"
          value={given.leaveDays}
          onChange={(leaveDays) => set({ leaveDays })}
          minValue={1}
          maxValue={23}
        />
        {asksUnder26 ? (
          <YesNoField
            label="Se acordă deducerea suplimentară pentru tineri"
            value={given.under26}
            onChange={(under26) => set({ under26 })}
          />
        ) : null}
        {asksRelief ? (
          <Amount
            label="Suma netaxabilă din salariul minim (opțional)"
            value={given.relief}
            onChange={(relief) => set({ relief })}
          />
        ) : null}
      </div>
      <fieldset className="acc-payroll-part">
        <legend>Sumele lunii</legend>
        <p className="acc-hint">
          Completați-le numai dacă diferă de salariul din contract. Ele îl înlocuiesc, deci treceți
          și salariul de bază cuvenit.
        </p>
        {given.items.map((item, index) => (
          <div
            key={item.key}
            role="group"
            aria-label={`Suma ${index + 1}`}
            className="acc-activity-member"
          >
            <div className="acc-activity-fields">
              <Choice
                label="Felul sumei"
                options={itemKinds}
                value={item.kind}
                onChange={(kind) =>
                  setItem(item.key, {
                    kind,
                    label: itemKinds.find(({ id }) => id === kind)?.label ?? '',
                  })
                }
                isRequired
              />
              <Amount
                label="Suma brută"
                value={item.amount}
                onChange={(amount) => setItem(item.key, { amount })}
                isRequired
              />
              <TextField
                label="Explicație"
                value={item.label}
                onChange={(label) => setItem(item.key, { label })}
                maxLength={120}
                className="acc-activity-wide"
                validate={matching(/\S/, 'Completați explicația.')}
              />
            </div>
            <IconButton
              label={`Elimină suma ${index + 1}`}
              icon={icons.close}
              size="small"
              onPress={() => set({ items: given.items.filter(({ key }) => key !== item.key) })}
            />
          </div>
        ))}
        <Button
          size="small"
          isDisabled={given.items.length >= 50}
          onPress={() =>
            set({
              items: [
                ...given.items,
                { key: String(next.current++), kind: null, amount: null, label: '' },
              ],
            })
          }
        >
          {icons.plus}
          Adaugă o sumă
        </Button>
      </fieldset>
      {medical.map((absence, index) => {
        const key = medicalKeys[index]!;
        return (
          <CertificatePart
            key={key}
            absence={absence}
            draft={certificates[index]!}
            held={!!start.certificates[key]?.careCnp}
            onChange={(change) =>
              setGiven((kept) => ({
                ...kept,
                certificates: {
                  ...kept.certificates,
                  [key]: { ...(kept.certificates[key] ?? emptyCertificate), ...change },
                },
              }))
            }
            asks={{ percent: asksPercent, lostDay: asksLostDay, prolonged: asksProlonged }}
          />
        );
      })}
      {medical.length ? (
        <fieldset className="acc-payroll-part">
          <legend>Baza de calcul a indemnizației</legend>
          <p className="acc-hint">
            Completați-o din adeverința de stagiu numai dacă ultimele 6 luni nu au state de plată
            înregistrate aici.
          </p>
          <div className="acc-activity-fields">
            <Amount
              label="Venituri asigurate (opțional)"
              value={given.baseIncome}
              onChange={(baseIncome) => set({ baseIncome })}
              isRequired={given.baseDays !== null}
            />
            <NumberField
              label="Zile de stagiu (opțional)"
              value={given.baseDays}
              onChange={(baseDays) => set({ baseDays })}
              minValue={1}
              maxValue={140}
              isRequired={given.baseIncome !== null}
            />
          </div>
        </fieldset>
      ) : null}
      {benefits.map((benefit, index) => {
        const key = benefitKeys[index]!;
        return (
          <BenefitPart
            key={key}
            benefit={benefit}
            draft={given.benefits[key] ?? emptyBenefit}
            onChange={(change) =>
              setGiven((kept) => ({
                ...kept,
                benefits: {
                  ...kept.benefits,
                  [key]: { ...(kept.benefits[key] ?? emptyBenefit), ...change },
                },
              }))
            }
          />
        );
      })}
      {asksRelief || asksPercent || asksLostDay ? (
        <div className="acc-activity-fields">
          <EvidenceField choice={decision} label="Documentul deciziei" />
        </div>
      ) : null}
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      <div className="acc-form-actions">
        <Button type="submit" variant="primary" isDisabled={busy}>
          Păstrează pentru calcul
        </Button>
        <Button variant="quiet" onPress={onCancel}>
          Renunță
        </Button>
      </div>
    </form>
  );
}

function Part({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="acc-payroll-part">
      <legend>{legend}</legend>
      <div className="acc-activity-fields">{children}</div>
    </fieldset>
  );
}

function CertificatePart({
  absence,
  draft,
  held,
  onChange,
  asks,
}: {
  absence: Absence;
  draft: CertificateDraft;
  /** Whether the CNP the certificate names was already typed. */
  held: boolean;
  onChange: (change: Partial<CertificateDraft>) => void;
  asks: { percent: boolean; lostDay: boolean; prolonged: boolean };
}) {
  const { code } = absence;
  const care = careOf(code);
  const continues = !!draft.continuesSeries.trim() || !!draft.continuesNumber.trim();
  return (
    <Part legend={`Certificat medical, cod ${code} · ${formatInterval(absence.from, absence.to)}`}>
      <TextField
        label="Seria"
        value={draft.series}
        onChange={(series) => onChange({ series })}
        maxLength={10}
        validate={matching(/\S/, 'Completați seria.')}
      />
      <TextField
        label="Numărul"
        value={draft.number}
        onChange={(number) => onChange({ number })}
        maxLength={20}
        validate={matching(/\S/, 'Completați numărul.')}
      />
      <Day
        label="Data acordării"
        value={draft.issued}
        onChange={(issued) => onChange({ issued })}
        isRequired
      />
      <Choice
        label="Cine l-a eliberat"
        options={places}
        value={draft.place}
        onChange={(place) => onChange({ place })}
        isRequired
      />
      <TextField
        label="Codul de diagnostic"
        value={draft.diagnosis}
        onChange={(diagnosis) => onChange({ diagnosis })}
        maxLength={3}
        validate={matching(/^[0-9A-Za-z]{1,3}$/, 'Codul are cel mult 3 litere sau cifre.')}
      />
      <YesNoField
        label="Internare în spital"
        value={draft.hospitalized}
        onChange={(hospitalized) => onChange({ hospitalized })}
      />
      {asksProgramme(code) ? (
        <YesNoField
          label="Mențiunea „PNS” la observații"
          value={draft.nationalProgramme}
          onChange={(nationalProgramme) => onChange({ nationalProgramme })}
          description="Pacient inclus într-un program național de sănătate."
        />
      ) : null}
      {isAccident(code) ? (
        <YesNoField
          label="Confirmat de casa teritorială de pensii"
          value={draft.accidentConfirmed}
          onChange={(accidentConfirmed) => onChange({ accidentConfirmed })}
        />
      ) : null}
      {code === '02' || code === '03' ? (
        <YesNoField
          label="Arsuri grave"
          value={draft.severeBurns}
          onChange={(severeBurns) => onChange({ severeBurns })}
        />
      ) : null}
      {care ? (
        <TextField
          label={`CNP-ul ${care}`}
          value={draft.careCnp}
          onChange={(careCnp) => onChange({ careCnp })}
          inputMode="numeric"
          autoComplete="off"
          maxLength={13}
          description={
            held
              ? 'CNP-ul a fost introdus. Completați câmpul numai pentru a-l schimba.'
              : 'Se păstrează criptat și nu mai este afișat.'
          }
          validate={(value) =>
            isValidCnp(value) || (held && !value)
              ? null
              : 'CNP-ul nu este corect. Verificați cele 13 cifre.'
          }
        />
      ) : null}
      {code === '06' ? (
        <TextField
          label="Codul urgenței medico-chirurgicale"
          value={draft.urgencyCode}
          onChange={(urgencyCode) => onChange({ urgencyCode })}
          inputMode="numeric"
          maxLength={3}
          validate={matching(/^\d{1,3}$/, 'Codul are cel mult 3 cifre.')}
        />
      ) : null}
      {isInfectious(code) ? (
        <TextField
          label="Codul bolii infectocontagioase"
          value={draft.infectiousCode}
          onChange={(infectiousCode) => onChange({ infectiousCode })}
          inputMode="numeric"
          maxLength={2}
          validate={matching(/^\d{1,2}$/, 'Codul are cel mult 2 cifre.')}
        />
      ) : null}
      <TextField
        label="Seria certificatului pe care îl continuă (opțional)"
        value={draft.continuesSeries}
        onChange={(continuesSeries) => onChange({ continuesSeries })}
        maxLength={10}
        validate={(value) => (continues && !value.trim() ? 'Completați seria.' : null)}
      />
      <TextField
        label="Numărul certificatului pe care îl continuă (opțional)"
        value={draft.continuesNumber}
        onChange={(continuesNumber) => onChange({ continuesNumber })}
        maxLength={20}
        validate={(value) => (continues && !value.trim() ? 'Completați numărul.' : null)}
      />
      {asks.prolonged ? (
        <Day
          label="Ultima zi a continuării (opțional)"
          value={draft.prolongedTo}
          onChange={(prolongedTo) => onChange({ prolongedTo })}
        />
      ) : null}
      {asks.percent ? (
        <Choice
          label="Procentul stabilit prin decizie (opțional)"
          options={[{ id: 'none', label: 'Fără decizie' }, ...percents]}
          value={draft.percent ?? 'none'}
          onChange={(percent) => onChange({ percent: percent === 'none' ? null : percent })}
        />
      ) : null}
      {asks.lostDay ? (
        <Choice
          label="Pierde prima zi lucrătoare, prin decizie (opțional)"
          options={[{ id: 'none', label: 'Fără decizie' }, ...yesNo]}
          value={draft.lostDay ?? 'none'}
          onChange={(lostDay) =>
            onChange({ lostDay: lostDay === 'none' ? null : (lostDay as YesNo) })
          }
        />
      ) : null}
    </Part>
  );
}

function BenefitPart({
  benefit,
  draft,
  onChange,
}: {
  benefit: Benefit;
  draft: BenefitDraft;
  onChange: (change: Partial<BenefitDraft>) => void;
}) {
  return (
    <Part legend={`${benefit.description} · ${formatMoney(benefit.value)}`}>
      {benefit.kind === 'car' ? (
        <>
          <Choice
            label="Valoarea din document este"
            options={[
              { id: 'inputValue', label: 'Valoarea de intrare a autoturismului' },
              { id: 'rent', label: 'Chiria lunii' },
            ]}
            value={draft.valued}
            onChange={(valued) => onChange({ valued: valued as BenefitDraft['valued'] })}
            isRequired
          />
          <YesNoField
            label="Vehicul de cel mult 3.500 kg și 9 locuri"
            value={draft.passenger}
            onChange={(passenger) => onChange({ passenger })}
          />
          <YesNoField
            label="Folosit exclusiv în scopul activității"
            value={draft.exclusiveBusiness}
            onChange={(exclusiveBusiness) => onChange({ exclusiveBusiness })}
            description={
              draft.passenger === 'yes'
                ? 'Codul fiscal, art. 25 alin. (3) lit. l). Dacă răspundeți „Da”, folosirea în interes personal este avantaj impozabil; dacă răspundeți „Nu”, nu este (art. 76 alin. (4)).'
                : 'Codul fiscal, art. 25 alin. (3) lit. l).'
            }
          />
          <YesNoField
            label="Folosit și în interes de serviciu în această lună"
            value={draft.mixed}
            onChange={(mixed) => onChange({ mixed })}
          />
          {draft.mixed === 'yes' ? (
            <>
              <NumberField
                label="Kilometri în interes personal"
                value={draft.kmPersonal}
                onChange={(kmPersonal) => onChange({ kmPersonal })}
                minValue={0}
                maxValue={100_000}
                isRequired
              />
              <NumberField
                label="Total kilometri în lună"
                value={draft.kmTotal}
                onChange={(kmTotal) => onChange({ kmTotal })}
                minValue={1}
                maxValue={100_000}
                isRequired
              />
            </>
          ) : null}
        </>
      ) : null}
      {benefit.kind === 'housing' ? (
        <YesNoField
          label="Salariatul a declarat că îndeplinește condițiile"
          value={draft.conditions}
          onChange={(conditions) => onChange({ conditions })}
          description="Codul fiscal, art. 76 alin. (4^1) lit. c)."
        />
      ) : null}
      {benefit.kind === 'gift' ? (
        <>
          <Choice
            label="Ocazia"
            options={occasions}
            value={draft.occasion}
            onChange={(occasion) => onChange({ occasion })}
            isRequired
            className="acc-activity-wide"
          />
          <Choice
            label="Cine a primit cadoul"
            options={recipients}
            value={draft.recipient}
            onChange={(recipient) => onChange({ recipient })}
            isRequired
            description="Cadourile pentru mai multe persoane se trec separat, în răspunsul despre avantajele în natură."
          />
        </>
      ) : null}
      {benefit.kind === 'insurance' ? (
        <YesNoField
          label="Asigurare voluntară de sănătate sau abonament medical"
          value={draft.health}
          onChange={(health) => onChange({ health })}
        />
      ) : null}
      {benefit.kind === 'other' ? (
        <TextField
          label="Cum a fost stabilită valoarea"
          value={draft.basis}
          onChange={(basis) => onChange({ basis })}
          maxLength={300}
          validate={matching(/\S/, 'Completați cum a fost stabilită valoarea.')}
          className="acc-activity-wide"
        />
      ) : null}
    </Part>
  );
}
