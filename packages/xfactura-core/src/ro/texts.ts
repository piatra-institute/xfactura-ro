/*
 * Amounts and dates as a Romanian reader writes them, for messages and questions; data keeps its
 * own spelling (`6500.00`, `2026-10-07`).
 */

/** Amounts as a Romanian reader writes them: 1.234,56. */
export function lei(bani: bigint): string {
  const negative = bani < 0n;
  const digits = (negative ? -bani : bani).toString().padStart(3, '0');
  const whole = digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${negative ? '-' : ''}${whole},${digits.slice(-2)}`;
}

/** A date as a Romanian reader writes it: 07.10.2026. */
export const roDate = (date: string) => date.split('-').reverse().join('.');

/** An amount of the data (`6500.00`, whole lei) as a Romanian reader writes it: 6.500,00, 6.500. */
export const roAmount = (amount: string | number) => {
  const [whole = '', fraction] = String(amount).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
};

/** A count with its noun: «1 diferență», «3 diferențe», «20 de diferențe». Romanian puts «de» after
 * a number ending in 20 to 99 or 00. */
export const roCount = (count: number, one: string, many: string) =>
  count === 1
    ? `1 ${one}`
    : `${count} ${count && (count % 100 === 0 || count % 100 >= 20) ? 'de ' : ''}${many}`;

/** Why a storno would take an open item past zero (`OPEN_ITEM_REVERSED`): it takes back what its
 * entry put on the item, and other entries have settled that since, whichever their kind. */
export const settledSince =
  'Poziția deschisă prin această înregistrare a fost stinsă, total sau parțial, prin alte înregistrări (plată, încasare, compensare, notă de credit sau altă regularizare). Stornați întâi acele înregistrări, apoi pe aceasta.';
