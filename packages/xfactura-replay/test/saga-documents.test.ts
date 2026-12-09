import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mainSagaDocumentsCli,
  parseSagaDocumentsArguments,
} from '../../../scripts/differential/saga-documents';
import {
  readSagaDocuments,
  readTableRows,
  SagaDocumentsError,
  sagaDocumentFindingCodes,
  summarizeSagaDocuments,
  type SagaDocumentTable,
} from '../src/read/saga-documents';

type RawRow = Record<string, unknown>;

interface SyntheticDumpTables {
  INTRARI?: RawRow[];
  INTR_DET?: RawRow[];
  IESIRI?: RawRow[];
  IES_DET?: RawRow[];
  NOTE_FACTURI?: RawRow[];
  REGISTRU?: RawRow[];
}

interface ColumnSpec {
  name: string;
  type: string;
  length: number | null;
  precision: number | null;
  scale: number | null;
  nullable: boolean;
  characterSet: string | null;
}

const varcharCol = (name: string, length = 60, nullable = true): ColumnSpec => ({
  name,
  type: 'VARCHAR',
  length,
  precision: null,
  scale: null,
  nullable,
  characterSet: 'WIN1250',
});
const charCol = (name: string, length = 1, nullable = true): ColumnSpec => ({
  name,
  type: 'CHAR',
  length,
  precision: null,
  scale: null,
  nullable,
  characterSet: 'WIN1250',
});
const intCol = (name: string, nullable = false): ColumnSpec => ({
  name,
  type: 'INTEGER',
  length: 4,
  precision: null,
  scale: 0,
  nullable,
  characterSet: null,
});
const numCol = (name: string, scale = 2, nullable = true): ColumnSpec => ({
  name,
  type: 'NUMERIC',
  length: 8,
  precision: 15,
  scale,
  nullable,
  characterSet: null,
});
const dateCol = (name: string, nullable = true): ColumnSpec => ({
  name,
  type: 'DATE',
  length: 4,
  precision: null,
  scale: null,
  nullable,
  characterSet: null,
});

const budgetColumns: ColumnSpec[] = [
  varcharCol('plan', 10),
  varcharCol('SECTOR', 10),
  varcharCol('SURSA', 10),
  varcharCol('CAPITOL', 10),
  varcharCol('ARTICOL', 10),
  varcharCol('CATEGORIE', 10),
];

const tableColumns: Record<SagaDocumentTable, ColumnSpec[]> = {
  INTRARI: [
    intCol('ID_INTRARE'),
    varcharCol('NR_NIR', 16),
    varcharCol('NR_INTRARE', 24),
    varcharCol('COD', 16),
    varcharCol('DENUMIRE', 80),
    charCol('TVAI', 1),
    dateCol('DATA'),
    dateCol('SCADENT'),
    numCol('NEACHITAT', 2),
    numCol('BAZA_TVA', 2),
    numCol('TRANSP_LEI', 2),
    numCol('TVA', 2),
    numCol('TOTAL', 2),
    charCol('VALIDAT', 1),
    varcharCol('CONT_FUR', 20),
    charCol('TIP', 1),
    varcharCol('AGENT', 16),
    varcharCol('DEN_AGENT', 60),
    dateCol('DATA_DOC'),
    varcharCol('INF_SUPLM', 100),
    dateCol('D_LOCK'),
    varcharCol('RECIPISA', 20),
    varcharCol('ID_SOLICIT', 20),
    varcharCol('TIP_O', 3),
  ],
  INTR_DET: [
    intCol('ID_U'),
    intCol('ID_INTRARE'),
    varcharCol('COD', 16),
    varcharCol('DENUMIRE', 80),
    varcharCol('GESTIUNE', 10),
    varcharCol('DEN_GEST', 40),
    varcharCol('DEN_TIP', 20),
    varcharCol('UM', 10),
    numCol('TVA_ART', 0),
    numCol('CANTITATE', 3),
    numCol('PRET_UNITAR', 4),
    numCol('VALOARE', 2),
    numCol('TRANSP_LEI', 2),
    numCol('TVA_DED', 2),
    numCol('TOTAL', 2),
    numCol('ADAOS_PROC', 2),
    numCol('ADAOS', 2),
    numCol('PRET_VANZ', 4),
    varcharCol('CONT', 20),
    numCol('PTVA_VANZ', 2),
    charCol('IS_FACTURAT', 1),
    numCol('DISCOUNT', 2),
    varcharCol('ID_BC', 16),
    charCol('TIP_DED', 1),
    varcharCol('TEXT_SUPL', 80),
    varcharCol('LOT', 20),
    varcharCol('COD_TAXA', 10),
    varcharCol('ID_SGR', 10),
    intCol('PK'),
    ...budgetColumns,
  ],
  IESIRI: [
    varcharCol('NR_IESIRE', 24),
    intCol('ID_IESIRE'),
    varcharCol('COD', 16),
    varcharCol('DENUMIRE', 80),
    charCol('TVAI', 1),
    dateCol('DATA'),
    dateCol('SCADENT'),
    numCol('BAZA_TVA', 2),
    numCol('TVA', 2),
    charCol('VALIDAT', 1),
    numCol('TOTAL', 2),
    numCol('NEACHITAT', 2),
    numCol('ADAOS', 2),
    varcharCol('CONT_CLI', 20),
    varcharCol('AGENT', 16),
    varcharCol('DEN_AGENT', 60),
    charCol('TIP', 1),
    numCol('ACCIZE', 2),
    varcharCol('CONT_D_A', 20),
    varcharCol('CONT_C_A', 20),
    varcharCol('COMANDA', 24),
    charCol('TIPARIT', 1),
    numCol('CURS_REF', 4),
    dateCol('DATA_DOC'),
    varcharCol('INF_SUPLM', 100),
    dateCol('D_LOCK'),
    varcharCol('NR_BONURI', 16),
    varcharCol('ID_ADRLIV', 16),
    varcharCol('RECIPISA', 20),
    charCol('IS_EF', 1),
    varcharCol('ID_SOLICIT', 20),
    varcharCol('TIP_O', 3),
  ],
  IES_DET: [
    intCol('ID_U'),
    intCol('ID_IESIRE'),
    varcharCol('GESTIUNE', 10),
    varcharCol('DEN_GEST', 40),
    varcharCol('COD', 16),
    varcharCol('DENUMIRE', 80),
    varcharCol('DEN_TIP', 20),
    varcharCol('UM', 10),
    numCol('TVA_ART', 0),
    numCol('CANTITATE', 3),
    numCol('PRET_UNITAR', 4),
    numCol('PU_TVA', 4),
    numCol('VALOARE', 2),
    numCol('TVA_DED', 2),
    numCol('TOTAL', 2),
    numCol('ADAOS', 2),
    varcharCol('CONT', 20),
    varcharCol('TEXT_SUPL', 80),
    numCol('DISCOUNT', 2),
    varcharCol('NR_STORNO', 24),
    varcharCol('COD_TAXA', 10),
    varcharCol('ID_SGR', 10),
    intCol('PK'),
    ...budgetColumns,
  ],
  NOTE_FACTURI: [
    intCol('ID_NOTA'),
    intCol('ID_FACTURA'),
    dateCol('DATA'),
    numCol('SUMA', 2),
    numCol('TVAINC', 2),
    numCol('TVA_P', 2),
    charCol('IS_STORN', 1),
    intCol('PK'),
  ],
  REGISTRU: [
    intCol('ID_NOTA'),
    charCol('VALIDAT', 1),
    varcharCol('IP', 20),
    varcharCol('CONT_D', 20),
    varcharCol('CONT_C', 20),
    numCol('SUMA', 2),
    varcharCol('COD_VALUTA', 6),
    numCol('CURS', 4),
    numCol('SUMA_VAL', 2),
    numCol('TVA', 2),
    varcharCol('EXPLICATIE', 100),
    dateCol('DATA'),
    varcharCol('ID_CONT_D', 20),
    varcharCol('ID_CONT_C', 20),
    varcharCol('CATEGORIE', 10),
    varcharCol('NDP', 24),
    varcharCol('FEL_D', 10),
    charCol('TIP', 1),
    varcharCol('COD', 16),
    varcharCol('TIP_O', 3),
    varcharCol('TIP_TAXA_D', 6),
    varcharCol('COD_TAXA_D', 10),
    varcharCol('TIP_TAXA_C', 6),
    varcharCol('COD_TAXA_C', 10),
    intCol('PK'),
    ...budgetColumns.filter((col) => col.name !== 'CATEGORIE'),
  ],
};

function purchaseRow(patch: RawRow = {}): RawRow {
  const defaults: RawRow = {
    ID_INTRARE: '1001',
    NR_NIR: '15    ',
    NR_INTRARE: 'FZ-SINT-2026-44   ',
    COD: 'RO90000002   ',
    DENUMIRE: 'Furnizor Sintetic Unu SRL     ',
    TVAI: '0',
    DATA: '2026-02-10',
    SCADENT: '2026-03-10',
    NEACHITAT: '0.00',
    BAZA_TVA: '300.00',
    TRANSP_LEI: '0.00',
    TVA: '53.00',
    TOTAL: '353.00',
    VALIDAT: 'V',
    CONT_FUR: '401.00012   ',
    TIP: 'C',
    AGENT: '',
    DEN_AGENT: '',
    DATA_DOC: '2026-02-09',
    INF_SUPLM: '',
    D_LOCK: null,
    RECIPISA: null,
    ID_SOLICIT: null,
    TIP_O: '001',
  };
  return { ...defaults, ...patch };
}

function purchaseLineRow(patch: RawRow = {}): RawRow {
  const defaults: RawRow = {
    ID_U: '5001',
    ID_INTRARE: '1001',
    COD: 'ART01  ',
    DENUMIRE: 'Combustibil sintetic   ',
    GESTIUNE: '1 ',
    DEN_GEST: 'Depozit sintetic  ',
    DEN_TIP: '',
    UM: 'L    ',
    TVA_ART: '21',
    CANTITATE: '20.000',
    PRET_UNITAR: '10.0000',
    VALOARE: '200.00',
    TRANSP_LEI: '0.00',
    TVA_DED: '42.00',
    TOTAL: '242.00',
    ADAOS_PROC: '0.00',
    ADAOS: '0.00',
    PRET_VANZ: '0.0000',
    CONT: '6022    ',
    PTVA_VANZ: '0.00',
    IS_FACTURAT: '0',
    DISCOUNT: '0.00',
    ID_BC: null,
    TIP_DED: '',
    TEXT_SUPL: null,
    LOT: null,
    COD_TAXA: '301101',
    ID_SGR: null,
    PK: '1',
    plan: '',
    SECTOR: '',
    SURSA: '',
    CAPITOL: '',
    ARTICOL: '',
    CATEGORIE: '',
  };
  return { ...defaults, ...patch };
}

function saleRow(patch: RawRow = {}): RawRow {
  const defaults: RawRow = {
    NR_IESIRE: 'IES-SINT-2026-88   ',
    ID_IESIRE: '2001',
    COD: 'RO90000003   ',
    DENUMIRE: 'Client Sintetic Doi SRL     ',
    TVAI: '0',
    DATA: '2026-03-18',
    SCADENT: null,
    BAZA_TVA: '300.00',
    TVA: '63.00',
    VALIDAT: 'V',
    TOTAL: '363.00',
    NEACHITAT: '163.00',
    ADAOS: '0.00',
    CONT_CLI: '4111.00007   ',
    AGENT: '',
    DEN_AGENT: '',
    TIP: '',
    ACCIZE: '0.00',
    CONT_D_A: '',
    CONT_C_A: '',
    COMANDA: '',
    TIPARIT: '1',
    CURS_REF: null,
    DATA_DOC: null,
    INF_SUPLM: '',
    D_LOCK: null,
    NR_BONURI: null,
    ID_ADRLIV: null,
    RECIPISA: null,
    IS_EF: '1',
    ID_SOLICIT: null,
    TIP_O: '007',
  };
  return { ...defaults, ...patch };
}

function saleLineRow(patch: RawRow = {}): RawRow {
  const defaults: RawRow = {
    ID_U: '6001',
    ID_IESIRE: '2001',
    GESTIUNE: '1 ',
    DEN_GEST: 'Servicii  ',
    COD: 'SRV1 ',
    DENUMIRE: 'Consultanță sintetică    ',
    DEN_TIP: '',
    UM: 'ORE  ',
    TVA_ART: '21',
    CANTITATE: '5.000',
    PRET_UNITAR: '100.0000',
    PU_TVA: '121.0000',
    VALOARE: '500.00',
    TVA_DED: '105.00',
    TOTAL: '605.00',
    ADAOS: '0.00',
    CONT: '704     ',
    TEXT_SUPL: null,
    DISCOUNT: '0.00',
    NR_STORNO: null,
    COD_TAXA: '310309',
    ID_SGR: null,
    PK: '1',
    plan: '',
    SECTOR: '',
    SURSA: '',
    CAPITOL: '',
    ARTICOL: '',
    CATEGORIE: '',
  };
  return { ...defaults, ...patch };
}

function noteRow(patch: RawRow = {}): RawRow {
  const defaults: RawRow = {
    ID_NOTA: '9001',
    ID_FACTURA: '1001',
    DATA: '2026-02-15',
    SUMA: '200.00',
    TVAINC: '0.00',
    TVA_P: '0.00',
    IS_STORN: '0',
    PK: '1',
  };
  return { ...defaults, ...patch };
}

function registruRow(patch: RawRow = {}): RawRow {
  const defaults: RawRow = {
    ID_NOTA: '8001',
    VALIDAT: 'V',
    IP: '',
    CONT_D: '6022    ',
    CONT_C: '401.00012   ',
    SUMA: '200.00',
    COD_VALUTA: '   ',
    CURS: null,
    SUMA_VAL: '0.00',
    TVA: '0.00',
    EXPLICATIE: 'Factura sintetică furnizor',
    DATA: '2026-02-10',
    ID_CONT_D: '1',
    ID_CONT_C: '2',
    CATEGORIE: '',
    NDP: 'FZ-SINT-2026-44   ',
    FEL_D: 'Intrari   ',
    TIP: '',
    COD: '   ',
    TIP_O: '001',
    TIP_TAXA_D: '300   ',
    COD_TAXA_D: '301101  ',
    TIP_TAXA_C: '   ',
    COD_TAXA_C: '   ',
    PK: '1',
    plan: '',
    SECTOR: '',
    SURSA: '',
    CAPITOL: '',
    ARTICOL: '',
  };
  return { ...defaults, ...patch };
}

async function writeSyntheticDump(folder: string, data: SyntheticDumpTables = {}): Promise<void> {
  await mkdir(folder, { recursive: true });
  const rowsByTable: Record<SagaDocumentTable, RawRow[]> = {
    INTRARI: data.INTRARI ?? [],
    INTR_DET: data.INTR_DET ?? [],
    IESIRI: data.IESIRI ?? [],
    IES_DET: data.IES_DET ?? [],
    NOTE_FACTURI: data.NOTE_FACTURI ?? [],
    REGISTRU: data.REGISTRU ?? [],
  };
  const schema = {
    database: {
      characterSet: 'WIN1252',
      firebirdVersion: '3.0.14',
      odsMajor: 12,
      odsMinor: 0,
      pageSize: 16384,
    },
    tables: (Object.keys(tableColumns) as SagaDocumentTable[]).map((name) => ({
      name,
      rowCount: rowsByTable[name].length,
      columns: tableColumns[name],
      primaryKey: null,
      indexes: [],
    })),
  };
  await writeFile(join(folder, 'schema.json'), `${JSON.stringify(schema, null, 2)}\n`, 'utf8');
  for (const name of Object.keys(rowsByTable) as SagaDocumentTable[]) {
    const content = rowsByTable[name].map((row) => `${JSON.stringify(row)}\n`).join('');
    await writeFile(join(folder, `${name}.jsonl`), content, 'utf8');
  }
}

/**
 * Core synthetic dataset covering:
 * - Purchase 1001: multi-rate lines (21% & 11%), paid in full across TWO bank payments (5121.01).
 * - Purchase 1002: supplier on cash VAT (TVAI = '1'), whose single bank payment note carries the
 *   4426=4428 VAT release pair on the settlement (`vatRows`) rather than a second settlement.
 * - Sale 2001: multi-line sale (with negative storno line & null dates), partly settled via an
 *   `other` non-class-5 compensation row (4551.01 = 4111.00007).
 */
