import path from 'path';
import { constants as fsConstants } from 'fs';
import fs from 'fs/promises';
import zlib from 'zlib';
import AdmZip from 'adm-zip';

export type ArchiveErrorCode =
  | 'INVALID_ARCHIVE'
  | 'CORRUPT_ARCHIVE'
  | 'EMPTY_ARCHIVE'
  | 'PATH_TRAVERSAL'
  | 'SYMLINK_NOT_ALLOWED'
  | 'SYMLINK_ESCAPE'
  | 'DIRECTORY_BOMB'
  | 'PATH_DEPTH_EXCEEDED'
  | 'PATH_TOO_LONG'
  | 'FILE_TOO_LARGE'
  | 'ARCHIVE_TOO_LARGE'
  | 'COMPRESSION_RATIO_EXCEEDED'
  | 'ENCRYPTED_ARCHIVE'
  | 'UNSUPPORTED_COMPRESSION'
  | 'DUPLICATE_ENTRY'
  | 'NO_SUPPORTED_FILES';

export class ArchiveValidationError extends Error {
  public readonly statusCode: number;
  public readonly code: ArchiveErrorCode;

  constructor(
    message: string,
    code: ArchiveErrorCode = 'INVALID_ARCHIVE',
    statusCode: number = 400
  ) {
    super(message);
    this.name = 'ArchiveValidationError';
    this.code = code;
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, ArchiveValidationError.prototype);
  }
}

export interface ValidatedZipEntry {
  entryName: string;
  normalizedPath: string;
  isText: boolean;
  size: number;
  getData: () => Buffer;
}

export interface ArchiveExtractionOptions {
  maxArchiveBufferBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxSingleFileBytes?: number;
  maxEntryCount?: number;
  maxDirectoryCount?: number;
  maxDirectoryDepth?: number;
  maxPathLength?: number;
  maxSegmentLength?: number;
  maxCompressionRatio?: number;
  compressionRatioCheckMinBytes?: number;
  allowEmptyArchive?: boolean;
}

export interface SafeRelativePathResult {
  cleanRelativePath: string;
  segments: string[];
  directoryDepth: number;
  isRootDirectory: boolean;
  resolvedPath: string;
}

export const DEFAULT_ARCHIVE_LIMITS: Required<ArchiveExtractionOptions> = {
  maxArchiveBufferBytes: 25 * 1024 * 1024, // 25 MB compressed ZIP upload cap
  maxTotalUncompressedBytes: 50 * 1024 * 1024, // 50 MB total uncompressed payload cap
  maxSingleFileBytes: 10 * 1024 * 1024, // 10 MB single-file uncompressed cap
  maxEntryCount: 500, // Max total entries in archive
  maxDirectoryCount: 250, // Max directory entries
  maxDirectoryDepth: 16, // Max nested directory levels
  maxPathLength: 240, // Safe cross-platform relative path limit
  maxSegmentLength: 200, // Max single path component length
  maxCompressionRatio: 100, // Reject >100:1 compression bombs when size >= threshold
  compressionRatioCheckMinBytes: 256 * 1024, // 256 KB threshold for ratio enforcement
  allowEmptyArchive: false,
};

export const ALLOWED_TEXT_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.txt',
  '.yml',
  '.yaml',
]);

const IGNORED_DIRECTORY_SEGMENTS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'coverage',
]);

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_SPANNED_SIG = 0x08074b50;

const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATED = 8;

const POSIX_FILE_TYPE_MASK = 0o170000;
const POSIX_IFIFO = 0o010000;
const POSIX_IFCHR = 0o020000;
const POSIX_IFDIR = 0o040000;
const POSIX_IFBLK = 0o060000;
const POSIX_IFREG = 0o100000;
const POSIX_IFLNK = 0o120000;
const POSIX_IFSOCK = 0o140000;

