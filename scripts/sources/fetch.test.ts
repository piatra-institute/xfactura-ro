import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LegalSource } from '../../packages/xfactura-core/src/ro/sources';
import { excerptsFor, locateSnapshot } from '../review/snapshots';
import { fetchSources, runCli, sha256, sourceDirectory, type FetchLike } from './fetch';

const tempDirs: string[] = [];
const makeTempRoot = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'xfactura-sources-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const bytesOf = (text: string) => new TextEncoder().encode(text);

function fakeFetch(
  responses: Record<string, { body: Uint8Array | string; status?: number; contentType?: string }>,
): FetchLike {
  return async (url: string) => {
    const entry = responses[url];
    if (!entry) return new Response('Not Found', { status: 404 });
    const body = typeof entry.body === 'string' ? entry.body : new Uint8Array(entry.body);
    return new Response(body, {
      status: entry.status ?? 200,
      headers: { 'content-type': entry.contentType ?? 'text/html' },
    });
  };
}

function makeSource(
  id: string,
  url: string,
  snapshotHashes: readonly string[],
  fetch = true,
): LegalSource {
  return {
    id,
    kind: 'official_document',
    title: `Synthetic source ${id}`,
    issuer: 'Test Issuer',
    publication: null,
    urls: [url],
    fetch,
    snapshots: snapshotHashes.map((hash) => ({
      url,
      sha256: hash,
      retrievedOn: '2026-10-29',
      mediaType: 'text/html',
    })),
  };
}

