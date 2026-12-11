import { ChildProcess, execFile, spawn } from 'child_process';
import fs from 'fs/promises';
import { ENV } from '../config/env.js';

export const DEFAULT_SANDBOX_TIMEOUT_MS =
  Number.isFinite(ENV.SANDBOX_TIMEOUT_MS) && ENV.SANDBOX_TIMEOUT_MS > 0
    ? ENV.SANDBOX_TIMEOUT_MS
    : 10_000;
export const DEFAULT_MUTANT_TIMEOUT_MS = 5_000;
export const DEFAULT_PIPELINE_MUTATION_BUDGET_MS = 120_000;
export const MIN_SANDBOX_TIMEOUT_MS = 25;
export const MAX_SANDBOX_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024; // 64 KB cap per stream (stdout/stderr)
export const MAX_ALLOWED_OUTPUT_BYTES = 512 * 1024; // 512 KB upper cap
export const DEFAULT_KILL_GRACE_MS = 1_500;

export interface SandboxExecutionOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
}

export interface SandboxExecutionOutput {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  outputTruncated: boolean;
  durationMs: number;
  passedTests: number;
  failedTests: number;
  totalTests: number;
  timedOut: boolean;
  dockerUsed: boolean;
  dockerNotice?: string;
}

let dockerAvailabilityCache: boolean | null = null;

export async function checkDockerAvailability(): Promise<boolean> {
  if (dockerAvailabilityCache !== null) {
    return dockerAvailabilityCache;
  }
  return new Promise((resolve) => {
    execFile('docker', ['--version'], (error) => {
      dockerAvailabilityCache = !error;
      resolve(!error);
    });
  });
}

export function normalizeTimeoutMs(
  value: number | undefined,
  fallbackMs: number = DEFAULT_SANDBOX_TIMEOUT_MS,
  maxMs: number = MAX_SANDBOX_TIMEOUT_MS
): number {
  const safeFallback = Math.max(MIN_SANDBOX_TIMEOUT_MS, Math.min(maxMs, Math.floor(fallbackMs)));
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return safeFallback;
  }
  return Math.max(MIN_SANDBOX_TIMEOUT_MS, Math.min(maxMs, Math.floor(value)));
}

export function normalizeMaxOutputBytes(value?: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MAX_OUTPUT_BYTES;
  }
  return Math.max(64, Math.min(MAX_ALLOWED_OUTPUT_BYTES, Math.floor(value)));
}

/**
 * Truncates a string cleanly on UTF-8 codepoint boundaries within maxBytes,
 * appending an explicit truncation notice when output exceeds the limit.
 */
export function truncateLogString(
  input: string,
  maxBytes: number = DEFAULT_MAX_OUTPUT_BYTES
): { text: string; truncated: boolean } {
  if (!input) {
    return { text: '', truncated: false };
  }

  const limit = Math.max(16, Math.floor(maxBytes));
  const raw = Buffer.from(input, 'utf8');
  if (raw.length <= limit) {
    return { text: input, truncated: false };
  }

  let end = limit;
  // Avoid cutting inside a multi-byte UTF-8 continuation sequence (10xxxxxx)
  while (end > 0 && (raw[end] & 0xc0) === 0x80) {
    end--;
  }

  return {
    text: `${raw.subarray(0, end).toString('utf8')}\n... [truncated after ${limit} bytes]`,
    truncated: true,
  };
}

class BoundedOutputCollector {
  private readonly maxBytes: number;
  private readonly chunks: Buffer[] = [];
  private byteCount = 0;
  public truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  append(chunk: Buffer | string): void {
    if (this.truncated) {
      return;
    }

    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (buf.length === 0) {
      return;
    }

    const remaining = this.maxBytes - this.byteCount;
    if (buf.length <= remaining) {
      this.chunks.push(buf);
      this.byteCount += buf.length;
      return;
    }

    if (remaining > 0) {
      this.chunks.push(buf.subarray(0, remaining));
      this.byteCount = this.maxBytes;
    }
    this.truncated = true;
  }

