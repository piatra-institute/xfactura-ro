import { addDays, type LocalDate } from '../../time';
import type { ETransportRule } from './parameters';

/*
 * RO e-Transport (OUG nr. 41/2022), tracked, never integrated: since OUG nr. 115/2023 art. LXXIV
 * every international road transport of goods is declared, whatever the goods (art. 1 alin. (2)), by
 * the party art. 8^1 names, which gives the carrier the UIT code before the transport starts; high
 * fiscal risk decides only transports inside Romania, which the engine does not list. It lists each
 * transport its books hold (an intra-community acquisition or supply, an import, an export), who
 * declares it and by when, and the UIT code a person records. Whether the transport was by road and
 * over the vehicle's and the load's limits is the person's answer (`etransport.uit`), never
 * presumed.
 */

export const etransportFlows = ['acquisition', 'supply', 'import', 'export'] as const;
export type ETransportFlow = (typeof etransportFlows)[number];

/** Who declares a transport (art. 8^1). */
export const etransportDeclarant: Record<ETransportFlow, string> = {
  acquisition: 'beneficiarul din România al achiziției intracomunitare (art. 8^1 lit. b))',
  supply: 'furnizorul din România al livrării intracomunitare (art. 8^1 lit. c))',
  import: 'destinatarul înscris în declarația vamală de import (art. 8^1 lit. a))',
  export: 'expeditorul înscris în declarația vamală de export (art. 8^1 lit. a))',
};

/** Which transports are declared, for the messages that ask for a UIT code: the vehicle and the load
 * (the joint order's art. 1 alin. (4)) and the exceptions a small company meets (art. 16 lit. b)
 * and c), as OUG nr. 43/2024 set them). */
export const etransportScope =
  'Se declară doar un transport rutier cu un vehicul de cel puțin 2,5 tone (masa maximă admisă), cu o încărcătură de peste 500 kg sau de peste 10.000 de lei, indiferent de felul bunurilor; coletele poștale duse de un prestator de servicii poștale și produsele accizabile însoțite de document electronic EMCS nu se declară (OUG nr. 41/2022 art. 1 alin. (2) și art. 16; Ordinul nr. 1.337/1.268/2024 art. 1 alin. (4)).';

/** The texts the obligation rests on. */
export const etransportClauses = [
  'OUG41/2022:art.8',
  'OUG115/2023:art.LXXIV',
  'OUG41/2022:art.11',
  'OUG132/2022:art.I.11',
  'OPANAF1337/2024:art.1(4)',
  'OUG43/2024:art.II.4',
  'OUG41/2022:consolidat',
] as const;

export interface ETransportObligation {
  flow: ETransportFlow;
  declarant: string;
  /** The transport's expected start: the supply's or the declaration's date. */
  start: LocalDate;
  /** The data are declared from `declareFrom` until the transport starts (art. 11 alin. (1)). */
  declareFrom: LocalDate;
  declareBy: LocalDate;
  /** The UIT code's last valid day (alin. (2)). */
  validUntil: LocalDate;
}

/** The window art. 11 gives a transport starting on `start`. */
export function etransportObligation(
  flow: ETransportFlow,
  start: LocalDate,
  rule: ETransportRule,
): ETransportObligation {
  return {
    flow,
    declarant: etransportDeclarant[flow],
    start,
    declareFrom: addDays(start, -rule.declareDaysBefore),
    declareBy: start,
    validUntil: addDays(
      start,
      (flow === 'acquisition' && rule.acquisitionValidityDays
        ? rule.acquisitionValidityDays
        : rule.validityDays) - 1,
    ),
  };
}
