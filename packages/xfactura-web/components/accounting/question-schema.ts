import { questionKind } from 'xfactura-core/questions/kinds';
import { d300BalanceNames } from 'xfactura-core/ro/declarations/d300';

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  items?: Schema;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
};
export type AnswerField = {
  name: string;
  label: string;
  required: boolean;
  type:
    | 'text'
    | 'money'
    | 'date'
    | 'month'
    | 'integer'
    | 'boolean'
    | 'select'
    | 'evidence'
    | 'evidenceIds'
    | 'fact'
    | 'item'
    | 'person'
    | 'employee'
    | 'rows';
  options?: { value: string; label: string }[];
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  decimal: boolean;
  condition?: string;
  /** The fields of each row of a list, and how its rows are named. */
  rows?: { fields: AnswerField[] } & RowTexts;
};
type RowTexts = {
  /** One row, before its number. */
  one: string;
  add: string;
  /** What an answer without rows says. */
  none: string;
};
export type AnswerVariant = { label: string; fields: AnswerField[] };

export const questionLabels: Record<string, string> = {
  'vehicle.use': 'Folosirea vehiculului',
  'deferral.schedule': 'Perioada acoperită',
  'payroll.absences': 'Absențe',
  'payroll.benefits': 'Avantaje în natură',
  'evidence.missing': 'Document lipsă',
  choice: 'Alegere',
  'profile.fact': 'Situația companiei',
  'determination.confirm': 'Confirmarea încadrării',
  'year.figures': 'Cifre din anii anteriori',
  'micro.conditions': 'Condiții pentru microîntreprindere',
  'micro.exitDay': 'Data ieșirii din sistemul micro',
  'profit.account': 'Încadrarea contului',
  'profit.losses': 'Pierderi fiscale',
  'obligation.filed': 'Declarație depusă în afara aplicației',
  'tax.correction': 'Perioada corecției de impozit',
  'closing.lines': 'Liniile de închidere în 121',
  'vat.refund': 'Rambursare TVA',
  'vat.carried': 'Soldul de TVA preluat',
  'vat.filedCarried': 'Soldul preluat în decontul depus',
  'vat.leftOutPaid': 'Ce datorie a stins plata',
  'vat.decision': 'Decizie privind TVA',
  'supply.date': 'Data livrării sau a prestării',
  'vat.filedContent': 'Operațiune și decont depus',
  'capitalGood.use': 'Folosirea bunului de capital',
  'farmer.register': 'Registrul agricultorilor',
  'nonresident.payee': 'Plata către nerezident',
  'nonresident.certificate': 'Rezidență fiscală',
  'annual.informative': 'Date informative',
  'annual.disclosures': 'Note explicative',
  'annual.document': 'Document semnat al situațiilor financiare',
  'receivable.collectibility': 'Încasarea creanței',
  'leave.untaken': 'Concedii neefectuate',
  'provisions.review': 'Obligații pentru provizioane',
  'stock.item': 'Articolul furnizorului',
  'goods.proof': 'Dovada transportului',
  'etransport.uit': 'Cod UIT',
  'retail.goods': 'Mărfurile din raportul Z',
  'production.excess': 'Consum peste normă',
  'pit.vehicle': 'Vehiculul cheltuielii',
  'pit.payment': 'Ce s-a plătit',
  'pit.asset': 'Mijloc fix sau cheltuială',
  'pit.car': 'Cine folosește vehiculul',
  'pit.origin': 'Proveniența mijlocului fix',
  'pit.holder': 'Datele titularului',
  'pit.eurRate': 'Cursul mediu al euro',
  'pit.norm': 'Norma de venit',
  'pit.gross': 'Venitul brut al unui an',
  'pit.losses': 'Pierderi de recuperat',
  'pit.adjustments': 'Sume din afara încasărilor și plăților',
  'pit.attribution': 'Repartizarea conturilor pe activități',
  'pit.income': 'Alte venituri ale titularului',
  'pit.choices': 'Opțiunile pentru CAS și CASS',
  'pit.member': 'Situația membrului pentru CAS și CASS',
};

