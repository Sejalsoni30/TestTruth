import {
  ArchiveExtractionOptions,
  ArchiveValidationError,
  ValidatedZipEntry,
  validateAndExtractArchive,
} from '../services/archiveExtractorService.js';

export { ArchiveValidationError, ValidatedZipEntry, ArchiveExtractionOptions };

export function validateAndExtractZip(
  zipBuffer: Buffer,
  destinationDir: string,
  options?: ArchiveExtractionOptions
): ValidatedZipEntry[] {
  return validateAndExtractArchive(zipBuffer, destinationDir, options);
}
