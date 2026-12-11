import { Response } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import path from 'path';
import { Project } from '../models/Project.js';
import { SourceFile } from '../models/SourceFile.js';
import { AnalysisRun } from '../models/AnalysisRun.js';
import { Finding } from '../models/Finding.js';
import { MutationResult } from '../models/MutationResult.js';
import { AuthRequest } from '../middleware/auth.js';
import { getWritableTempRoot } from '../config/env.js';
import { computeContentHash } from '../services/fileHashService.js';
import {
  ALLOWED_TEXT_EXTENSIONS,
  ArchiveValidationError,
  DEFAULT_ARCHIVE_LIMITS,
  shouldIgnoreRelativePath,
  validateAndExtractArchive,
  validateRelativeArchivePath,
} from '../services/archiveExtractorService.js';

const createProjectSchema = z.object({
  name: z.string().min(2, 'Project name must be at least 2 characters').max(60),
  description: z.string().max(300).optional().default(''),
  framework: z.enum(['jest', 'vitest', 'custom', 'unknown']).optional().default('jest'),
  language: z.enum(['javascript', 'typescript', 'mixed']).optional().default('javascript'),
});

const deleteProjectSchema = z.object({
  confirmProjectName: z.string().min(1, 'Please confirm project name'),
});

interface PreparedSourceFile {
  projectId: mongoose.Types.ObjectId;
  relativePath: string;
  fileType: 'source' | 'test' | 'config' | 'other';
  language: 'javascript' | 'typescript';
  content: string;
  contentHash: string;
  sizeBytes: number;
}

function classifyUploadedFile(
  relativePath: string
): { fileType: 'source' | 'test' | 'config' | 'other'; language: 'javascript' | 'typescript' } {
  const ext = path.extname(relativePath).toLowerCase();
  const isTs = ext === '.ts' || ext === '.tsx';
  const isJs = ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs';

  let fileType: 'source' | 'test' | 'config' | 'other' = 'other';
  if (
    relativePath.includes('.test.') ||
    relativePath.includes('.spec.') ||
    relativePath.includes('__tests__') ||
    relativePath.includes('tests/')
  ) {
    fileType = 'test';
  } else if (isTs || isJs) {
    fileType = 'source';
  } else if (relativePath.includes('config') || ext === '.json' || ext === '.jsonc') {
    fileType = 'config';
  }

  return {
    fileType,
    language: isTs ? 'typescript' : 'javascript',
  };
}

function isZipUpload(file: Express.Multer.File): boolean {
  const lowerName = (file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();
  return (
    lowerName.endsWith('.zip') ||
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    mime === 'application/x-zip' ||
    mime === 'multipart/x-zip'
  );
}

export async function createProject(req: AuthRequest, res: Response): Promise<void> {
  const { name, description, framework, language } = createProjectSchema.parse(req.body);
  const userId = req.user!.userId;

  const project = await Project.create({
    name,
    description,
    userId,
    framework,
    language,
    stats: {
      totalFiles: 0,
      sourceFilesCount: 0,
      testFilesCount: 0,
      lastFindingsCount: 0,
      lastMutationKillRate: 0,
    },
  });

  res.status(201).json({
    message: 'Project created successfully',
    project,
  });
}

export async function listProjects(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.userId;
  const projects = await Project.find({ userId }).sort({ updatedAt: -1 });

  res.status(200).json({ projects });
}

export async function getProject(req: AuthRequest, res: Response): Promise<void> {
  const { id } = req.params;
  const userId = req.user!.userId;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: 'Invalid project ID format' });
    return;
  }

  const project = await Project.findOne({ _id: id, userId });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  // Fetch project files
  const files = await SourceFile.find({ projectId: project._id })
    .select('-content') // exclude large file content in project overview
    .sort({ relativePath: 1 });

  // Fetch recent runs
  const runs = await AnalysisRun.find({ projectId: project._id })
    .sort({ createdAt: -1 })
    .limit(5);

  res.status(200).json({
    project,
    files,
    runs,
  });
}

