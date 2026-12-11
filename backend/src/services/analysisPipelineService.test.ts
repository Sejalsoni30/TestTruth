import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../models/User.js';
import { Project } from '../models/Project.js';
import { SourceFile } from '../models/SourceFile.js';
import { AnalysisRun } from '../models/AnalysisRun.js';
import { ExecutionResult } from '../models/ExecutionResult.js';
import { MutationResult } from '../models/MutationResult.js';
import { executeProjectAnalysis } from './analysisPipelineService.js';
import { computeContentHash } from './fileHashService.js';

let mongod: MongoMemoryServer;
let userId: mongoose.Types.ObjectId;
let workDirBase: string;

async function createTestProjectAndRun(
  name: string,
  files: Array<{ rel: string; type: 'source' | 'test' | 'config'; content: string }>
): Promise<{ projectId: mongoose.Types.ObjectId; runId: mongoose.Types.ObjectId }> {
  const project = await Project.create({
    name,
    description: 'Pipeline test fixture',
    userId,
    framework: 'custom',
    language: 'javascript',
  });

  for (const f of files) {
    await SourceFile.create({
      projectId: project._id,
      relativePath: f.rel,
      fileType: f.type,
      language: 'javascript',
      content: f.content,
      contentHash: computeContentHash(f.content),
      sizeBytes: Buffer.byteLength(f.content, 'utf8'),
    });
  }

  const run = await AnalysisRun.create({
    projectId: project._id,
    userId,
    status: 'running',
    progressStage: 'queued',
    progressMessage: 'Queued for pipeline test',
    triggerType: 'manual',
  });

  return {
    projectId: project._id as mongoose.Types.ObjectId,
    runId: run._id as mongoose.Types.ObjectId,
  };
}