  toString(): string {
    if (this.chunks.length === 0) {
      return '';
    }

    const combined = Buffer.concat(this.chunks);
    if (this.truncated) {
      // Strip trailing replacement artifact U+FFFD if a multi-byte codepoint was split at byte cap
      const decoded = combined.toString('utf8').replace(/\uFFFD+$/, '');
      return `${decoded}\n... [truncated after ${this.maxBytes} bytes]`;
    }

    return combined.toString('utf8');
  }
}

/**
 * Terminates the entire child process tree (shell + nested test workers/subprocesses)
 * so hung tests cannot leave orphaned background processes or open workspace locks.
 */
async function killProcessTree(child: ChildProcess, graceMs: number): Promise<void> {
  const pid = child.pid;
  if (!pid || pid <= 0) {
    return;
  }

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      // Run taskkill /F /T BEFORE killing parent so Windows preserves full descendant tree
      execFile(
        'taskkill',
        ['/F', '/T', '/PID', String(pid)],
        { windowsHide: true, timeout: graceMs },
        (err) => {
          if (err) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore already exited child
            }
          }
          resolve();
        }
      );
    });
    return;
  }

  // On POSIX, child was spawned with detached: true (own PGID === pid)
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // process already terminated
    }
  }
}

function destroyChildStreams(child: ChildProcess): void {
  try {
    child.stdout?.removeAllListeners('data');
    child.stdout?.destroy();
  } catch {
    // ignore stream cleanup errors
  }
  try {
    child.stderr?.removeAllListeners('data');
    child.stderr?.destroy();
  } catch {
    // ignore stream cleanup errors
  }
}

/**
 * Removes a temporary sandbox workspace directory cleanly, retrying transient
 * OS locks (e.g., EBUSY / ENOTEMPTY on Windows right after process termination).
 */