const fieldLabels: Record<string, string> = {
  use: 'Folosirea vehiculului',
  from: 'De la',
  until: 'Până la',
  costsUntil: 'Ziua ultimei cheltuieli întârziate',
  logEvidenceId: 'Foaie de parcurs',
  exception: 'Excepția aplicabilă',
  exceptionEvidenceId: 'Documentul excepției',
  months: 'Număr de luni',
  evidenceId: 'Document justificativ',
  evidenceIds: 'Documente justificative',
  unavailable: 'Document indisponibil',
  reason: 'Motiv',
  period: 'Perioada corectată',
  none: 'Nu corectează niciuna dintre perioade',
  unknown: 'Nu știu, întreb contabilul',
  value: 'Valoare',
  effectiveFrom: 'Data de la care se aplică',
  supersedesId: 'Faptul înlocuit',
  confirm: 'Confirmarea încadrării prezentate',
  registrationNumber: 'Număr de înregistrare',
  submittedOn: 'Data depunerii',
  date: 'Data',
  payable: 'TVA de plată (lei)',
  negative: 'Suma negativă (lei)',
  refundRequested: 'S-a cerut rambursarea',
  held: 'Operațiunea este cuprinsă în decontul depus',
  booksComplete: 'Toate operațiunile din decont sunt deja înregistrate în xFactura',
  choice: 'Alegerea persoanei',
  income: 'Natura venitului',
  beneficiary: 'Beneficiar',
  contractEvidenceId: 'Contract',
  certificateEvidenceId: 'Certificat de rezidență fiscală',
  state: 'Stat de rezidență (cod de două litere)',
  year: 'An',
  presentedOn: 'Data prezentării',
  treatyEvidenceId: 'Textul convenției',
  article: 'Articolul convenției',
  rate: 'Cotă (%)',
  share: 'Proporția cu drept de deducere (%)',
  registered: 'Înscris în registrul agricultorilor',
  itemId: 'Articol din nomenclator',
  factor: 'Unități ale articolului pe unitatea facturată',
  treatment: 'Tratamentul consumului',
  nature: 'Natura cheltuielii sau venitului',
  vehicle: 'Număr de înmatriculare',
  clause: 'Litera legii',
  status: 'Starea creanței',
  recoverable: 'Partea recuperabilă (%)',
  guaranteed: 'Garantată de altă persoană',
  affiliated: 'Client afiliat',
  note: 'Explicație',
  paid: 'Ce s-a plătit',
  lastName: 'Nume',
  firstName: 'Prenume',
  initial: 'Inițiala tatălui',
  partyId: 'Partenerul titularului',
  address: 'Domiciliul fiscal',
  phone: 'Telefon',
  email: 'E-mail',
  asset: 'Este mijloc fix',
  passengerCar: 'Este autoturism',
  user: 'Cine îl folosește',
  member: 'Numărul membrului în acordul de constituire',
  origin: 'Proveniența',
  days: 'Zile de concediu neefectuate',
  amount: 'Indemnizație (lei)',
  contributions: 'Contribuții (lei)',
  measured: 'Sumă calculată pe statele de salarii',
  uit: 'Cod UIT',
  declaredOn: 'Data declarării',
  suppliedOn: 'Data livrării sau a prestării',
  start: 'Data începerii transportului',
  required: 'Cod UIT necesar',
  unpaid: 'TVA neachitată preluată la rd. 38 (lei)',
  carried: 'Decontul depus a preluat suma',
  ofLeftOut: 'Din plată, partea care a stins suma nepreluată la rd. 38 (lei)',
  enteredOn: 'Data înscrierii organului fiscal la masa credală',
  employeeId: 'Salariat',
  description: 'Descriere',
  code: 'Codul de indemnizație',
  confirmedOn: 'Data confirmării acordului sau a omologării planului de restructurare',
};
/** A figure of a year before the books (`year.figures`), as the year's statements name it. */
const figureLabels: Record<string, string> = {
  turnover: 'Cifra de afaceri netă, cu subvențiile din 7411',
  netTurnover: 'Cifra de afaceri netă (F20 rd. 01)',
  totalRevenue: 'Venituri totale',
  vatTurnover: 'Cifra de afaceri pentru perioada de TVA',
  exemptionTurnover: 'Cifra de afaceri pentru plafonul de scutire de TVA',
  totalAssets: 'Total active',
  averageEmployees: 'Număr mediu de salariați',
  euGoodsAcquisitions: 'Achiziții de bunuri din alte state UE',
  distanceTurnover: 'Vânzări la distanță către consumatori din UE',
  intrastatArrivals: 'Introduceri de bunuri din UE',
  intrastatDispatches: 'Expedieri de bunuri în UE',
  cashVatCeilingDay: 'Ziua depășirii plafonului TVA la încasare',
};
/** A field's label where a kind of question reads it differently from the others. */
const ownLabels: Record<string, Record<string, string>> = {
  'deferral.schedule': { from: 'Prima lună' },
  'pit.vehicle': { from: 'Valabil de la' },
  'pit.asset': { until: 'Verificat până la', note: 'Ce s-a cumpărat' },
  'pit.car': { member: 'Membrul care îl folosește' },
  'provisions.review': { none: 'Nu există astfel de obligații' },
  'payroll.absences': {
    kind: 'Felul absenței',
    from: 'Prima zi',
    to: 'Ultima zi',
    days: 'Numărul de zile',
    certificateEvidenceId: 'Certificatul medical',
    suspended: 'Contractul a fost suspendat',
  },
  'payroll.benefits': {
    kind: 'Felul avantajului',
    value: 'Valoarea din document',
    evidenceId: 'Documentul valorii',
  },
  'vat.filedCarried': {
    unpaid: 'Partea preluată la rd. 38 (lei)',
    negative: 'Partea preluată la rd. 41 (lei)',
  },
};
/** The lists a person answers row by row; a list of any other kind has no form. */
const rowTexts: Record<string, Record<string, RowTexts>> = {
  'payroll.absences': {
    absences: {
      one: 'Absența',
      add: 'Adaugă o absență',
      none: 'Niciun salariat nu a absentat în această lună.',
    },
  },
  'payroll.benefits': {
    benefits: {
      one: 'Avantajul',
      add: 'Adaugă un avantaj',
      none: 'Niciun salariat nu a primit avantaje în natură în această lună.',
    },
  },
};
/** Nested values travel through the form under a name with a dot. */
const nested = 'values.';
const enumLabels: Record<string, string> = {
  business_only: 'Exclusiv pentru activitatea economică',
  mixed: 'Activitate economică și uz personal',
  over_3500kg_or_9_seats: 'Peste 3.500 kg sau mai mult de 9 scaune',
  sales_or_purchasing_agent: 'Agent de vânzări sau achiziții',
  paid_passenger_transport: 'Transport de persoane cu plată',
  paid_services: 'Servicii cu plată',
  rental_or_leasing: 'Închiriere sau leasing',
  goods_for_resale: 'Marfă pentru revânzare',
  refund: 'Solicit rambursarea',
  carry_forward: 'Reportez în perioada următoare',
  dividends: 'Dividende',
  interest: 'Dobânzi',
  royalties: 'Redevențe',
  commissions: 'Comisioane',
  services: 'Servicii',
  not_taxable: 'Venit neimpozabil în România',
  company: 'Persoană juridică',
  individual: 'Persoană fizică',
  abnormal: 'Pierdere peste limitele normal admise',
  normal: 'Consum normal',
  protocol: 'Protocol',
  advertising: 'Reclamă',
  social: 'Cheltuieli sociale',
  fine: 'Amendă datorată autorităților',
  contract_penalty: 'Penalitate contractuală',
  sponsorship: 'Sponsorizare',
  vehicle: 'Cheltuieli cu vehicule',
  deductible: 'Cheltuială deductibilă',
  nondeductible: 'Cheltuială nedeductibilă',
  dividend_ro: 'Dividende de la o persoană juridică română',
  nontaxable: 'Venit neimpozabil',
  taxable: 'Venit impozabil',
  own_contributions: 'Contribuțiile proprii ale titularului (CAS, CASS)',
  own_income_tax: 'Impozitul pe venit al titularului',
  penalty: 'Dobânzi sau penalități datorate autorităților',
  business_tax: 'Impozit sau contribuție a afacerii',
  owner: 'Titularul sau un membru al întreprinderii familiale',
  employee: 'Un salariat',
  purchased: 'Cumpărat sau realizat pentru activitate',
  personal: 'Din patrimoniul personal al titularului',
  collectible: 'Încasabilă',
  doubtful: 'Incertă',
  litigation: 'În litigiu',
  insolvency: 'Insolvență',
  bankruptcy: 'Faliment declarat',
};
/** A choice's label where a kind of question reads it differently from the others. */
const ownEnumLabels: Record<string, Record<string, string>> = {
  'payroll.absences': {
    medical: 'Concediu medical',
    unpaid: 'Concediu fără plată',
    other: 'Altă absență',
    schedule: 'Zile în afara programului de lucru (nu este absență)',
  },
  'payroll.benefits': {
    car: 'Autoturismul firmei, folosit și în scop personal',
    housing: 'Locuință',
    gift: 'Cadou',
    insurance: 'Primă de asigurare',
    other: 'Alt avantaj',
  },
};
const variantLabels: Record<string, string[]> = {
  'evidence.missing': ['Atașez documentul', 'Explic de ce lipsește'],
  'determination.confirm': ['Confirm încadrarea', 'Indic altă încadrare'],
  'etransport.uit': ['Înregistrez codul UIT', 'Explic de ce nu este necesar'],
  'tax.correction': [
    'Indic perioada corectată',
    'Explic de ce nu corectează niciuna dintre perioade',
    'Nu știu, întreb contabilul',
  ],
  'closing.lines': [
    'Indic liniile de închidere',
    'Explic de ce nicio linie nu este închidere',
    'Nu știu, întreb contabilul',
  ],
};
/** An answer that lists things, each with its document, has no form: the question's other answer
 * has one. */
