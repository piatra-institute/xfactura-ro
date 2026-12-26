import { z } from 'zod';
import type { Issue, Loaded } from '../../kernel';
import type { LocalDate } from '../../time';
import { entityFormOf, individualForms } from '../entity';

/*
 * The holder's money in the books of a PFA, II or IF (agent-ready, `pit/agent.ts`). What they put
 * in or take out is neither income nor an expense (Codul fiscal art. 68 alin. (3) lit. a), alin.
 * (7) lit. a)): it is held on 4551, for the person, in either direction. Their own CAS, CASS and
 * income tax paid from the business's account are money taken out too: the contributions are
 * deducted once, by the D212 (art. 118 alin. (2) lit. b)), the income tax never (art. 68 alin. (7)
 * lit. c)). A company with associates pays one back only what they lent.
 */

export const ownerPurposes = ['own_contributions', 'own_income_tax'] as const;
/** What a payment on 4551 paid for the holder; without it, a withdrawal. */
export const ownerPurpose = z.enum(ownerPurposes);
export type OwnerPurpose = z.infer<typeof ownerPurpose>;

/** Whether the books on a date are an individual's, whose 4551 a payment may open. */
export const holderBooks = (loaded: Loaded, date: LocalDate) =>
  individualForms.includes(entityFormOf(loaded.profile, date));

/** A purpose is the holder's, and only of what is paid out on 4551. */
export const purposeIssue = (
  open: { account: string; purpose?: OwnerPurpose | undefined },
  holder: boolean,
  paid: boolean,
  path: string,
): Issue[] =>
  open.purpose === undefined || (open.account === '4551' && holder && paid)
    ? []
    : [
        {
          code: 'OWNER_PURPOSE',
          severity: 'block',
          message:
            'Contribuțiile și impozitul proprii se indică doar pe o plată din contul 4551 al titularului unei PFA, II sau IF.',
          path: `${path}.purpose`,
        },
      ];
