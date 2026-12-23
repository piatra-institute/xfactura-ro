import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { periodName } from '../kernel/work-names';
import type { DeclarationKind } from './declarations';

/** What the gaps read of a return: the periods it takes and its format for one, which reads
 * nothing but the registry of layouts (`verifiedFormat`). */
export type ReturnFormat = Pick<DeclarationKind, 'kind' | 'period' | 'format'>;

/**
 * Each return's FORMAT_GAP: a period no layout is verified for, or a return written in a format
 * that is no longer the one verified for its period. It knows only the registry of layouts and
 * each return's format, which `Declarations` gives it as it adds the returns: the calendar and
 * the worklist ask it without reaching the returns' writers.
 */
export class FormatGaps {
  private readonly returns = new Map<string, ReturnFormat>();

  constructor(private readonly formats: ReturnFormats = returnFormats) {}

  add(...returns: ReturnFormat[]) {
    for (const item of returns) this.returns.set(item.kind, item);
  }

  /** A return's format for a period, as `declarations.prepare` writes it; null for a kind the
   * engine does not prepare, a period not in the kind's notation, or a FORMAT_GAP. */
  formatOf(kind: string, period: string): string | null {
    const found = this.returns.get(kind);
    const parsed = found?.period.safeParse(period);
    return found && parsed?.success ? found.format(parsed.data) : null;
  }

  /**
   * Why a return the engine prepares cannot be written for a period (its FORMAT_GAP, as
   * `declarations.prepare` refuses it), or null: for a kind it does not prepare, a period not in
   * the kind's notation, or one with a format. With `written`, the format a return was prepared
   * in: also a FORMAT_GAP when it is no longer the format verified for its period (the registry
   * stopped before the period, or another layout is verified for it since, in another namespace
   * or the same), which `validate`, the authorization and `pdf` refuse.
   */
  gap(kind: string, period: string, written?: string): string | null {
    if (!this.returns.get(kind)?.period.safeParse(period).success) return null;
    const current = this.formatOf(kind, period);
    if (!current) return this.missing(kind, period);
    if (written === undefined || formerFormat(written, period) === current) return null;
    const { it, prepared, again } = subjectOf(kind, period);
    return `${it} pentru ${periodText(period)} ${prepared} într-un format ANAF care nu mai este cel verificat în xFactura pentru această perioadă; ${again}.`;
  }

  /** The period's gap: past the last layout verified, the period it was verified through. */
  private missing(kind: string, period: string) {
    const through = this.formats.verifiedThrough(kind, period);
    const { of } = subjectOf(kind, period);
    return through
      ? `Formatul ANAF al ${of} pentru ${periodText(period)} nu a fost încă verificat în xFactura; ultimul format verificat acoperă perioadele până la ${periodText(through)} inclusiv.`
      : `Formatul ANAF al ${of} pentru ${periodText(period)} nu este disponibil în xFactura.`;
  }
}

/**
 * The format the engine names now for a return written under an earlier name of the same layout,
 * so that it is not stale: D301, D390 and D398 named a short version before every format named
 * its namespace; D112 and D406 named only their namespace before the format named the structure
 * too. D112's two structures of 2026 share the namespace, so its earlier name stands for the one
 * its month was written in then. D406's stands for the workbook of 16.02.2026, also for a file
 * written while the writer named the one of 05.02.2026: the later workbook only adds the WHT code
 * 604040, so that file is in its layout too. The names are written out, not derived: a later
 * layout under the same name must not make these returns current.
 */
function formerFormat(written: string, period: string): string {
  const d406 =
    'mfp:anaf:dgti:d406:declaratie:v1 (Ro_SAFT_Schema_v249_2025, RO_SAFT_SchemaDefCod_16.02.2026)';
  switch (written) {
    case 'D301 v1':
      return 'D301 mfp:anaf:dgti:d301:declaratie:v1';
    case 'D390 v3':
      return 'D390 mfp:anaf:dgti:d390:declaratie:v3';
    case 'D398 A1.0.10':
      return 'D398 mfp:anaf:dgti:d398:declaratie:v1 (A1.0.10)';
    case 'D112 mfp:anaf:dgti:declaratie_unica:declaratie:v7':
      return `${written} (${period <= '2026-06' ? 'structura_D112_0126_300326' : 'structura_D112_0726_070926'})`;
    case 'D406 mfp:anaf:dgti:d406:declaratie:v1':
      return `D406 ${d406}`;
    case 'D406 A mfp:anaf:dgti:d406:declaratie:v1':
      return `D406 A ${d406}`;
    case 'D406 C mfp:anaf:dgti:d406:declaratie:v1':
      return `D406 C ${d406}`;
    default:
      return written;
  }
}

/** How a FORMAT_GAP names a return: S1003 and S1005 are financial statements, D406's assets and
 * stock files; with the agreeing forms of "prepared" and "prepare it again". */
function subjectOf(kind: string, period: string) {
  if (kind === 'S1005' || kind === 'S1003')
    return {
      of: `situațiilor financiare (${kind})`,
      it: `Situațiile financiare (${kind})`,
      prepared: 'au fost pregătite',
      again: 'pregătiți-le din nou',
    };
  if (kind === 'D406' && (period.endsWith('-C') || /^\d{4}$/.test(period))) {
    const file = period.endsWith('-C') ? 'de stocuri' : 'de active';
    return {
      of: `fișierului D406 ${file}`,
      it: `Fișierul D406 ${file}`,
      prepared: 'a fost pregătit',
      again: 'pregătiți-l din nou',
    };
  }
  return {
    of: `declarației ${kind}`,
    it: `Declarația ${kind}`,
    prepared: 'a fost pregătită',
    again: 'pregătiți-o din nou',
  };
}

/** A period as a person reads it: a month or a quarter by name (`ianuarie 2027`), a year as
 * itself; D406's stock file by the month or quarter it is asked for. */
function periodText(period: string) {
  const bare = period.replace(/-C$/, '');
  return /^\d{4}$/.test(bare) ? bare : periodName(bare);
}