export async function deleteProject(req: AuthRequest, res: Response): Promise<void> {
  const { id } = req.params;
  const userId = req.user!.userId;
  const { confirmProjectName } = deleteProjectSchema.parse(req.body);

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: 'Invalid project ID' });
    return;
  }

  const project = await Project.findOne({ _id: id, userId });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  if (project.name !== confirmProjectName) {
    res.status(400).json({
      error: `Confirmation mismatch. Entered "${confirmProjectName}", but project is "${project.name}"`,
    });
    return;
  }

  // Cascade delete all associated data
  await Promise.all([
    Project.deleteOne({ _id: id }),
    SourceFile.deleteMany({ projectId: id }),
    AnalysisRun.deleteMany({ projectId: id }),
    Finding.deleteMany({ projectId: id }),
    MutationResult.deleteMany({ projectId: id }),
  ]);

  res.status(200).json({
    message: `Project "${project.name}" and all associated data deleted successfully`,
  });
}

function registerValidatedSourceFile(
  projectId: mongoose.Types.ObjectId,
  relativePath: string,
  content: string,
  sizeBytes: number,
  seenPathsLower: Set<string>,
  seenDirPathsLower: Set<string>,
  preparedFiles: PreparedSourceFile[],
  counters: { sourceFilesCount: number; testFilesCount: number }
): void {
  const lowerRel = relativePath.toLowerCase();
  if (seenPathsLower.has(lowerRel) || seenDirPathsLower.has(lowerRel)) {
    throw new ArchiveValidationError(
      `Upload contains duplicate or conflicting file path "${relativePath}".`,
      'DUPLICATE_ENTRY'
    );
  }

  const segments = relativePath.split('/');
  for (let i = 1; i < segments.length; i++) {
    const ancestorLower = segments.slice(0, i).join('/').toLowerCase();
    if (seenPathsLower.has(ancestorLower)) {
      throw new ArchiveValidationError(
        `Upload path conflict: "${segments.slice(0, i).join('/')}" cannot be both a file and a directory.`,
        'DUPLICATE_ENTRY'
      );
    }
    seenDirPathsLower.add(ancestorLower);
  }
  seenPathsLower.add(lowerRel);

  const { fileType, language } = classifyUploadedFile(relativePath);
  if (fileType === 'test') counters.testFilesCount++;
  else if (fileType === 'source') counters.sourceFilesCount++;

  preparedFiles.push({
    projectId,
    relativePath,
    fileType,
    language,
    content,
    contentHash: computeContentHash(content),
    sizeBytes,
  });
}

