// Bun test preload that sets the system clock from XFACTURA_TEST_NOW when set.
//   bun test --preload scripts/testing/clock.ts <test>
import { setSystemTime } from 'bun:test';

const raw = process.env.XFACTURA_TEST_NOW;
if (raw) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T12:00:00.000Z`)
    : /^\d+$/.test(raw)
      ? new Date(Number(raw))
      : new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid XFACTURA_TEST_NOW value: ${raw}`);
  }
  setSystemTime(parsed);
}
