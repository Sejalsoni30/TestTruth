import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';
import AdmZip from 'adm-zip';
import app from '../index.js';
import { ENV } from '../config/env.js';
import { User } from '../models/User.js';
import { Project } from '../models/Project.js';
import { SourceFile } from '../models/SourceFile.js';
import { DEFAULT_ARCHIVE_LIMITS } from '../services/archiveExtractorService.js';
import { uploadProjectFiles } from './projectController.js';

let mongod: MongoMemoryServer;
let server: http.Server;
let baseUrl: string;
let authToken: string;
let userId: string;
let projectId: string;

function makeZipBuffer(
  entries: Array<{ name: string; content?: string | Buffer; attr?: number }>
): Buffer {
  const zip = new AdmZip();
  entries.forEach((item, idx) => {
    const isDir = item.name.endsWith('/') || item.name.endsWith('\\');
    const data =
      item.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(item.content)
        ? item.content
        : Buffer.from(item.content, 'utf8');
    // Bypass AdmZip.addFile path sanitization & mode masking so tests genuinely embed malicious headers
    const entry = zip.addFile(isDir ? `placeholder_${idx}/` : `placeholder_${idx}.txt`, data);
    entry.entryName = item.name;
    if (item.attr !== undefined) {
      entry.attr = item.attr;
    }
  });
  return zip.toBuffer();
}

async function uploadMultipartFile(
  targetProjectId: string,
  fileBuffer: Buffer,
  filename: string,
  mimeType: string = 'application/zip',
  token: string = authToken
): Promise<{ status: number; body: any }> {
  const form = new FormData();
  const blob = new Blob([new Uint8Array(fileBuffer)], { type: mimeType });
  form.append('files', blob, filename);

  const res = await fetch(`${baseUrl}/api/projects/${targetProjectId}/upload`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });

  const body = (await res.json()) as any;
  return { status: res.status, body };
}

