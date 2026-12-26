import type { LocalDate } from 'xfactura-core/time';

/**
 * BNR's reference rates as it publishes them for programs («Cursurile pieței valutare în format
 * XML», bnr.ro/23988): the latest ten days (`nbrfxrates10days.xml`) and a file per year, at
 * curs.bnr.ro, over HTTPS (the older www.bnr.ro addresses redirect to its home page). BNR asks
 * programs to keep what they read rather than ask again, so the engine asks only for days it does
 * not know. Read on 26 December 2026.
 */
export const BNR_URL = 'https://curs.bnr.ro';

export type BnrFile = { filename: string; bytes: Uint8Array };

/** BNR's rates as the engine reads them. */
export interface BnrPort {
  /** The files that hold the days after `since` up to `today`, as published. */
  files(since: LocalDate | null, today: LocalDate): Promise<BnrFile[]>;
}

/** No usable answer: no response, or an HTTP error. */
export class BnrUnavailable extends Error {}

const dayMs = 86_400_000;
/** The ten days published span at least this many calendar days. */
const recentDays = 10;

/** The files to ask for: the latest days when they reach back to `since`, else the years from it;
 * without any known day, this year and the previous one. */
export function bnrFiles(since: LocalDate | null, today: LocalDate): string[] {
  if (since && Date.parse(today) - Date.parse(since) <= recentDays * dayMs)
    return ['nbrfxrates10days.xml'];
  const year = Number(today.slice(0, 4));
  const first = since ? Number(since.slice(0, 4)) : year - 1;
  return Array.from({ length: year - first + 1 }, (_, index) => {
    return `files/xml/years/nbrfxrates${first + index}.xml`;
  });
}

export class BnrService implements BnrPort {
  constructor(
    private readonly options: {
      fetch?: typeof fetch;
      /** Milliseconds before a call is abandoned as unanswered. */
      timeout?: number;
    } = {},
  ) {}

  async files(since: LocalDate | null, today: LocalDate) {
    const found: BnrFile[] = [];
    for (const path of bnrFiles(since, today)) {
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await (this.options.fetch ?? fetch)(`${BNR_URL}/${path}`, {
          redirect: 'error',
          signal: AbortSignal.timeout(this.options.timeout ?? 30_000),
        });
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw new BnrUnavailable(`BNR nu a răspuns (${(error as Error).message}).`);
      }
      // A new year's file does not exist before its first banking day, in the first week.
      const [year, first] = [today.slice(0, 4), today.slice(5) <= '01-07'];
      if (response.status === 404 && first && path.endsWith(`${year}.xml`)) continue;
      if (!response.ok) throw new BnrUnavailable(`BNR a răspuns ${response.status}.`);
      found.push({ filename: path.split('/').at(-1)!, bytes });
    }
    return found;
  }
}