const listedAnswers: Record<string, string> = { 'provisions.review': 'obligations' };
const fieldConditions: Record<string, Record<string, string>> = {
  'payroll.absences': {
    days: 'la zilele în afara programului de lucru, fără cele din concediul medical',
    code: 'la concediul medical',
    certificateEvidenceId: 'obligatoriu la concediul medical',
    suspended: 'la altă absență',
  },
  'vehicle.use': {
    logEvidenceId: 'necesară dacă vehiculul este folosit exclusiv pentru activitatea economică',
    exception: 'necesară dacă indici documentul excepției',
    exceptionEvidenceId: 'necesar dacă indici o excepție',
  },
  'pit.vehicle': {
    vehicle: 'necesar dacă cheltuiala privește un vehicul',
    note: 'necesară dacă cheltuiala nu privește un vehicul',
  },
  'pit.car': {
    member: 'necesar la o întreprindere familială, dacă îl folosește un membru',
    until: 'necesar dacă folosirea a încetat',
    costsUntil: 'necesară dacă o cheltuială a venit după încetarea folosirii',
  },
  'profit.account': {
    vehicle: 'necesar pentru cheltuieli cu un vehicul',
    clause: 'necesară pentru cheltuieli nedeductibile sau venituri neimpozabile',
    evidenceIds: 'necesare pentru sponsorizare',
  },
  'vat.filedCarried': {
    unpaid: 'numai dacă a preluat doar o parte din sumă',
    negative: 'numai dacă a preluat doar o parte din sumă',
  },
  'receivable.collectibility': {
    evidenceIds: 'necesare dacă starea nu este «Încasabilă»',
  },
};
const dates = new Set([
  'from',
  'to',
  'until',
  'costsUntil',
  'effectiveFrom',
  'submittedOn',
  'date',
  'presentedOn',
  'declaredOn',
  'suppliedOn',
  'start',
]);
const decimals = new Set(['amount', 'contributions', 'rate', 'share', 'recoverable', 'factor']);