const NTFS_REPARSE_POINT_FLAG = 0x0400;
const DOS_DIRECTORY_FLAG = 0x10;

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const ILLEGAL_SEGMENT_CHAR_REGEX = /[<>:"|?*\x00-\x1f\x7f]/;
const WINDOWS_RESERVED_NAME_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

// Standard IEEE 802.3 CRC-32 fallback table for Node runtimes without zlib.crc32
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function mergeOptions(options?: ArchiveExtractionOptions): Required<ArchiveExtractionOptions> {
  return {
    ...DEFAULT_ARCHIVE_LIMITS,
    ...(options || {}),
  };
}

function computeCrc32(buf: Buffer): number {
  const nativeCrc32 = (zlib as unknown as { crc32?: (data: Buffer) => number }).crc32;
  if (typeof nativeCrc32 === 'function') {
    return nativeCrc32(buf) >>> 0;
  }

  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function verifyCrc32(data: Buffer, expectedCrc: number, entryPath: string): void {
  const actualCrc = computeCrc32(data);
  if (actualCrc !== (expectedCrc >>> 0)) {
    throw new ArchiveValidationError(
      `Corrupted archive entry "${entryPath}": CRC32 checksum mismatch.`,
      'CORRUPT_ARCHIVE'
    );
  }
}

export function isPathContained(rootPath: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function tryDecodeUriComponent(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes a relative archive/upload path against traversal,
 * absolute/drive/UNC prefixes, illegal characters, nested directory depth, and target boundary containment.
 */
export function validateRelativeArchivePath(
  rawPath: string,
  destinationDir: string,
  options?: {
    isDirectory?: boolean;
    maxDirectoryDepth?: number;
    maxPathLength?: number;
    maxSegmentLength?: number;
  }
): SafeRelativePathResult {
  const isDirectory = options?.isDirectory ?? false;
  const maxDirectoryDepth = options?.maxDirectoryDepth ?? DEFAULT_ARCHIVE_LIMITS.maxDirectoryDepth;
  const maxPathLength = options?.maxPathLength ?? DEFAULT_ARCHIVE_LIMITS.maxPathLength;
  const maxSegmentLength = options?.maxSegmentLength ?? DEFAULT_ARCHIVE_LIMITS.maxSegmentLength;

  if (!rawPath || typeof rawPath !== 'string') {
    throw new ArchiveValidationError('Archive contains an empty entry path.', 'INVALID_ARCHIVE');
  }

  if (CONTROL_CHAR_REGEX.test(rawPath)) {
    throw new ArchiveValidationError(
      `Security Exception: Illegal null-byte or control character detected in entry path "${rawPath}".`,
      'PATH_TRAVERSAL'
    );
  }

  if (/^[a-zA-Z]:/.test(rawPath)) {
    throw new ArchiveValidationError(
      `Security Exception: Drive-letter prefix detected in entry "${rawPath}".`,
      'PATH_TRAVERSAL'
    );
  }

  const slashNormalized = rawPath.replace(/\\/g, '/');

  if (slashNormalized.startsWith('/')) {
    throw new ArchiveValidationError(
      `Security Exception: Absolute or UNC path is not permitted in entry "${rawPath}".`,
      'PATH_TRAVERSAL'
    );
  }

  const trimmed = isDirectory ? slashNormalized.replace(/\/+$/, '') : slashNormalized;

  if (trimmed === '' || trimmed === '.') {
    if (isDirectory) {
      return {
        cleanRelativePath: '',
        segments: [],
        directoryDepth: 0,
        isRootDirectory: true,
        resolvedPath: path.resolve(destinationDir),
      };
    }
    throw new ArchiveValidationError(
      `Invalid empty or dot filename in archive entry "${rawPath}".`,
      'PATH_TRAVERSAL'
    );
  }

  const rawSegments = trimmed.split('/');
  const cleanSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (seg === '') {
      throw new ArchiveValidationError(
        `Security Exception: Malformed empty path segment in entry "${rawPath}".`,
        'PATH_TRAVERSAL'
      );
    }

    const nfkcSeg = seg.normalize('NFKC');
    const uriDecoded = tryDecodeUriComponent(seg);

    if (
      seg === '..' ||
      nfkcSeg === '..' ||
      (uriDecoded !== null &&
        (uriDecoded === '..' ||
          uriDecoded.normalize('NFKC') === '..' ||
          uriDecoded.includes('/') ||
          uriDecoded.includes('\\')))
    ) {
      throw new ArchiveValidationError(
        `Security Exception: Detected illegal path traversal attempt in entry "${rawPath}".`,
        'PATH_TRAVERSAL'
      );
    }

    if (seg === '.' || nfkcSeg === '.') {
      if (!isDirectory && i === rawSegments.length - 1) {
        throw new ArchiveValidationError(
          `Security Exception: Invalid "." target segment in entry "${rawPath}".`,
          'PATH_TRAVERSAL'
        );
      }
      continue;
    }

    if (ILLEGAL_SEGMENT_CHAR_REGEX.test(seg)) {
      throw new ArchiveValidationError(
        `Security Exception: Unsupported character in path segment "${seg}" of entry "${rawPath}".`,
        'PATH_TRAVERSAL'
      );
    }

    if (/[. ]$/.test(seg)) {
      throw new ArchiveValidationError(
        `Security Exception: Trailing dot or space is not allowed in path segment "${seg}" of entry "${rawPath}".`,
        'PATH_TRAVERSAL'
      );
    }

    if (WINDOWS_RESERVED_NAME_REGEX.test(seg)) {
      throw new ArchiveValidationError(
        `Security Exception: Reserved OS device name "${seg}" is not permitted in entry "${rawPath}".`,
        'PATH_TRAVERSAL'
      );
    }

    if (seg.length > maxSegmentLength) {
      throw new ArchiveValidationError(
        `Archive path segment "${seg.slice(0, 40)}..." exceeds maximum length (${maxSegmentLength} characters).`,
        'PATH_TOO_LONG'
      );
    }

    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    if (isDirectory) {
      return {
        cleanRelativePath: '',
        segments: [],
        directoryDepth: 0,
        isRootDirectory: true,
        resolvedPath: path.resolve(destinationDir),
      };
    }
    throw new ArchiveValidationError(
      `Invalid archive entry path "${rawPath}".`,
      'INVALID_ARCHIVE'
    );
  }

  const cleanRelativePath = cleanSegments.join('/');
  const directoryDepth = isDirectory ? cleanSegments.length : cleanSegments.length - 1;

  if (directoryDepth > maxDirectoryDepth) {
    throw new ArchiveValidationError(
      `Security Exception: Nested directory depth (${directoryDepth}) exceeds maximum allowed (${maxDirectoryDepth}) for entry "${cleanRelativePath}".`,
      'PATH_DEPTH_EXCEEDED'
    );
  }

  if (cleanRelativePath.length > maxPathLength) {
    throw new ArchiveValidationError(
      `Security Exception: Entry path length (${cleanRelativePath.length}) exceeds maximum allowed (${maxPathLength}) for entry "${cleanRelativePath.slice(0, 60)}...".`,
      'PATH_TOO_LONG'
    );
  }

  const normalizedDest = path.resolve(destinationDir);
  const resolvedPath = path.resolve(normalizedDest, ...cleanSegments);

  if (!isPathContained(normalizedDest, resolvedPath)) {
    throw new ArchiveValidationError(
      `Security Exception: Entry "${rawPath}" resolves outside destination boundary.`,
      'PATH_TRAVERSAL'
    );
  }

  return {
    cleanRelativePath,
    segments: cleanSegments,
    directoryDepth,
    isRootDirectory: false,
    resolvedPath,
  };
}

export function shouldIgnoreRelativePath(cleanRelativePath: string, segments: string[]): boolean {
  if (segments.some((seg) => IGNORED_DIRECTORY_SEGMENTS.has(seg))) {
    return true;
  }

  const basename = segments[segments.length - 1] || cleanRelativePath;
  if (basename === '.env' || basename.startsWith('.env.')) {
    return true;
  }

  return false;
}

function assertEntryNotSymlinkOrSpecial(
  entry: AdmZip.IZipEntry,
  entryName: string,
  declaredAsDirectory: boolean
): void {
  const attr = entry.header.attr >>> 0;
  const unixMode = (attr >>> 16) & 0xffff;
  const unixFileType = unixMode & POSIX_FILE_TYPE_MASK;
  const dosAttr = attr & 0xffff;

  if ((dosAttr & NTFS_REPARSE_POINT_FLAG) !== 0) {
    throw new ArchiveValidationError(
      `Security Exception: Symbolic link / NTFS reparse point is not permitted in entry "${entryName}".`,
      'SYMLINK_NOT_ALLOWED'
    );
  }

  if (unixFileType === POSIX_IFLNK) {
    throw new ArchiveValidationError(
      `Security Exception: Symbolic link entry "${entryName}" is not permitted in uploaded archives.`,
      'SYMLINK_NOT_ALLOWED'
    );
  }

  if (
    unixFileType === POSIX_IFIFO ||
    unixFileType === POSIX_IFCHR ||
    unixFileType === POSIX_IFBLK ||
    unixFileType === POSIX_IFSOCK
  ) {
    throw new ArchiveValidationError(
      `Security Exception: Special file entry "${entryName}" (mode 0o${unixFileType.toString(8)}) is not permitted.`,
      'SYMLINK_NOT_ALLOWED'
    );
  }

  if (unixFileType !== 0 && unixFileType !== POSIX_IFREG && unixFileType !== POSIX_IFDIR) {
    throw new ArchiveValidationError(
      `Security Exception: Unsupported file mode (0o${unixFileType.toString(8)}) in entry "${entryName}".`,
      'SYMLINK_NOT_ALLOWED'
    );
  }

  if (declaredAsDirectory && unixFileType === POSIX_IFREG) {
    throw new ArchiveValidationError(
      `Invalid archive entry "${entryName}": directory marker conflicts with regular file attributes.`,
      'CORRUPT_ARCHIVE'
    );
  }

  if (!declaredAsDirectory && unixFileType === POSIX_IFDIR && entry.header.size > 0) {
    throw new ArchiveValidationError(
      `Invalid archive entry "${entryName}": directory file mode has non-zero payload.`,
      'CORRUPT_ARCHIVE'
    );
  }
}

function prevalidateZipContainer(
  zipBuffer: Buffer,
  limits: Required<ArchiveExtractionOptions>
): void {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw new ArchiveValidationError('Uploaded ZIP archive is empty.', 'EMPTY_ARCHIVE');
  }

  if (zipBuffer.length > limits.maxArchiveBufferBytes) {
    throw new ArchiveValidationError(
      `ZIP archive exceeds maximum allowable upload size (${Math.round(limits.maxArchiveBufferBytes / (1024 * 1024))}MB).`,
      'ARCHIVE_TOO_LARGE'
    );
  }

  if (zipBuffer.length < 22) {
    throw new ArchiveValidationError(
      'Invalid ZIP archive: file is truncated or too small to contain ZIP headers.',
      'INVALID_ARCHIVE'
    );
  }

  const headSig = zipBuffer.readUInt32LE(0);
  if (
    headSig !== ZIP_LOCAL_HEADER_SIG &&
    headSig !== ZIP_EOCD_SIG &&
    headSig !== ZIP_SPANNED_SIG
  ) {
    throw new ArchiveValidationError(
      'Invalid ZIP archive: unrecognized file signature.',
      'INVALID_ARCHIVE'
    );
  }

  // Scan backward from end for End of Central Directory record (EOCD)
  const minOffset = Math.max(0, zipBuffer.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer[i] === 0x50 && zipBuffer.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new ArchiveValidationError(
      'Invalid or corrupted ZIP archive: missing End of Central Directory header.',
      'INVALID_ARCHIVE'
    );
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries !== 0xffff && totalEntries > limits.maxEntryCount) {
    throw new ArchiveValidationError(
      `Security Exception: ZIP archive contains too many entries (${totalEntries} > limit of ${limits.maxEntryCount}).`,
      'DIRECTORY_BOMB'
    );
  }

  if (centralDirOffset !== 0xffffffff && centralDirSize !== 0xffffffff) {
    if (centralDirOffset + centralDirSize > eocdOffset) {
      throw new ArchiveValidationError(
        'Invalid or corrupted ZIP archive: central directory bounds exceed archive length.',
        'CORRUPT_ARCHIVE'
      );
    }
  }
}

function validateAndLocateLocalHeader(
  zipBuffer: Buffer,
  entry: AdmZip.IZipEntry,
  seenOffsets: Set<number>,
  entryName: string
): number {
  const offset = entry.header.offset;

  if (!Number.isFinite(offset) || offset < 0 || offset + 30 > zipBuffer.length) {
    throw new ArchiveValidationError(
      `Invalid or corrupted ZIP archive: out-of-bounds local header offset for "${entryName}".`,
      'CORRUPT_ARCHIVE'
    );
  }

  if (seenOffsets.has(offset)) {
    throw new ArchiveValidationError(
      `Security Exception: Overlapping ZIP local header offset detected at entry "${entryName}" (potential archive bomb).`,
      'CORRUPT_ARCHIVE'
    );
  }
  seenOffsets.add(offset);

  if (zipBuffer.readUInt32LE(offset) !== ZIP_LOCAL_HEADER_SIG) {
    throw new ArchiveValidationError(
      `Invalid or corrupted ZIP archive: bad local file header signature at entry "${entryName}".`,
      'CORRUPT_ARCHIVE'
    );
  }

  const localFnameLen = zipBuffer.readUInt16LE(offset + 26);
  const localExtraLen = zipBuffer.readUInt16LE(offset + 28);
  const localNameStart = offset + 30;
  const localNameEnd = localNameStart + localFnameLen;
  const localDataStart = localNameEnd + localExtraLen;

  if (localNameEnd > zipBuffer.length || localDataStart > zipBuffer.length) {
    throw new ArchiveValidationError(
      `Invalid or corrupted ZIP archive: local header length exceeds archive bounds for "${entryName}".`,
      'CORRUPT_ARCHIVE'
    );
  }

  const localNameBuf = zipBuffer.subarray(localNameStart, localNameEnd);
  if (Buffer.compare(localNameBuf, entry.rawEntryName) !== 0) {
    throw new ArchiveValidationError(
      `Security Exception: ZIP local header filename does not match central directory for "${entryName}".`,
      'PATH_TRAVERSAL'
    );
  }

  return localDataStart;
}

function decompressAndVerifyEntry(
  zipBuffer: Buffer,
  entry: AdmZip.IZipEntry,
  localDataStart: number,
  normalizedPath: string,
  limits: Required<ArchiveExtractionOptions>,
  remainingBudget: number
): Buffer {
  const isEncrypted =
    Boolean((entry.header as unknown as { encrypted?: boolean }).encrypted) ||
    (entry.header.flags & 0x0001) !== 0;

  if (isEncrypted) {
    throw new ArchiveValidationError(
      `Encrypted ZIP entry "${normalizedPath}" is not supported. Please upload an unencrypted archive.`,
      'ENCRYPTED_ARCHIVE'
    );
  }

  const method = entry.header.method;
  if (method !== ZIP_METHOD_STORED && method !== ZIP_METHOD_DEFLATED) {
    throw new ArchiveValidationError(
      `Unsupported compression method (${method}) for archive entry "${normalizedPath}".`,
      'UNSUPPORTED_COMPRESSION'
    );
  }

  const declaredSize = entry.header.size;
  const compressedSize = entry.header.compressedSize;

  if (compressedSize < 0 || localDataStart + compressedSize > zipBuffer.length) {
    throw new ArchiveValidationError(
      `Invalid or corrupted ZIP archive: compressed data exceeds archive bounds for "${normalizedPath}".`,
      'CORRUPT_ARCHIVE'
    );
  }

  if (declaredSize > limits.maxSingleFileBytes) {
    throw new ArchiveValidationError(
      `Security Exception: Archive entry "${normalizedPath}" (${declaredSize} bytes) exceeds maximum allowed single file size (${limits.maxSingleFileBytes} bytes).`,
      'FILE_TOO_LARGE'
    );
  }

  if (declaredSize > remainingBudget) {
    throw new ArchiveValidationError(
      `Security Exception: ZIP payload exceeds maximum allowable uncompressed size (${Math.round(limits.maxTotalUncompressedBytes / (1024 * 1024))}MB).`,
      'ARCHIVE_TOO_LARGE'
    );
  }

  const compressedSlice = zipBuffer.subarray(localDataStart, localDataStart + compressedSize);

  if (method === ZIP_METHOD_STORED) {
    if (compressedSize !== declaredSize) {
      throw new ArchiveValidationError(
        `Corrupted archive entry "${normalizedPath}": stored compressed size (${compressedSize}) mismatches uncompressed size (${declaredSize}).`,
        'CORRUPT_ARCHIVE'
      );
    }
    const data = Buffer.from(compressedSlice);
    verifyCrc32(data, entry.header.crc, normalizedPath);
    return data;
  }

  // DEFLATED entry validation
  if (declaredSize === 0 && compressedSize === 0) {
    if ((entry.header.crc >>> 0) !== 0) {
      throw new ArchiveValidationError(
        `Corrupted empty archive entry "${normalizedPath}": non-zero CRC32 checksum.`,
        'CORRUPT_ARCHIVE'
      );
    }
    return Buffer.alloc(0);
  }

  if (declaredSize > 0 && compressedSize === 0) {
    throw new ArchiveValidationError(
      `Corrupted archive entry "${normalizedPath}": non-zero declared size with empty compressed stream.`,
      'CORRUPT_ARCHIVE'
    );
  }

  if (
    declaredSize >= limits.compressionRatioCheckMinBytes &&
    compressedSize > 0 &&
    declaredSize / compressedSize > limits.maxCompressionRatio
  ) {
    throw new ArchiveValidationError(
      `Security Exception: Excessive compression ratio detected in entry "${normalizedPath}" (potential decompression bomb).`,
      'COMPRESSION_RATIO_EXCEEDED'
    );
  }

  const maxAllowedInflate = Math.min(limits.maxSingleFileBytes, remainingBudget);
  let data: Buffer;
  try {
    data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxAllowedInflate });
  } catch (err: unknown) {
    const nodeErr = err as { code?: string; message?: string };
    if (nodeErr?.code === 'ERR_BUFFER_TOO_LARGE') {
      const exceededSingleLimit = remainingBudget >= limits.maxSingleFileBytes;
      throw new ArchiveValidationError(
        exceededSingleLimit
          ? `Security Exception: Decompressed entry "${normalizedPath}" exceeds maximum allowed file size (${limits.maxSingleFileBytes} bytes).`
          : `Security Exception: Decompressed archive exceeds maximum allowable uncompressed size (${limits.maxTotalUncompressedBytes} bytes).`,
        exceededSingleLimit ? 'FILE_TOO_LARGE' : 'ARCHIVE_TOO_LARGE'
      );
    }
    throw new ArchiveValidationError(
      `Corrupted archive entry "${normalizedPath}": decompression failed (${nodeErr?.message || 'invalid deflate stream'}).`,
      'CORRUPT_ARCHIVE'
    );
  }

  if (data.length !== declaredSize) {
    throw new ArchiveValidationError(
      `Security Exception: Archive entry "${normalizedPath}" header size (${declaredSize}) mismatches actual decompressed size (${data.length}).`,
      'CORRUPT_ARCHIVE'
    );
  }

  if (
    data.length >= limits.compressionRatioCheckMinBytes &&
    compressedSize > 0 &&
    data.length / compressedSize > limits.maxCompressionRatio
  ) {
    throw new ArchiveValidationError(
      `Security Exception: Excessive compression ratio detected in entry "${normalizedPath}" (potential decompression bomb).`,
      'COMPRESSION_RATIO_EXCEEDED'
    );
  }

  verifyCrc32(data, entry.header.crc, normalizedPath);
  return data;
}