function richSyntheticDataset(): SyntheticDumpTables {
  return {
    INTRARI: [
      purchaseRow(),
      purchaseRow({
        ID_INTRARE: '1002',
        NR_NIR: '16',
        NR_INTRARE: 'FZ-TVAI-2026-09',
        COD: 'RO90000005',
        DENUMIRE: 'Furnizor CashTVA Sintetic SRL',
        TVAI: '1',
        DATA: '2026-02-20',
        SCADENT: '2026-03-20',
        NEACHITAT: '0.00',
        BAZA_TVA: '200.00',
        TVA: '42.00',
        TOTAL: '242.00',
        CONT_FUR: '401.00020',
      }),
    ],
    INTR_DET: [
      purchaseLineRow(),
      purchaseLineRow({
        ID_U: '5002',
        DENUMIRE: 'Servicii întreținere sintetică   ',
        UM: 'BUC  ',
        TVA_ART: '11',
        CANTITATE: '1.000',
        PRET_UNITAR: '100.0000',
        VALOARE: '100.00',
        TVA_DED: '11.00',
        TOTAL: '111.00',
        CONT: '628     ',
        DISCOUNT: '5.50',
        TIP_DED: 'I',
        PK: '2',
      }),
      purchaseLineRow({
        ID_U: '5003',
        ID_INTRARE: '1002',
        DENUMIRE: 'Piese sintetice TVAI',
        UM: 'BUC',
        TVA_ART: '21',
        CANTITATE: '2.000',
        PRET_UNITAR: '100.0000',
        VALOARE: '200.00',
        TVA_DED: '42.00',
        TOTAL: '242.00',
        CONT: '6022',
        PK: '3',
      }),
    ],
    IESIRI: [saleRow()],
    IES_DET: [
      saleLineRow(),
      saleLineRow({
        ID_U: '6002',
        DENUMIRE: 'Storno consultanță sintetică   ',
        CANTITATE: '-2.000',
        PRET_UNITAR: '100.0000',
        VALOARE: '-200.00',
        TVA_DED: '-42.00',
        TOTAL: '-242.00',
        CONT: '704     ',
        DISCOUNT: null,
        NR_STORNO: 'IES-SINT-2026-12',
        PK: '2',
      }),
    ],
    NOTE_FACTURI: [
      // Purchase 1001 settled by TWO bank payments (200.00 + 153.00 = 353.00).
      noteRow({
        ID_NOTA: '9001',
        ID_FACTURA: '1001',
        DATA: '2026-02-15',
        SUMA: '200.00',
        PK: '1',
      }),
      noteRow({
        ID_NOTA: '9002',
        ID_FACTURA: '1001',
        DATA: '2026-03-05',
        SUMA: '153.00',
        PK: '2',
      }),
      // Purchase 1002 (TVAI) settled by bank payment 9003 carrying a 4426=4428 VAT release row.
      noteRow({
        ID_NOTA: '9003',
        ID_FACTURA: '1002',
        DATA: '2026-02-28',
        SUMA: '242.00',
        TVAINC: '42.00',
        TVA_P: '0.00',
        PK: '3',
      }),
      // Sale 2001 partly settled (200.00 of 363.00, NEACHITAT = 163.00) via non-class-5 account.
      noteRow({
        ID_NOTA: '9004',
        ID_FACTURA: '2001',
        DATA: '2026-03-25',
        SUMA: '200.00',
        TVAINC: '0.00',
        TVA_P: '34.71',
        PK: '4',
      }),
    ],
    REGISTRU: [
      // Booking note 8001 for purchase 1001 (net credit - debit on 401.00012 = 353.00).
      registruRow({ ID_NOTA: '8001', PK: '1' }),
      registruRow({
        ID_NOTA: '8001',
        CONT_D: '628     ',
        CONT_C: '401.00012   ',
        SUMA: '100.00',
        PK: '2',
      }),
      registruRow({
        ID_NOTA: '8001',
        CONT_D: '4426    ',
        CONT_C: '401.00012   ',
        SUMA: '53.00',
        PK: '3',
      }),
      // Booking note 8002 for cash-VAT purchase 1002 (200.00 + 42.00 = 242.00).
      registruRow({
        ID_NOTA: '8002',
        CONT_D: '6022',
        CONT_C: '401.00020',
        SUMA: '200.00',
        DATA: '2026-02-20',
        NDP: 'FZ-TVAI-2026-09',
        FEL_D: 'Intrari',
        PK: '4',
      }),
      registruRow({
        ID_NOTA: '8002',
        CONT_D: '4428',
        CONT_C: '401.00020',
        SUMA: '42.00',
        DATA: '2026-02-20',
        NDP: 'FZ-TVAI-2026-09',
        FEL_D: 'Intrari',
        PK: '5',
      }),
      // Booking note 8003 for sale 2001 (net debit - credit on 4111.00007 = 363.00).
      registruRow({
        ID_NOTA: '8003',
        CONT_D: '4111.00007  ',
        CONT_C: '704     ',
        SUMA: '300.00',
        DATA: '2026-03-18',
        NDP: 'IES-SINT-2026-88',
        FEL_D: 'Iesiri',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        TIP_TAXA_C: '300   ',
        COD_TAXA_C: '310309  ',
        PK: '6',
      }),
      registruRow({
        ID_NOTA: '8003',
        CONT_D: '4111.00007  ',
        CONT_C: '4427    ',
        SUMA: '63.00',
        DATA: '2026-03-18',
        NDP: 'IES-SINT-2026-88',
        FEL_D: 'Iesiri',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        TIP_TAXA_C: '300   ',
        COD_TAXA_C: '310309  ',
        PK: '7',
      }),
      // Two bank payment notes settling purchase 1001.
      registruRow({
        ID_NOTA: '9001',
        CONT_D: '401.00012',
        CONT_C: '5121.01',
        SUMA: '200.00',
        DATA: '2026-02-15',
        NDP: 'OP-101',
        FEL_D: 'Banca',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        PK: '8',
      }),
      registruRow({
        ID_NOTA: '9002',
        CONT_D: '401.00012',
        CONT_C: '5121.01',
        SUMA: '153.00',
        DATA: '2026-03-05',
        NDP: 'OP-119',
        FEL_D: 'Banca',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        PK: '9',
      }),
      // Bank payment note settling cash-VAT purchase 1002 + releasing deferred VAT 4426=4428.
      registruRow({
        ID_NOTA: '9003',
        CONT_D: '401.00020',
        CONT_C: '5121',
        SUMA: '242.00',
        DATA: '2026-02-28',
        NDP: 'OP-112',
        FEL_D: 'Banca',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        PK: '10',
      }),
      registruRow({
        ID_NOTA: '9003',
        CONT_D: '4426',
        CONT_C: '4428.01',
        SUMA: '42.00',
        DATA: '2026-02-28',
        NDP: 'OP-112',
        FEL_D: 'Banca',
        TIP_TAXA_D: '300',
        COD_TAXA_D: '301101',
        PK: '11',
      }),
      // Non-class-5 settlement ('other') on sale 2001.
      registruRow({
        ID_NOTA: '9004',
        CONT_D: '4551.01',
        CONT_C: '4111.00007',
        SUMA: '200.00',
        COD_VALUTA: 'EUR  ',
        CURS: '4.9755',
        DATA: '2026-03-25',
        NDP: 'COMP-1',
        FEL_D: '',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        PK: '12',
      }),
      // Unrelated non-invoice journal row (e.g. bank fee).
      registruRow({
        ID_NOTA: '9999',
        CONT_D: '627',
        CONT_C: '5121',
        SUMA: '15.00',
        DATA: '2026-03-31',
        NDP: 'COM-3',
        FEL_D: 'Banca',
        TIP_TAXA_D: '',
        COD_TAXA_D: '',
        PK: '13',
      }),
    ],
  };
}