/** A filed return's balance by its row on the form of the return's own period. */
function filedBalance(name: string, period: unknown) {
  if ((name !== 'payable' && name !== 'negative') || typeof period !== 'string') return undefined;
  const words = d300BalanceNames(period)[name];
  return `${words[0]!.toUpperCase()}${words.slice(1)}, lei`;
}

/** The control of one value of an answer; null without a Romanian label for it or its choices. */
function answerField(
  kindId: string,
  params: Record<string, unknown>,
  name: string,
  field: Schema,
  required: boolean,
): AnswerField | null {
  const label =
    ownLabels[kindId]?.[name] ??
    (kindId === 'obligation.filed' ? filedBalance(name, params.period) : undefined) ??
    fieldLabels[name];
  if (!label) return null;
  let type: AnswerField['type'];
  let options: AnswerField['options'];
  if (field.type === 'array' && name === 'evidenceIds' && field.items?.format === 'uuid')
    type = 'evidenceIds';
  else if (field.type === 'string' && field.format === 'uuid') {
    if (name.endsWith('EvidenceId') || name === 'evidenceId') type = 'evidence';
    else if (name === 'supersedesId') type = 'fact';
    else if (name === 'employeeId') type = 'employee';
    else if (name === 'itemId') type = 'item';
    else if (name === 'partyId') type = 'person';
    else return null;
  } else if (kindId === 'choice' && name === 'value') {
    if (!Array.isArray(params.options)) return null;
    options = params.options as { value: string; label: string }[];
    type = 'select';
  } else if (field.enum || field.const !== undefined) {
    const values = field.enum ?? [field.const];
    options = [];
    for (const value of values) {
      const label =
        typeof value === 'boolean'
          ? value
            ? 'Da'
            : 'Nu'
          : (ownEnumLabels[kindId]?.[String(value)] ??
            enumLabels[String(value)] ??
            (name === 'clause' || name === 'period' ? String(value) : undefined));
      if (!label) return null;
      options.push({ value: String(value), label });
    }
    type = field.type === 'boolean' ? 'boolean' : 'select';
  } else if (field.type === 'boolean') {
    type = 'boolean';
    options = [
      { value: 'true', label: 'Da' },
      { value: 'false', label: 'Nu' },
    ];
  } else if (field.type === 'integer') type = 'integer';
  else if (field.type === 'string')
    type =
      kindId === 'payroll.benefits' && name === 'value'
        ? 'money'
        : kindId === 'deferral.schedule' && name === 'from'
          ? 'month'
          : dates.has(name)
            ? 'date'
            : 'text';
  else return null;
  return {
    name,
    label,
    type,
    options,
    required: type === 'evidenceIds' ? (field.minItems ?? 0) > 0 : required,
    minLength: field.minLength,
    maxLength: field.maxLength,
    min: field.minimum,
    max: field.maximum,
    decimal: decimals.has(name),
    condition: fieldConditions[kindId]?.[name],
  };
}