/**
 * Validates and extracts a ZIP buffer completely in memory before any disk writes occur.
 * Enforces Zip-slip, nested directory bomb, symlink/special-file, header consistency,
 * duplicate/conflict, and decompression bomb protections across ALL entries (even ignored paths).
 */
export function validateAndExtractArchive(
  zipBuffer: Buffer,
  destinationDir: string,
  options?: ArchiveExtractionOptions
): ValidatedZipEntry[] {
  const limits = mergeOptions(options);
  prevalidateZipContainer(zipBuffer, limits);

  let entries: AdmZip.IZipEntry[];
  try {
    const zip = new AdmZip(zipBuffer, { noSort: true });
    entries = zip.getEntries();
  } catch (err: unknown) {
    const errObj = err as { message?: string };
    throw new ArchiveValidationError(
      `Invalid or corrupted ZIP archive: ${errObj?.message || 'unable to parse archive structure'}.`,
      'INVALID_ARCHIVE'
    );
  }

  if (entries.length === 0) {
    if (limits.allowEmptyArchive) {
      return [];
    }
    throw new ArchiveValidationError(
      'Uploaded ZIP archive is empty and contains no entries.',
      'EMPTY_ARCHIVE'
    );
  }

  if (entries.length > limits.maxEntryCount) {
    throw new ArchiveValidationError(
      `Security Exception: ZIP archive contains too many entries (${entries.length} > limit of ${limits.maxEntryCount}).`,
      'DIRECTORY_BOMB'
    );
  }

  const seenOffsets = new Set<number>();
  const seenFilePathsLower = new Set<string>();
  const seenDirPathsLower = new Set<string>();
  const validatedEntries: ValidatedZipEntry[] = [];

  let directoryCount = 0;
  let actualFileEntriesCount = 0;
  let actualTotalSize = 0;

  for (const entry of entries) {
    const rawEntryName = entry.entryName;
    const attr = entry.header.attr >>> 0;
    const unixFileType = ((attr >>> 16) & 0xffff) & POSIX_FILE_TYPE_MASK;
    const dosAttr = attr & 0xffff;

    // 1. Validate symlinks / special POSIX files / NTFS reparse points FIRST
    assertEntryNotSymlinkOrSpecial(entry, rawEntryName, entry.isDirectory);

    const isEffectiveDir =
      entry.isDirectory ||
      ((unixFileType === POSIX_IFDIR || (dosAttr & DOS_DIRECTORY_FLAG) !== 0) &&
        entry.header.size === 0);

    // 2. Validate path traversal, depth, length, OS device names, containment
    const pathInfo = validateRelativeArchivePath(rawEntryName, destinationDir, {
      isDirectory: isEffectiveDir,
      maxDirectoryDepth: limits.maxDirectoryDepth,
      maxPathLength: limits.maxPathLength,
      maxSegmentLength: limits.maxSegmentLength,
    });

    // 3. Validate local header signature, bounds, offset overlap, and central/local name match
    const localDataStart = validateAndLocateLocalHeader(zipBuffer, entry, seenOffsets, rawEntryName);

    if (isEffectiveDir) {
      if (entry.header.size !== 0 || entry.header.compressedSize !== 0) {
        throw new ArchiveValidationError(
          `Corrupted directory entry "${rawEntryName}": directories cannot carry file payload.`,
          'CORRUPT_ARCHIVE'
        );
      }

      if (!pathInfo.isRootDirectory) {
        directoryCount++;
        if (directoryCount > limits.maxDirectoryCount) {
          throw new ArchiveValidationError(
            `Security Exception: Archive contains too many directory entries (${directoryCount} > limit of ${limits.maxDirectoryCount}).`,
            'DIRECTORY_BOMB'
          );
        }

        const dirLower = pathInfo.cleanRelativePath.toLowerCase();
        if (seenFilePathsLower.has(dirLower)) {
          throw new ArchiveValidationError(
            `Archive path conflict: "${pathInfo.cleanRelativePath}" cannot be both a file and a directory.`,
            'DUPLICATE_ENTRY'
          );
        }
        seenDirPathsLower.add(dirLower);
      }
      continue;
    }

    actualFileEntriesCount++;
    const fileLower = pathInfo.cleanRelativePath.toLowerCase();

    // 4. Detect duplicate entries (case-insensitive) and file-vs-directory conflicts
    if (seenFilePathsLower.has(fileLower) || seenDirPathsLower.has(fileLower)) {
      throw new ArchiveValidationError(
        `Archive contains duplicate or conflicting entry path "${pathInfo.cleanRelativePath}".`,
        'DUPLICATE_ENTRY'
      );
    }
    seenFilePathsLower.add(fileLower);

    // Ensure every ancestor directory of this file is tracked and does not conflict with a file
    for (let i = 1; i < pathInfo.segments.length; i++) {
      const ancestorLower = pathInfo.segments.slice(0, i).join('/').toLowerCase();
      if (seenFilePathsLower.has(ancestorLower)) {
        throw new ArchiveValidationError(
          `Archive path conflict: "${pathInfo.segments.slice(0, i).join('/')}" cannot be both a file and a parent directory.`,
          'DUPLICATE_ENTRY'
        );
      }
      if (!seenDirPathsLower.has(ancestorLower)) {
        seenDirPathsLower.add(ancestorLower);
        directoryCount++;
        if (directoryCount > limits.maxDirectoryCount) {
          throw new ArchiveValidationError(
            `Security Exception: Archive directory structure exceeds maximum directory count (${limits.maxDirectoryCount}).`,
            'DIRECTORY_BOMB'
          );
        }
      }
    }

    // 5. Decompress and verify payload bounds & CRC32 even for ignored folders (no hidden bombs!)
    const remainingBudget = limits.maxTotalUncompressedBytes - actualTotalSize;
    const verifiedBuffer = decompressAndVerifyEntry(
      zipBuffer,
      entry,
      localDataStart,
      pathInfo.cleanRelativePath,
      limits,
      remainingBudget
    );

    actualTotalSize += verifiedBuffer.length;

    // 6. Skip ignored vendor/build/secret directories AFTER full security & size checks
    if (shouldIgnoreRelativePath(pathInfo.cleanRelativePath, pathInfo.segments)) {
      continue;
    }

    const ext = path.extname(pathInfo.cleanRelativePath).toLowerCase();
    const isText = ALLOWED_TEXT_EXTENSIONS.has(ext);

    validatedEntries.push({
      entryName: pathInfo.cleanRelativePath,
      normalizedPath: pathInfo.resolvedPath,
      isText,
      size: verifiedBuffer.length,
      getData: () => verifiedBuffer,
    });
  }

  if (!limits.allowEmptyArchive && actualFileEntriesCount === 0) {
    throw new ArchiveValidationError(
      'Uploaded ZIP archive contains no files (directories only).',
      'EMPTY_ARCHIVE'
    );
  }

  return validatedEntries;
}