let workspace: string;
let dumpFolder: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'xfactura-saga-docs-'));
  dumpFolder = join(workspace, 'dump');
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function runCli(args: string[], cwd = workspace) {
  const script = new URL('../../../scripts/differential/saga-documents.ts', import.meta.url)
    .pathname;
  const proc = Bun.spawn([process.execPath, script, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe('readSagaDocuments model, bookings and settlements', () => {
  test('reads a purchase paid in two bank payments, a cash-VAT purchase whose payment carries the VAT pair, and an other settlement', async () => {
    await writeSyntheticDump(dumpFolder, richSyntheticDataset());
    const model = await readSagaDocuments(dumpFolder);

    expect(model.findings).toEqual([]);
    expect(model.range).toEqual({ from: null, to: null });
    expect(model.asOf).toBeNull();
    expect(model.invoices).toHaveLength(3);

    const [purchaseTwoPayments, purchaseCashVat, sale] = model.invoices;

    // Referenced booking and settlement notes are stored once in top-level `notes`;
    // unreferenced REGISTRU notes (such as 9999) are not included.
    expect(Object.keys(model.notes)).toEqual([
      '8001',
      '8002',
      '8003',
      '9001',
      '9002',
      '9003',
      '9004',
    ]);
    expect(model.notes['8001']!.rows).toHaveLength(3);
    expect(model.notes['8001']!.vatRows).toEqual([]);

    expect(purchaseTwoPayments!.booking).toEqual({ noteId: '8001' });
    expect(purchaseTwoPayments!.unpaid).toBe('0.00');
    expect(purchaseTwoPayments!.unpaidAsOf).toBeNull();
    expect(purchaseTwoPayments!.settledAsStorno).toBe(false);
    expect(purchaseTwoPayments!.settlementsAfterAsOf).toEqual([]);
    expect(purchaseTwoPayments!.lines).toHaveLength(2);
    expect(purchaseTwoPayments!.settlements).toEqual([
      {
        kind: 'payment',
        class5Synthetic: '5121',
        noteId: '9001',
        sharedNote: false,
        date: '2026-02-15',
        amount: '200.00',
        tvainc: '0.00',
        tvaP: '0.00',
        storno: false,
        isStorn: '0',
      },
      {
        kind: 'payment',
        class5Synthetic: '5121',
        noteId: '9002',
        sharedNote: false,
        date: '2026-03-05',
        amount: '153.00',
        tvainc: '0.00',
        tvaP: '0.00',
        storno: false,
        isStorn: '0',
      },
    ]);
    expect(model.notes['9001']).toEqual({
      rows: [
        {
          debitAccount: '401.00012',
          creditAccount: '5121.01',
          amount: '200.00',
          currency: null,
          rate: null,
          debitTaxType: null,
          debitTaxCode: null,
          creditTaxType: null,
          creditTaxCode: null,
          date: '2026-02-15',
          felD: 'Banca',
          ndp: 'OP-101',
        },
      ],
      vatRows: [],
    });
    expect(model.notes['9002']).toEqual({
      rows: [
        {
          debitAccount: '401.00012',
          creditAccount: '5121.01',
          amount: '153.00',
          currency: null,
          rate: null,
          debitTaxType: null,
          debitTaxCode: null,
          creditTaxType: null,
          creditTaxCode: null,
          date: '2026-03-05',
          felD: 'Banca',
          ndp: 'OP-119',
        },
      ],
      vatRows: [],
    });

    // Cash-VAT purchase: one unshared settlement of kind 'payment'; the 4426=4428 VAT release row index is stored once on notes['9003'].
    expect(purchaseCashVat!.cashVat).toBe(true);
    expect(purchaseCashVat!.booking).toEqual({ noteId: '8002' });
    expect(purchaseCashVat!.settlements).toHaveLength(1);
    expect(purchaseCashVat!.settlements[0]).toEqual({
      kind: 'payment',
      class5Synthetic: '5121',
      noteId: '9003',
      sharedNote: false,
      date: '2026-02-28',
      amount: '242.00',
      tvainc: '42.00',
      tvaP: '0.00',
      storno: false,
      isStorn: '0',
    });
    expect(model.notes['9003']).toEqual({
      rows: [
        {
          debitAccount: '401.00020',
          creditAccount: '5121',
          amount: '242.00',
          currency: null,
          rate: null,
          debitTaxType: null,
          debitTaxCode: null,
          creditTaxType: null,
          creditTaxCode: null,
          date: '2026-02-28',
          felD: 'Banca',
          ndp: 'OP-112',
        },
        {
          debitAccount: '4426',
          creditAccount: '4428.01',
          amount: '42.00',
          currency: null,
          rate: null,
          debitTaxType: '300',
          debitTaxCode: '301101',
          creditTaxType: null,
          creditTaxCode: null,
          date: '2026-02-28',
          felD: 'Banca',
          ndp: 'OP-112',
        },
      ],
      vatRows: [1],
    });

    // Sale 2001: padded text trimmed, null dates preserved, 'other' settlement classified by pair.
    expect(sale!.number).toBe('IES-SINT-2026-88');
    expect(sale!.documentDate).toBeNull();
    expect(sale!.dueDate).toBeNull();
    expect(sale!.booking).toEqual({ noteId: '8003' });
    expect(sale!.settlements).toEqual([
      {
        kind: 'other',
        accountPairs: [{ debit: '4551', credit: '4111' }],
        noteId: '9004',
        sharedNote: false,
        date: '2026-03-25',
        amount: '200.00',
        tvainc: '0.00',
        tvaP: '34.71',
        storno: false,
        isStorn: '0',
      },
    ]);
    expect(model.notes['9004']).toEqual({
      rows: [
        {
          debitAccount: '4551.01',
          creditAccount: '4111.00007',
          amount: '200.00',
          currency: 'EUR',
          rate: '4.9755',
          debitTaxType: null,
          debitTaxCode: null,
          creditTaxType: null,
          creditTaxCode: null,
          date: '2026-03-25',
          felD: '',
          ndp: 'COMP-1',
        },
      ],
      vatRows: [],
    });
  });

  test('settles three invoices with one shared cash note without findings and tracks shared note counts', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '101',
          NR_INTRARE: 'F-101',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '102',
          NR_INTRARE: 'F-102',
          BAZA_TVA: '120.00',
          TVA: '0.00',
          TOTAL: '120.00',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '103',
          NR_INTRARE: 'F-103',
          BAZA_TVA: '80.00',
          TVA: '0.00',
          TOTAL: '80.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '101',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '102',
          TVA_ART: '0',
          VALOARE: '120.00',
          TVA_DED: '0.00',
          TOTAL: '120.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '103',
          TVA_ART: '0',
          VALOARE: '80.00',
          TVA_DED: '0.00',
          TOTAL: '80.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({
          ID_NOTA: '9100',
          ID_FACTURA: '101',
          DATA: '2026-02-20',
          SUMA: '100.00',
          PK: '1',
        }),
        noteRow({
          ID_NOTA: '9100',
          ID_FACTURA: '102',
          DATA: '2026-02-20',
          SUMA: '120.00',
          PK: '2',
        }),
        noteRow({ ID_NOTA: '9100', ID_FACTURA: '103', DATA: '2026-02-20', SUMA: '80.00', PK: '3' }),
      ],
      REGISTRU: [
        registruRow({ ID_NOTA: '8101', NDP: 'F-101', SUMA: '100.00', PK: '1' }),
        registruRow({ ID_NOTA: '8102', NDP: 'F-102', SUMA: '120.00', PK: '2' }),
        registruRow({ ID_NOTA: '8103', NDP: 'F-103', SUMA: '80.00', PK: '3' }),
        registruRow({
          ID_NOTA: '9100',
          CONT_D: '401.00012',
          CONT_C: '5311.01',
          SUMA: '300.00',
          DATA: '2026-02-20',
          NDP: 'CH-55',
          FEL_D: 'Casa',
          TIP_TAXA_D: '',
          COD_TAXA_D: '',
          PK: '4',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder);
    expect(model.findings).toEqual([]);
    for (const inv of model.invoices) {
      expect(inv.settlements).toHaveLength(1);
      expect(inv.settlements[0]!.sharedNote).toBe(true);
      expect('vatRows' in (inv.settlements[0] as object)).toBe(false);
      expect(inv.settlements[0]!.kind).toBe('payment');
      if (inv.settlements[0]!.kind === 'payment') {
        expect(inv.settlements[0]!.class5Synthetic).toBe('5311');
      }
    }

    const summary = summarizeSagaDocuments(model);
    expect(summary.sharedNotes).toEqual({
      distinctSettlementNotes: 1,
      sharedNotes: 1,
      settlementRowsInSharedNotes: 3,
    });
    expect(summary.settlements.paymentsByClass5Synthetic).toEqual({ '5311': 3 });
    expect(summary.invoiceSettlementStatus.settled).toBe(3);
  });

  test('links a positive invoice offset by a storno and exempts the storno invoice as settledAsStorno', async () => {
    await writeSyntheticDump(dumpFolder, {
      IESIRI: [
        saleRow({
          ID_IESIRE: '2010',
          NR_IESIRE: 'IES-2010',
          DATA: '2026-03-10',
          BAZA_TVA: '500.00',
          TVA: '105.00',
          TOTAL: '605.00',
          NEACHITAT: '363.00',
        }),
        saleRow({
          ID_IESIRE: '2011',
          NR_IESIRE: 'IES-STORNO-2011',
          DATA: '2026-04-04',
          BAZA_TVA: '-200.00',
          TVA: '-42.00',
          TOTAL: '-242.00',
          NEACHITAT: '0.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '610',
          ID_IESIRE: '2010',
          CANTITATE: '5.000',
          VALOARE: '500.00',
          TVA_DED: '105.00',
          TOTAL: '605.00',
        }),
        saleLineRow({
          ID_U: '611',
          ID_IESIRE: '2011',
          CANTITATE: '-2.000',
          VALOARE: '-200.00',
          TVA_DED: '-42.00',
          TOTAL: '-242.00',
        }),
      ],
      NOTE_FACTURI: [
        // Recorded on the positive invoice with positive SUMA and IS_STORN = '1', pointing at 2011's booking note.
        noteRow({
          ID_NOTA: '8211',
          ID_FACTURA: '2010',
          DATA: '2026-04-04',
          SUMA: '242.00',
          TVA_P: '42.00',
          IS_STORN: '1',
          PK: '1',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '8210',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '500.00',
          DATA: '2026-03-10',
          NDP: 'IES-2010',
          FEL_D: 'Iesiri',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '8210',
          CONT_D: '4111.00007',
          CONT_C: '4427',
          SUMA: '105.00',
          DATA: '2026-03-10',
          NDP: 'IES-2010',
          FEL_D: 'Iesiri',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '8211',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '-200.00',
          DATA: '2026-04-04',
          NDP: 'IES-STORNO-2011',
          FEL_D: 'Iesiri',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '8211',
          CONT_D: '4111.00007',
          CONT_C: '4427',
          SUMA: '-42.00',
          DATA: '2026-04-04',
          NDP: 'IES-STORNO-2011',
          FEL_D: 'Iesiri',
          PK: '4',
        }),
      ],
    });

    const full = await readSagaDocuments(dumpFolder);
    expect(full.findings).toEqual([]);
    const [pos, neg] = full.invoices;
    expect(pos!.settlements).toHaveLength(1);
    expect(pos!.settlements[0]).toMatchObject({
      kind: 'storno',
      stornoInvoiceId: '2011',
      noteId: '8211',
      amount: '242.00',
      storno: true,
      isStorn: '1',
    });
    expect(full.notes['8211']!.rows).toHaveLength(2);
    expect(neg!.booking?.noteId).toBe('8211');
    expect(neg!.settlements).toEqual([]);
    expect(neg!.settledAsStorno).toBe(true);

    const summary = summarizeSagaDocuments(full);
    expect(summary.settlements.byKind).toEqual({ payment: 0, storno: 1, other: 0 });
    expect(summary.settlements.stornoUnresolved).toBe(0);
    expect(summary.settlements.byStorno).toEqual({ '1': 1 });
    expect(summary.invoiceSettlementStatus).toEqual({
      unsettled: 0,
      partlySettled: 1,
      settled: 0,
      overpaid: 0,
      settledAsStorno: 1,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });

    // Cross-period filtering still resolves stornoInvoiceId in March and exempts 2011 in April.
    const marchOnly = await readSagaDocuments(dumpFolder, {
      from: '2026-03-01',
      to: '2026-03-31',
    });
    expect(marchOnly.findings).toEqual([]);
    expect(marchOnly.invoices[0]!.settlements[0]).toMatchObject({
      kind: 'storno',
      stornoInvoiceId: '2011',
    });

    const aprilOnly = await readSagaDocuments(dumpFolder, {
      from: '2026-04-01',
      to: '2026-04-30',
    });
    expect(aprilOnly.findings).toEqual([]);
    expect(aprilOnly.invoices[0]!.settledAsStorno).toBe(true);
  });

  test('resolves same-number/date bookings across two suppliers, disambiguates same-account candidates by total, and counts zero-total invoices without a booking note', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // Two suppliers with the exact same invoice number, date, and amount.
        purchaseRow({
          ID_INTRARE: '301',
          NR_INTRARE: 'FN-DUP-1',
          DATA: '2026-05-10',
          CONT_FUR: '401.00001',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        purchaseRow({
          ID_INTRARE: '302',
          NR_INTRARE: 'FN-DUP-1',
          DATA: '2026-05-10',
          CONT_FUR: '401.00002',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        // Two invoices on the SAME supplier account, date, and number, resolved by TOTAL.
        purchaseRow({
          ID_INTRARE: '401',
          NR_INTRARE: 'FN-SAME-ACC',
          DATA: '2026-05-12',
          CONT_FUR: '401.00001',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        purchaseRow({
          ID_INTRARE: '402',
          NR_INTRARE: 'FN-SAME-ACC',
          DATA: '2026-05-12',
          CONT_FUR: '401.00001',
          BAZA_TVA: '200.00',
          TVA: '42.00',
          TOTAL: '242.00',
          NEACHITAT: '242.00',
        }),
        // Zero-total invoice with no booking note in REGISTRU (not a finding).
        purchaseRow({
          ID_INTRARE: '501',
          NR_INTRARE: 'FN-ZERO',
          DATA: '2026-05-15',
          CONT_FUR: '401.00001',
          BAZA_TVA: '0.00',
          TVA: '0.00',
          TOTAL: '0.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '301',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '302',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '401',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '4',
          ID_INTRARE: '402',
          VALOARE: '200.00',
          TVA_DED: '42.00',
          TOTAL: '242.00',
        }),
        purchaseLineRow({
          ID_U: '5',
          ID_INTRARE: '501',
          CANTITATE: '1.000',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '6',
          ID_INTRARE: '501',
          CANTITATE: '-1.000',
          VALOARE: '-100.00',
          TVA_DED: '-21.00',
          TOTAL: '-121.00',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '8301',
          CONT_C: '401.00001',
          SUMA: '121.00',
          DATA: '2026-05-10',
          NDP: 'FN-DUP-1',
          FEL_D: 'Intrari',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '8302',
          CONT_C: '401.00002',
          SUMA: '121.00',
          DATA: '2026-05-10',
          NDP: 'FN-DUP-1',
          FEL_D: 'Intrari',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '8401',
          CONT_C: '401.00001',
          SUMA: '121.00',
          DATA: '2026-05-12',
          NDP: 'FN-SAME-ACC',
          FEL_D: 'Intrari',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '8402',
          CONT_C: '401.00001',
          SUMA: '242.00',
          DATA: '2026-05-12',
          NDP: 'FN-SAME-ACC',
          FEL_D: 'Intrari',
          PK: '4',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder);
    expect(model.findings).toEqual([]);
    const byId = new Map(model.invoices.map((inv) => [inv.id, inv]));
    expect(byId.get('301')!.booking?.noteId).toBe('8301');
    expect(byId.get('302')!.booking?.noteId).toBe('8302');
    expect(byId.get('401')!.booking?.noteId).toBe('8401');
    expect(byId.get('402')!.booking?.noteId).toBe('8402');
    expect(byId.get('501')!.booking).toBeNull();

    const summary = summarizeSagaDocuments(model);
    expect(summary.bookingCoverage.totals.purchase).toEqual({
      one: 4,
      zeroTotalWithoutNote: 1,
      missing: 0,
      ambiguous: 0,
    });
    expect(summary.bookingCoverage.byDirectionAndYear.purchase['2026']).toEqual({
      one: 4,
      zeroTotalWithoutNote: 1,
      missing: 0,
      ambiguous: 0,
    });
    expect(summary.invoiceSettlementStatus).toEqual({
      unsettled: 4,
      partlySettled: 0,
      settled: 1,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });
  });

  test('filters by booking date while retaining later settlements, separates post-as-of settlements with --as-of, and preserves unknown raw codes', async () => {
    const data = richSyntheticDataset();
    // Historical 2025 invoice with unknown raw codes.
    data.INTRARI!.push(
      purchaseRow({
        ID_INTRARE: '1000',
        NR_INTRARE: 'FZ-2025-1',
        DATA: '2025-12-20',
        TVAI: 'X',
        TIP: 'Z',
        TIP_O: '009',
        BAZA_TVA: '100.00',
        TVA: '19.00',
        TOTAL: '119.00',
        NEACHITAT: '0.00',
      }),
    );
    data.INTR_DET!.push(
      purchaseLineRow({
        ID_U: '5000',
        ID_INTRARE: '1000',
        TVA_ART: '17',
        CANTITATE: '1.000',
        PRET_UNITAR: '100.0000',
        VALOARE: '100.00',
        TVA_DED: '19.00',
        TOTAL: '119.00',
        TIP_DED: 'Q',
      }),
    );
    data.NOTE_FACTURI!.push(
      noteRow({
        ID_NOTA: '9000',
        ID_FACTURA: '1000',
        DATA: '2025-12-28',
        SUMA: '119.00',
        IS_STORN: '2',
        PK: '9',
      }),
    );
    data.REGISTRU!.push(
      registruRow({
        ID_NOTA: '8000',
        SUMA: '119.00',
        DATA: '2025-12-20',
        NDP: 'FZ-2025-1',
        FEL_D: 'Intrari',
        PK: '20',
      }),
      registruRow({
        ID_NOTA: '9000',
        CONT_D: '401.00012',
        CONT_C: '5121',
        SUMA: '119.00',
        DATA: '2025-12-28',
        NDP: 'OP-900',
        FEL_D: 'AltFel',
        PK: '21',
      }),
    );
    await writeSyntheticDump(dumpFolder, data);

    // Selecting February 2026 keeps purchase 1001's March 5 payment (9002) regardless of its date.
    const feb = await readSagaDocuments(dumpFolder, {
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(feb.invoices.map((inv) => inv.id)).toEqual(['1001', '1002']);
    expect(feb.invoices[0]!.settlements.map((s) => s.noteId)).toEqual(['9001', '9002']);
    expect(feb.invoices[0]!.unpaidAsOf).toBeNull();
    expect(feb.findings).toEqual([]);

    // Adding asOf: '2026-02-28' moves the 2026-03-05 payment (153.00) to settlementsAfterAsOf
    // and derives unpaidAsOf = 0.00 + 153.00 = '153.00' without false SETTLEMENT_TOTAL_MISMATCH.
    const febAsOf = await readSagaDocuments(dumpFolder, {
      from: '2026-02-01',
      to: '2026-02-28',
      asOf: '2026-02-28',
    });
    expect(febAsOf.asOf).toBe('2026-02-28');
    expect(febAsOf.findings).toEqual([]);
    const p1001 = febAsOf.invoices[0]!;
    expect(p1001.settlements.map((s) => s.noteId)).toEqual(['9001']);
    expect(p1001.settlementsAfterAsOf.map((s) => s.noteId)).toEqual(['9002']);
    expect(p1001.unpaidAsOf).toBe('153.00');
    expect(febAsOf.invoices[1]!.unpaidAsOf).toBe('0.00');

    const febAsOfSummary = summarizeSagaDocuments(febAsOf);
    expect(febAsOfSummary.settlements.total).toBe(2);
    expect(febAsOfSummary.settlementsAfterAsOf?.total).toBe(1);
    expect(febAsOfSummary.invoiceSettlementStatus).toEqual({
      unsettled: 0,
      partlySettled: 1,
      settled: 1,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });

    // Before any payment on 1001 (asOf: '2026-02-12'), both payments are after asOf -> unpaidAsOf = '353.00'.
    const beforePayments = await readSagaDocuments(dumpFolder, {
      from: '2026-02-01',
      to: '2026-02-15',
      asOf: '2026-02-12',
    });
    expect(beforePayments.invoices[0]!.unpaidAsOf).toBe('353.00');
    expect(summarizeSagaDocuments(beforePayments).invoiceSettlementStatus.unsettled).toBe(1);

    const unfiltered = await readSagaDocuments(dumpFolder);
    const historical = unfiltered.invoices.find((inv) => inv.id === '1000')!;
    expect(historical.cashVat).toBeNull();
    expect(historical.tvai).toBe('X');
    expect(historical.tip).toBe('Z');
    expect(historical.tipO).toBe('009');
    expect(historical.lines[0]!.rate).toBe('17');
    expect(historical.lines[0]!.tipDed).toBe('Q');
    expect(historical.settlements[0]!.storno).toBeNull();
    expect(historical.settlements[0]!.isStorn).toBe('2');
    expect(unfiltered.unexpectedValues).toEqual([
      { table: 'INTRARI', column: 'TIP', value: 'Z', count: 1 },
      { table: 'INTRARI', column: 'TIP_O', value: '009', count: 1 },
      { table: 'INTRARI', column: 'TVAI', value: 'X', count: 1 },
      { table: 'INTR_DET', column: 'TIP_DED', value: 'Q', count: 1 },
      { table: 'INTR_DET', column: 'TVA_ART', value: '17', count: 1 },
      { table: 'NOTE_FACTURI', column: 'IS_STORN', value: '2', count: 1 },
      { table: 'REGISTRU', column: 'FEL_D', value: 'AltFel', count: 1 },
    ]);
    expect(unfiltered.findings).toEqual([]);

    await expect(
      readSagaDocuments(dumpFolder, { from: '2026-04-01', to: '2026-03-01' }),
    ).rejects.toThrow('SAGA_DOCUMENTS_DATE_RANGE');
    await expect(readSagaDocuments(dumpFolder, { from: '2026-02-29' })).rejects.toThrow(
      'SAGA_DOCUMENTS_DATE_RANGE',
    );
    await expect(readSagaDocuments(dumpFolder, { asOf: '2026-02-29' })).rejects.toThrow(
      'SAGA_DOCUMENTS_DATE_RANGE',
    );
  });
});

describe('readSagaDocuments checks and findings', () => {
  test('reports all eleven finding kinds with code, table and id, and never a name or amount', async () => {
    const secretPartner = 'Partener Secret Confidențial SRL';
    const secretNumber = 'FAC-SECRET-998877';

    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // 101: INVOICE_WITHOUT_LINES + BOOKING_NOTE_MISSING (0 candidate notes)
        purchaseRow({
          ID_INTRARE: '101',
          NR_INTRARE: secretNumber,
          DENUMIRE: secretPartner,
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        // 102: HEADER_TOTALS_MISMATCH + BOOKING_TOTAL_MISMATCH + NOTE_MISSING_IN_REGISTRU (note 701)
        purchaseRow({
          ID_INTRARE: '102',
          NR_INTRARE: 'FZ-102',
          DENUMIRE: secretPartner,
          BAZA_TVA: '201.00',
          TVA: '42.01',
          TOTAL: '243.01',
          NEACHITAT: '0.00',
        }),
        // 103: INVOICE_ID_OVERLAP (with IESIRI 103) + shared note 702 mismatch
        purchaseRow({
          ID_INTRARE: '103',
          NR_INTRARE: 'FZ-103',
          DENUMIRE: secretPartner,
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '0.00',
        }),
        // 104: UNPARSEABLE_VALUE (bad DATA_DOC & BAZA_TVA) + shared note 702 mismatch
        purchaseRow({
          ID_INTRARE: '104',
          NR_INTRARE: 'FZ-104',
          DENUMIRE: secretPartner,
          DATA_DOC: '2026-02-29',
          BAZA_TVA: 'not-a-decimal',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '0.00',
        }),
        // 105: BOOKING_NOTE_AMBIGUOUS (two notes 805A & 805B on same day/number/account with same net 121.00)
        purchaseRow({
          ID_INTRARE: '105',
          NR_INTRARE: 'FZ-AMB',
          DENUMIRE: secretPartner,
          DATA: '2026-02-12',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        // 106: BOOKING_NOTE_MISSING when >1 candidate notes exist on same day/number/account, none matching total 363.00
        purchaseRow({
          ID_INTRARE: '106',
          NR_INTRARE: 'FZ-AMB',
          DENUMIRE: secretPartner,
          DATA: '2026-02-12',
          BAZA_TVA: '300.00',
          TVA: '63.00',
          TOTAL: '363.00',
          NEACHITAT: '363.00',
        }),
        // 107: SETTLEMENT_TOTAL_MISMATCH (unlinked negative invoice with NEACHITAT = 0.00 is NOT exempt)
        purchaseRow({
          ID_INTRARE: '107',
          NR_INTRARE: 'FZ-UNLINKED-NEG',
          DENUMIRE: secretPartner,
          BAZA_TVA: '-100.00',
          TVA: '-21.00',
          TOTAL: '-121.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({ ID_U: '502', ID_INTRARE: '102' }),
        purchaseLineRow({
          ID_U: '503',
          ID_INTRARE: '103',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '504',
          ID_INTRARE: '104',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '505',
          ID_INTRARE: '105',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '506',
          ID_INTRARE: '106',
          VALOARE: '300.00',
          TVA_DED: '63.00',
          TOTAL: '363.00',
        }),
        purchaseLineRow({
          ID_U: '507',
          ID_INTRARE: '107',
          CANTITATE: '-1.000',
          VALOARE: '-100.00',
          TVA_DED: '-21.00',
          TOTAL: '-121.00',
        }),
        // Orphan purchase line
        purchaseLineRow({ ID_U: '599', ID_INTRARE: '999', DENUMIRE: secretPartner }),
      ],
      IESIRI: [
        // Collides with INTRARI 103 + SETTLEMENT_TOTAL_MISMATCH (NEACHITAT 50.00 + 121.00 != 121.00)
        saleRow({
          ID_IESIRE: '103',
          NR_IESIRE: secretNumber,
          DENUMIRE: secretPartner,
          DATA: '2026-03-18',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '50.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '603',
          ID_IESIRE: '103',
          CANTITATE: '1.000',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        // Orphan sale line
        saleLineRow({ ID_U: '699', ID_IESIRE: '888', DENUMIRE: secretPartner }),
      ],
      NOTE_FACTURI: [
        // Note 701 missing from REGISTRU
        noteRow({ ID_NOTA: '701', ID_FACTURA: '102', SUMA: '243.01', PK: '1' }),
        // Shared note 702 claims to settle 121.00 + 121.00 = 242.00 across 103 & 104,
        // while REGISTRU note 702 only moves 150.00 on their partner accounts!
        noteRow({ ID_NOTA: '702', ID_FACTURA: '103', SUMA: '121.00', PK: '2' }),
        noteRow({ ID_NOTA: '702', ID_FACTURA: '104', SUMA: '121.00', PK: '3' }),
      ],
      REGISTRU: [
        // Booking note for 102 with wrong amount (200.00 != 243.01) -> BOOKING_TOTAL_MISMATCH
        registruRow({ ID_NOTA: '802', NDP: 'FZ-102', SUMA: '200.00', PK: '1' }),
        registruRow({ ID_NOTA: '803', NDP: 'FZ-103', SUMA: '121.00', PK: '2' }),
        registruRow({ ID_NOTA: '804', NDP: 'FZ-104', SUMA: '121.00', PK: '3' }),
        // Two identical candidates for 105 (and neither matches 106's 363.00)
        registruRow({
          ID_NOTA: '805A',
          NDP: 'FZ-AMB',
          DATA: '2026-02-12',
          SUMA: '121.00',
          PK: '4',
        }),
        registruRow({
          ID_NOTA: '805B',
          NDP: 'FZ-AMB',
          DATA: '2026-02-12',
          SUMA: '121.00',
          PK: '5',
        }),
        registruRow({ ID_NOTA: '807', NDP: 'FZ-UNLINKED-NEG', SUMA: '-121.00', PK: '6' }),
        registruRow({
          ID_NOTA: '813',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: secretNumber,
          DATA: '2026-03-18',
          FEL_D: 'Iesiri',
          SUMA: '121.00',
          PK: '7',
        }),
        // Shared payment note 702 moves only 100.00 on 401.00012 + 50.00 on 4111.00007 = 150.00 < 242.00
        registruRow({
          ID_NOTA: '702',
          CONT_D: '401.00012',
          CONT_C: '5121',
          FEL_D: 'Banca',
          SUMA: '100.00',
          PK: '8',
        }),
        registruRow({
          ID_NOTA: '702',
          CONT_D: '5121',
          CONT_C: '4111.00007',
          FEL_D: 'Banca',
          SUMA: '50.00',
          PK: '9',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder);
    expect(Object.keys(model.notes)).toEqual(['702', '802', '803', '804', '807', '813']);
    const observedCodes = new Set(model.findings.map((finding) => finding.code));
    expect([...observedCodes].sort()).toEqual([...sagaDocumentFindingCodes].sort());

    expect(model.findings).toEqual(
      expect.arrayContaining([
        { code: 'LINE_MISSING_INVOICE', table: 'INTR_DET', id: '599', invoiceId: '999' },
        { code: 'LINE_MISSING_INVOICE', table: 'IES_DET', id: '699', invoiceId: '888' },
        { code: 'INVOICE_WITHOUT_LINES', table: 'INTRARI', id: '101' },
        { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '101' },
        { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '106' },
        { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'INTRARI', id: '105' },
        { code: 'BOOKING_TOTAL_MISMATCH', table: 'INTRARI', id: '102' },
        {
          code: 'HEADER_TOTALS_MISMATCH',
          table: 'INTRARI',
          id: '102',
          fields: ['base', 'vat', 'total'],
        },
        { code: 'SETTLEMENT_TOTAL_MISMATCH', table: 'INTRARI', id: '107' },
        { code: 'SETTLEMENT_TOTAL_MISMATCH', table: 'IESIRI', id: '103' },
        { code: 'SETTLEMENT_NOTE_SHARED_MISMATCH', table: 'NOTE_FACTURI', id: '702' },
        { code: 'NOTE_MISSING_IN_REGISTRU', table: 'NOTE_FACTURI', id: '701' },
        { code: 'INVOICE_ID_OVERLAP', table: 'IESIRI', id: '103' },
        { code: 'UNPARSEABLE_VALUE', table: 'INTRARI', id: '104', column: 'DATA_DOC' },
        { code: 'UNPARSEABLE_VALUE', table: 'INTRARI', id: '104', column: 'BAZA_TVA' },
      ]),
    );

    const serializedFindings = JSON.stringify(model.findings);
    expect(serializedFindings).not.toContain(secretPartner);
    expect(serializedFindings).not.toContain(secretNumber);
    expect(serializedFindings).not.toContain('243.01');
    expect(serializedFindings).not.toContain('363.00');
    expect(serializedFindings).not.toContain('not-a-decimal');
  });

  test('exact decimal comparison accepts differing trailing zeroes and rejects schema or row-count tampering', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '10',
          NR_INTRARE: 'FZ-10',
          BAZA_TVA: '100.0',
          TVA: '21.00',
          TOTAL: '121',
          NEACHITAT: '0',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '10',
          VALOARE: '60.000',
          TVA_DED: '12.60',
          TOTAL: '72.600',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '10',
          VALOARE: '40',
          TVA_DED: '8.4',
          TOTAL: '48.40',
        }),
      ],
      NOTE_FACTURI: [noteRow({ ID_NOTA: '90', ID_FACTURA: '10', SUMA: '121.00' })],
      REGISTRU: [
        registruRow({ ID_NOTA: '80', NDP: 'FZ-10', SUMA: '121.000', PK: '1' }),
        registruRow({
          ID_NOTA: '90',
          CONT_D: '401.00012',
          CONT_C: '5121',
          FEL_D: 'Banca',
          SUMA: '121.00',
          PK: '2',
        }),
      ],
    });

    const clean = await readSagaDocuments(dumpFolder);
    expect(clean.findings).toEqual([]);

    await writeFile(join(dumpFolder, 'REGISTRU.jsonl'), '', 'utf8');
    await expect(readSagaDocuments(dumpFolder)).rejects.toThrow('SAGA_DOCUMENTS_ROW_COUNT');

    const schema = JSON.parse(await readFile(join(dumpFolder, 'schema.json'), 'utf8'));
    schema.tables = schema.tables.slice(0, 3);
    await writeFile(join(dumpFolder, 'schema.json'), JSON.stringify(schema), 'utf8');
    await expect(readSagaDocuments(dumpFolder)).rejects.toThrow('SAGA_DOCUMENTS_SCHEMA');
  });
});

describe('saga-documents CLI', () => {
  test('prints counts only, supports --as-of, never leaks names, numbers, amounts or fiscal codes, and writes --out under .private', async () => {
    const data = richSyntheticDataset();
    // Inject private-looking tokens into EVERY bounded bucket (TIP, TVAI, TIP_O, TIP_DED,
    // TVA_ART, IS_STORN, lineAccountPrefix3, class-5 payment synthetic, and other account pairs)
    // to ensure removing any bucket bound leaks a forbidden value and fails this test.
    data.INTRARI!.push(
      purchaseRow({
        ID_INTRARE: '1003',
        NR_INTRARE: 'FZ-PRIVAT-778899',
        COD: 'RO90000006',
        DENUMIRE: 'Furnizor Privat Ascuns SRL',
        DATA: '2026-02-22',
        TVAI: 'TVAI-SECRET-11',
        TIP: 'Nume Privat In Tip',
        TIP_O: 'FAC-90000004',
        BAZA_TVA: '500.00',
        TVA: '105.00',
        TOTAL: '605.00',
        NEACHITAT: '0.00',
        CONT_FUR: '401123',
      }),
    );
    data.INTR_DET!.push(
      purchaseLineRow({
        ID_U: '5004',
        ID_INTRARE: '1003',
        TVA_ART: '98765.43',
        CANTITATE: '1.000',
        PRET_UNITAR: '500.0000',
        VALOARE: '500.00',
        TVA_DED: '105.00',
        TOTAL: '605.00',
        CONT: 'SECRET-CONT-99',
        TIP_DED: 'DED-SECRET-22',
        PK: '4',
      }),
    );
    data.IESIRI!.push(
      saleRow({
        ID_IESIRE: '2002',
        NR_IESIRE: 'IES-PRIVAT-445566',
        COD: 'RO90000004',
        DENUMIRE: 'Societate Privata Secreta SA',
        DATA: '2025-11-05',
        TIP: 'C',
        TIP_O: '007',
        BAZA_TVA: '7654.32',
        TVA: '1607.41',
        TOTAL: '9261.73',
        NEACHITAT: '9261.73',
      }),
    );
    data.IES_DET!.push(
      saleLineRow({
        ID_U: '6003',
        ID_IESIRE: '2002',
        VALOARE: '7654.32',
        TVA_DED: '1607.41',
        TOTAL: '9261.73',
        CONT: '4111.SECRET',
      }),
    );
    data.NOTE_FACTURI!.push(
      // Undotted 6-digit class-5 account (512177) + secret IS_STORN token.
      noteRow({
        ID_NOTA: '9005',
        ID_FACTURA: '1003',
        DATA: '2026-02-24',
        SUMA: '300.00',
        IS_STORN: 'STORN-SECRET-33',
        PK: '5',
      }),
      // Undotted 6-digit account pair (401123=462345) in an 'other' settlement.
      noteRow({
        ID_NOTA: '9006',
        ID_FACTURA: '1003',
        DATA: '2026-02-25',
        SUMA: '305.00',
        IS_STORN: '0',
        PK: '6',
      }),
    );
    data.REGISTRU!.push(
      registruRow({
        ID_NOTA: '8004',
        CONT_D: '628',
        CONT_C: '401123',
        SUMA: '605.00',
        DATA: '2026-02-22',
        NDP: 'FZ-PRIVAT-778899',
        FEL_D: 'Intrari',
        PK: '14',
      }),
      registruRow({
        ID_NOTA: '9005',
        CONT_D: '401123',
        CONT_C: '512177',
        SUMA: '300.00',
        DATA: '2026-02-24',
        NDP: 'OP-SECRET-55',
        FEL_D: 'Banca',
        PK: '15',
      }),
      registruRow({
        ID_NOTA: '9006',
        CONT_D: '401123',
        CONT_C: '462345',
        SUMA: '305.00',
        DATA: '2026-02-25',
        NDP: 'COMP-SECRET-66',
        FEL_D: '',
        PK: '16',
      }),
    );
    await writeSyntheticDump(dumpFolder, data);

    const outRel = '.private/saga-docs/synthetic.json';
    const result = await runCli([dumpFolder, '--as-of', '2026-02-28', '--out', outRel]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');

    const summary = JSON.parse(result.stdout);
    expect(summary).toEqual({
      range: { from: null, to: null },
      asOf: '2026-02-28',
      totals: {
        purchase: { invoices: 3, lines: 4 },
        sale: { invoices: 2, lines: 3 },
      },
      byDirectionAndYear: {
        purchase: { '2026': { invoices: 3, lines: 4 } },
        sale: {
          '2025': { invoices: 1, lines: 1 },
          '2026': { invoices: 1, lines: 2 },
        },
      },
      bookingCoverage: {
        totals: {
          purchase: { one: 3, zeroTotalWithoutNote: 0, missing: 0, ambiguous: 0 },
          sale: { one: 1, zeroTotalWithoutNote: 0, missing: 1, ambiguous: 0 },
        },
        byDirectionAndYear: {
          purchase: {
            '2026': { one: 3, zeroTotalWithoutNote: 0, missing: 0, ambiguous: 0 },
          },
          sale: {
            '2025': { one: 0, zeroTotalWithoutNote: 0, missing: 1, ambiguous: 0 },
            '2026': { one: 1, zeroTotalWithoutNote: 0, missing: 0, ambiguous: 0 },
          },
        },
      },
      settlements: {
        total: 4,
        byKind: { payment: 3, storno: 0, other: 1 },
        stornoUnresolved: 0,
        paymentsByClass5Synthetic: { '5121': 2, '<other>': 1 },
        otherByAccountPair: { '<other>=<other>': 1 },
        byStorno: { '0': 3, '<other>': 1 },
      },
      settlementsAfterAsOf: {
        total: 2,
        byKind: { payment: 1, storno: 0, other: 1 },
        stornoUnresolved: 0,
        paymentsByClass5Synthetic: { '5121': 1 },
        otherByAccountPair: { '4551=4111': 1 },
        byStorno: { '0': 2 },
      },
      invoiceSettlementStatus: {
        unsettled: 1,
        partlySettled: 1,
        settled: 2,
        overpaid: 0,
        settledAsStorno: 0,
        bookedAfterAsOf: 1,
        unparseable: 0,
      },
      sharedNotes: {
        distinctSettlementNotes: 6,
        sharedNotes: 0,
        settlementRowsInSharedNotes: 0,
      },
      distributions: {
        TIP: { '': 1, '<other>': 1, C: 3 },
        TVAI: { '0': 3, '1': 1, '<other>': 1 },
        TIP_O: { '001': 2, '007': 2, '<other>': 1 },
        TIP_DED: { '': 2, '<other>': 1, I: 1 },
        TVA_ART: { '11': 1, '21': 5, '<other>': 1 },
        IS_STORN: { '0': 5, '<other>': 1 },
        lineAccountPrefix3: { '411': 1, '602': 2, '628': 1, '704': 2, '<other>': 1 },
      },
      joinCoverage: {
        invoicesTotal: 5,
        invoicesSkippedNullBookingDate: { purchase: 0, sale: 0 },
        invoicesWithLines: 5,
        invoicesWithoutLines: 0,
        invoicesWithBooking: 4,
        invoicesZeroTotalWithoutBooking: 0,
        invoicesMissingBooking: 1,
        invoicesAmbiguousBooking: 0,
        invoicesWithSettlements: 4,
        invoicesWithoutSettlements: 1,
        linesAttached: 7,
        orphanLines: { purchase: 0, sale: 0 },
        settlementsAttached: 6,
        orphanSettlements: 0,
        distinctBookingNoteIds: 4,
        bookingNotesClaimedTwice: 0,
        distinctSettlementNoteIds: 6,
        sharedSettlementNoteIds: 0,
        settlementRowsInSharedNotes: 0,
        settlementNoteIdsInRegistru: 6,
        settlementNoteIdsMissingFromRegistru: 0,
        registruRowsTotal: 16,
      },
      findingsByCode: { BOOKING_NOTE_MISSING: 1 },
    });

    for (const forbidden of [
      'Furnizor Sintetic Unu SRL',
      'Furnizor CashTVA Sintetic SRL',
      'Furnizor Privat Ascuns SRL',
      'Client Sintetic Doi SRL',
      'Societate Privata Secreta SA',
      'Nume Privat In Tip',
      'TVAI-SECRET-11',
      'DED-SECRET-22',
      'STORN-SECRET-33',
      'SECRET-CONT-99',
      '98765.43',
      '512177',
      '401123',
      '462345',
      'FZ-SINT-2026-44',
      'FZ-TVAI-2026-09',
      'FZ-PRIVAT-778899',
      'IES-SINT-2026-88',
      'IES-PRIVAT-445566',
      'OP-101',
      'OP-119',
      'OP-SECRET-55',
      'COMP-SECRET-66',
      'RO90000002',
      '90000002',
      'RO90000003',
      '90000003',
      'RO90000004',
      '90000004',
      'RO90000005',
      '90000005',
      'RO90000006',
      '90000006',
      '401.00012',
      '401.00020',
      '4111.00007',
      '4111.SECRET',
      '5121.01',
      '353.00',
      '153.00',
      '242.00',
      '363.00',
      '605.00',
      '300.00',
      '305.00',
      '7654.32',
      '1607.41',
      '9261.73',
      '-242.00',
      '4.9755',
    ]) {
      expect(result.stdout + result.stderr).not.toContain(forbidden);
    }

    const outPath = join(workspace, outRel);
    expect((await lstat(outPath)).mode & 0o777).toBe(0o600);
    const written = JSON.parse(await readFile(outPath, 'utf8'));
    expect(written.invoices).toHaveLength(5);
    expect(summarizeSagaDocuments(written)).toEqual(summary);
  });

  test('refuses --out outside .private, symlink escapes and hardlink overwrites without leaking values', async () => {
    await writeSyntheticDump(dumpFolder, richSyntheticDataset());

    for (const invalidOut of [
      'outside.json',
      '.private/../outside.json',
      '.private-other/out.json',
      workspace,
      '.private',
    ]) {
      const res = await runCli([dumpFolder, '--out', invalidOut]);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).toBe('');
      expect(res.stderr.trim()).toBe('MAPPING_OUTPUT_OUTSIDE_PRIVATE');
    }
    expect(await readdir(workspace)).toEqual(['dump']);

    // Shared .private symlink is allowed, but nested/file symlinks below it are refused.
    const shared = join(workspace, 'shared-private');
    const escapeDir = join(workspace, 'outside-dir');
    await mkdir(shared);
    await mkdir(escapeDir);
    await writeFile(join(escapeDir, 'sentinel.json'), 'unchanged');
    await symlink(shared, join(workspace, '.private'));
    await symlink(escapeDir, join(shared, 'escape'));

    const escaped = await runCli([dumpFolder, '--out', '.private/escape/out.json']);
    expect(escaped.exitCode).toBe(1);
    expect(escaped.stdout).toBe('');
    expect(escaped.stderr.trim()).toBe('MAPPING_OUTPUT_UNSAFE');
    expect(await readdir(escapeDir)).toEqual(['sentinel.json']);

    // Atomic replacement protects pre-existing hardlinks outside .private.
    const validOut = join(shared, 'model.json');
    await link(join(escapeDir, 'sentinel.json'), validOut);
    const ok = await runCli([dumpFolder, '--out', '.private/model.json']);
    expect(ok.exitCode).toBe(0);
    expect(await readFile(join(escapeDir, 'sentinel.json'), 'utf8')).toBe('unchanged');

    // Argument validation checks flags, dates and repeats.
    expect(
      parseSagaDocumentsArguments([
        'dump',
        '--from',
        '2026-01-01',
        '--to',
        '2026-12-31',
        '--as-of',
        '2026-06-30',
        '--out',
        '.private/out.json',
      ]),
    ).toEqual({
      folder: 'dump',
      from: '2026-01-01',
      to: '2026-12-31',
      asOf: '2026-06-30',
      out: '.private/out.json',
    });
    for (const badArgs of [
      [],
      ['a', 'b'],
      ['dump', '--unknown', '1'],
      ['dump', '--out'],
      ['dump', '--from', '2026-01'],
      ['dump', '--as-of', '2026-02-29'],
      ['dump', '--as-of', '2026-03-31', '--as-of', '2026-04-30'],
      ['dump', '--from', '2026-05-01', '--to', '2026-04-01'],
      ['dump', '--out', '.private/a.json', '--out', '.private/b.json'],
    ]) {
      expect(() => parseSagaDocumentsArguments(badArgs)).toThrow('SAGA_DOCUMENTS_USAGE');
    }
  });

  test('refuses outside --out before reading a missing dump, refuses --out overlapping a .private dump, and masks uncaught errors or secret JSONL lines', async () => {
    // P2-4: outside --out, nested symlink --out, and overlapping --out with a missing dump must all fail preflight before reading dump files.
    const missingDump = join(workspace, 'missing-dump-does-not-exist');
    const preflightRes = await runCli([missingDump, '--out', 'outside.json']);
    expect(preflightRes.exitCode).toBe(1);
    expect(preflightRes.stdout).toBe('');
    expect(preflightRes.stderr).toBe('MAPPING_OUTPUT_OUTSIDE_PRIVATE\n');

    // P3-9: --out inside the dump folder (including through a symlinked .private or on a missing dump) is refused without creating folders or overwriting dump files.
    const shared = join(workspace, 'shared-private');
    const escapeOutside = join(workspace, 'escape-outside');
    await mkdir(shared, { recursive: true });
    await mkdir(escapeOutside, { recursive: true });
    await symlink(shared, join(workspace, '.private'));
    await symlink(escapeOutside, join(shared, 'escape-link'));

    const symlinkPreflight = await runCli([missingDump, '--out', '.private/escape-link/out.json']);
    expect(symlinkPreflight.exitCode).toBe(1);
    expect(symlinkPreflight.stdout).toBe('');
    expect(symlinkPreflight.stderr).toBe('MAPPING_OUTPUT_UNSAFE\n');

    const overlapPreflight = await runCli([
      '.private/missing-dump',
      '--out',
      '.private/missing-dump/out.json',
    ]);
    expect(overlapPreflight.exitCode).toBe(1);
    expect(overlapPreflight.stdout).toBe('');
    expect(overlapPreflight.stderr).toBe('SAGA_DOCUMENTS_OUTPUT_OVERLAP\n');

    const privateDumpPhysical = join(shared, 'company-dump');
    await writeSyntheticDump(privateDumpPhysical, richSyntheticDataset());
    const originalSchema = await readFile(join(privateDumpPhysical, 'schema.json'), 'utf8');

    for (const overlappingArgs of [
      ['.private/company-dump', '--out', '.private/company-dump/schema.json'],
      ['.private/company-dump', '--out', '.private/company-dump/nested/out.json'],
      ['.private/company-dump', '--out', '.private/company-dump'],
      [privateDumpPhysical, '--out', '.private/company-dump/out.json'],
    ]) {
      const overlapRes = await runCli(overlappingArgs);
      expect(overlapRes.exitCode).toBe(1);
      expect(overlapRes.stdout).toBe('');
      expect(overlapRes.stderr).toBe('SAGA_DOCUMENTS_OUTPUT_OVERLAP\n');
    }
    expect(await readFile(join(privateDumpPhysical, 'schema.json'), 'utf8')).toBe(originalSchema);
    expect((await readdir(privateDumpPhysical)).includes('nested')).toBe(false);

    // P2-4: malformed JSONL containing a secret reports strictly SAGA_DOCUMENTS_JSONL in both reader and CLI.
    await writeSyntheticDump(dumpFolder, {});
    const schema = JSON.parse(await readFile(join(dumpFolder, 'schema.json'), 'utf8'));
    schema.tables.find((t: { name: string }) => t.name === 'INTRARI').rowCount = 1;
    await writeFile(join(dumpFolder, 'schema.json'), JSON.stringify(schema), 'utf8');
    await writeFile(
      join(dumpFolder, 'INTRARI.jsonl'),
      '{"DENUMIRE":"Partener Secret Malformat SRL", broken_json: 91827.36}\n',
      'utf8',
    );

    let caughtError: unknown;
    try {
      await readSagaDocuments(dumpFolder);
    } catch (error: unknown) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(SagaDocumentsError);
    expect((caughtError as SagaDocumentsError).code).toBe('SAGA_DOCUMENTS_JSONL');
    expect((caughtError as SagaDocumentsError).message).toBe('SAGA_DOCUMENTS_JSONL');

    const jsonlCli = await runCli([dumpFolder]);
    expect(jsonlCli.exitCode).toBe(1);
    expect(jsonlCli.stdout).toBe('');
    expect(jsonlCli.stderr).toBe('SAGA_DOCUMENTS_JSONL\n');

    await writeFile(join(dumpFolder, 'INTRARI.jsonl'), '["Partener Secret Array SRL"]\n', 'utf8');
    const arrayJsonlCli = await runCli([dumpFolder]);
    expect(arrayJsonlCli.exitCode).toBe(1);
    expect(arrayJsonlCli.stdout).toBe('');
    expect(arrayJsonlCli.stderr).toBe('SAGA_DOCUMENTS_JSONL\n');

    // P2-4: CLI prints strictly SAGA_DOCUMENTS_FAILED (never String(error)) when an error lacks a code.
    let capturedOut = '';
    let capturedErr = '';
    const codeFromError = await mainSagaDocumentsCli(['any'], {
      stdout: (chunk) => {
        capturedOut += chunk;
      },
      stderr: (chunk) => {
        capturedErr += chunk;
      },
      run: async () => {
        throw new Error('SECRET_INTERNAL_FAILURE_90000099');
      },
    });
    expect(codeFromError).toBe(1);
    expect(capturedOut).toBe('');
    expect(capturedErr).toBe('SAGA_DOCUMENTS_FAILED\n');

    let capturedRawErr = '';
    const codeFromString = await mainSagaDocumentsCli(['any'], {
      stderr: (chunk) => {
        capturedRawErr += chunk;
      },
      run: async () => {
        throw 'SECRET_STRING_THROW_90000098';
      },
    });
    expect(codeFromString).toBe(1);
    expect(capturedRawErr).toBe('SAGA_DOCUMENTS_FAILED\n');
  });
});

describe('review regression and mutation coverage (P1-1 through P3-11)', () => {
  test('P1-1: summary buckets accept only 3- or 4-digit synthetics and collapse 2-digit or 5+-digit synthetics to <other>', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-1',
          CONT_FUR: '401.1',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({ ID_NOTA: '91', ID_FACTURA: '1', SUMA: '20.00', PK: '1' }),
        noteRow({ ID_NOTA: '92', ID_FACTURA: '1', SUMA: '20.00', PK: '2' }),
        noteRow({ ID_NOTA: '93', ID_FACTURA: '1', SUMA: '20.00', PK: '3' }),
        noteRow({ ID_NOTA: '94', ID_FACTURA: '1', SUMA: '20.00', PK: '4' }),
        noteRow({ ID_NOTA: '95', ID_FACTURA: '1', SUMA: '20.00', PK: '5' }),
      ],
      REGISTRU: [
        registruRow({ ID_NOTA: '81', CONT_C: '401.1', NDP: 'F-1', SUMA: '100.00', PK: '1' }),
        // 3-digit class 5 (531) -> kept
        registruRow({
          ID_NOTA: '91',
          CONT_D: '401.1',
          CONT_C: '531.01',
          SUMA: '20.00',
          FEL_D: 'Casa',
          PK: '2',
        }),
        // 2-digit class 5 (51) -> <other>
        registruRow({
          ID_NOTA: '92',
          CONT_D: '401.1',
          CONT_C: '51',
          SUMA: '20.00',
          FEL_D: 'Banca',
          PK: '3',
        }),
        // 5-digit class 5 (51219) -> <other>
        registruRow({
          ID_NOTA: '93',
          CONT_D: '401.1',
          CONT_C: '51219',
          SUMA: '20.00',
          FEL_D: 'Banca',
          PK: '4',
        }),
        // 3- and 4-digit pair (401=4551) -> kept
        registruRow({
          ID_NOTA: '94',
          CONT_D: '401.1',
          CONT_C: '4551.01',
          SUMA: '20.00',
          FEL_D: '',
          PK: '5',
        }),
        // 2-digit and 5-digit pair (40=46234) -> <other>=<other>
        registruRow({
          ID_NOTA: '95',
          CONT_D: '40',
          CONT_C: '46234',
          SUMA: '20.00',
          FEL_D: '',
          PK: '6',
        }),
      ],
    });

    const summary = summarizeSagaDocuments(await readSagaDocuments(dumpFolder));
    expect(summary.settlements.paymentsByClass5Synthetic).toEqual({
      '531': 1,
      '<other>': 2,
    });
    expect(summary.settlements.otherByAccountPair).toEqual({
      '401=4551': 1,
      '<other>=<other>': 1,
    });
  });

  test('P2-2 and P3-7: --as-of handles null or unparseable settlement dates, excludes post-as-of invoices as bookedAfterAsOf, and does not settle via post-as-of storno links', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // 1: booked <= asOf, settlement has DATA: null -> unpaidAsOf = null (unparseable) + finding
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-NULL-SDATE',
          DATA: '2026-03-05',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '0.00',
        }),
        // 2: booked <= asOf, settlement has invalid DATA -> unpaidAsOf = null (unparseable) + single finding
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'F-BAD-SDATE',
          DATA: '2026-03-06',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '0.00',
        }),
        // 3: booked AFTER asOf (2026-04-10 > 2026-03-31) -> unpaidAsOf = null, counted in bookedAfterAsOf
        purchaseRow({
          ID_INTRARE: '3',
          NR_INTRARE: 'F-AFTER-ASOF',
          DATA: '2026-04-10',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '3',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
      ],
      IESIRI: [
        // 10: positive sale booked 2026-03-10, offset by storno link dated 2026-04-04 (> asOf)
        saleRow({
          ID_IESIRE: '10',
          NR_IESIRE: 'S-POS-10',
          DATA: '2026-03-10',
          BAZA_TVA: '500.00',
          TVA: '105.00',
          TOTAL: '605.00',
          NEACHITAT: '363.00',
        }),
        // 11: negative storno sale booked 2026-03-25 (<= asOf), while the storno link is dated 2026-04-04 (> asOf)!
        saleRow({
          ID_IESIRE: '11',
          NR_IESIRE: 'S-NEG-11',
          DATA: '2026-03-25',
          BAZA_TVA: '-200.00',
          TVA: '-42.00',
          TOTAL: '-242.00',
          NEACHITAT: '0.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '10',
          ID_IESIRE: '10',
          CANTITATE: '5.000',
          VALOARE: '500.00',
          TVA_DED: '105.00',
          TOTAL: '605.00',
        }),
        saleLineRow({
          ID_U: '11',
          ID_IESIRE: '11',
          CANTITATE: '-2.000',
          VALOARE: '-200.00',
          TVA_DED: '-42.00',
          TOTAL: '-242.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({ ID_NOTA: '901', ID_FACTURA: '1', DATA: null, SUMA: '121.00', PK: '1' }),
        noteRow({
          ID_NOTA: '902',
          ID_FACTURA: '2',
          DATA: '2026-02-99',
          SUMA: '121.00',
          PK: '2',
        }),
        noteRow({
          ID_NOTA: '811',
          ID_FACTURA: '10',
          DATA: '2026-04-04',
          SUMA: '242.00',
          IS_STORN: '1',
          PK: '3',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '801',
          NDP: 'F-NULL-SDATE',
          DATA: '2026-03-05',
          SUMA: '121.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '802',
          NDP: 'F-BAD-SDATE',
          DATA: '2026-03-06',
          SUMA: '121.00',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '803',
          NDP: 'F-AFTER-ASOF',
          DATA: '2026-04-10',
          SUMA: '121.00',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '901',
          CONT_D: '401.00012',
          CONT_C: '5121',
          FEL_D: 'Banca',
          SUMA: '121.00',
          PK: '4',
        }),
        registruRow({
          ID_NOTA: '902',
          CONT_D: '401.00012',
          CONT_C: '5121',
          FEL_D: 'Banca',
          SUMA: '121.00',
          PK: '5',
        }),
        registruRow({
          ID_NOTA: '810',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: 'S-POS-10',
          DATA: '2026-03-10',
          FEL_D: 'Iesiri',
          SUMA: '605.00',
          PK: '6',
        }),
        registruRow({
          ID_NOTA: '811',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: 'S-NEG-11',
          DATA: '2026-03-25',
          FEL_D: 'Iesiri',
          SUMA: '-242.00',
          PK: '7',
        }),
      ],
    });

    const asOfMarch = await readSagaDocuments(dumpFolder, { asOf: '2026-03-31' });
    expect(asOfMarch.findings).toEqual([
      { code: 'UNPARSEABLE_VALUE', table: 'NOTE_FACTURI', id: '901', column: 'DATA' },
      { code: 'UNPARSEABLE_VALUE', table: 'NOTE_FACTURI', id: '902', column: 'DATA' },
    ]);

    const byId = new Map(asOfMarch.invoices.map((inv) => [inv.id, inv]));
    expect(byId.get('1')!.unpaidAsOf).toBeNull();
    expect(byId.get('2')!.unpaidAsOf).toBeNull();
    expect(byId.get('3')!.unpaidAsOf).toBeNull();
    // Positive sale 10 and negative storno 11 are both unsettled as of 2026-03-31 because link 811 is dated 2026-04-04.
    expect(byId.get('10')!.unpaidAsOf).toBe('605.00');
    expect(byId.get('11')!.settledAsStorno).toBe(false);
    expect(byId.get('11')!.unpaidAsOf).toBe('-242.00');

    const marchSummary = summarizeSagaDocuments(asOfMarch);
    expect(marchSummary.invoiceSettlementStatus).toEqual({
      unsettled: 2,
      partlySettled: 0,
      settled: 0,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 1,
      unparseable: 2,
    });

    // As of 2026-04-04, the storno link settles 11 as settledAsStorno and partly settles 10, while 3 (2026-04-10) remains bookedAfterAsOf.
    const asOfApril4 = await readSagaDocuments(dumpFolder, { asOf: '2026-04-04' });
    const byIdApril4 = new Map(asOfApril4.invoices.map((inv) => [inv.id, inv]));
    expect(byIdApril4.get('10')!.unpaidAsOf).toBe('363.00');
    expect(byIdApril4.get('11')!.settledAsStorno).toBe(true);
    expect(byIdApril4.get('11')!.unpaidAsOf).toBe('0.00');
    expect(summarizeSagaDocuments(asOfApril4).invoiceSettlementStatus).toEqual({
      unsettled: 0,
      partlySettled: 1,
      settled: 0,
      overpaid: 0,
      settledAsStorno: 1,
      bookedAfterAsOf: 1,
      unparseable: 2,
    });
  });

  test('P2-3, P3-6, P3-8 and P3-11: skips blank numbers and empty NDP, counts filtered null booking dates, counts stornoUnresolved, preserves unparseable TVAINC/TVA_P, and does not wrap row-handler bugs as SAGA_DOCUMENTS_READ', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // Blank number must not match REGISTRU row with empty NDP.
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: '   ',
          DATA: '2026-02-10',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '0.00',
        }),
        // Null number must not match REGISTRU row with null NDP.
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: null,
          DATA: '2026-02-10',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        // Null booking date skipped on a filtered run -> counted in invoicesSkippedNullBookingDate.purchase.
        purchaseRow({
          ID_INTRARE: '3',
          NR_INTRARE: 'F-NULL-BDATE',
          DATA: null,
          BAZA_TVA: '50.00',
          TVA: '0.00',
          TOTAL: '50.00',
          NEACHITAT: '50.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '3',
          TVA_ART: '0',
          VALOARE: '50.00',
          TVA_DED: '0.00',
          TOTAL: '50.00',
        }),
      ],
      IESIRI: [
        saleRow({
          ID_IESIRE: '10',
          NR_IESIRE: 'S-NULL-BDATE',
          DATA: '   ',
          BAZA_TVA: '50.00',
          TVA: '0.00',
          TOTAL: '50.00',
          NEACHITAT: '50.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '10',
          ID_IESIRE: '10',
          TVA_ART: '0',
          CANTITATE: '1.000',
          VALOARE: '50.00',
          TVA_DED: '0.00',
          TOTAL: '50.00',
        }),
      ],
      NOTE_FACTURI: [
        // Unresolved storno link (IS_STORN = '1' with no matching negative invoice) + unparseable TVAINC & TVA_P.
        noteRow({
          ID_NOTA: '950',
          ID_FACTURA: '1',
          DATA: '2026-02-15',
          SUMA: '121.00',
          TVAINC: '12,34  ',
          TVA_P: 'tva-invalid',
          IS_STORN: '1',
          PK: '1',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '850',
          NDP: '   ',
          DATA: '2026-02-10',
          FEL_D: 'Intrari',
          SUMA: '121.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '851',
          NDP: null,
          DATA: '2026-02-10',
          FEL_D: 'Intrari',
          SUMA: '121.00',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '950',
          CONT_D: '6022',
          CONT_C: '401.00012',
          NDP: 'STORNO-EXT',
          DATA: '2026-02-15',
          FEL_D: 'Intrari',
          SUMA: '-121.00',
          PK: '3',
        }),
      ],
    });

    const filtered = await readSagaDocuments(dumpFolder, {
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(filtered.invoices.map((inv) => inv.id)).toEqual(['1', '2']);
    expect(filtered.invoices[0]!.booking).toBeNull();
    expect(filtered.invoices[1]!.booking).toBeNull();
    expect(filtered.joinCoverage.invoicesSkippedNullBookingDate).toEqual({
      purchase: 1,
      sale: 1,
    });

    // P3-11: raw TVAINC and TVA_P values are retained even when unparseable.
    const stornoSettlement = filtered.invoices[0]!.settlements[0]!;
    expect(stornoSettlement).toMatchObject({
      kind: 'storno',
      stornoInvoiceId: null,
      tvainc: '12,34',
      tvaP: 'tva-invalid',
    });
    expect(filtered.findings).toEqual([
      { code: 'UNPARSEABLE_VALUE', table: 'NOTE_FACTURI', id: '950', column: 'TVAINC' },
      { code: 'UNPARSEABLE_VALUE', table: 'NOTE_FACTURI', id: '950', column: 'TVA_P' },
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '1' },
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '2' },
    ]);

    // P3-8: unresolved storno links are counted in stornoUnresolved.
    const summary = summarizeSagaDocuments(filtered);
    expect(summary.settlements.byKind.storno).toBe(1);
    expect(summary.settlements.stornoUnresolved).toBe(1);

    // P3-11: an unexpected exception inside a row handler propagates directly rather than SAGA_DOCUMENTS_READ.
    await expect(
      readTableRows(dumpFolder, 'INTRARI', 3, () => {
        throw new TypeError('unexpected handler bug');
      }),
    ).rejects.toThrow(TypeError);
  });

  test('P3-5: catches all eight rule mutations (booking partner account and DATA, storno IS_STORN and negativity, 0.10 + 0.20 = 0.30 exactness, shared-note surplus, direct payment partner link, and two-sided 442 vatRows)', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // 1 (P3-5a): single candidate note has matching NDP, DATA, and SUMA, but different supplier account -> must NOT book.
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-PARTNER-COND',
          DATA: '2026-05-20',
          CONT_FUR: '401.00001',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        // 2 (P3-5b): single candidate note has matching NDP, CONT_FUR, and SUMA, but different DATA -> must NOT book.
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'F-DATE-COND',
          DATA: '2026-05-20',
          CONT_FUR: '401.00001',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '121.00',
        }),
        // 3 & 4 (P3-5d & P3-5e): 0.10 + 0.20 = 0.30 exact decimal sums across lines, booking rows, settlements, and a shared note moving 1.00 (> 0.30 settled, no shared mismatch).
        purchaseRow({
          ID_INTRARE: '3',
          NR_INTRARE: 'F-EXACT-30',
          DATA: '2026-05-20',
          CONT_FUR: '401.00012',
          BAZA_TVA: '0.30',
          TVA: '0.00',
          TOTAL: '0.30',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '4',
          NR_INTRARE: 'F-SHARED-20',
          DATA: '2026-05-20',
          CONT_FUR: '401.00012',
          BAZA_TVA: '0.20',
          TVA: '0.00',
          TOTAL: '0.20',
          NEACHITAT: '0.00',
        }),
        // 5 (P3-5f): note with 401.00012/462 and 462/5121 must be 'other', not 'payment'.
        purchaseRow({
          ID_INTRARE: '5',
          NR_INTRARE: 'F-INDIRECT-462',
          DATA: '2026-05-20',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
        // 6 (P3-5h): cash-VAT payment note also carrying bank fee 627/5121 and one-sided 4423/5121 -> vatRows only takes 4426/4428.01.
        purchaseRow({
          ID_INTRARE: '6',
          NR_INTRARE: 'F-VATROWS',
          DATA: '2026-05-20',
          CONT_FUR: '401.00020',
          TVAI: '1',
          BAZA_TVA: '200.00',
          TVA: '42.00',
          TOTAL: '242.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
        }),
        purchaseLineRow({
          ID_U: '31',
          ID_INTRARE: '3',
          TVA_ART: '0',
          VALOARE: '0.10',
          TVA_DED: '0.00',
          TOTAL: '0.10',
        }),
        purchaseLineRow({
          ID_U: '32',
          ID_INTRARE: '3',
          TVA_ART: '0',
          VALOARE: '0.20',
          TVA_DED: '0.00',
          TOTAL: '0.20',
        }),
        purchaseLineRow({
          ID_U: '41',
          ID_INTRARE: '4',
          TVA_ART: '0',
          VALOARE: '0.20',
          TVA_DED: '0.00',
          TOTAL: '0.20',
        }),
        purchaseLineRow({
          ID_U: '51',
          ID_INTRARE: '5',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '61',
          ID_INTRARE: '6',
          VALOARE: '200.00',
          TVA_DED: '42.00',
          TOTAL: '242.00',
        }),
      ],
      IESIRI: [
        // 10 & 11 (P3-5c): IS_STORN = '0' pointing at negative invoice 11's booking note must NOT classify as storno or exempt 11.
        saleRow({
          ID_IESIRE: '10',
          NR_IESIRE: 'S-NOSTORN-POS',
          DATA: '2026-05-20',
          BAZA_TVA: '500.00',
          TVA: '0.00',
          TOTAL: '500.00',
          NEACHITAT: '300.00',
        }),
        saleRow({
          ID_IESIRE: '11',
          NR_IESIRE: 'S-NOSTORN-NEG',
          DATA: '2026-05-20',
          BAZA_TVA: '-200.00',
          TVA: '0.00',
          TOTAL: '-200.00',
          NEACHITAT: '0.00',
        }),
        // 12 & 13 (P3-5g): IS_STORN = '1' pointing at POSITIVE invoice 13's booking note must NOT resolve stornoInvoiceId or exempt 13.
        saleRow({
          ID_IESIRE: '12',
          NR_IESIRE: 'S-BADTARGET-HOST',
          DATA: '2026-05-20',
          BAZA_TVA: '500.00',
          TVA: '0.00',
          TOTAL: '500.00',
          NEACHITAT: '300.00',
        }),
        saleRow({
          ID_IESIRE: '13',
          NR_IESIRE: 'S-BADTARGET-POS',
          DATA: '2026-05-20',
          BAZA_TVA: '200.00',
          TVA: '0.00',
          TOTAL: '200.00',
          NEACHITAT: '0.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '10',
          ID_IESIRE: '10',
          TVA_ART: '0',
          CANTITATE: '5.000',
          VALOARE: '500.00',
          TVA_DED: '0.00',
          TOTAL: '500.00',
        }),
        saleLineRow({
          ID_U: '11',
          ID_IESIRE: '11',
          TVA_ART: '0',
          CANTITATE: '-2.000',
          VALOARE: '-200.00',
          TVA_DED: '0.00',
          TOTAL: '-200.00',
        }),
        saleLineRow({
          ID_U: '12',
          ID_IESIRE: '12',
          TVA_ART: '0',
          CANTITATE: '5.000',
          VALOARE: '500.00',
          TVA_DED: '0.00',
          TOTAL: '500.00',
        }),
        saleLineRow({
          ID_U: '13',
          ID_IESIRE: '13',
          TVA_ART: '0',
          CANTITATE: '2.000',
          VALOARE: '200.00',
          TVA_DED: '0.00',
          TOTAL: '200.00',
        }),
      ],
      NOTE_FACTURI: [
        // 3 settled by 0.10 (note 931) + 0.20 (shared note 932); 4 settled by 0.20 (shared note 932).
        // Shared note 932 settles 0.20 + 0.20 = 0.40 while moving 1.00 on 401.00012 (settled < moved -> valid!).
        noteRow({
          ID_NOTA: '931',
          ID_FACTURA: '3',
          DATA: '2026-05-25',
          SUMA: '0.10',
          IS_STORN: '0',
          PK: '1',
        }),
        noteRow({
          ID_NOTA: '932',
          ID_FACTURA: '3',
          DATA: '2026-05-26',
          SUMA: '0.20',
          IS_STORN: '0',
          PK: '2',
        }),
        noteRow({
          ID_NOTA: '932',
          ID_FACTURA: '4',
          DATA: '2026-05-26',
          SUMA: '0.20',
          IS_STORN: '0',
          PK: '3',
        }),
        // 5 settled by note 950 (401.00012/462 + 462/5121 -> must be 'other').
        noteRow({
          ID_NOTA: '950',
          ID_FACTURA: '5',
          DATA: '2026-05-25',
          SUMA: '100.00',
          IS_STORN: '0',
          PK: '4',
        }),
        // 6 settled by note 960 (payment + 4426/4428.01 + 627/5121 + 4423/5121).
        noteRow({
          ID_NOTA: '960',
          ID_FACTURA: '6',
          DATA: '2026-05-25',
          SUMA: '242.00',
          IS_STORN: '0',
          PK: '5',
        }),
        // 10 linked to 11's booking note 811 with IS_STORN = '0' (not '1').
        noteRow({
          ID_NOTA: '811',
          ID_FACTURA: '10',
          DATA: '2026-05-20',
          SUMA: '200.00',
          IS_STORN: '0',
          PK: '6',
        }),
        // 12 linked to positive invoice 13's booking note 813 with IS_STORN = '1'.
        noteRow({
          ID_NOTA: '813',
          ID_FACTURA: '12',
          DATA: '2026-05-20',
          SUMA: '200.00',
          IS_STORN: '1',
          PK: '7',
        }),
      ],
      REGISTRU: [
        // Wrong supplier account for purchase 1
        registruRow({
          ID_NOTA: '801',
          CONT_C: '401.99999',
          NDP: 'F-PARTNER-COND',
          DATA: '2026-05-20',
          FEL_D: 'Intrari',
          SUMA: '121.00',
          PK: '1',
        }),
        // Wrong booking date for purchase 2
        registruRow({
          ID_NOTA: '802',
          CONT_C: '401.00001',
          NDP: 'F-DATE-COND',
          DATA: '2026-05-21',
          FEL_D: 'Intrari',
          SUMA: '121.00',
          PK: '2',
        }),
        // Booking note for purchase 3: 0.10 + 0.20 = 0.30
        registruRow({
          ID_NOTA: '803',
          CONT_C: '401.00012',
          NDP: 'F-EXACT-30',
          DATA: '2026-05-20',
          FEL_D: 'Intrari',
          SUMA: '0.10',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '803',
          CONT_C: '401.00012',
          NDP: 'F-EXACT-30',
          DATA: '2026-05-20',
          FEL_D: 'Intrari',
          SUMA: '0.20',
          PK: '4',
        }),
        registruRow({
          ID_NOTA: '804',
          CONT_C: '401.00012',
          NDP: 'F-SHARED-20',
          DATA: '2026-05-20',
          FEL_D: 'Intrari',
          SUMA: '0.20',
          PK: '5',
        }),
        registruRow({
          ID_NOTA: '805',
          CONT_C: '401.00012',
          NDP: 'F-INDIRECT-462',
          DATA: '2026-05-20',
          FEL_D: 'Intrari',
          SUMA: '100.00',
          PK: '6',
        }),
        registruRow({
          ID_NOTA: '806',
          CONT_C: '401.00020',
          NDP: 'F-VATROWS',
          DATA: '2026-05-20',
          FEL_D: 'Intrari',
          SUMA: '242.00',
          PK: '7',
        }),
        // Payment 931 (0.10) and shared payment 932 (moves 1.00 > 0.40 settled)
        registruRow({
          ID_NOTA: '931',
          CONT_D: '401.00012',
          CONT_C: '5121',
          DATA: '2026-05-25',
          FEL_D: 'Banca',
          SUMA: '0.10',
          PK: '8',
        }),
        registruRow({
          ID_NOTA: '932',
          CONT_D: '401.00012',
          CONT_C: '5121',
          DATA: '2026-05-26',
          FEL_D: 'Banca',
          SUMA: '1.00',
          PK: '9',
        }),
        // Indirect note 950: partner/462 + 462/5121
        registruRow({
          ID_NOTA: '950',
          CONT_D: '401.00012',
          CONT_C: '462',
          DATA: '2026-05-25',
          FEL_D: '',
          SUMA: '100.00',
          PK: '10',
        }),
        registruRow({
          ID_NOTA: '950',
          CONT_D: '462',
          CONT_C: '5121',
          DATA: '2026-05-25',
          FEL_D: 'Banca',
          SUMA: '100.00',
          PK: '11',
        }),
        // Payment note 960: partner payment, 4426/4428.01 VAT release, 627/5121 bank fee, and 4423/5121 state VAT payment
        registruRow({
          ID_NOTA: '960',
          CONT_D: '401.00020',
          CONT_C: '5121',
          DATA: '2026-05-25',
          FEL_D: 'Banca',
          SUMA: '242.00',
          PK: '12',
        }),
        registruRow({
          ID_NOTA: '960',
          CONT_D: '4426',
          CONT_C: '4428.01',
          DATA: '2026-05-25',
          FEL_D: 'Banca',
          SUMA: '42.00',
          PK: '13',
        }),
        registruRow({
          ID_NOTA: '960',
          CONT_D: '627',
          CONT_C: '5121',
          DATA: '2026-05-25',
          FEL_D: 'Banca',
          SUMA: '5.00',
          PK: '14',
        }),
        registruRow({
          ID_NOTA: '960',
          CONT_D: '4423',
          CONT_C: '5121',
          DATA: '2026-05-25',
          FEL_D: 'Banca',
          SUMA: '80.00',
          PK: '15',
        }),
        // Sales booking notes 810, 811, 812, 813
        registruRow({
          ID_NOTA: '810',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: 'S-NOSTORN-POS',
          DATA: '2026-05-20',
          FEL_D: 'Iesiri',
          SUMA: '500.00',
          PK: '16',
        }),
        registruRow({
          ID_NOTA: '811',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: 'S-NOSTORN-NEG',
          DATA: '2026-05-20',
          FEL_D: 'Iesiri',
          SUMA: '-200.00',
          PK: '17',
        }),
        registruRow({
          ID_NOTA: '812',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: 'S-BADTARGET-HOST',
          DATA: '2026-05-20',
          FEL_D: 'Iesiri',
          SUMA: '500.00',
          PK: '18',
        }),
        registruRow({
          ID_NOTA: '813',
          CONT_D: '4111.00007',
          CONT_C: '704',
          NDP: 'S-BADTARGET-POS',
          DATA: '2026-05-20',
          FEL_D: 'Iesiri',
          SUMA: '200.00',
          PK: '19',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder, { asOf: '2026-05-20' });
    const byId = new Map(model.invoices.map((inv) => [inv.id, inv]));

    // P3-5a & P3-5b: neither wrong-account nor wrong-date note books the invoice.
    expect(byId.get('1')!.booking).toBeNull();
    expect(byId.get('2')!.booking).toBeNull();

    // P3-5d: exact 0.10 + 0.20 = 0.30 across lines, booking, settlements, and unpaidAsOf.
    expect(byId.get('3')!.booking).toEqual({ noteId: '803' });
    expect(byId.get('3')!.unpaidAsOf).toBe('0.30');

    // P3-5f: indirect 401.00012/462 + 462/5121 note is classified as 'other'.
    expect(byId.get('5')!.settlementsAfterAsOf[0]).toMatchObject({
      kind: 'other',
      accountPairs: [
        { debit: '401', credit: '462' },
        { debit: '462', credit: '5121' },
      ],
    });

    // P3-5h: notes['960'].vatRows includes only row index 1 (4426=4428.01), excluding 627=5121 and 4423=5121.
    expect(byId.get('6')!.settlementsAfterAsOf[0]).toMatchObject({
      kind: 'payment',
      class5Synthetic: '5121',
      sharedNote: false,
    });
    expect('vatRows' in (byId.get('6')!.settlementsAfterAsOf[0] as object)).toBe(false);
    expect(model.notes['960']!.vatRows).toEqual([1]);

    // P3-5c: IS_STORN = '0' does not classify as storno or exempt negative invoice 11.
    expect(byId.get('10')!.settlements[0]!.kind).toBe('other');
    expect(byId.get('11')!.settledAsStorno).toBe(false);

    // P3-5g: IS_STORN = '1' pointing at positive invoice 13 does not resolve stornoInvoiceId or exempt 13.
    expect(byId.get('12')!.settlements[0]).toMatchObject({
      kind: 'storno',
      stornoInvoiceId: null,
    });
    expect(byId.get('13')!.settledAsStorno).toBe(false);

    // P3-5d & P3-5e: no HEADER_TOTALS_MISMATCH, BOOKING_TOTAL_MISMATCH, or SETTLEMENT_NOTE_SHARED_MISMATCH!
    expect(model.findings).toEqual([
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '1' },
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '2' },
      { code: 'SETTLEMENT_TOTAL_MISMATCH', table: 'IESIRI', id: '11' },
      { code: 'SETTLEMENT_TOTAL_MISMATCH', table: 'IESIRI', id: '13' },
    ]);
  });

  test('P3-10: stores shared-note rows once in top-level notes and skips unselected REGISTRU notes on filtered runs', async () => {
    const intrari: RawRow[] = [];
    const intrDet: RawRow[] = [];
    const noteFacturi: RawRow[] = [];
    const registru: RawRow[] = [];

    // 40 February invoices settled by one shared 80-row payment note (9800), plus 50 unrelated January REGISTRU rows.
    for (let i = 1; i <= 40; i++) {
      const id = String(100 + i);
      const nr = `FZ-BULK-${i}`;
      intrari.push(
        purchaseRow({
          ID_INTRARE: id,
          NR_INTRARE: nr,
          DATA: '2026-02-15',
          CONT_FUR: '401.00020',
          TVAI: '1',
          BAZA_TVA: '100.00',
          TVA: '21.00',
          TOTAL: '121.00',
          NEACHITAT: '0.00',
        }),
      );
      intrDet.push(
        purchaseLineRow({
          ID_U: id,
          ID_INTRARE: id,
          VALOARE: '100.00',
          TVA_DED: '21.00',
          TOTAL: '121.00',
          PK: String(i),
        }),
      );
      noteFacturi.push(
        noteRow({
          ID_NOTA: '9800',
          ID_FACTURA: id,
          DATA: '2026-02-28',
          SUMA: '121.00',
          PK: String(i),
        }),
      );
      registru.push(
        registruRow({
          ID_NOTA: `8${id}`,
          CONT_C: '401.00020',
          NDP: nr,
          DATA: '2026-02-15',
          FEL_D: 'Intrari',
          SUMA: '121.00',
          PK: String(i),
        }),
        registruRow({
          ID_NOTA: '9800',
          CONT_D: '401.00020',
          CONT_C: '5121',
          NDP: 'OP-BULK',
          DATA: '2026-02-28',
          FEL_D: 'Banca',
          SUMA: '121.00',
          PK: String(100 + i * 2),
        }),
        registruRow({
          ID_NOTA: '9800',
          CONT_D: '4426',
          CONT_C: '4428',
          NDP: 'OP-BULK',
          DATA: '2026-02-28',
          FEL_D: 'Banca',
          SUMA: '21.00',
          PK: String(101 + i * 2),
        }),
      );
    }

    for (let j = 1; j <= 50; j++) {
      registru.push(
        registruRow({
          ID_NOTA: `700${j}`,
          CONT_D: '627',
          CONT_C: '5121',
          NDP: `COM-${j}`,
          DATA: '2026-01-10',
          FEL_D: 'AltUnselected',
          SUMA: 'not-parsed-when-filtered',
          PK: String(500 + j),
        }),
      );
    }

    await writeSyntheticDump(dumpFolder, {
      INTRARI: intrari,
      INTR_DET: intrDet,
      NOTE_FACTURI: noteFacturi,
      REGISTRU: registru,
    });

    const filtered = await readSagaDocuments(dumpFolder, {
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(filtered.findings).toEqual([]);
    expect(filtered.unexpectedValues).toEqual([]);
    expect(filtered.notes['9800']!.rows).toHaveLength(80);
    expect(filtered.notes['9800']!.vatRows).toHaveLength(40);
    expect(Object.keys(filtered.notes)).toHaveLength(41);
    for (const inv of filtered.invoices) {
      expect('rows' in (inv.booking as object)).toBe(false);
      expect('rows' in (inv.settlements[0] as object)).toBe(false);
      expect('vatRows' in (inv.settlements[0] as object)).toBe(false);
      expect(inv.settlements[0]!.sharedNote).toBe(true);
    }
  });
});

