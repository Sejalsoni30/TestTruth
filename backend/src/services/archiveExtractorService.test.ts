import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import AdmZip from 'adm-zip';
import {
  ArchiveValidationError,
  DEFAULT_ARCHIVE_LIMITS,
  extractArchiveSafelyToDisk,
  resolveSafePathWithinRoot,
  validateAndExtractArchive,
  writeFileSafelyWithinRoot,
} from './archiveExtractorService.js';
import { validateAndExtractZip } from '../utils/zipValidator.js';

const tempDirsToClean: string[] = [];

async function makeTempDir(prefix = 'tt-archive-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirsToClean.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * Helper to create an in-memory ZIP buffer from entry descriptors.
 */
function buildZipBuffer(
  entries: Array<{ name: string; content?: string | Buffer; attr?: number }>
): Buffer {
  const zip = new AdmZip();
  entries.forEach((item, idx) => {
    const isDir = item.name.endsWith('/') || item.name.endsWith('\\');
    const buf =
      item.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(item.content)
        ? item.content
        : Buffer.from(item.content, 'utf8');
    // Bypass AdmZip.addFile path sanitization & mode masking so tests genuinely embed malicious headers
    const entry = zip.addFile(isDir ? `placeholder_${idx}/` : `placeholder_${idx}.txt`, buf);
    entry.entryName = item.name;
    if (item.attr !== undefined) {
      entry.attr = item.attr;
    }
  });
  return zip.toBuffer();
}

/**
 * Finds the first Central Directory header offset matching PK\x01\x02 in a ZIP buffer.
 */
function findFirstCentralHeaderOffset(zipBuf: Buffer): number {
  for (let i = 0; i <= zipBuf.length - 46; i++) {
    if (
      zipBuf[i] === 0x50 &&
      zipBuf[i + 1] === 0x4b &&
      zipBuf[i + 2] === 0x01 &&
      zipBuf[i + 3] === 0x02
    ) {
      return i;
    }
  }
  throw new Error('Central directory header not found in synthetic buffer');
}

describe('ArchiveExtractorService — Safe Archives & Paths', () => {
  it('extracts sample weak-calculator.zip (including backslash entries) cleanly', async () => {
    const sampleZipPath = fsSync.existsSync(path.resolve(process.cwd(), 'samples/weak-calculator.zip'))
      ? path.resolve(process.cwd(), 'samples/weak-calculator.zip')
      : path.resolve(process.cwd(), '../samples/weak-calculator.zip');
    const zipBuffer = await fs.readFile(sampleZipPath);
    const destDir = await makeTempDir();

    const entries = await extractArchiveSafelyToDisk(zipBuffer, destDir);
    const names = entries.map((e) => e.entryName).sort();

    assert.deepEqual(names, [
      'package.json',
      'src/calculator.js',
      'src/mathUtils.js',
      'test/calculator.test.js',
    ]);

    const calcContent = await fs.readFile(path.join(destDir, 'src', 'calculator.js'), 'utf8');
    assert.ok(calcContent.length > 0);
  });

  it('normalizes benign ./ prefixes, allows Next.js [...slug] filenames, and preserves src/distribution/', async () => {
    const destDir = await makeTempDir();
    const buf = buildZipBuffer([
      { name: './', content: '' },
      { name: './src/index.ts', content: 'export const x = 1;' },
      { name: 'src/pages/[...slug].tsx', content: 'export default function Page() { return null; }' },
      { name: 'src/distribution/calc.js', content: 'module.exports = { ok: true };' },
      { name: 'node_modules/pkg/index.js', content: 'module.exports = {};' },
      { name: '.git/HEAD', content: 'ref: refs/heads/main' },
      { name: 'config/.env.local', content: 'SECRET=123' },
      { name: 'empty.js', content: '' },
    ]);

    const entries = await extractArchiveSafelyToDisk(buf, destDir);
    const names = entries.map((e) => e.entryName).sort();

    assert.deepEqual(names, [
      'empty.js',
      'src/distribution/calc.js',
      'src/index.ts',
      'src/pages/[...slug].tsx',
    ]);

    const onDiskDist = await fs.readFile(path.join(destDir, 'src', 'distribution', 'calc.js'), 'utf8');
    assert.equal(onDiskDist, 'module.exports = { ok: true };');

    // Ignored paths must never be written to disk
    await assert.rejects(() => fs.stat(path.join(destDir, 'node_modules', 'pkg', 'index.js')));
    await assert.rejects(() => fs.stat(path.join(destDir, 'config', '.env.local')));
  });

  it('supports backwards-compatible validateAndExtractZip wrapper', async () => {
    const destDir = await makeTempDir();
    const buf = buildZipBuffer([{ name: 'src/app.js', content: 'console.log(1);' }]);
    const entries = validateAndExtractZip(buf, destDir);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].entryName, 'src/app.js');
    assert.equal(entries[0].getData().toString('utf8'), 'console.log(1);');
  });
});