describe('fetchSources', () => {
  test('unchanged bytes are verified without rewriting the local file (same mtime)', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/Cod_fiscal.htm';
    const original = bytesOf('<p>Art. 291 alin. (1): cota standard este 21%.</p>');
    const hash = sha256(original);
    const dir = sourceDirectory(root, 'TEST/Cod-fiscal');
    mkdirSync(dir, { recursive: true });
    const localFile = path.join(dir, 'Cod_fiscal.htm');
    writeFileSync(localFile, original);
    const fixedTime = new Date('2026-10-29T10:00:00Z');
    utimesSync(localFile, fixedTime, fixedTime);
    const beforeMtime = statSync(localFile).mtimeMs;

    const result = await fetchSources({
      sources: [makeSource('TEST/Cod-fiscal', url, [hash])],
      root,
      fetch: fakeFetch({ [url]: { body: original } }),
      log: () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.drift).toBe(0);
    expect(result.lines).toEqual(['verified TEST/Cod-fiscal']);
    expect(result.outcomes).toEqual([
      {
        kind: 'verified',
        sourceId: 'TEST/Cod-fiscal',
        url,
        sha256: hash,
        path: localFile,
        written: false,
      },
    ]);
    expect(statSync(localFile).mtimeMs).toBe(beforeMtime);
    expect(readdirSync(dir)).toEqual(['Cod_fiscal.htm']);
  });

  test('changed bytes keep the registered file intact byte for byte, write beside it, and exit 1', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/Cod_fiscal.htm';
    const registeredBytes = bytesOf('<p>Art. 291 alin. (1): cota standard 21% (2026).</p>');
    const driftedBytes = bytesOf('<p>Art. 291 alin. (1): text actualizat decembrie 2026.</p>');
    const oldHash = sha256(registeredBytes);
    const newHash = sha256(driftedBytes);

    const dir = sourceDirectory(root, 'TEST/Cod-fiscal');
    mkdirSync(dir, { recursive: true });
    const registeredPath = path.join(dir, 'Cod_fiscal.htm');
    writeFileSync(registeredPath, registeredBytes);
    const fixedTime = new Date('2026-10-29T10:00:00Z');
    utimesSync(registeredPath, fixedTime, fixedTime);
    const beforeMtime = statSync(registeredPath).mtimeMs;

    const result = await fetchSources({
      sources: [makeSource('TEST/Cod-fiscal', url, [oldHash])],
      root,
      fetch: fakeFetch({ [url]: { body: driftedBytes } }),
      log: () => {},
    });

    const besidePath = path.join(dir, `Cod_fiscal.htm.${newHash.slice(0, 12)}`);
    expect(result.exitCode).toBe(1);
    expect(result.drift).toBe(1);
    expect(new Uint8Array(readFileSync(registeredPath))).toEqual(registeredBytes);
    expect(statSync(registeredPath).mtimeMs).toBe(beforeMtime);
    expect(new Uint8Array(readFileSync(besidePath))).toEqual(driftedBytes);
    expect(result.lines[0]).toContain('DRIFT TEST/Cod-fiscal');
    expect(result.lines[0]).toContain(oldHash);
    expect(result.lines[0]).toContain(newHash);
    expect(result.lines[0]).toContain(besidePath);
    expect(result.lines[0]).not.toContain('missing and drifted');

    // Review packet snapshot lookup and excerpt cutting still resolve the registered copy.
    const located = locateSnapshot('TEST/Cod-fiscal', { url, sha256: oldHash }, root);
    expect(located).toEqual({ path: registeredPath, sha256: oldHash });
    const [excerpt] = excerptsFor(
      [
        {
          key: 'ro.synthetic',
          description: 'Synthetic item',
          versions: [],
          sources: [
            {
              clause: 'TEST/Cod-fiscal:art.291',
              role: 'cited',
              source: 'TEST/Cod-fiscal',
              title: 'Cod fiscal test',
              locator: 'art. 291',
              status: 'located',
              summary: 'Standard rate',
              snapshots: [{ url, sha256: oldHash }],
              anchors: [{ from: 'Art. 291 alin. (1):', to: '(2026).' }],
            },
          ],
          readings: { engine: 'A', alternative: 'B' },
          cases: [],
          question: { text: 'Q?', options: { A: 'A', B: 'B', C: 'C' } },
          gaps: [],
          scope: { profiles: [], obligations: [] },
        },
      ],
      () => 'text/html',
      root,
    );
    expect(excerpt?.shown).toBe(true);
    expect(excerpt?.snapshotSha256).toBe(oldHash);

    // Once the new snapshot is also registered on the same URL, both coexist and locateSnapshot
    // resolves both hashes.
    const verifyBoth = await fetchSources({
      sources: [makeSource('TEST/Cod-fiscal', url, [oldHash, newHash])],
      root,
      fetch: fakeFetch({ [url]: { body: driftedBytes } }),
      log: () => {},
    });
    expect(verifyBoth.exitCode).toBe(0);
    expect(verifyBoth.lines).toEqual(['verified TEST/Cod-fiscal']);
    expect(locateSnapshot('TEST/Cod-fiscal', { url, sha256: oldHash }, root)).toEqual({
      path: registeredPath,
      sha256: oldHash,
    });
    expect(locateSnapshot('TEST/Cod-fiscal', { url, sha256: newHash }, root)).toEqual({
      path: besidePath,
      sha256: newHash,
    });
  });

  test('a missing local snapshot whose URL now serves different bytes is reported as missing and drifted, never silently replaced', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/OPANAF_591.pdf';
    const oldHash = sha256('original-2016-bytes');
    const driftedBytes = bytesOf('revised-2027-bytes');
    const newHash = sha256(driftedBytes);

    const result = await fetchSources({
      sources: [makeSource('OPANAF591/TEST', url, [oldHash])],
      root,
      fetch: fakeFetch({ [url]: { body: driftedBytes, contentType: 'application/pdf' } }),
      log: () => {},
    });

    const dir = sourceDirectory(root, 'OPANAF591/TEST');
    const canonicalPath = path.join(dir, 'OPANAF_591.pdf');
    const besidePath = path.join(dir, `OPANAF_591.pdf.${newHash.slice(0, 12)}`);

    expect(result.exitCode).toBe(1);
    expect(result.drift).toBe(1);
    expect(existsSync(canonicalPath)).toBe(false);
    expect(new Uint8Array(readFileSync(besidePath))).toEqual(driftedBytes);
    expect(result.outcomes[0]?.kind).toBe('missing_and_drifted');
    expect(result.lines[0]).toContain('missing and drifted');
    expect(result.lines[0]).toContain(oldHash);
    expect(result.lines[0]).toContain(newHash);
    expect(result.lines[0]).toContain(besidePath);
    expect(locateSnapshot('OPANAF591/TEST', { url, sha256: oldHash }, root)).toEqual({
      unavailable: 'snapshot missing',
    });
  });

  test('a new source without a snapshot keeps the bytes and prints the hash', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/HG_2027.pdf';
    const body = bytesOf('%PDF-1.4 synthetic minimum wage act');
    const hash = sha256(body);

    const result = await fetchSources({
      sources: [makeSource('HG1/2027', url, [])],
      root,
      fetch: fakeFetch({ [url]: { body, contentType: 'application/pdf' } }),
      log: () => {},
    });

    const expectedPath = path.join(sourceDirectory(root, 'HG1/2027'), 'HG_2027.pdf');
    expect(result.exitCode).toBe(0);
    expect(new Uint8Array(readFileSync(expectedPath))).toEqual(body);
    expect(result.lines[0]).toContain('new HG1/2027');
    expect(result.lines[0]).toContain(`sha256 ${hash}`);
    expect(result.lines[0]).toContain('application/pdf');
    expect(result.lines[0]).toContain(expectedPath);
  });

  test('a missing local snapshot with unchanged bytes is restored', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/L_70_2015.pdf';
    const body = bytesOf('%PDF-1.4 synthetic cash discipline act');
    const hash = sha256(body);

    const result = await fetchSources({
      sources: [makeSource('L70/TEST', url, [hash])],
      root,
      fetch: fakeFetch({ [url]: { body, contentType: 'application/pdf' } }),
      log: () => {},
    });

    const restoredPath = path.join(sourceDirectory(root, 'L70/TEST'), 'L_70_2015.pdf');
    expect(result.exitCode).toBe(0);
    expect(result.outcomes).toEqual([
      {
        kind: 'restored',
        sourceId: 'L70/TEST',
        url,
        sha256: hash,
        path: restoredPath,
        written: true,
      },
    ]);
    expect(new Uint8Array(readFileSync(restoredPath))).toEqual(body);
    expect(result.lines[0]).toContain('restored L70/TEST');
    expect(result.lines[0]).toContain(restoredPath);
  });

  test('inbox matching identifies registered owner-downloaded snapshots and reports unregistered ones', async () => {
    const root = makeTempRoot();
    const inbox = path.join(root, 'inbox');
    mkdirSync(inbox, { recursive: true });
    const knownBytes = bytesOf('owner-downloaded e-Factura limits');
    const unknownBytes = bytesOf('unregistered draft document');
    const knownHash = sha256(knownBytes);
    const unknownHash = sha256(unknownBytes);
    writeFileSync(path.join(inbox, 'limite.txt'), knownBytes);
    writeFileSync(path.join(inbox, 'draft.txt'), unknownBytes);

    const result = await fetchSources({
      sources: [
        makeSource('MF/limite-test', 'https://example.test/manual/limite.txt', [knownHash], false),
      ],
      root,
      fetch: fakeFetch({}),
      log: () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(result.inbox).toEqual([
      { name: 'draft.txt', sha256: unknownHash, sourceId: null },
      { name: 'limite.txt', sha256: knownHash, sourceId: 'MF/limite-test' },
    ]);
    expect(result.lines).toEqual([
      `inbox draft.txt: sha256 ${unknownHash}, not yet registered`,
      'inbox limite.txt: MF/limite-test',
    ]);
  });

  test('--dry-run and --root report what would be written without writing anything', async () => {
    const root = makeTempRoot();
    const targetRoot = path.join(root, 'custom-sources');
    const urlNew = 'https://example.test/static/new.pdf';
    const urlDrift = 'https://example.test/static/drifted.pdf';
    const newBytes = bytesOf('new act bytes');
    const driftedBytes = bytesOf('changed act bytes');
    const oldHash = sha256('old act bytes');

    const logged: string[] = [];
    const code = await runCli(['--root', targetRoot, '--dry-run'], {
      sources: [makeSource('ACT/NEW', urlNew, []), makeSource('ACT/DRIFT', urlDrift, [oldHash])],
      fetch: fakeFetch({
        [urlNew]: { body: newBytes, contentType: 'application/pdf' },
        [urlDrift]: { body: driftedBytes, contentType: 'application/pdf' },
      }),
      log: (line) => logged.push(line),
    });

    expect(code).toBe(1);
    expect(existsSync(targetRoot)).toBe(false);
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain('dry-run: would write');
    expect(logged[0]).toContain(path.join(sourceDirectory(targetRoot, 'ACT/NEW'), 'new.pdf'));
    expect(logged[1]).toContain('missing and drifted');
    expect(logged[1]).toContain('dry-run: would write');
    expect(logged[1]).toContain(
      path.join(
        sourceDirectory(targetRoot, 'ACT/DRIFT'),
        `drifted.pdf.${sha256(driftedBytes).slice(0, 12)}`,
      ),
    );
  });
});
