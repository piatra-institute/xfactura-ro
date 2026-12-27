import type { DataClass } from 'xfactura-core/kernel';
import type { PartyIdentities } from '../db/identity';

/*
 * A hash of content the engine withholds tells that content to whoever can guess it: an amount or a
 * CNP is found from the plain SHA-256 of a record in less than a second. So a caller who may not
 * read every personal class gets each such hash keyed for the company (`PartyIdentities.ofWithheld`)
 * and bound to what it names. An operation that takes a proposal's, a request's or a manifest's hash
 * takes either form and compares, records and binds the approval to the plain one.
 */

/** What a caller must read to be given these hashes as the engine keeps them. A hash covers its
 * whole record, whichever part a view shows. */
export const hashedClasses: readonly DataClass[] = ['health', 'payroll', 'personal'];

/** A SHA-256 in a value, but not one inside a longer word or an identifier (`cnp:k1:…`). */
const plainHash = /(?<![\w:])[0-9a-f]{64}(?!\w)/g;

/** The record a hash is bound to, so that its keyed form names no other. */
const scopes = {
  proposal: (id: string, version: number) => `proposal/${id}/${version}`,
  action: (id: string) => `action/${id}`,
  manifest: 'manifest',
  value: 'value',
};

/** What a value without its own ids is about: the item or view that holds it. */
type About = { proposalId?: string; version?: number; actionId?: string };

export class WithheldHashes {
  constructor(private readonly identities: PartyIdentities | undefined) {}

  private keyed(companyId: string, scope: string, hash: string) {
    if (!this.identities) throw new Error('Withheld hashes need the installation secret.');
    return this.identities.ofWithheld(companyId, scope, hash);
  }

  ofProposal(companyId: string, id: string, version: number, effectHash: string) {
    return this.keyed(companyId, scopes.proposal(id, version), effectHash);
  }

  ofAction(companyId: string, id: string, previewHash: string) {
    return this.keyed(companyId, scopes.action(id), previewHash);
  }

  ofManifest(companyId: string, manifestHash: string) {
    return this.keyed(companyId, scopes.manifest, manifestHash);
  }

  /** The hash itself when what a caller gave is either of its forms; what the caller gave when it
   * is neither, for the comparison that refuses it. */
  named(plain: string, keyed: string, given: string) {
    return given === keyed ? plain : given;
  }

  /** A JSON value with every hash in it keyed: one an operation takes back in the form that
   * operation takes, any other only as a mark that what it covers is the same or has changed. */
  within<T>(companyId: string, value: T, about: About = {}): T {
    const text = (item: string) =>
      item.replace(plainHash, (hash) => this.keyed(companyId, scopes.value, hash));
    const walk = (item: unknown): unknown => {
      if (typeof item === 'string') return text(item);
      if (Array.isArray(item)) return item.map(walk);
      if (!item || typeof item !== 'object') return item;
      const record = item as Record<string, unknown>;
      const proposal = record.proposalId ?? about.proposalId;
      const version = record.version ?? about.version;
      const action = record.id ?? about.actionId;
      return Object.fromEntries(
        Object.entries(record).map(([name, child]) => {
          if (typeof child !== 'string' || !child.match(plainHash)) return [name, walk(child)];
          if (name === 'effectHash' && typeof proposal === 'string' && typeof version === 'number')
            return [name, this.ofProposal(companyId, proposal, version, child)];
          if (name === 'previewHash' && typeof action === 'string')
            return [name, this.ofAction(companyId, action, child)];
          if (name === 'manifestHash') return [name, this.ofManifest(companyId, child)];
          return [name, text(child)];
        }),
      );
    };
    return walk(value) as T;
  }
}