describe('fourth fix round: duplicate booking claimants, shared-note VAT rows, overpaid status, and mutation coverage', () => {
  test('P1-1, R19 and R20: rejects a booking note claimed equally by two invoices as BOOKING_NOTE_AMBIGUOUS, assigns it when a single claimant matches its total, and blocks ambiguous negative storno targets', async () => {
    // Exact reviewer input: two purchases with identical number, date, partner account, and total (100.00) claiming one note 81 (100.00).
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-7',
          DATA: '2026-03-03',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '100.00',
        }),
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'F-7',
          DATA: '2026-03-03',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '100.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '81',
          FEL_D: 'Intrari',
          NDP: 'F-7',
          DATA: '2026-03-03',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '1',
        }),
      ],
    });

    const equalClaimants = await readSagaDocuments(dumpFolder);
    expect(equalClaimants.invoices[0]!.booking).toBeNull();
    expect(equalClaimants.invoices[1]!.booking).toBeNull();
    expect(equalClaimants.notes).toEqual({});
    expect(equalClaimants.joinCoverage.bookingNotesClaimedTwice).toBe(1);
    expect(equalClaimants.joinCoverage.invoicesWithBooking).toBe(0);
    expect(equalClaimants.joinCoverage.distinctBookingNoteIds).toBe(0);
    expect(equalClaimants.joinCoverage.invoicesAmbiguousBooking).toBe(2);
    expect(equalClaimants.findings).toEqual([
      { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'INTRARI', id: '1' },
      { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'INTRARI', id: '2' },
    ]);
    expect(summarizeSagaDocuments(equalClaimants).bookingCoverage.totals.purchase).toEqual({
      one: 0,
      zeroTotalWithoutNote: 0,
      missing: 0,
      ambiguous: 2,
    });

    // Disambiguation (100.00 vs 40.00 on note 82 of 100.00), non-matching pair (40.00 vs 60.00 on note 83 of 100.00),
    // and R19/R20 (two negative sales claiming note 84 targeted by positive sale 30's IS_STORN = '1').
    const secondDump = join(workspace, 'dump-claimants-2');
    await writeSyntheticDump(secondDump, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '11',
          NR_INTRARE: 'F-8',
          DATA: '2026-03-04',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '100.00',
        }),
        purchaseRow({
          ID_INTRARE: '12',
          NR_INTRARE: 'F-8',
          DATA: '2026-03-04',
          CONT_FUR: '401.00012',
          BAZA_TVA: '40.00',
          TVA: '0.00',
          TOTAL: '40.00',
          NEACHITAT: '40.00',
        }),
        purchaseRow({
          ID_INTRARE: '13',
          NR_INTRARE: 'F-9',
          DATA: '2026-03-05',
          CONT_FUR: '401.00012',
          BAZA_TVA: '40.00',
          TVA: '0.00',
          TOTAL: '40.00',
          NEACHITAT: '40.00',
        }),
        purchaseRow({
          ID_INTRARE: '14',
          NR_INTRARE: 'F-9',
          DATA: '2026-03-05',
          CONT_FUR: '401.00012',
          BAZA_TVA: '60.00',
          TVA: '0.00',
          TOTAL: '60.00',
          NEACHITAT: '60.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '11',
          ID_INTRARE: '11',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '12',
          ID_INTRARE: '12',
          TVA_ART: '0',
          VALOARE: '40.00',
          TVA_DED: '0.00',
          TOTAL: '40.00',
        }),
        purchaseLineRow({
          ID_U: '13',
          ID_INTRARE: '13',
          TVA_ART: '0',
          VALOARE: '40.00',
          TVA_DED: '0.00',
          TOTAL: '40.00',
        }),
        purchaseLineRow({
          ID_U: '14',
          ID_INTRARE: '14',
          TVA_ART: '0',
          VALOARE: '60.00',
          TVA_DED: '0.00',
          TOTAL: '60.00',
        }),
      ],
      IESIRI: [
        saleRow({
          ID_IESIRE: '30',
          NR_IESIRE: 'S-POS-30',
          DATA: '2026-03-04',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '300.00',
          TVA: '0.00',
          TOTAL: '300.00',
          NEACHITAT: '200.00',
        }),
        saleRow({
          ID_IESIRE: '31',
          NR_IESIRE: 'S-NEG-DUP',
          DATA: '2026-03-06',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '-100.00',
          TVA: '0.00',
          TOTAL: '-100.00',
          NEACHITAT: '0.00',
        }),
        saleRow({
          ID_IESIRE: '32',
          NR_IESIRE: 'S-NEG-DUP',
          DATA: '2026-03-06',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '-100.00',
          TVA: '0.00',
          TOTAL: '-100.00',
          NEACHITAT: '0.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '30',
          ID_IESIRE: '30',
          TVA_ART: '0',
          CANTITATE: '3.000',
          VALOARE: '300.00',
          TVA_DED: '0.00',
          TOTAL: '300.00',
        }),
        saleLineRow({
          ID_U: '31',
          ID_IESIRE: '31',
          TVA_ART: '0',
          CANTITATE: '-1.000',
          VALOARE: '-100.00',
          TVA_DED: '0.00',
          TOTAL: '-100.00',
        }),
        saleLineRow({
          ID_U: '32',
          ID_IESIRE: '32',
          TVA_ART: '0',
          CANTITATE: '-1.000',
          VALOARE: '-100.00',
          TVA_DED: '0.00',
          TOTAL: '-100.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({
          ID_NOTA: '84',
          ID_FACTURA: '30',
          DATA: '2026-03-06',
          SUMA: '100.00',
          IS_STORN: '1',
          PK: '1',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '82',
          FEL_D: 'Intrari',
          NDP: 'F-8',
          DATA: '2026-03-04',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '83',
          FEL_D: 'Intrari',
          NDP: 'F-9',
          DATA: '2026-03-05',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '830',
          FEL_D: 'Iesiri',
          NDP: 'S-POS-30',
          DATA: '2026-03-04',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '300.00',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '84',
          FEL_D: 'Iesiri',
          NDP: 'S-NEG-DUP',
          DATA: '2026-03-06',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '-100.00',
          PK: '4',
        }),
      ],
    });

    const mixed = await readSagaDocuments(secondDump);
    const byId = new Map(mixed.invoices.map((inv) => [inv.id, inv]));
    expect(byId.get('11')!.booking).toEqual({ noteId: '82' });
    expect(byId.get('12')!.booking).toBeNull();
    expect(byId.get('13')!.booking).toBeNull();
    expect(byId.get('14')!.booking).toBeNull();
    expect(byId.get('31')!.booking).toBeNull();
    expect(byId.get('32')!.booking).toBeNull();
    expect(byId.get('31')!.settledAsStorno).toBe(false);
    expect(byId.get('32')!.settledAsStorno).toBe(false);
    expect(byId.get('30')!.settlements[0]).toMatchObject({
      kind: 'storno',
      stornoInvoiceId: null,
      sharedNote: false,
    });
    expect(mixed.joinCoverage.bookingNotesClaimedTwice).toBe(3);
    expect(mixed.joinCoverage.distinctBookingNoteIds).toBe(mixed.joinCoverage.invoicesWithBooking);
    expect(mixed.findings).toEqual([
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '12' },
      { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'INTRARI', id: '13' },
      { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'INTRARI', id: '14' },
      { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'IESIRI', id: '31' },
      { code: 'SETTLEMENT_TOTAL_MISMATCH', table: 'IESIRI', id: '31' },
      { code: 'BOOKING_NOTE_AMBIGUOUS', table: 'IESIRI', id: '32' },
      { code: 'SETTLEMENT_TOTAL_MISMATCH', table: 'IESIRI', id: '32' },
    ]);
    expect(summarizeSagaDocuments(mixed).settlements.stornoUnresolved).toBe(1);

    // Filtered to 2026-03-04: unselected ambiguous negatives 31/32 still do not resolve storno on 30,
    // and bookingNotesClaimedTwice counts only selected note 82 (1, not 2).
    const march4Only = await readSagaDocuments(secondDump, {
      from: '2026-03-04',
      to: '2026-03-04',
    });
    expect(march4Only.joinCoverage.bookingNotesClaimedTwice).toBe(1);
    const sale30Filtered = march4Only.invoices.find((inv) => inv.id === '30')!;
    expect(sale30Filtered.settlements[0]).toMatchObject({
      kind: 'storno',
      stornoInvoiceId: null,
    });
  });

  test('P2-1: stores VAT release rows once on the note, marks shared-note settlements sharedNote: true without per-invoice vatRows, and avoids multiplying shared VAT across invoices', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-TVAI-1',
          DATA: '2026-03-01',
          TVAI: '1',
          CONT_FUR: '401.00020',
          BAZA_TVA: '99.00',
          TVA: '1.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'F-TVAI-2',
          DATA: '2026-03-01',
          TVAI: '1',
          CONT_FUR: '401.00020',
          BAZA_TVA: '118.00',
          TVA: '2.00',
          TOTAL: '120.00',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '3',
          NR_INTRARE: 'F-TVAI-3',
          DATA: '2026-03-01',
          TVAI: '1',
          CONT_FUR: '401.00020',
          BAZA_TVA: '127.00',
          TVA: '3.00',
          TOTAL: '130.00',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '4',
          NR_INTRARE: 'F-TVAI-4',
          DATA: '2026-03-02',
          TVAI: '1',
          CONT_FUR: '401.00020',
          BAZA_TVA: '96.00',
          TVA: '4.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          VALOARE: '99.00',
          TVA_DED: '1.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          VALOARE: '118.00',
          TVA_DED: '2.00',
          TOTAL: '120.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '3',
          VALOARE: '127.00',
          TVA_DED: '3.00',
          TOTAL: '130.00',
        }),
        purchaseLineRow({
          ID_U: '4',
          ID_INTRARE: '4',
          VALOARE: '96.00',
          TVA_DED: '4.00',
          TOTAL: '100.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({ ID_NOTA: '96', ID_FACTURA: '1', DATA: '2026-03-10', SUMA: '100.00', PK: '1' }),
        noteRow({ ID_NOTA: '96', ID_FACTURA: '2', DATA: '2026-03-10', SUMA: '120.00', PK: '2' }),
        noteRow({ ID_NOTA: '96', ID_FACTURA: '3', DATA: '2026-03-10', SUMA: '130.00', PK: '3' }),
        noteRow({ ID_NOTA: '97', ID_FACTURA: '4', DATA: '2026-03-11', SUMA: '100.00', PK: '4' }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '81',
          CONT_D: '6022',
          CONT_C: '401.00020',
          NDP: 'F-TVAI-1',
          DATA: '2026-03-01',
          SUMA: '100.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '82',
          CONT_D: '6022',
          CONT_C: '401.00020',
          NDP: 'F-TVAI-2',
          DATA: '2026-03-01',
          SUMA: '120.00',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '83',
          CONT_D: '6022',
          CONT_C: '401.00020',
          NDP: 'F-TVAI-3',
          DATA: '2026-03-01',
          SUMA: '130.00',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '84',
          CONT_D: '6022',
          CONT_C: '401.00020',
          NDP: 'F-TVAI-4',
          DATA: '2026-03-02',
          SUMA: '100.00',
          PK: '4',
        }),
        // Shared note 96: 350.00 payment + three 4426/4428 VAT release rows (1.00 + 2.00 + 3.00 = 6.00).
        registruRow({
          ID_NOTA: '96',
          CONT_D: '401.00020',
          CONT_C: '5121',
          DATA: '2026-03-10',
          FEL_D: 'Banca',
          SUMA: '350.00',
          PK: '5',
        }),
        registruRow({
          ID_NOTA: '96',
          CONT_D: '4426',
          CONT_C: '4428',
          DATA: '2026-03-10',
          FEL_D: 'Banca',
          SUMA: '1.00',
          PK: '6',
        }),
        registruRow({
          ID_NOTA: '96',
          CONT_D: '4426',
          CONT_C: '4428',
          DATA: '2026-03-10',
          FEL_D: 'Banca',
          SUMA: '2.00',
          PK: '7',
        }),
        registruRow({
          ID_NOTA: '96',
          CONT_D: '4426',
          CONT_C: '4428',
          DATA: '2026-03-10',
          FEL_D: 'Banca',
          SUMA: '3.00',
          PK: '8',
        }),
        // Unshared note 97: 100.00 payment + one 4426/4428 VAT release row (4.00).
        registruRow({
          ID_NOTA: '97',
          CONT_D: '401.00020',
          CONT_C: '5121',
          DATA: '2026-03-11',
          FEL_D: 'Banca',
          SUMA: '100.00',
          PK: '9',
        }),
        registruRow({
          ID_NOTA: '97',
          CONT_D: '4426',
          CONT_C: '4428',
          DATA: '2026-03-11',
          FEL_D: 'Banca',
          SUMA: '4.00',
          PK: '10',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder);
    expect(model.findings).toEqual([]);
    expect(model.notes['96']!.vatRows).toEqual([1, 2, 3]);
    expect(model.notes['97']!.vatRows).toEqual([1]);

    const minorUnits = (value: string) => BigInt(Math.round(Number(value) * 100));
    let attributedVatMinor = 0n;
    for (const inv of model.invoices) {
      expect(inv.settlements).toHaveLength(1);
      const settlement = inv.settlements[0]!;
      expect('vatRows' in (settlement as object)).toBe(false);
      if (inv.id === '4') {
        expect(settlement.sharedNote).toBe(false);
      } else {
        expect(settlement.sharedNote).toBe(true);
      }
      if (!settlement.sharedNote) {
        const note = model.notes[settlement.noteId]!;
        for (const rowIndex of note.vatRows) {
          attributedVatMinor += minorUnits(note.rows[rowIndex]!.amount!);
        }
      }
    }
    // Only unshared note 97 (4.00) is attributed per invoice; shared note 96 (6.00) is stored once and never multiplied to 18.00.
    expect(attributedVatMinor).toBe(400n);

    let totalNoteVatMinor = 0n;
    for (const note of Object.values(model.notes)) {
      for (const rowIndex of note.vatRows) {
        totalNoteVatMinor += minorUnits(note.rows[rowIndex]!.amount!);
      }
    }
    expect(totalNoteVatMinor).toBe(1000n);
  });

  test('P3-1 (N3, N3b, N5, N4, A4): covers undated storno links (unfiltered and cross-range), null booking dates under --as-of, and invoices booked on --as-of itself', async () => {
    // N3, N3b, N5: positive sale 23 (booked 2026-02-10) has an undated IS_STORN = '1' link targeting negative sale 24 (booked 2026-03-15).
    await writeSyntheticDump(dumpFolder, {
      IESIRI: [
        saleRow({
          ID_IESIRE: '23',
          NR_IESIRE: 'S-POS-23',
          DATA: '2026-02-10',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '500.00',
          TVA: '0.00',
          TOTAL: '500.00',
          NEACHITAT: '300.00',
        }),
        saleRow({
          ID_IESIRE: '24',
          NR_IESIRE: 'S-NEG-24',
          DATA: '2026-03-15',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '-200.00',
          TVA: '0.00',
          TOTAL: '-200.00',
          NEACHITAT: '0.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '23',
          ID_IESIRE: '23',
          TVA_ART: '0',
          CANTITATE: '5.000',
          VALOARE: '500.00',
          TVA_DED: '0.00',
          TOTAL: '500.00',
        }),
        saleLineRow({
          ID_U: '24',
          ID_IESIRE: '24',
          TVA_ART: '0',
          CANTITATE: '-2.000',
          VALOARE: '-200.00',
          TVA_DED: '0.00',
          TOTAL: '-200.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({
          ID_NOTA: '824',
          ID_FACTURA: '23',
          DATA: null,
          SUMA: '200.00',
          IS_STORN: '1',
          PK: '1',
        }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '823',
          FEL_D: 'Iesiri',
          NDP: 'S-POS-23',
          DATA: '2026-02-10',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '500.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '824',
          FEL_D: 'Iesiri',
          NDP: 'S-NEG-24',
          DATA: '2026-03-15',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '-200.00',
          PK: '2',
        }),
      ],
    });

    // N3 & N3b: unfiltered with asOf: '2026-03-31'.
    const unfilteredAsOf = await readSagaDocuments(dumpFolder, { asOf: '2026-03-31' });
    const [sale23, sale24] = unfilteredAsOf.invoices;
    expect(sale23!.unpaidAsOf).toBeNull();
    expect(sale24!.unpaidAsOf).toBeNull();
    expect(sale24!.settledAsStorno).toBe(false);
    expect(unfilteredAsOf.findings).toEqual([
      { code: 'UNPARSEABLE_VALUE', table: 'NOTE_FACTURI', id: '824', column: 'DATA' },
    ]);
    expect(summarizeSagaDocuments(unfilteredAsOf).invoiceSettlementStatus).toEqual({
      unsettled: 0,
      partlySettled: 0,
      settled: 0,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 2,
    });

    // N5: positive sale 23 outside --from/--to and negative sale 24 inside --from/--to still emits UNPARSEABLE_VALUE on NOTE_FACTURI.DATA.
    const marchFilteredAsOf = await readSagaDocuments(dumpFolder, {
      from: '2026-03-01',
      to: '2026-03-31',
      asOf: '2026-03-31',
    });
    expect(marchFilteredAsOf.invoices.map((inv) => inv.id)).toEqual(['24']);
    expect(marchFilteredAsOf.invoices[0]!.unpaidAsOf).toBeNull();
    expect(marchFilteredAsOf.invoices[0]!.settledAsStorno).toBe(false);
    expect(marchFilteredAsOf.findings).toEqual([
      { code: 'UNPARSEABLE_VALUE', table: 'NOTE_FACTURI', id: '824', column: 'DATA' },
    ]);
    expect(summarizeSagaDocuments(marchFilteredAsOf).invoiceSettlementStatus.unparseable).toBe(1);

    const marchFilteredNoAsOf = await readSagaDocuments(dumpFolder, {
      from: '2026-03-01',
      to: '2026-03-31',
    });
    expect(marchFilteredNoAsOf.findings).toEqual([]);
    expect(marchFilteredNoAsOf.invoices[0]!.settledAsStorno).toBe(true);

    // N4 & A4: purchase 1 has DATA: null paid before asOf; purchase 2 is booked ON asOf itself ('2026-03-31').
    const boundaryDump = join(workspace, 'dump-n4-a4');
    await writeSyntheticDump(boundaryDump, {
      INTRARI: [
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-NULL-DATA',
          DATA: null,
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'F-ON-ASOF',
          DATA: '2026-03-31',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '100.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({ ID_NOTA: '91', ID_FACTURA: '1', DATA: '2026-03-10', SUMA: '100.00', PK: '1' }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '91',
          CONT_D: '401.00012',
          CONT_C: '5121',
          DATA: '2026-03-10',
          FEL_D: 'Banca',
          SUMA: '100.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '82',
          FEL_D: 'Intrari',
          NDP: 'F-ON-ASOF',
          DATA: '2026-03-31',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '2',
        }),
      ],
    });

    const boundaryModel = await readSagaDocuments(boundaryDump, { asOf: '2026-03-31' });
    expect(boundaryModel.invoices[0]!.unpaidAsOf).toBeNull();
    expect(boundaryModel.invoices[1]!.unpaidAsOf).toBe('100.00');
    expect(boundaryModel.findings).toEqual([
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '1' },
    ]);
    expect(summarizeSagaDocuments(boundaryModel).invoiceSettlementStatus).toEqual({
      unsettled: 1,
      partlySettled: 0,
      settled: 0,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 1,
    });
  });

  test('P3-1 (B1, B2, E4, R8, R10): isolates null/literal-"null" booking keys, exact 0.10 + 0.20 = 0.30 shared-note sum, unpaid storno target, and FEL_D booking filter', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // B1: NR_INTRARE: null must not match an Intrari row with literal NDP: 'null'.
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: null,
          DATA: '2026-03-10',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '100.00',
        }),
        // B2: NR_INTRARE: 'null' (literal string) must not match an Intrari row with blank NDP: '   '.
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'null',
          DATA: '2026-03-11',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '100.00',
        }),
        // E4: two purchases of 0.10 and 0.20 settled by one shared note moving exactly 0.30.
        purchaseRow({
          ID_INTRARE: '3',
          NR_INTRARE: 'F-E4-10',
          DATA: '2026-03-12',
          CONT_FUR: '401.00012',
          BAZA_TVA: '0.10',
          TVA: '0.00',
          TOTAL: '0.10',
          NEACHITAT: '0.00',
        }),
        purchaseRow({
          ID_INTRARE: '4',
          NR_INTRARE: 'F-E4-20',
          DATA: '2026-03-12',
          CONT_FUR: '401.00012',
          BAZA_TVA: '0.20',
          TVA: '0.00',
          TOTAL: '0.20',
          NEACHITAT: '0.00',
        }),
        // R10: purchase whose only same-day row with its number and account is a Banca row.
        purchaseRow({
          ID_INTRARE: '5',
          NR_INTRARE: 'F-ONLY-BANCA',
          DATA: '2026-03-13',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '3',
          TVA_ART: '0',
          VALOARE: '0.10',
          TVA_DED: '0.00',
          TOTAL: '0.10',
        }),
        purchaseLineRow({
          ID_U: '4',
          ID_INTRARE: '4',
          TVA_ART: '0',
          VALOARE: '0.20',
          TVA_DED: '0.00',
          TOTAL: '0.20',
        }),
        purchaseLineRow({
          ID_U: '5',
          ID_INTRARE: '5',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
      ],
      IESIRI: [
        // R8: positive sale 20 has IS_STORN = '1' targeting negative sale 21, while 21 still has NEACHITAT = TOTAL ('-200.00').
        saleRow({
          ID_IESIRE: '20',
          NR_IESIRE: 'S-R8-POS',
          DATA: '2026-03-14',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '500.00',
          TVA: '0.00',
          TOTAL: '500.00',
          NEACHITAT: '300.00',
        }),
        saleRow({
          ID_IESIRE: '21',
          NR_IESIRE: 'S-R8-NEG',
          DATA: '2026-03-14',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '-200.00',
          TVA: '0.00',
          TOTAL: '-200.00',
          NEACHITAT: '-200.00',
        }),
        // R10 (sale branch): sale whose only same-day row with its number and account is a Banca row.
        saleRow({
          ID_IESIRE: '22',
          NR_IESIRE: 'S-ONLY-BANCA',
          DATA: '2026-03-13',
          CONT_CLI: '4111.00007',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '0.00',
        }),
      ],
      IES_DET: [
        saleLineRow({
          ID_U: '20',
          ID_IESIRE: '20',
          TVA_ART: '0',
          CANTITATE: '5.000',
          VALOARE: '500.00',
          TVA_DED: '0.00',
          TOTAL: '500.00',
        }),
        saleLineRow({
          ID_U: '21',
          ID_IESIRE: '21',
          TVA_ART: '0',
          CANTITATE: '-2.000',
          VALOARE: '-200.00',
          TVA_DED: '0.00',
          TOTAL: '-200.00',
        }),
        saleLineRow({
          ID_U: '22',
          ID_IESIRE: '22',
          TVA_ART: '0',
          CANTITATE: '1.000',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({ ID_NOTA: '903', ID_FACTURA: '3', DATA: '2026-03-15', SUMA: '0.10', PK: '1' }),
        noteRow({ ID_NOTA: '903', ID_FACTURA: '4', DATA: '2026-03-15', SUMA: '0.20', PK: '2' }),
        noteRow({ ID_NOTA: '905', ID_FACTURA: '5', DATA: '2026-03-13', SUMA: '100.00', PK: '3' }),
        noteRow({
          ID_NOTA: '821',
          ID_FACTURA: '20',
          DATA: '2026-03-14',
          SUMA: '200.00',
          IS_STORN: '1',
          PK: '4',
        }),
        noteRow({ ID_NOTA: '922', ID_FACTURA: '22', DATA: '2026-03-13', SUMA: '100.00', PK: '5' }),
      ],
      REGISTRU: [
        // B1 trap: NDP is literal 'null' on 2026-03-10.
        registruRow({
          ID_NOTA: '801',
          FEL_D: 'Intrari',
          NDP: 'null',
          DATA: '2026-03-10',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '1',
        }),
        // B2 trap: NDP is '   ' on 2026-03-11.
        registruRow({
          ID_NOTA: '802',
          FEL_D: 'Intrari',
          NDP: '   ',
          DATA: '2026-03-11',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '803',
          FEL_D: 'Intrari',
          NDP: 'F-E4-10',
          DATA: '2026-03-12',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '0.10',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '804',
          FEL_D: 'Intrari',
          NDP: 'F-E4-20',
          DATA: '2026-03-12',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '0.20',
          PK: '4',
        }),
        // E4: shared note moves exactly 0.30 (in float, 0.1 + 0.2 > 0.3).
        registruRow({
          ID_NOTA: '903',
          FEL_D: 'Banca',
          NDP: 'OP-30',
          DATA: '2026-03-15',
          CONT_D: '401.00012',
          CONT_C: '5121',
          SUMA: '0.30',
          PK: '5',
        }),
        // R10 trap: same-day Banca row with NDP = 'F-ONLY-BANCA' and CONT_D = '401.00012'.
        registruRow({
          ID_NOTA: '905',
          FEL_D: 'Banca',
          NDP: 'F-ONLY-BANCA',
          DATA: '2026-03-13',
          CONT_D: '401.00012',
          CONT_C: '5121',
          SUMA: '100.00',
          PK: '6',
        }),
        registruRow({
          ID_NOTA: '820',
          FEL_D: 'Iesiri',
          NDP: 'S-R8-POS',
          DATA: '2026-03-14',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '500.00',
          PK: '7',
        }),
        registruRow({
          ID_NOTA: '821',
          FEL_D: 'Iesiri',
          NDP: 'S-R8-NEG',
          DATA: '2026-03-14',
          CONT_D: '4111.00007',
          CONT_C: '704',
          SUMA: '-200.00',
          PK: '8',
        }),
        // R10 trap (sale branch): same-day Banca row with NDP = 'S-ONLY-BANCA' and CONT_C = '4111.00007'.
        registruRow({
          ID_NOTA: '922',
          FEL_D: 'Banca',
          NDP: 'S-ONLY-BANCA',
          DATA: '2026-03-13',
          CONT_D: '5121',
          CONT_C: '4111.00007',
          SUMA: '100.00',
          PK: '9',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder);
    const byId = new Map(model.invoices.map((inv) => [inv.id, inv]));
    expect(byId.get('1')!.booking).toBeNull();
    expect(byId.get('2')!.booking).toBeNull();
    expect(byId.get('5')!.booking).toBeNull();
    expect(byId.get('21')!.settledAsStorno).toBe(false);
    expect(byId.get('22')!.booking).toBeNull();

    expect(model.findings).toEqual([
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '1' },
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '2' },
      { code: 'BOOKING_NOTE_MISSING', table: 'INTRARI', id: '5' },
      { code: 'BOOKING_NOTE_MISSING', table: 'IESIRI', id: '22' },
    ]);

    const summary = summarizeSagaDocuments(model);
    expect(summary.invoiceSettlementStatus).toEqual({
      unsettled: 3,
      partlySettled: 1,
      settled: 4,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });
  });

  test('P3-2: counts overpaid invoices in overpaid rather than partlySettled, while partly settled negative invoices stay partlySettled', async () => {
    await writeSyntheticDump(dumpFolder, {
      INTRARI: [
        // Overpaid purchase: TOTAL = 100.00, paid 120.00, NEACHITAT = -20.00 (no finding).
        purchaseRow({
          ID_INTRARE: '1',
          NR_INTRARE: 'F-OVERPAID',
          DATA: '2026-03-05',
          CONT_FUR: '401.00012',
          BAZA_TVA: '100.00',
          TVA: '0.00',
          TOTAL: '100.00',
          NEACHITAT: '-20.00',
        }),
        // Partly settled negative purchase: TOTAL = -100.00, settled -60.00, NEACHITAT = -40.00 (stays partlySettled).
        purchaseRow({
          ID_INTRARE: '2',
          NR_INTRARE: 'F-NEG-PARTIAL',
          DATA: '2026-03-06',
          CONT_FUR: '401.00012',
          BAZA_TVA: '-100.00',
          TVA: '0.00',
          TOTAL: '-100.00',
          NEACHITAT: '-40.00',
        }),
        // Zero-total purchase paid 20.00: TOTAL = 0.00, NEACHITAT = -20.00 (counted in overpaid).
        purchaseRow({
          ID_INTRARE: '3',
          NR_INTRARE: 'F-ZERO-OVERPAID',
          DATA: '2026-03-07',
          CONT_FUR: '401.00012',
          BAZA_TVA: '0.00',
          TVA: '0.00',
          TOTAL: '0.00',
          NEACHITAT: '-20.00',
        }),
        // Over-refunded negative purchase: TOTAL = -100.00, settled -120.00, NEACHITAT = 20.00 (counted in overpaid).
        purchaseRow({
          ID_INTRARE: '4',
          NR_INTRARE: 'F-NEG-OVERPAID',
          DATA: '2026-03-08',
          CONT_FUR: '401.00012',
          BAZA_TVA: '-100.00',
          TVA: '0.00',
          TOTAL: '-100.00',
          NEACHITAT: '20.00',
        }),
      ],
      INTR_DET: [
        purchaseLineRow({
          ID_U: '1',
          ID_INTRARE: '1',
          TVA_ART: '0',
          VALOARE: '100.00',
          TVA_DED: '0.00',
          TOTAL: '100.00',
        }),
        purchaseLineRow({
          ID_U: '2',
          ID_INTRARE: '2',
          TVA_ART: '0',
          CANTITATE: '-1.000',
          VALOARE: '-100.00',
          TVA_DED: '0.00',
          TOTAL: '-100.00',
        }),
        purchaseLineRow({
          ID_U: '3',
          ID_INTRARE: '3',
          TVA_ART: '0',
          CANTITATE: '0.000',
          VALOARE: '0.00',
          TVA_DED: '0.00',
          TOTAL: '0.00',
        }),
        purchaseLineRow({
          ID_U: '4',
          ID_INTRARE: '4',
          TVA_ART: '0',
          CANTITATE: '-1.000',
          VALOARE: '-100.00',
          TVA_DED: '0.00',
          TOTAL: '-100.00',
        }),
      ],
      NOTE_FACTURI: [
        noteRow({ ID_NOTA: '91', ID_FACTURA: '1', DATA: '2026-03-15', SUMA: '120.00', PK: '1' }),
        noteRow({ ID_NOTA: '92', ID_FACTURA: '2', DATA: '2026-03-15', SUMA: '-60.00', PK: '2' }),
        noteRow({ ID_NOTA: '93', ID_FACTURA: '3', DATA: '2026-03-15', SUMA: '20.00', PK: '3' }),
        noteRow({ ID_NOTA: '94', ID_FACTURA: '4', DATA: '2026-03-15', SUMA: '-120.00', PK: '4' }),
      ],
      REGISTRU: [
        registruRow({
          ID_NOTA: '81',
          FEL_D: 'Intrari',
          NDP: 'F-OVERPAID',
          DATA: '2026-03-05',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '100.00',
          PK: '1',
        }),
        registruRow({
          ID_NOTA: '82',
          FEL_D: 'Intrari',
          NDP: 'F-NEG-PARTIAL',
          DATA: '2026-03-06',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '-100.00',
          PK: '2',
        }),
        registruRow({
          ID_NOTA: '84',
          FEL_D: 'Intrari',
          NDP: 'F-NEG-OVERPAID',
          DATA: '2026-03-08',
          CONT_D: '6022',
          CONT_C: '401.00012',
          SUMA: '-100.00',
          PK: '3',
        }),
        registruRow({
          ID_NOTA: '91',
          FEL_D: 'Banca',
          NDP: 'OP-91',
          DATA: '2026-03-15',
          CONT_D: '401.00012',
          CONT_C: '5121',
          SUMA: '120.00',
          PK: '4',
        }),
        registruRow({
          ID_NOTA: '92',
          FEL_D: 'Banca',
          NDP: 'OP-92',
          DATA: '2026-03-15',
          CONT_D: '401.00012',
          CONT_C: '5121',
          SUMA: '-60.00',
          PK: '5',
        }),
        registruRow({
          ID_NOTA: '93',
          FEL_D: 'Banca',
          NDP: 'OP-93',
          DATA: '2026-03-15',
          CONT_D: '401.00012',
          CONT_C: '5121',
          SUMA: '20.00',
          PK: '6',
        }),
        registruRow({
          ID_NOTA: '94',
          FEL_D: 'Banca',
          NDP: 'OP-94',
          DATA: '2026-03-15',
          CONT_D: '401.00012',
          CONT_C: '5121',
          SUMA: '-120.00',
          PK: '7',
        }),
      ],
    });

    const model = await readSagaDocuments(dumpFolder);
    expect(model.findings).toEqual([]);
    expect(summarizeSagaDocuments(model).invoiceSettlementStatus).toEqual({
      unsettled: 0,
      partlySettled: 1,
      settled: 0,
      overpaid: 3,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });

    const asOfBeforePayment = await readSagaDocuments(dumpFolder, { asOf: '2026-03-10' });
    expect(asOfBeforePayment.invoices[0]!.unpaidAsOf).toBe('100.00');
    expect(asOfBeforePayment.invoices[1]!.unpaidAsOf).toBe('-100.00');
    expect(asOfBeforePayment.invoices[2]!.unpaidAsOf).toBe('0.00');
    expect(asOfBeforePayment.invoices[3]!.unpaidAsOf).toBe('-100.00');
    expect(summarizeSagaDocuments(asOfBeforePayment).invoiceSettlementStatus).toEqual({
      unsettled: 3,
      partlySettled: 0,
      settled: 1,
      overpaid: 0,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });

    const asOfAfterPayment = await readSagaDocuments(dumpFolder, { asOf: '2026-03-20' });
    expect(asOfAfterPayment.invoices[0]!.unpaidAsOf).toBe('-20.00');
    expect(asOfAfterPayment.invoices[1]!.unpaidAsOf).toBe('-40.00');
    expect(asOfAfterPayment.invoices[2]!.unpaidAsOf).toBe('-20.00');
    expect(asOfAfterPayment.invoices[3]!.unpaidAsOf).toBe('20.00');
    expect(summarizeSagaDocuments(asOfAfterPayment).invoiceSettlementStatus).toEqual({
      unsettled: 0,
      partlySettled: 1,
      settled: 0,
      overpaid: 3,
      settledAsStorno: 0,
      bookedAfterAsOf: 0,
      unparseable: 0,
    });
  });
});
