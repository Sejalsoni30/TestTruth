import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  DEFAULT_SANDBOX_TIMEOUT_MS,
  MAX_SANDBOX_TIMEOUT_MS,
  cleanupWorkspaceDir,
  normalizeMaxOutputBytes,
  normalizeTimeoutMs,
  runInSandbox,
  truncateLogString,
} from './sandboxRunner.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tt-sandbox-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await cleanupWorkspaceDir(dir);
  }
});

describe('sandboxRunner — Timeout Normalization & Log Truncation', () => {
  it('enforces explicit bounds for timeoutMs and maxOutputBytes', () => {
    assert.equal(normalizeTimeoutMs(undefined), DEFAULT_SANDBOX_TIMEOUT_MS);
    assert.equal(normalizeTimeoutMs(0), DEFAULT_SANDBOX_TIMEOUT_MS);
    assert.equal(normalizeTimeoutMs(-500), DEFAULT_SANDBOX_TIMEOUT_MS);
    assert.equal(normalizeTimeoutMs(Number.NaN), DEFAULT_SANDBOX_TIMEOUT_MS);
    assert.equal(normalizeTimeoutMs(999_999), MAX_SANDBOX_TIMEOUT_MS);
    assert.equal(normalizeTimeoutMs(250), 250);

    assert.equal(normalizeMaxOutputBytes(undefined), 64 * 1024);
    assert.equal(normalizeMaxOutputBytes(-10), 64 * 1024);
    assert.equal(normalizeMaxOutputBytes(256), 256);
    assert.equal(normalizeMaxOutputBytes(10 * 1024 * 1024), 512 * 1024);
  });

  it('truncates UTF-8 log strings cleanly on codepoint boundaries with marker', () => {
    const clean = truncateLogString('hello world', 100);
    assert.equal(clean.truncated, false);
    assert.equal(clean.text, 'hello world');

    // Multi-byte UTF-8 emojis (4 bytes each)
    const emojis = '🚀'.repeat(10); // 40 bytes
    const cut = truncateLogString(emojis, 18); // cuts mid-emoji if naive
    assert.equal(cut.truncated, true);
    assert.ok(cut.text.includes('truncated after 18 bytes'));
    assert.ok(!cut.text.includes('\uFFFD'));
  });
});

describe('sandboxRunner — Process Timeout, Orphan Prevention & Output Caps', () => {
  it('terminates hung tests and nested grandchild processes cleanly on timeout', async () => {
    const workDir = await makeTempDir();
    const pidFile = path.join(workDir, 'grandchild.pid');
    const runnerScript = path.join(workDir, 'hang.js');

    // Script spawns a long-lived grandchild process holding a timer and writing its PID, then hangs
    await fs.writeFile(
      runnerScript,
      `
const fs = require('fs');
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
      'utf8'
    );

    const result = await runInSandbox(workDir, 'node hang.js', {
      timeoutMs: 300,
      killGraceMs: 1000,
    });

    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 124);
    assert.ok(result.durationMs < 3000, `Expected fast abort, got ${result.durationMs}ms`);

    // Confirm grandchild subprocess was actually killed (zero orphaned processes)
    const pidRaw = await fs.readFile(pidFile, 'utf8');
    const grandchildPid = parseInt(pidRaw.trim(), 10);
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

    let stillAlive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch (err: any) {
      if (err?.code === 'ESRCH') {
        stillAlive = false;
      }
    }
    assert.equal(stillAlive, false, `Grandchild process ${grandchildPid} leaked as an orphan`);

    // Confirm workspace directory can be cleaned immediately without EBUSY locks
    await cleanupWorkspaceDir(workDir);
    await assert.rejects(() => fs.stat(workDir));
  });

  it('captures non-zero failing test output without leaking workspace or throwing', async () => {
    const workDir = await makeTempDir();
    const failScript = path.join(workDir, 'fail.js');
    await fs.writeFile(
      failScript,
      `
console.log('✖ should match expected total');
console.error('AssertionError: expected 4, received 5');
process.exit(1);
`,
      'utf8'
    );

    const result = await runInSandbox(workDir, 'node fail.js', { timeoutMs: 3000 });
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 1);
    assert.match(result.stdout, /should match expected total/);
    assert.match(result.stderr, /AssertionError: expected 4, received 5/);
  });

  it('enforces maxOutputBytes truncation on noisy stdout and stderr streams', async () => {
    const workDir = await makeTempDir();
    const floodScript = path.join(workDir, 'flood.js');
    await fs.writeFile(
      floodScript,
      `
process.stdout.write('A'.repeat(25000));
process.stderr.write('E'.repeat(25000));
`,
      'utf8'
    );

    const result = await runInSandbox(workDir, 'node flood.js', {
      timeoutMs: 3000,
      maxOutputBytes: 256,
    });

    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.stderrTruncated, true);
    assert.equal(result.outputTruncated, true);
    assert.match(result.stdout, /truncated after 256 bytes/);
    assert.match(result.stderr, /truncated after 256 bytes/);
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') < 400);
    assert.ok(Buffer.byteLength(result.stderr, 'utf8') < 400);
  });

  it('handles missing sandbox workDir gracefully without throwing', async () => {
    const missingDir = path.join(os.tmpdir(), `tt-nonexistent-${Date.now()}`);
    const result = await runInSandbox(missingDir, 'node -v', 1000);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.failedTests, 1);
    assert.match(result.stderr, /unavailable|ENOENT/i);
  });
});