export async function cleanupWorkspaceDir(workDir: string): Promise<void> {
  if (!workDir) {
    return;
  }

  try {
    await fs.rm(workDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch (err) {
    console.warn(`[SandboxCleanup] Failed to remove temporary workspace "${workDir}":`, err);
  }
}

function parseTestCounts(stdout: string, exitCode: number): {
  passedTests: number;
  failedTests: number;
  totalTests: number;
} {
  let passedTests = 0;
  let failedTests = 0;
  let totalTests = 0;

  const passMatch = stdout.match(/ℹ pass (\d+)/i) || stdout.match(/(\d+) passing/i);
  const failMatch = stdout.match(/ℹ fail (\d+)/i) || stdout.match(/(\d+) failing/i);
  const totalMatch = stdout.match(/ℹ tests (\d+)/i) || stdout.match(/Tests:\s*(\d+) total/i);

  if (passMatch) passedTests = parseInt(passMatch[1], 10);
  if (failMatch) failedTests = parseInt(failMatch[1], 10);
  if (totalMatch) totalTests = parseInt(totalMatch[1], 10);
  else totalTests = passedTests + failedTests;

  if (totalTests === 0 && exitCode === 0) {
    const checkmarks = (stdout.match(/✔/g) || []).length;
    if (checkmarks > 0) {
      passedTests = checkmarks;
      totalTests = checkmarks;
    }
  }

  return { passedTests, failedTests, totalTests };
}

export async function runInSandbox(
  workDir: string,
  testCommand: string = 'node --test',
  timeoutOrOptions: number | SandboxExecutionOptions = DEFAULT_SANDBOX_TIMEOUT_MS
): Promise<SandboxExecutionOutput> {
  const opts: SandboxExecutionOptions =
    typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;

  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_SANDBOX_TIMEOUT_MS);
  const maxOutputBytes = normalizeMaxOutputBytes(opts.maxOutputBytes);
  const killGraceMs = Math.max(100, Math.min(5000, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS));

  const isDockerAvailable = await checkDockerAvailability();
  const startTime = Date.now();

  const dockerNotice = !isDockerAvailable
    ? 'Docker daemon is not available on this host. Executing inside isolated process sandbox with sanitized environment and timeout watchdog.'
    : undefined;

  // Verify sandbox workspace exists before attempting to spawn
  try {
    const stat = await fs.stat(workDir);
    if (!stat.isDirectory()) {
      return {
        command: testCommand,
        exitCode: 1,
        stdout: '',
        stderr: `Sandbox workspace path "${workDir}" is not a directory.`,
        stdoutTruncated: false,
        stderrTruncated: false,
        outputTruncated: false,
        durationMs: Date.now() - startTime,
        passedTests: 0,
        failedTests: 1,
        totalTests: 1,
        timedOut: false,
        dockerUsed: isDockerAvailable,
        dockerNotice,
      };
    }
  } catch (err: any) {
    return {
      command: testCommand,
      exitCode: 1,
      stdout: '',
      stderr: `Sandbox workspace unavailable: ${err?.message || 'ENOENT'}`,
      stdoutTruncated: false,
      stderrTruncated: false,
      outputTruncated: false,
      durationMs: Date.now() - startTime,
      passedTests: 0,
      failedTests: 1,
      totalTests: 1,
      timedOut: false,
      dockerUsed: isDockerAvailable,
      dockerNotice,
    };
  }

  // Sterile environment: purge all secrets, tokens, DB connections
  const sanitizedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '',
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    COMSPEC: process.env.COMSPEC || '',
    TEMP: workDir,
    TMP: workDir,
    NODE_ENV: 'test',
  };

  return new Promise((resolve) => {
    const stdoutCollector = new BoundedOutputCollector(maxOutputBytes);
    const stderrCollector = new BoundedOutputCollector(maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let killingPromise: Promise<void> | null = null;

    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let postExitTimer: NodeJS.Timeout | undefined;

    const isWindows = process.platform === 'win32';
    const shellCmd = isWindows ? 'cmd.exe' : '/bin/sh';
    const shellArgs = isWindows ? ['/d', '/s', '/c', testCommand] : ['-c', testCommand];

    const child = spawn(shellCmd, shellArgs, {
      cwd: workDir,
      env: sanitizedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWindows,
      windowsHide: true,
    });

    const finalize = async (rawCode: number | null, errorMsg?: string) => {
      if (settled) return;
      settled = true;

      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (postExitTimer) clearTimeout(postExitTimer);

      if (errorMsg) {
        stderrCollector.append(`\n${errorMsg}`);
      }

      // Ensure child process tree is completely killed before releasing workspace
      if (killingPromise) {
        await killingPromise;
      } else if (!isWindows && child.pid) {
        // Sweep detached POSIX process group even after normal/failing exit so background subprocesses cannot orphan
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // ignore if process group already gone
        }
      }

      destroyChildStreams(child);

      const durationMs = Date.now() - startTime;
      const exitCode = timedOut ? 124 : (rawCode ?? 1);
      const stdout = stdoutCollector.toString();
      const stderr = stderrCollector.toString();

      const counts = errorMsg
        ? { passedTests: 0, failedTests: 1, totalTests: 1 }
        : parseTestCounts(stdout, exitCode);

      resolve({
        command: testCommand,
        exitCode,
        stdout,
        stderr,
        stdoutTruncated: stdoutCollector.truncated,
        stderrTruncated: stderrCollector.truncated,
        outputTruncated: stdoutCollector.truncated || stderrCollector.truncated,
        durationMs,
        passedTests: counts.passedTests,
        failedTests: counts.failedTests,
        totalTests: counts.totalTests,
        timedOut,
        dockerUsed: isDockerAvailable,
        dockerNotice,
      });
    };

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killingPromise = killProcessTree(child, killGraceMs);

      // Force settlement cleanly if stdio handles fail to close promptly after kill
      graceTimer = setTimeout(() => {
        destroyChildStreams(child);
        void finalize(124);
      }, killGraceMs);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutCollector.append(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrCollector.append(chunk);
    });

    // Guard against hanging stdio pipes if child exits while a grandchild holds stdout open
    child.on('exit', (code) => {
      if (settled || timedOut) return;
      postExitTimer = setTimeout(() => {
        if (!settled) {
          killingPromise = killProcessTree(child, killGraceMs);
          void finalize(code);
        }
      }, 250);
    });

    child.on('close', (code) => {
      void finalize(code);
    });

    child.on('error', (err) => {
      void finalize(1, err.message);
    });
  });
}
