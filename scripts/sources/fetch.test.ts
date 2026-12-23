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
import * as prettier from 'prettier';
import {
  retrievedBy,
  type LegalSource,
  type Snapshot,
} from '../../packages/xfactura-core/src/ro/sources';
import { excerptsFor, locateSnapshot } from '../review/snapshots';
import { fetchDay, fetchSources, runCli, sha256, sourceDirectory, type FetchLike } from './fetch';
import { registerDirectory, runCli as runRegister } from './register';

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

/** A register of these sources, written as the source files are (Prettier, single quotes), in a
 * folder of its own: the fetch writes retrieval days there, never to the repository's register. */
async function registerOf(sources: readonly LegalSource[]) {
  const directory = makeTempRoot();
  const file = path.join(directory, 'sources.ts');
  writeFileSync(
    file,
    await prettier.format(`export const sources = ${JSON.stringify(sources)};`, {
      ...(await prettier.resolveConfig(path.join(registerDirectory, 'index.ts'))),
      parser: 'typescript',
    }),
  );
  return { directory, file };
}

/** The register's copies of a source as the file now states them: a fresh module each time,
 * outside the register's folder. */
async function copiesIn(file: string, sourceId: string): Promise<readonly Snapshot[]> {
  const fresh = path.join(makeTempRoot(), 'sources.ts');
  writeFileSync(fresh, readFileSync(file));
  const { sources } = (await import(fresh)) as { sources: LegalSource[] };
  return sources.find((source) => source.id === sourceId)!.snapshots;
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

    const sources = [makeSource('TEST/Cod-fiscal', url, [hash])];
    const register = await registerOf(sources);
    const result = await fetchSources({
      sources,
      root,
      fetch: fakeFetch({ [url]: { body: original } }),
      log: () => {},
      today: () => '2026-12-20',
      registerDirectory: register.directory,
    });

    expect(result.exitCode).toBe(0);
    expect(result.drift).toBe(0);
    expect(result.lines).toEqual([
      'verified TEST/Cod-fiscal',
      `retrieved TEST/Cod-fiscal: copy ${hash.slice(0, 12)} retrieved on 2026-12-20, recorded in sources.ts`,
    ]);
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
      today: () => '2026-12-20',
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
    // Nobody registered the new bytes: the line gives the day to register them with.
    expect(result.lines[0]).toEndWith("register it with retrievedOn: '2026-12-20'.");
    expect(result.retrievals).toEqual([]);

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
    const both = [makeSource('TEST/Cod-fiscal', url, [oldHash, newHash])];
    const verifyBoth = await fetchSources({
      sources: both,
      root,
      fetch: fakeFetch({ [url]: { body: driftedBytes } }),
      log: () => {},
      today: () => '2026-12-20',
      registerDirectory: (await registerOf(both)).directory,
    });
    expect(verifyBoth.exitCode).toBe(0);
    expect(verifyBoth.lines).toEqual([
      'verified TEST/Cod-fiscal',
      `retrieved TEST/Cod-fiscal: copy ${newHash.slice(0, 12)} retrieved on 2026-12-20, recorded in sources.ts`,
    ]);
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
      today: () => '2026-12-21',
    });

    const expectedPath = path.join(sourceDirectory(root, 'HG1/2027'), 'HG_2027.pdf');
    expect(result.exitCode).toBe(0);
    expect(new Uint8Array(readFileSync(expectedPath))).toEqual(body);
    expect(result.lines[0]).toContain('new HG1/2027');
    expect(result.lines[0]).toContain(`sha256 ${hash}`);
    expect(result.lines[0]).toContain('application/pdf');
    expect(result.lines[0]).toContain(expectedPath);
    expect(result.lines[0]).toEndWith(
      `(kept at ${expectedPath}); register it with retrievedOn: '2026-12-21'`,
    );
  });

  test('a missing local snapshot with unchanged bytes is restored', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/L_70_2015.pdf';
    const body = bytesOf('%PDF-1.4 synthetic cash discipline act');
    const hash = sha256(body);

    const sources = [makeSource('L70/TEST', url, [hash])];
    const register = await registerOf(sources);
    const result = await fetchSources({
      sources,
      root,
      fetch: fakeFetch({ [url]: { body, contentType: 'application/pdf' } }),
      log: () => {},
      today: () => '2026-12-21',
      registerDirectory: register.directory,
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
    // Fetched again, the copy is retrieved again: its day goes to the register.
    expect((await copiesIn(register.file, 'L70/TEST'))[0]).toMatchObject({
      retrievedOn: '2026-12-21',
      retrievals: ['2026-10-29', '2026-12-21'],
    });
  });

  test('each fetch of registered bytes writes its day to the register, keeping the earlier days', async () => {
    const root = makeTempRoot();
    const url = 'https://example.test/static/Cod_fiscal.htm';
    const bytes = bytesOf('<p>Art. 291 alin. (1): cota standard este 21%.</p>');
    const hash = sha256(bytes);
    const sources = [makeSource('TEST/Cod-fiscal', url, [hash])];
    const register = await registerOf(sources);
    const fetchOn = (day: string, dryRun = false) =>
      fetchSources({
        sources,
        root,
        fetch: fakeFetch({ [url]: { body: bytes } }),
        log: () => {},
        today: () => day,
        registerDirectory: register.directory,
        dryRun,
      });
    const written = readFileSync(register.file, 'utf8');

    // A dry run writes nothing, and says so.
    const dry = await fetchOn('2026-12-20', true);
    expect(dry.retrievals).toEqual([
      { sourceId: 'TEST/Cod-fiscal', sha256: hash, day: '2026-12-20', recorded: null },
    ]);
    expect(dry.lines.at(-1)).toEndWith('(dry-run: the register is not written)');
    expect(readFileSync(register.file, 'utf8')).toBe(written);

    // December: the day joins the one registered by hand, and becomes retrievedOn.
    expect((await fetchOn('2026-12-20')).retrievals[0]!.recorded).toEqual({
      kind: 'recorded',
      file: register.file,
      retrievedOn: '2026-12-20',
      retrievals: ['2026-10-29', '2026-12-20'],
    });
    const december = readFileSync(register.file, 'utf8');
    // Only the entry's days changed, written as the register's files are.
    expect(december).toBe(
      written.replace(
        /(\s+)retrievedOn: '2026-10-29',/,
        "$1retrievedOn: '2026-12-20',$1retrievals: ['2026-10-29', '2026-12-20'],",
      ),
    );
    expect(december).not.toBe(written);
    // The same day again changes nothing.
    const again = await fetchOn('2026-12-20');
    expect(again.retrievals[0]!.recorded?.kind).toBe('already');
    expect(again.lines.at(-1)).toEndWith('retrieved on 2026-12-20, already recorded');
    expect(readFileSync(register.file, 'utf8')).toBe(december);

    // A year later, the same bytes: the latest day leads, and December's reading stays December's.
    await fetchOn('2027-12-15');
    const [copy] = await copiesIn(register.file, 'TEST/Cod-fiscal');
    expect(copy).toMatchObject({
      retrievedOn: '2027-12-15',
      retrievals: ['2026-10-29', '2026-12-20', '2027-12-15'],
    });
    expect(retrievedBy(copy!, '2026-12-30')).toBe('2026-12-20');
    expect(retrievedBy(copy!, '2027-12-20')).toBe('2027-12-15');
    // A day before the last recorded one is not recorded: the history only grows forward, so a
    // late entry cannot move the day a renewal read the copy.
    const recorded = readFileSync(register.file, 'utf8');
    const late = await fetchOn('2027-06-01');
    expect(late.retrievals[0]!.recorded).toEqual({
      kind: 'earlier',
      file: register.file,
      latest: '2027-12-15',
    });
    expect(late.lines.at(-1)).toEndWith(
      'retrieved on 2027-06-01; not recorded: its last recorded retrieval is 2027-12-15, and the history only grows forward',
    );
    expect(readFileSync(register.file, 'utf8')).toBe(recorded);

    // The same bytes registered under a moved URL are the same copy: its day is recorded too.
    const moved = 'https://example.test/moved/Cod_fiscal.htm';
    const elsewhere = await fetchSources({
      sources: [{ ...sources[0]!, urls: [moved] }],
      root,
      fetch: fakeFetch({ [moved]: { body: bytes } }),
      log: () => {},
      today: () => '2028-01-05',
      registerDirectory: register.directory,
    });
    expect(elsewhere.outcomes[0]!.kind).toBe('new');
    expect(elsewhere.lines[0]).not.toContain('register it with');
    expect((await copiesIn(register.file, 'TEST/Cod-fiscal'))[0]!.retrievedOn).toBe('2028-01-05');

    // A copy in no register file is reported, not invented.
    const nowhere = await fetchSources({
      sources,
      root,
      fetch: fakeFetch({ [url]: { body: bytes } }),
      log: () => {},
      today: () => '2028-01-06',
      registerDirectory: makeTempRoot(),
    });
    expect(nowhere.retrievals[0]!.recorded).toEqual({ kind: 'not registered' });
    expect(nowhere.lines.at(-1)).toContain('not recorded: no register file in');
  });

  test('a fetch is dated by the calendar in Bucharest, not in UTC', () => {
    // 22:30 UTC on 31 December is 00:30 in Bucharest (UTC+2): already the new year there.
    expect(fetchDay(Date.parse('2026-12-31T22:30:00Z'))).toBe('2027-01-01');
    expect(fetchDay(Date.parse('2026-12-31T21:59:59Z'))).toBe('2026-12-31');
    // In summer (UTC+3), the day turns an hour earlier.
    expect(fetchDay(Date.parse('2027-06-30T21:30:00Z'))).toBe('2027-07-01');
    expect(fetchDay(Date.parse('2027-06-30T20:30:00Z'))).toBe('2027-06-30');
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
    // The system's own files (`.DS_Store`) are no copies, and are not reported.
    writeFileSync(path.join(inbox, '.DS_Store'), bytesOf('Finder state'));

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

describe('recording a copy downloaded by hand', () => {
  /** The command in this process, with its output and the given clock. */
  const record = async (directory: string, args: string[], now?: number) => {
    const out: string[] = [];
    const code = await runRegister([...args, '--register', directory], {
      ...(now === undefined ? {} : { now: () => now }),
      log: (line) => out.push(line),
      error: (line) => out.push(line),
    });
    return { code, out: out.join('\n') };
  };

  test('the command writes the day of the download, by default today in Bucharest', async () => {
    const hash = sha256('a manual download of the e-Factura limits');
    const other = sha256('a copy of another source');
    const sources = [
      makeSource('MF/limite-test', 'https://example.test/manual/limite.txt', [hash], false),
      makeSource('MF/other', 'https://example.test/manual/other.txt', [other], false),
    ];
    const register = await registerOf(sources);

    // As a script, it records the day given.
    const script = Bun.spawnSync(
      [
        'bun',
        path.join(import.meta.dir, 'register.ts'),
        'MF/limite-test',
        hash,
        '--day',
        '2026-12-20',
        '--register',
        register.directory,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    expect(script.exitCode).toBe(0);
    expect(script.stdout.toString()).toBe(
      `MF/limite-test: copy ${hash.slice(0, 12)} retrieved on 2026-12-20, recorded in sources.ts\n`,
    );
    expect((await copiesIn(register.file, 'MF/limite-test'))[0]).toMatchObject({
      retrievedOn: '2026-12-20',
      retrievals: ['2026-10-29', '2026-12-20'],
    });
    const december = readFileSync(register.file, 'utf8');
    const again = await record(register.directory, ['MF/limite-test', hash, '--day', '2026-12-20']);
    expect(again).toEqual({
      code: 0,
      out: `MF/limite-test: copy ${hash.slice(0, 12)} retrieved on 2026-12-20, already recorded`,
    });

    // A day before the last one, a copy the source does not hold, or a malformed argument: nothing
    // is written.
    const earlier = await record(register.directory, [
      'MF/limite-test',
      hash,
      '--day',
      '2026-11-30',
    ]);
    expect(earlier.code).toBe(1);
    expect(earlier.out).toContain(
      'not recorded: its last recorded retrieval is 2026-12-20, and the history only grows forward',
    );
    const elsewhere = await record(register.directory, [
      'MF/limite-test',
      other,
      '--day',
      '2026-12-21',
    ]);
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.out).toContain('not recorded: no register file in');
    expect(
      (await record(register.directory, ['MF/limite-test', hash, '--day', '20.12.2026'])).code,
    ).toBe(2);
    expect((await record(register.directory, ['MF/limite-test', 'abc'])).code).toBe(2);
    expect(readFileSync(register.file, 'utf8')).toBe(december);

    // Without --day, the day is today's in Bucharest: 22:30 UTC on 31 December is already 2027.
    const newYear = await record(
      register.directory,
      ['MF/other', other],
      Date.parse('2026-12-31T22:30:00Z'),
    );
    expect(newYear).toEqual({
      code: 0,
      out: `MF/other: copy ${other.slice(0, 12)} retrieved on 2027-01-01, recorded in sources.ts`,
    });
  }, 60_000);
});