/**
 * Ensures the destination root exists as a real non-symlink directory and resolves its canonical path.
 */
async function resolveAndVerifyRootDir(rootDir: string): Promise<string> {
  const resolved = path.resolve(rootDir);
  try {
    const stat = await fs.lstat(resolved);
    if (stat.isSymbolicLink()) {
      throw new ArchiveValidationError(
        `Security Exception: Destination root "${rootDir}" cannot be a symbolic link.`,
        'SYMLINK_ESCAPE'
      );
    }
    if (!stat.isDirectory()) {
      throw new ArchiveValidationError(
        `Destination root "${rootDir}" is not a directory.`,
        'INVALID_ARCHIVE'
      );
    }
  } catch (err: unknown) {
    const fsErr = err as { code?: string };
    if (fsErr?.code === 'ENOENT') {
      await fs.mkdir(resolved, { recursive: true });
    } else {
      throw err;
    }
  }

  return fs.realpath(resolved);
}

/**
 * Walks ancestor segments under realRootDir, ensuring no component is a symlink
 * and creating missing regular directories before writing files.
 */
async function ensureSafeParentDirectories(
  realRootDir: string,
  dirSegments: string[]
): Promise<void> {
  let currentPath = realRootDir;

  for (const segment of dirSegments) {
    currentPath = path.join(currentPath, segment);
    try {
      const stat = await fs.lstat(currentPath);
      if (stat.isSymbolicLink()) {
        throw new ArchiveValidationError(
          `Security Exception: Symlink escape blocked at directory "${currentPath}".`,
          'SYMLINK_ESCAPE'
        );
      }
      if (!stat.isDirectory()) {
        throw new ArchiveValidationError(
          `Path conflict: "${currentPath}" already exists as a non-directory file.`,
          'DUPLICATE_ENTRY'
        );
      }
    } catch (err: unknown) {
      const fsErr = err as { code?: string };
      if (fsErr?.code === 'ENOENT') {
        await fs.mkdir(currentPath);
      } else {
        throw err;
      }
    }

    const realCurrent = await fs.realpath(currentPath);
    if (!isPathContained(realRootDir, realCurrent)) {
      throw new ArchiveValidationError(
        `Security Exception: Directory "${currentPath}" resolves outside sandbox boundary.`,
        'SYMLINK_ESCAPE'
      );
    }
  }
}