/** Render only shapes whose fields and choices have a Romanian label. Refinements stay with
 * the engine; JSON Schema is used to select native controls, never to parse the answer. */
export function answerVariants(
  kindId: string,
  params: Record<string, unknown>,
): AnswerVariant[] | null {
  try {
    const kind = questionKind(kindId);
    if (!kind) return null;
    const schema = kind.answer(kind.params.parse(params)).toJSONSchema({ io: 'input' }) as Schema;
    const listed = listedAnswers[kindId];
    const schemas = (schema.anyOf ?? [schema]).filter(
      ({ properties }) => !listed || !properties || !(listed in properties),
    );
    if (schemas.length > 1 && variantLabels[kindId]?.length !== schemas.length) return null;
    const variants: AnswerVariant[] = [];
    for (const [index, object] of schemas.entries()) {
      if (object.type !== 'object' || !object.properties) return null;
      const fields: AnswerField[] = [];
      for (const [name, field] of Object.entries(object.properties)) {
        if (name === 'values' && field.type === 'object' && field.properties) {
          for (const [figure, value] of Object.entries(field.properties)) {
            const label = figureLabels[figure];
            if (!label) return null;
            const choice = Boolean(value.enum);
            fields.push({
              name: `${nested}${figure}`,
              label,
              required: field.required?.includes(figure) ?? false,
              type: choice
                ? 'select'
                : figure === 'cashVatCeilingDay'
                  ? 'date'
                  : figure === 'averageEmployees'
                    ? 'text'
                    : 'money',
              ...(choice
                ? {
                    options: [
                      { value: 'yes', label: 'Da' },
                      { value: 'no', label: 'Nu' },
                    ],
                  }
                : {}),
              decimal: figure === 'averageEmployees',
            });
          }
          continue;
        }
        const texts = rowTexts[kindId]?.[name];
        if (texts && field.type === 'array' && field.items?.type === 'object') {
          const rows: AnswerField[] = [];
          for (const [part, value] of Object.entries(field.items.properties ?? {})) {
            const shown = answerField(
              kindId,
              params,
              part,
              value,
              field.items.required?.includes(part) ?? false,
            );
            if (!shown) return null;
            rows.push(shown);
          }
          fields.push({
            name,
            label: questionLabels[kindId]!,
            type: 'rows',
            required: false,
            max: field.maxItems,
            decimal: false,
            rows: { fields: rows, ...texts },
          });
          continue;
        }
        const shown = answerField(
          kindId,
          params,
          name,
          field,
          object.required?.includes(name) ?? false,
        );
        if (!shown) return null;
        fields.push(shown);
      }
      variants.push({ label: variantLabels[kindId]?.[index] ?? 'Răspuns', fields });
    }
    return variants;
  } catch {
    return null;
  }
}

