import { BnrUnavailable, type BnrFile, type BnrPort } from '../../../source/engine/adapters/bnr';

/** BNR's feed, with the days a test publishes; it counts what it is asked. */
export class FakeBnr implements BnrPort {
  readonly days = new Map<string, string>();
  readonly asked: { since: string | null; today: string }[] = [];
  down = false;

  publish(date: string, eur: string) {
    this.days.set(date, eur);
  }

  /** Every weekday of these, both included, as BNR publishes them. */
  publishDays(from: string, to: string, eur: string) {
    for (let at = Date.parse(from); at <= Date.parse(to); at += 86_400_000)
      if (![0, 6].includes(new Date(at).getUTCDay()))
        this.publish(new Date(at).toISOString().slice(0, 10), eur);
  }

  async files(since: string | null, today: string): Promise<BnrFile[]> {
    this.asked.push({ since, today });
    if (this.down) throw new BnrUnavailable('BNR a răspuns 503.');
    const cubes = [...this.days]
      .filter(([date]) => date <= today)
      .sort()
      .slice(since && Date.parse(today) - Date.parse(since) <= 10 * 86_400_000 ? -10 : 0)
      .map(([date, eur]) => `<Cube date="${date}"><Rate currency="EUR">${eur}</Rate></Cube>`)
      .join('');
    return [
      {
        filename: 'nbrfxrates10days.xml',
        bytes: new TextEncoder().encode(
          `<?xml version="1.0" encoding="utf-8"?><DataSet xmlns="https://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>${today}</PublishingDate><MessageType>DR</MessageType></Header><Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>${cubes}</Body></DataSet>`,
        ),
      },
    ];
  }
}