describe('analysisPipelineService — Timeouts, Log Bounds & Finally Cleanup', () => {
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());

    const user = await User.create({
      email: 'pipeline.test@testtruth.io',
      passwordHash: 'hash-placeholder',
      name: 'Pipeline Tester',
      role: 'member',
    });
    userId = user._id as mongoose.Types.ObjectId;

    workDirBase = await fs.mkdtemp(path.join(os.tmpdir(), 'tt-pipeline-base-'));
  });

  afterEach(async () => {
    // Assert zero sandbox temp folders linger after every single run
    const remaining = await fs.readdir(workDirBase);
    assert.deepEqual(remaining, [], `Leaked temp workspace directories detected: ${remaining.join(', ')}`);
  });

  after(async () => {
    await fs.rm(workDirBase, { recursive: true, force: true }).catch(() => {});
    await mongoose.disconnect();
    if (mongod) {
      await mongod.stop();
    }
  });

  it('cleans up temp workspace and marks run failed when baseline test suite hangs', async () => {
    const { runId } = await createTestProjectAndRun('Hung Baseline Project', [
      {
        rel: 'package.json',
        type: 'config',
        content: JSON.stringify({
          name: 'hung-suite',
          scripts: { test: 'node test/hang.test.js' },
        }),
      },
      {
        rel: 'src/app.js',
        type: 'source',
        content: 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n',
      },
      {
        rel: 'test/hang.test.js',
        type: 'test',
        content: 'setInterval(() => {}, 1000);\n',
      },
    ]);

    await executeProjectAnalysis(runId.toString(), true, {
      baselineTimeoutMs: 250,
      mutantTimeoutMs: 250,
      workDirBase,
    });

    const updatedRun = await AnalysisRun.findById(runId);
    assert.ok(updatedRun);
    assert.equal(updatedRun.status, 'failed');
    assert.equal(updatedRun.progressStage, 'failed');
    assert.equal(updatedRun.executionSandbox.timedOut, true);
    assert.match(updatedRun.errorMessage || '', /timed out/i);

    const execRes = await ExecutionResult.findOne({ runId });
    assert.ok(execRes);
    assert.equal(execRes.timedOut, true);
    assert.equal(execRes.isolationMetadata.timeoutLimitMs, 250);

    // Temp workspace cleanup verified by afterEach as well as directly here
    assert.deepEqual(await fs.readdir(workDirBase), []);
  });

  it('handles hanging mutants via timeout, bounds mutant/baseline logs, and cleans up temp workspace', async () => {
    const { runId } = await createTestProjectAndRun('Hung Mutant Project', [
      {
        rel: 'package.json',
        type: 'config',
        content: JSON.stringify({
          name: 'mutant-timeout-suite',
          scripts: { test: 'node test/loop.test.js' },
        }),
      },
      {
        rel: 'src/loop.js',
        type: 'source',
        content: [
          'function evaluate(flag) {',
          '  if (flag === true) {',
          '    setInterval(() => {}, 1000);',
          '  }',
          '  return 42;',
          '}',
          'module.exports = { evaluate };',
        ].join('\n'),
      },
      {
        rel: 'test/loop.test.js',
        type: 'test',
        content: [
          'const assert = require("assert");',
          'const { evaluate } = require("../src/loop");',
          'process.stdout.write("Z".repeat(4096) + "\\n");',
          'assert.strictEqual(evaluate(false), 42);',
          'console.log("✔ pass 1");',
        ].join('\n'),
      },
    ]);

    await executeProjectAnalysis(runId.toString(), true, {
      baselineTimeoutMs: 2000,
      mutantTimeoutMs: 250,
      totalMutationBudgetMs: 10000,
      maxOutputBytes: 256,
      workDirBase,
    });

    const updatedRun = await AnalysisRun.findById(runId);
    assert.ok(updatedRun);
    assert.equal(updatedRun.status, 'completed');
    assert.equal(updatedRun.executionSandbox.timedOut, false);

    // Verify ExecutionResult stdout was bounded to ~256 bytes + truncation notice
    const execRes = await ExecutionResult.findOne({ runId });
    assert.ok(execRes);
    assert.match(execRes.stdout, /truncated after 256 bytes/);
    assert.ok(Buffer.byteLength(execRes.stdout, 'utf8') < 400);

    // Verify the inverted (=== -> !==) mutant timed out and was recorded cleanly as status: 'timeout'
    const mutants = await MutationResult.find({ runId });
    assert.ok(mutants.length >= 1);
    const timedOutMutant = mutants.find((m) => m.status === 'timeout');
    assert.ok(timedOutMutant, 'Expected at least one mutant to hit mutantTimeoutMs and terminate cleanly');

    // Temp workspace cleanup verified
    assert.deepEqual(await fs.readdir(workDirBase), []);
  });

  it('cleans up temp workspace via finally block when pipeline fails on failing or empty suite', async () => {
    // 1. Failing pipeline (0 files triggers thrown error mid-try after mkdir!)
    const { runId: emptyRunId } = await createTestProjectAndRun('Empty Fail Project', []);
    await executeProjectAnalysis(emptyRunId.toString(), true, { workDirBase });

    const failedRun = await AnalysisRun.findById(emptyRunId);
    assert.ok(failedRun);
    assert.equal(failedRun.status, 'failed');
    assert.equal(failedRun.progressStage, 'failed');
    assert.deepEqual(await fs.readdir(workDirBase), []);

    // 2. Failing test suite (non-zero exit code)
    const { runId: failingRunId } = await createTestProjectAndRun('Failing Test Suite', [
      {
        rel: 'package.json',
        type: 'config',
        content: JSON.stringify({
          name: 'failing-suite',
          scripts: { test: 'node test/broken.test.js' },
        }),
      },
      {
        rel: 'src/calc.js',
        type: 'source',
        content: 'exports.sub = (a, b) => a - b;\n',
      },
      {
        rel: 'test/broken.test.js',
        type: 'test',
        content: 'console.error("failing suite"); process.exit(1);\n',
      },
    ]);

    await executeProjectAnalysis(failingRunId.toString(), true, {
      baselineTimeoutMs: 2000,
      mutantTimeoutMs: 500,
      workDirBase,
    });

    const completedFailingRun = await AnalysisRun.findById(failingRunId);
    assert.ok(completedFailingRun);
    assert.equal(completedFailingRun.status, 'completed');
    assert.equal(completedFailingRun.executionSandbox.exitCode, 1);
    assert.deepEqual(await fs.readdir(workDirBase), []);
  });
});
