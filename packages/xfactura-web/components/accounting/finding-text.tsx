import { Fragment } from 'react';
import { findingBlocks } from './finding-blocks';

/** What the engine says in a finding, laid out by its lines: the first sentence stands out, in red
 * where the finding stops the person, then the explanation, each case and its steps. */
export function FindingText({ message, blocks = false }: { message: string; blocks?: boolean }) {
  return (
    <div className="acc-finding">
      {findingBlocks(message).map((block, index) => (
        <Fragment key={index}>
          {block.kind === 'lead' ? (
            <p>
              <strong className={blocks ? 'acc-error' : undefined}>{block.sentence}</strong>
              {block.rest ? ` ${block.rest}` : ''}
            </p>
          ) : block.kind === 'steps' ? (
            <ol start={block.start}>
              {block.items.map((item, at) => (
                <li key={at}>{item}</li>
              ))}
            </ol>
          ) : block.kind === 'list' ? (
            <ul>
              {block.items.map((item, at) => (
                <li key={at}>{item}</li>
              ))}
            </ul>
          ) : block.kind === 'case' ? (
            <h5>{block.text}</h5>
          ) : (
            <p>{block.text}</p>
          )}
        </Fragment>
      ))}
    </div>
  );
}