describe('POST /api/projects/:id/upload — API Contract & Hardening Tests', () => {
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const user = await User.create({
      email: 'security.tester@testtruth.io',
      passwordHash: 'hashed-password-placeholder',
      name: 'Security Tester',
      role: 'member',
    });
    userId = user._id.toString();

    authToken = jwt.sign(
      { userId: user._id.toString(), email: user.email, role: user.role },
      ENV.JWT_SECRET,
      { expiresIn: '1h' }
    );

    const project = await Project.create({
      name: 'Upload Hardening Test Project',
      description: 'Contract tests',
      userId: user._id,
      framework: 'jest',
      language: 'javascript',
    });
    projectId = project._id.toString();
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await mongoose.disconnect();
    if (mongod) {
      await mongod.stop();
    }
  });

  it('rejects unauthenticated uploads (401), invalid project IDs (400), and missing projects (404)', async () => {
    const validZip = makeZipBuffer([{ name: 'src/ok.js', content: 'module.exports = 1;' }]);

    const unauth = await uploadMultipartFile(projectId, validZip, 'ok.zip', 'application/zip', '');
    assert.equal(unauth.status, 401);
    assert.ok(unauth.body.error);

    const badId = await uploadMultipartFile('not-an-object-id', validZip, 'ok.zip');
    assert.equal(badId.status, 400);
    assert.equal(badId.body.error, 'Invalid project ID');

    const missingId = new mongoose.Types.ObjectId().toString();
    const notFound = await uploadMultipartFile(missingId, validZip, 'ok.zip');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.error, 'Project not found');
  });

  it('accepts safe sample project ZIP and returns exact upload contract (200 OK)', async () => {
    const sampleZipPath = fs.existsSync(path.resolve(process.cwd(), 'samples/weak-calculator.zip'))
      ? path.resolve(process.cwd(), 'samples/weak-calculator.zip')
      : path.resolve(process.cwd(), '../samples/weak-calculator.zip');
    const zipBuffer = fs.readFileSync(sampleZipPath);

    const { status, body } = await uploadMultipartFile(projectId, zipBuffer, 'weak-calculator.zip');
    assert.equal(status, 200);
    assert.equal(body.stats.totalFiles, 4);
    assert.equal(body.stats.sourceFilesCount, 2);
    assert.equal(body.stats.testFilesCount, 1);
    assert.match(body.message, /^Uploaded and processed 4 files/);

    const saved = await SourceFile.find({ projectId }).sort({ relativePath: 1 });
    assert.deepEqual(
      saved.map((f) => f.relativePath),
      ['package.json', 'src/calculator.js', 'src/mathUtils.js', 'test/calculator.test.js']
    );
  });

  it('rejects Zip-slip traversal archive with 400 and preserves existing project files untouched', async () => {
    const evilZip = makeZipBuffer([
      { name: 'src/ok.js', content: 'export const ok = 1;' },
      { name: '../../etc/passwd', content: 'root:x:0:0:root:/root:/bin/bash' },
    ]);

    const { status, body } = await uploadMultipartFile(projectId, evilZip, 'zipslip.zip');
    assert.equal(status, 400);
    assert.equal(body.code, 'PATH_TRAVERSAL');
    assert.match(body.error, /path traversal/i);

    // Existing 4 files from previous valid upload must NOT have been wiped
    const existingFiles = await SourceFile.find({ projectId }).sort({ relativePath: 1 });
    assert.equal(existingFiles.length, 4);
  });

  it('rejects nested directory bomb archive with clear 400 validation error', async () => {
    const deepSegments = Array.from(
      { length: DEFAULT_ARCHIVE_LIMITS.maxDirectoryDepth + 3 },
      (_, i) => `dir${i}`
    ).join('/');
    const deepZip = makeZipBuffer([
      { name: `${deepSegments}/payload.js`, content: 'console.log("bomb");' },
    ]);

    const { status, body } = await uploadMultipartFile(projectId, deepZip, 'dir-bomb.zip');
    assert.equal(status, 400);
    assert.equal(body.code, 'PATH_DEPTH_EXCEEDED');
    assert.match(body.error, /depth/i);
  });

  it('rejects archive containing symlink escape entry with 400 validation error', async () => {
    const symlinkZip = makeZipBuffer([
      { name: 'src/link.js', content: '/etc/shadow', attr: (0o120777 << 16) >>> 0 },
    ]);

    const { status, body } = await uploadMultipartFile(projectId, symlinkZip, 'symlink.zip');
    assert.equal(status, 400);
    assert.equal(body.code, 'SYMLINK_NOT_ALLOWED');
    assert.match(body.error, /symbolic link/i);
  });

  it('rejects compression bomb / oversized archive with 400 validation error', async () => {
    const bombZip = makeZipBuffer([
      { name: 'src/huge.txt', content: Buffer.alloc(1024 * 1024, 0) },
    ]);

    const { status, body } = await uploadMultipartFile(projectId, bombZip, 'bomb.zip');
    assert.equal(status, 400);
    assert.equal(body.code, 'COMPRESSION_RATIO_EXCEEDED');
    assert.match(body.error, /compression ratio/i);
  });

  it('rejects spoofed .ZIP archive (case-insensitive extension) and disallowed binary uploads cleanly with 400', async () => {
    const notAZip = Buffer.from('this is plain text masquerading as a ZIP archive');
    const upperZipRes = await uploadMultipartFile(
      projectId,
      notAZip,
      'MALICIOUS.ZIP',
      'application/octet-stream'
    );
    assert.equal(upperZipRes.status, 400);
    assert.equal(upperZipRes.body.code, 'INVALID_ARCHIVE');
    assert.match(upperZipRes.body.error, /ZIP/i);

    const exeUpload = await uploadMultipartFile(
      projectId,
      Buffer.from('MZ...'),
      'payload.exe',
      'application/octet-stream'
    );
    assert.equal(exeUpload.status, 400);
    assert.match(exeUpload.body.error, /Invalid file type/i);
  });

  it('supports valid individual source upload and rejects traversal/oversized single files', async () => {
    const goodSingle = await uploadMultipartFile(
      projectId,
      Buffer.from('export function add(a, b) { return a + b; }\n'),
      'calculator.ts',
      'text/typescript'
    );
    assert.equal(goodSingle.status, 200);
    assert.equal(goodSingle.body.stats.totalFiles, 1);
    assert.equal(goodSingle.body.stats.sourceFilesCount, 1);

    const oversizedSingle = await uploadMultipartFile(
      projectId,
      Buffer.alloc(DEFAULT_ARCHIVE_LIMITS.maxSingleFileBytes + 1024, 97),
      'oversized.js',
      'text/javascript'
    );
    assert.equal(oversizedSingle.status, 400);
    assert.equal(oversizedSingle.body.code, 'FILE_TOO_LARGE');

    // Direct controller check for single-file traversal filename (bypassing busboy filename normalization)
    let controllerStatus = 0;
    let controllerBody: any = null;
    const mockReq: any = {
      params: { id: projectId },
      user: { userId, email: 'security.tester@testtruth.io', role: 'member' },
      files: [
        {
          originalname: '../../evil.js',
          mimetype: 'text/javascript',
          size: 20,
          buffer: Buffer.from('console.log("pwn");'),
        },
      ],
    };
    const mockRes: any = {
      status(code: number) {
        controllerStatus = code;
        return this;
      },
      json(payload: any) {
        controllerBody = payload;
        return this;
      },
    };
    await uploadProjectFiles(mockReq, mockRes);
    assert.equal(controllerStatus, 400);
    assert.equal(controllerBody.code, 'PATH_TRAVERSAL');

    // Confirm valid single file wasn't lost when oversized/traversal single uploads failed
    const saved = await SourceFile.find({ projectId });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].relativePath, 'calculator.ts');
  });
});
