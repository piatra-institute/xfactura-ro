import { test as base, expect } from '@playwright/test';
import { e2eClock } from '../../../playwright.config';

/**
 * Browser suite fixture: pins the browser's `Date.now` and `new Date` to the same instant the
 * engine processes run on, leaving timers running normally.
 */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.clock.setFixedTime(e2eClock);
    await use(context);
  },
});

export { expect };