/** An answer's values by the names of its fields: nested ones as the form names them. */
export function answerFields(value: Record<string, unknown>) {
  const { values, ...rest } = value;
  if (values === null || typeof values !== 'object' || Array.isArray(values)) return value;
  return {
    ...rest,
    ...Object.fromEntries(
      Object.entries(values).map(([name, entry]) => [`${nested}${name}`, entry]),
    ),
  };
}

/** Strings, including decimal money and whitespace, reach the engine verbatim. Only schema
 * integers and explicit boolean choices need conversion to their JSON types, and a yearly figure
 * its decimal comma. */
export function enteredAnswer(fields: AnswerField[], data: FormData) {
  const answer: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.rows) {
      // A list's rows are named by their keys, in the order they are on screen.
      const { fields: parts } = field.rows;
      answer[field.name] = data
        .getAll(field.name)
        .map((key) =>
          Object.fromEntries(entered(parts, data, `${rowName(field.name, String(key))}.`)),
        );
      continue;
    }
    if (field.name.startsWith(nested)) {
      const value = String(data.get(field.name) ?? '');
      if (!field.required && value === '') continue;
      const values = (answer.values ??= {}) as Record<string, unknown>;
      values[field.name.slice(nested.length)] = field.decimal ? value.replace(',', '.') : value;
      continue;
    }
    Object.assign(answer, Object.fromEntries(entered([field], data)));
  }
  return answer;
}

/** The name a row's fields start with in the form. */
export const rowName = (list: string, key: string) => `${list}.${key}`;

/** The values given to these fields, under the names they have in the form after `prefix`. */
function entered(fields: AnswerField[], data: FormData, prefix = '') {
  const values: [string, unknown][] = [];
  for (const { name, type, required } of fields) {
    if (type === 'evidenceIds') {
      values.push([name, data.getAll(prefix + name)]);
      continue;
    }
    const value = String(data.get(prefix + name) ?? '');
    if (!required && value === '') continue;
    values.push([
      name,
      type === 'integer' ? Number(value) : type === 'boolean' ? value === 'true' : value,
    ]);
  }
  return values;
}
