'use client';

import { SectionLink } from './navigation';
import { obligationGap } from './work-model';

/** What blocks a return on the deadline page: its blocking gap, which a question or a rule
 * settles and so links to Întrebări, and its FORMAT_GAP, which no question settles. Nothing when
 * the row has no gap. */
export function ObligationGapNote({
  gap,
  waiting,
}: {
  gap: string | null;
  waiting: number | null;
}) {
  const { blocking, format } = obligationGap(gap);
  if (!blocking && !format) return null;
  return (
    <div className="acc-filing-note">
      <h4>Ce blochează declarația</h4>
      {blocking ? <p className="acc-error">{blocking}</p> : null}
      {format ? <p className="acc-error">{format}</p> : null}
      {waiting ? <p>Regulile pentru {waiting} așteaptă verificarea expertului contabil.</p> : null}
      {blocking ? <SectionLink section="questions">Deschide Întrebări</SectionLink> : null}
    </div>
  );
}
