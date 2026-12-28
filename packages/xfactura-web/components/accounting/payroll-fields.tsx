'use client';

import { DateField, MoneyField, Select } from './ui';
import type { ComponentProps } from 'react';

/* The payroll's fields: the kit's, addressing the person formally, with amounts that are never
 * negative. */

export const Amount = (props: ComponentProps<typeof MoneyField>) => (
  <MoneyField formal nonNegative {...props} />
);
export const Day = (props: ComponentProps<typeof DateField>) => <DateField formal {...props} />;
export const Choice = (props: ComponentProps<typeof Select>) => (
  <Select placeholder="Alegeți" {...props} />
);