/**
 * Resolves a relative file path safely inside rootDir and asserts neither target nor ancestors are symlinks.
 */
export async function resolveSafePathWithinRoot(
  rootDir: string,
  relativePath: string,
  options?: Pick<ArchiveExtractionOptions, 'maxDirectoryDepth' | 'maxPathLength' | 'maxSegmentLength'>
): Promise<string> {
  const realRoot = await fs.realpath(path.resolve(rootDir));
  const pathInfo = validateRelativeArchivePath(relativePath, realRoot, {
    isDirectory: false,
    maxDirectoryDepth: options?.maxDirectoryDepth,
    maxPathLength: options?.maxPathLength,
    maxSegmentLength: options?.maxSegmentLength,
  });

  // Inspect existing parent components and target itself for symlinks
  let current = realRoot;
  for (let i = 0; i < pathInfo.segments.length; i++) {
    current = path.join(current, pathInfo.segments[i]);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new ArchiveValidationError(
          `Security Exception: Symlink escape blocked at path "${pathInfo.cleanRelativePath}".`,
          'SYMLINK_ESCAPE'
        );
      }
    } catch (err: unknown) {
      const fsErr = err as { code?: string };
      if (fsErr?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }

  return pathInfo.resolvedPath;
}

/**
 * Writes file content safely inside rootDir, defending against path traversal,
 * symlink escapes along ancestor directories or target file, and oversized content.
 */