describe('ArchiveExtractorService — Path Traversal (Zip-Slip)', () => {
  const maliciousPaths = [
    { label: 'parent relative traversal', name: '../evil.js' },
    { label: 'deep parent traversal', name: '../../etc/passwd' },
    { label: 'nested backtracking traversal', name: 'src/sub/../../../evil.js' },
    { label: 'Windows backslash traversal', name: '..\\..\\evil.js' },
    { label: 'mixed slash traversal', name: 'src\\../../evil.js' },
    { label: 'dot prefix traversal', name: './../evil.js' },
    { label: 'Unix absolute path', name: '/etc/passwd' },
    { label: 'UNC network path', name: '\\\\attacker\\share\\evil.js' },
    { label: 'forward UNC path', name: '//attacker/share/evil.js' },
    { label: 'Windows drive letter with slash', name: 'C:\\Windows\\evil.js' },
    { label: 'Windows drive-relative path', name: 'C:evil.js' },
    { label: 'traversal inside directory entry', name: '../../escape_dir/' },
    { label: 'traversal hidden under node_modules', name: 'node_modules/../../../evil.js' },
    { label: 'URL-encoded dot-dot traversal', name: 'src/%2e%2e/%2e%2e/etc/passwd' },
    { label: 'null byte injection', name: 'src/app.js\x00.txt' },
    { label: 'control character injection', name: 'src/bad\nname.js' },
    { label: 'NTFS alternate data stream colon', name: 'src/app.js:hidden' },
    { label: 'Windows reserved device name', name: 'src/CON.js' },
    { label: 'trailing dot segment spoof', name: 'src/evil.js.' },
  ];

  for (const tc of maliciousPaths) {
    it(`blocks ${tc.label}: "${tc.name.replace(/\n/g, '\\n').replace(/\0/g, '\\0')}" before writing to disk`, async () => {
      const destDir = await makeTempDir();
      const buf = buildZipBuffer([
        { name: 'src/safe.js', content: 'export const safe = true;' },
        { name: tc.name, content: tc.name.endsWith('/') ? '' : 'malicious payload' },
      ]);

      await assert.rejects(
        () => extractArchiveSafelyToDisk(buf, destDir),
        (err: any) => err instanceof ArchiveValidationError && err.statusCode === 400 && err.code === 'PATH_TRAVERSAL'
      );

      // Verify atomic pre-write protection: even src/safe.js must NOT be written when archive fails
      const written = await fs.readdir(destDir);
      assert.equal(written.length, 0);
    });
  }

  it('blocks Local File Header vs Central Directory filename desync attack', async () => {
    const destDir = await makeTempDir();
    // Create entry whose length matches both filenames ("src/safe_file.js" vs "../../evil_fi.js", 16 bytes each)
    const zip = new AdmZip();
    zip.addFile('src/safe_file.js', Buffer.from('console.log(1);'));
    const buf = Buffer.from(zip.toBuffer());
    const evilBytes = Buffer.from('../../evil_fi.js', 'utf8');
    assert.equal(evilBytes.length, 16);
    // Local file header filename starts at byte offset 30
    evilBytes.copy(buf, 30);

    assert.throws(
      () => validateAndExtractArchive(buf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'PATH_TRAVERSAL'
    );
  });

  it('blocks case-insensitive duplicate overwrite collisions and file-vs-directory conflicts', async () => {
    const destDir = await makeTempDir();

    const dupZip = buildZipBuffer([
      { name: 'src/index.js', content: 'first' },
      { name: 'src/Index.js', content: 'second' },
    ]);
    assert.throws(
      () => validateAndExtractArchive(dupZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'DUPLICATE_ENTRY'
    );

    const conflictZip = buildZipBuffer([
      { name: 'src', content: 'file acting as dir name' },
      { name: 'src/index.js', content: 'inside file' },
    ]);
    assert.throws(
      () => validateAndExtractArchive(conflictZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'DUPLICATE_ENTRY'
    );
  });
});

describe('ArchiveExtractorService — Nested Directory Bombs', () => {
  it('blocks deeply nested file path exceeding maxDirectoryDepth before writing to disk', async () => {
    const destDir = await makeTempDir();
    const deepDirs = Array.from({ length: DEFAULT_ARCHIVE_LIMITS.maxDirectoryDepth + 2 }, (_, i) => `d${i}`).join('/');
    const buf = buildZipBuffer([
      { name: 'src/good.js', content: 'ok' },
      { name: `${deepDirs}/deep.js`, content: 'too deep' },
    ]);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(buf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'PATH_DEPTH_EXCEEDED'
    );

    assert.deepEqual(await fs.readdir(destDir), []);
  });

  it('blocks deeply nested explicit directory-only entry exceeding maxDirectoryDepth', async () => {
    const destDir = await makeTempDir();
    const deepDirEntry = Array.from({ length: DEFAULT_ARCHIVE_LIMITS.maxDirectoryDepth + 1 }, (_, i) => `dir${i}`).join('/') + '/';
    const buf = buildZipBuffer([
      { name: 'src/good.js', content: 'ok' },
      { name: deepDirEntry, content: '' },
    ]);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(buf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'PATH_DEPTH_EXCEEDED'
    );
  });

  it('blocks entry count bomb and directory count bomb', async () => {
    const destDir = await makeTempDir();

    // Directory count flood (> default 250)
    const dirBombEntries = Array.from({ length: DEFAULT_ARCHIVE_LIMITS.maxDirectoryCount + 5 }, (_, i) => ({
      name: `folder_${i}/`,
      content: '',
    }));
    dirBombEntries.push({ name: 'index.js', content: 'ok' });
    const dirBombBuf = buildZipBuffer(dirBombEntries);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(dirBombBuf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'DIRECTORY_BOMB'
    );

    // Total entry count flood (> default 500)
    const fileBombEntries = Array.from({ length: DEFAULT_ARCHIVE_LIMITS.maxEntryCount + 2 }, (_, i) => ({
      name: `file_${i}.js`,
      content: 'x',
    }));
    const fileBombBuf = buildZipBuffer(fileBombEntries);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(fileBombBuf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'DIRECTORY_BOMB'
    );
  });

  it('blocks excessively long archive entry paths (> maxPathLength)', async () => {
    const destDir = await makeTempDir();
    const longSegment = 'a'.repeat(120);
    const buf = buildZipBuffer([
      { name: `${longSegment}/${longSegment}/file.js`, content: 'too long' },
    ]);

    assert.throws(
      () => validateAndExtractArchive(buf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'PATH_TOO_LONG'
    );
  });
});

describe('ArchiveExtractorService — Symlink Escapes', () => {
  it('blocks Unix symlink entry (S_IFLNK) inside archive', async () => {
    const destDir = await makeTempDir();
    const symlinkMode = (0o120777 << 16) >>> 0;
    const buf = buildZipBuffer([
      { name: 'src/good.js', content: 'export const x = 1;' },
      { name: 'src/escape.js', content: '../../etc/passwd', attr: symlinkMode },
    ]);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(buf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_NOT_ALLOWED'
    );

    assert.deepEqual(await fs.readdir(destDir), []);
  });

  it('blocks Unix symlink disguised inside node_modules/ or Windows NTFS reparse point', async () => {
    const destDir = await makeTempDir();

    const hiddenSymlinkZip = buildZipBuffer([
      { name: 'src/app.js', content: 'ok' },
      { name: 'node_modules/escape', content: '/etc/shadow', attr: (0o120777 << 16) >>> 0 },
    ]);
    assert.throws(
      () => validateAndExtractArchive(hiddenSymlinkZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_NOT_ALLOWED'
    );

    // NTFS reparse point (junction / symlink): 0x0400 / 0x0410
    const ntfsReparseZip = buildZipBuffer([
      { name: 'src/reparse.js', content: 'C:\\Windows\\win.ini', attr: 0x0420 },
    ]);
    assert.throws(
      () => validateAndExtractArchive(ntfsReparseZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_NOT_ALLOWED'
    );

    // Special FIFO / socket mode
    const fifoZip = buildZipBuffer([
      { name: 'src/pipe', content: '', attr: (0o010644 << 16) >>> 0 },
    ]);
    assert.throws(
      () => validateAndExtractArchive(fifoZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_NOT_ALLOWED'
    );
  });

  it('blocks on-disk symlink/junction escape in destination directory before writing files', async () => {
    const outerTmp = await makeTempDir('tt-symlink-escape-');
    const outsideSecretDir = path.join(outerTmp, 'outside');
    const extractRoot = path.join(outerTmp, 'sandbox');
    await fs.mkdir(outsideSecretDir, { recursive: true });
    await fs.mkdir(extractRoot, { recursive: true });

    const symlinkSubdir = path.join(extractRoot, 'src');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fsSync.symlinkSync(outsideSecretDir, symlinkSubdir, linkType);

    const safeArchiveBuf = buildZipBuffer([
      { name: 'src/pwned.js', content: 'malicious write through symlink' },
    ]);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(safeArchiveBuf, extractRoot),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_ESCAPE'
    );

    // Verify nothing was written outside sandbox
    assert.deepEqual(await fs.readdir(outsideSecretDir), []);

    // Also verify writeFileSafelyWithinRoot and resolveSafePathWithinRoot block symlink targets
    await assert.rejects(
      () => writeFileSafelyWithinRoot(extractRoot, 'src/pwned.js', 'escape attempt'),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_ESCAPE'
    );

    await assert.rejects(
      () => resolveSafePathWithinRoot(extractRoot, 'src/pwned.js'),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'SYMLINK_ESCAPE'
    );
  });
});

describe('ArchiveExtractorService — Oversized Files, Zip Bombs & Corrupt Archives', () => {
  it('blocks default >10MB oversized file before decompressing or writing to disk', async () => {
    const destDir = await makeTempDir();
    // 10.5 MB entry exceeds DEFAULT_ARCHIVE_LIMITS.maxSingleFileBytes (10 MB)
    const hugeBuf = buildZipBuffer([
      { name: 'src/ok.js', content: 'export const x = 1;' },
      { name: 'src/huge.js', content: Buffer.alloc(10.5 * 1024 * 1024, 97) },
    ]);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(hugeBuf, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'FILE_TOO_LARGE'
    );

    assert.deepEqual(await fs.readdir(destDir), []);
  });

  it('blocks single oversized file exceeding custom maxSingleFileBytes before writing to disk', async () => {
    const destDir = await makeTempDir();
    // Create a non-compressible random-like 60 KB payload and verify custom 32 KB single file cap
    const pseudoRandomBuf = zlib.deflateRawSync(Buffer.from('a'.repeat(50000)));
    const payload = Buffer.alloc(60 * 1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = ((i * 131 + 17) ^ pseudoRandomBuf[i % pseudoRandomBuf.length]) & 0x7f;
    }

    const buf = buildZipBuffer([
      { name: 'src/small.js', content: 'ok' },
      { name: 'src/large.js', content: payload },
    ]);

    await assert.rejects(
      () =>
        extractArchiveSafelyToDisk(buf, destDir, {
          maxSingleFileBytes: 32 * 1024,
        }),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'FILE_TOO_LARGE'
    );

    assert.deepEqual(await fs.readdir(destDir), []);
  });

  it('blocks multi-file archive exceeding maxTotalUncompressedBytes even when each file fits individually', async () => {
    const destDir = await makeTempDir();
    const makeIncompressibleChunk = (seed: number, len: number) => {
      const b = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        b[i] = 65 + ((i * 37 + seed * 13 + (i >> 3)) % 26);
      }
      return b;
    };

    const buf = buildZipBuffer([
      { name: 'src/part1.js', content: makeIncompressibleChunk(1, 20000) },
      { name: 'src/part2.js', content: makeIncompressibleChunk(2, 20000) },
      { name: 'src/part3.js', content: makeIncompressibleChunk(3, 20000) },
    ]);

    await assert.rejects(
      () =>
        extractArchiveSafelyToDisk(buf, destDir, {
          maxSingleFileBytes: 30000,
          maxTotalUncompressedBytes: 45000,
        }),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'ARCHIVE_TOO_LARGE'
    );

    assert.deepEqual(await fs.readdir(destDir), []);
  });

  it('blocks high compression ratio zip bomb', async () => {
    const destDir = await makeTempDir();
    // 512 KB of zeros compresses down to ~500 bytes (ratio ~1000:1)
    const bombBuf = buildZipBuffer([{ name: 'src/bomb.txt', content: Buffer.alloc(512 * 1024, 0) }]);

    await assert.rejects(
      () => extractArchiveSafelyToDisk(bombBuf, destDir),
      (err: any) =>
        err instanceof ArchiveValidationError && err.code === 'COMPRESSION_RATIO_EXCEEDED'
    );
  });

  it('blocks spoofed ZIP header size (claiming size = 0 on deflated payload)', async () => {
    const destDir = await makeTempDir();
    const zip = new AdmZip();
    zip.addFile('src/spoof.js', Buffer.alloc(64 * 1024, 65));
    const buf = Buffer.from(zip.toBuffer());

    // Patch Central Directory uncompressed size (offset +24 = CENLEN) to 0 so naive AdmZip omits maxOutputLength!
    const cenOffset = findFirstCentralHeaderOffset(buf);
    buf.writeUInt32LE(0, cenOffset + 24);

    assert.throws(
      () => validateAndExtractArchive(buf, destDir),
      (err: any) =>
        err instanceof ArchiveValidationError &&
        (err.code === 'FILE_TOO_LARGE' || err.code === 'CORRUPT_ARCHIVE')
    );
  });

  it('blocks overlapping local header offset bombs and encrypted/corrupt archives', async () => {
    const destDir = await makeTempDir();

    // Empty / non-ZIP / truncated / empty archive checks
    assert.throws(
      () => validateAndExtractArchive(Buffer.alloc(0), destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'EMPTY_ARCHIVE'
    );

    assert.throws(
      () => validateAndExtractArchive(Buffer.from('not a real zip archive'), destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'INVALID_ARCHIVE'
    );

    const emptyZip = new AdmZip().toBuffer();
    assert.throws(
      () => validateAndExtractArchive(emptyZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'EMPTY_ARCHIVE'
    );

    // Overlapping local header offsets (two entries pointing to offset 0)
    const overlapZip = buildZipBuffer([
      { name: 'src/a.js', content: 'console.log("a");' },
      { name: 'src/b.js', content: 'console.log("b");' },
    ]);
    const cen1 = findFirstCentralHeaderOffset(overlapZip);
    const cen2 = overlapZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), cen1 + 46);
    overlapZip.writeUInt32LE(0, cen2 + 42); // CENOFF -> 0 (duplicate offset)

    assert.throws(
      () => validateAndExtractArchive(overlapZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'CORRUPT_ARCHIVE'
    );

    // Encrypted entry flag (bit 0 = 0x0001 at CENFLG offset +8)
    const encZip = buildZipBuffer([{ name: 'src/secret.js', content: 'console.log(1);' }]);
    const encCen = findFirstCentralHeaderOffset(encZip);
    encZip.writeUInt16LE(encZip.readUInt16LE(encCen + 8) | 0x0001, encCen + 8);

    assert.throws(
      () => validateAndExtractArchive(encZip, destDir),
      (err: any) => err instanceof ArchiveValidationError && err.code === 'ENCRYPTED_ARCHIVE'
    );
  });
});