export async function uploadProjectFiles(req: AuthRequest, res: Response): Promise<void> {
  const { id } = req.params;
  const userId = req.user!.userId;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ error: 'Invalid project ID' });
    return;
  }

  const project = await Project.findOne({ _id: id, userId });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  const files = req.files as Express.Multer.File[] | undefined;
  const singleFile = req.file;
  const allFiles = files || (singleFile ? [singleFile] : []);

  if (!allFiles || allFiles.length === 0) {
    res.status(400).json({ error: 'No files provided for upload.' });
    return;
  }

  // Containment root used to validate normalized archive paths before any persistence or disk write
  const stagingRoot = path.join(getWritableTempRoot(), `upload_${project._id}_${Date.now()}`);

  try {
    const preparedFiles: PreparedSourceFile[] = [];
    const seenPathsLower = new Set<string>();
    const seenDirPathsLower = new Set<string>();
    const counters = { sourceFilesCount: 0, testFilesCount: 0 };
    let cumulativeBytes = 0;

    // Validate and stage ALL uploaded archives/files strictly BEFORE clearing existing project files
    for (const file of allFiles) {
      if (isZipUpload(file)) {
        const remainingTotalBytes =
          DEFAULT_ARCHIVE_LIMITS.maxTotalUncompressedBytes - cumulativeBytes;

        const entries = validateAndExtractArchive(file.buffer, stagingRoot, {
          maxTotalUncompressedBytes: Math.max(0, remainingTotalBytes),
        });

        for (const entry of entries) {
          cumulativeBytes += entry.size;
          if (!entry.isText) continue;

          registerValidatedSourceFile(
            project._id as mongoose.Types.ObjectId,
            entry.entryName,
            entry.getData().toString('utf8'),
            entry.size,
            seenPathsLower,
            seenDirPathsLower,
            preparedFiles,
            counters
          );
        }
        continue;
      }

      const rawSize = file.buffer?.length ?? file.size;
      if (rawSize > DEFAULT_ARCHIVE_LIMITS.maxSingleFileBytes) {
        throw new ArchiveValidationError(
          `Uploaded file "${file.originalname}" exceeds maximum allowed file size (${DEFAULT_ARCHIVE_LIMITS.maxSingleFileBytes} bytes).`,
          'FILE_TOO_LARGE'
        );
      }

      cumulativeBytes += rawSize;
      if (cumulativeBytes > DEFAULT_ARCHIVE_LIMITS.maxTotalUncompressedBytes) {
        throw new ArchiveValidationError(
          `Total uploaded payload exceeds maximum allowable size (${Math.round(DEFAULT_ARCHIVE_LIMITS.maxTotalUncompressedBytes / (1024 * 1024))}MB).`,
          'ARCHIVE_TOO_LARGE'
        );
      }

      const pathInfo = validateRelativeArchivePath(file.originalname, stagingRoot, {
        isDirectory: false,
      });

      const ext = path.extname(pathInfo.cleanRelativePath).toLowerCase();
      if (!ALLOWED_TEXT_EXTENSIONS.has(ext)) {
        throw new ArchiveValidationError(
          `Unsupported uploaded file extension for "${pathInfo.cleanRelativePath}".`,
          'INVALID_ARCHIVE'
        );
      }

      if (shouldIgnoreRelativePath(pathInfo.cleanRelativePath, pathInfo.segments)) {
        continue;
      }

      registerValidatedSourceFile(
        project._id as mongoose.Types.ObjectId,
        pathInfo.cleanRelativePath,
        file.buffer.toString('utf8'),
        rawSize,
        seenPathsLower,
        seenDirPathsLower,
        preparedFiles,
        counters
      );
    }

    if (preparedFiles.length === 0) {
      throw new ArchiveValidationError(
        'Uploaded archive or files contained no supported source, test, or config files.',
        'NO_SUPPORTED_FILES'
      );
    }

    // Replace project files only after complete validation succeeds
    await SourceFile.deleteMany({ projectId: project._id });
    await SourceFile.insertMany(preparedFiles);

    const totalFiles = preparedFiles.length;

    // Auto-detect framework
    const packageJsonFile = preparedFiles.find((f) => /^(?:.*\/)?package\.json$/i.test(f.relativePath));

    let detectedFramework: 'jest' | 'vitest' | 'custom' | 'unknown' = project.framework;
    if (packageJsonFile) {
      try {
        const pkg = JSON.parse(packageJsonFile.content);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (deps.vitest) detectedFramework = 'vitest';
        else if (deps.jest) detectedFramework = 'jest';
      } catch {
        // ignore JSON parse error in package.json
      }
    }

    project.stats.totalFiles = totalFiles;
    project.stats.sourceFilesCount = counters.sourceFilesCount;
    project.stats.testFilesCount = counters.testFilesCount;
    project.framework = detectedFramework;
    await project.save();

    res.status(200).json({
      message: `Uploaded and processed ${totalFiles} files (${counters.sourceFilesCount} source, ${counters.testFilesCount} tests).`,
      stats: project.stats,
      framework: project.framework,
    });
  } catch (err: unknown) {
    if (err instanceof ArchiveValidationError) {
      res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
      });
      return;
    }

    const message = err instanceof Error ? err.message : 'Failed to process uploaded files.';
    res.status(500).json({ error: message });
  }
}

export async function getProjectFile(req: AuthRequest, res: Response): Promise<void> {
  const { id, fileId } = req.params;
  const userId = req.user!.userId;

  const project = await Project.findOne({ _id: id, userId });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  const file = await SourceFile.findOne({ _id: fileId, projectId: project._id });
  if (!file) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  res.status(200).json({ file });
}

export async function updateProjectFile(req: AuthRequest, res: Response): Promise<void> {
  const { id, fileId } = req.params;
  const { content } = req.body;
  const userId = req.user!.userId;

  const project = await Project.findOne({ _id: id, userId });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  const file = await SourceFile.findOne({ _id: fileId, projectId: project._id });
  if (!file) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  if (typeof content !== 'string') {
    res.status(400).json({ error: 'Content must be a string' });
    return;
  }

  file.content = content;
  file.contentHash = computeContentHash(content);
  file.sizeBytes = Buffer.byteLength(content, 'utf8');
  await file.save();

  res.status(200).json({ message: 'File updated successfully', file });
}
