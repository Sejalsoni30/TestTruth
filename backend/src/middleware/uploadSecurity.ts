import path from 'path';
import multer from 'multer';
import { ArchiveValidationError } from '../services/archiveExtractorService.js';

// Use memory storage for direct streaming & validation before persisting
const storage = multer.memoryStorage();

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.zip',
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

const ALLOWED_ZIP_MIMES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/x-zip',
  'multipart/x-zip',
  'application/octet-stream',
  '',
]);

const ALLOWED_TEXT_MIMES = new Set([
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/typescript',
  'application/typescript',
  'text/plain',
  'application/json',
  'text/json',
  'text/markdown',
  'text/x-markdown',
  'text/yaml',
  'application/x-yaml',
  'application/yaml',
  'application/octet-stream',
  '',
]);

export const uploadZipOrFiles = multer({
  storage,
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max per uploaded file / archive
    files: 50,
  },
  fileFilter: (_req, file, cb) => {
    const rawName = file.originalname || '';
    if (!rawName || /[\x00-\x1f\x7f]/.test(rawName)) {
      cb(
        new ArchiveValidationError(
          'Invalid uploaded filename: empty or contains illegal control characters.',
          'PATH_TRAVERSAL',
          400
        )
      );
      return;
    }

    const ext = path.extname(rawName).toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();

    if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      cb(
        new ArchiveValidationError(
          `Invalid file type: ${rawName}. Only ZIP archives and JS/TS/JSON source files are allowed.`,
          'INVALID_ARCHIVE',
          400
        )
      );
      return;
    }

    const allowedMimes = ext === '.zip' ? ALLOWED_ZIP_MIMES : ALLOWED_TEXT_MIMES;
    if (!allowedMimes.has(mime)) {
      cb(
        new ArchiveValidationError(
          `Invalid MIME type "${file.mimetype}" for file "${rawName}".`,
          'INVALID_ARCHIVE',
          400
        )
      );
      return;
    }

    cb(null, true);
  },
});