export async function writeFileSafelyWithinRoot(
  rootDir: string,
  relativePath: string,
  content: Buffer | string,
  options?: ArchiveExtractionOptions
): Promise<string> {
  const limits = mergeOptions(options);
  const contentBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

  if (contentBuffer.length > limits.maxSingleFileBytes) {
    throw new ArchiveValidationError(
      `Security Exception: File "${relativePath}" exceeds maximum allowable file size (${limits.maxSingleFileBytes} bytes).`,
      'FILE_TOO_LARGE'
    );
  }

  const realRoot = await resolveAndVerifyRootDir(rootDir);
  const pathInfo = validateRelativeArchivePath(relativePath, realRoot, {
    isDirectory: false,
    maxDirectoryDepth: limits.maxDirectoryDepth,
    maxPathLength: limits.maxPathLength,
    maxSegmentLength: limits.maxSegmentLength,
  });

  const parentSegments = pathInfo.segments.slice(0, -1);
  await ensureSafeParentDirectories(realRoot, parentSegments);

  const targetPath = pathInfo.resolvedPath;
  try {
    const targetStat = await fs.lstat(targetPath);
    if (targetStat.isSymbolicLink()) {
      throw new ArchiveValidationError(
        `Security Exception: Symlink escape blocked at target file "${pathInfo.cleanRelativePath}".`,
        'SYMLINK_ESCAPE'
      );
    }
    if (targetStat.isDirectory()) {
      throw new ArchiveValidationError(
        `Path conflict: cannot overwrite directory "${pathInfo.cleanRelativePath}" with a file.`,
        'DUPLICATE_ENTRY'
      );
    }
  } catch (err: unknown) {
    const fsErr = err as { code?: string };
    if (fsErr?.code !== 'ENOENT') {
      throw err;
    }
  }

  const noFollowFlag =
    process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
      ? fsConstants.O_NOFOLLOW
      : 0;
  const openFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollowFlag;

  const handle = await fs.open(targetPath, openFlags, 0o644);
  try {
    await handle.writeFile(contentBuffer);
  } finally {
    await handle.close();
  }

  return targetPath;
}

/**
 * Two-phase hardened archive extractor: validates ALL archive entries in memory FIRST,
 * and only writes validated files to destinationDir if the entire archive passes verification.
 */
export async function extractArchiveSafelyToDisk(
  zipBuffer: Buffer,
  destinationDir: string,
  options?: ArchiveExtractionOptions & { textOnly?: boolean }
): Promise<ValidatedZipEntry[]> {
  // Phase 1: Validate every entry, size, depth, header, and symlink in memory before creating/writing anything on disk
  const validatedEntries = validateAndExtractArchive(zipBuffer, destinationDir, options);

  const entriesToWrite = options?.textOnly
    ? validatedEntries.filter((entry) => entry.isText)
    : validatedEntries;

  if (entriesToWrite.length === 0) {
    return validatedEntries;
  }

  // Phase 2: Materialize verified entries safely using lstat + realpath + O_NOFOLLOW protection
  const realRoot = await resolveAndVerifyRootDir(destinationDir);
  for (const entry of entriesToWrite) {
    await writeFileSafelyWithinRoot(realRoot, entry.entryName, entry.getData(), options);
  }

  return validatedEntries;
}
