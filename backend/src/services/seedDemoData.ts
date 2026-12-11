import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import { User } from '../models/User.js';
import { Project } from '../models/Project.js';
import { SourceFile } from '../models/SourceFile.js';
import { AnalysisRun } from '../models/AnalysisRun.js';
import { computeContentHash } from './fileHashService.js';
import { executeProjectAnalysis } from './analysisPipelineService.js';

const FALLBACK_SAMPLE_FILES: Record<string, string> = {
  'package.json': `{
  "name": "weak-calculator",
  "version": "1.0.0",
  "description": "Sample calculator project with deliberately weak test suite",
  "main": "src/calculator.js",
  "scripts": {
    "test": "node --test test/**/*.test.js"
  },
  "keywords": ["testtruth", "sample", "mutation-testing"],
  "author": "TestTruth Suite",
  "license": "MIT"
}
`,
  'src/calculator.js': `function add(a, b) {
  return a + b;
}

function subtract(a, b) {
  return a - b;
}

function multiply(a, b) {
  return a * b;
}

function divide(a, b) {
  if (b === 0) {
    throw new Error("Division by zero");
  }
  return a / b;
}

function isPositive(n) {
  return n > 0;
}

function calculateDiscount(amount, userCount) {
  if (userCount >= 50) {
    return amount * 0.2;
  } else if (userCount >= 10) {
    return amount * 0.1;
  }
  return 0;
}

module.exports = {
  add,
  subtract,
  multiply,
  divide,
  isPositive,
  calculateDiscount,
};
`,
  'src/mathUtils.js': `function clamp(val, min, max) {
  if (val < min) {
    return min;
  }
  if (val > max) {
    return max;
  }
  return val;
}

function abs(n) {
  if (n < 0) {
    return -n;
  }
  return n;
}

module.exports = {
  clamp,
  abs,
};
`,
  'test/calculator.test.js': `const assert = require('node:assert');
const test = require('node:test');
const { add, subtract, multiply, divide, calculateDiscount } = require('../src/calculator.js');
const { clamp } = require('../src/mathUtils.js');

// Weak Test 1: Only asserts toBeDefined / truthiness
test('add returns defined result', () => {
  const result = add(2, 3);
  assert.ok(result !== undefined, 'result should be defined');
});

// Weak Test 2: Run-only test (Zero assertions!)
test('multiply executes without throwing', () => {
  multiply(4, 5);
  // zero assertions made
});

// Weak Test 3: Tautological assertion
test('subtract performs subtraction', () => {
  const result = subtract(10, 4);
  assert.strictEqual(true, true);
});

// Weak Test 4: Missing boundary checks on userCount (tests userCount = 60 only)
test('calculateDiscount applies high tier discount', () => {
  const discount = calculateDiscount(100, 60);
  assert.strictEqual(discount, 20);
});

// Stronger Test for mathUtils: tests clamp properly
test('clamp limits value between min and max', () => {
  assert.strictEqual(clamp(5, 10, 20), 10);
  assert.strictEqual(clamp(25, 10, 20), 20);
  assert.strictEqual(clamp(15, 10, 20), 15);
});
`,
};

function resolveSamplesDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'samples/weak-calculator'),
    path.resolve(process.cwd(), '../samples/weak-calculator'),
    path.resolve(__dirname, '../../../samples/weak-calculator'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Seeds a standard starter project and completed baseline audit for a given user
 */
export async function seedUserWorkspace(userDoc: any): Promise<void> {
  const existingProject = await Project.findOne({ userId: userDoc._id });
  if (existingProject) {
    return;
  }

  const project = await Project.create({
    name: 'Weak Calculator (Sample Suite)',
    description: 'Demonstrates surviving mutants, zero-assertion tests, and shallow truthiness checks in JS/TS.',
    userId: userDoc._id,
    framework: 'jest',
    language: 'javascript',
    stats: {
      totalFiles: 4,
      sourceFilesCount: 2,
      testFilesCount: 1,
      lastFindingsCount: 4,
      lastMutationKillRate: 7.1,
    },
  });

  const targetDir = resolveSamplesDir();

  const filesToSeed = [
    { rel: 'package.json', type: 'config' as const, lang: 'javascript' as const },
    { rel: 'src/calculator.js', type: 'source' as const, lang: 'javascript' as const },
    { rel: 'src/mathUtils.js', type: 'source' as const, lang: 'javascript' as const },
    { rel: 'test/calculator.test.js', type: 'test' as const, lang: 'javascript' as const },
  ];

  let seededCount = 0;
  for (const item of filesToSeed) {
    const fullPath = targetDir ? path.join(targetDir, item.rel) : '';
    const content =
      fullPath && fs.existsSync(fullPath)
        ? fs.readFileSync(fullPath, 'utf8')
        : FALLBACK_SAMPLE_FILES[item.rel];

    if (content) {
      seededCount++;
      await SourceFile.create({
        projectId: project._id,
        relativePath: item.rel,
        fileType: item.type,
        language: item.lang,
        content,
        contentHash: computeContentHash(content),
        sizeBytes: Buffer.byteLength(content, 'utf8'),
      });
    }
  }

  if (seededCount > 0) {
    const run = await AnalysisRun.create({
      projectId: project._id,
      userId: userDoc._id,
      status: 'running',
      progressStage: 'queued',
      progressMessage: 'Initializing audit pipeline...',
      triggerType: 'manual',
      isIncremental: false,
      changedFilesCount: 0,
      reusedMutantsCount: 0,
      runModeLabel: 'Full run',
    });

    console.log(`[Seed] Executing baseline audit on project for ${userDoc.email} (${run._id})...`);
    await executeProjectAnalysis(run._id.toString(), true);
    console.log(`[Seed] Workspace initialized for ${userDoc.email} with real mutation results!`);
  }
}

/**
 * Ensures the primary demo lead account exists with its starter project (fast path for /api/auth/demo-login).
 */
export async function ensureDemoAccount(): Promise<any> {
  let user = await User.findOne({ email: 'demo@testtruth.io' });
  if (!user) {
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash('Password123!', salt);
    user = await User.create({
      email: 'demo@testtruth.io',
      passwordHash: hashedPassword,
      name: 'Alex Rivera (Demo Lead)',
      role: 'admin',
    });
  }
  await seedUserWorkspace(user);
  return user;
}

export async function seedDemoDataIfEmpty(): Promise<void> {
  try {
    const accounts = [
      {
        email: 'demo@testtruth.io',
        name: 'Alex Rivera (Demo Lead)',
        role: 'admin' as const,
      },
      {
        email: 'user@gmail.com',
        name: 'Alex Soni',
        role: 'member' as const,
      },
    ];

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash('Password123!', salt);

    for (const acc of accounts) {
      let user = await User.findOne({ email: acc.email });
      if (!user) {
        console.log(`[Seed] Seeding evaluation user: ${acc.email}...`);
        user = await User.create({
          email: acc.email,
          passwordHash: hashedPassword,
          name: acc.name,
          role: acc.role,
        });
      }

      await seedUserWorkspace(user);
    }
  } catch (err) {
    console.error('[Seed] Warning: Demo seeding encountered an issue:', err);
  }
}
