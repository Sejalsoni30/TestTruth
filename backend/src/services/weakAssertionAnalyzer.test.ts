import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { analyzeTestFile } from './weakAssertionAnalyzer.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

describe('weakAssertionAnalyzer', () => {
  describe('TEST-EMPTY-ASSERTION (empty or missing-argument assertions)', () => {
    it('flags expect(), expect().toBe(...), dangling expect(x), and matcher calls missing expected arg', () => {
      const code = `
        describe('empty assertions', () => {
          it('calls expect with no target', () => {
            expect();
          });

          it('chains from empty expect()', () => {
            expect().toBe(42);
          });

          it('calls dangling expect(result) without a matcher', () => {
            const res = compute();
            expect(res);
          });

          it('calls value matcher without expected argument', () => {
            const res = compute();
            expect(res).toBe();
            expect(res).toEqual();
            expect(mockFn).toHaveBeenCalledWith();
          });

          it('calls assert() or assert.strictEqual(x) with insufficient arguments', () => {
            const res = compute();
            assert();
            assert.ok();
            assert.strictEqual(res);
            assert.deepStrictEqual(res);
          });
        });
      `;

      const findings = analyzeTestFile('test/empty.test.js', code, []);
      const emptyFindings = findings.filter((f) => f.ruleId === 'TEST-EMPTY-ASSERTION');
      assert.equal(emptyFindings.length, 10);
      assert.ok(emptyFindings.every((f) => f.severity === 'critical'));
      assert.ok(emptyFindings.every((f) => f.classification === 'Weak assertion'));
    });

    it('flags dangling or empty expect inside async/resolves/not chains', () => {
      const code = `
        it('handles modifier chains cleanly', async () => {
          await expect(fetchData()).resolves;
          expect(value).not;
          expect(value).not.toBe();
        });
      `;

      const findings = analyzeTestFile('test/modifiers.test.js', code, []);
      const emptyFindings = findings.filter((f) => f.ruleId === 'TEST-EMPTY-ASSERTION');
      assert.equal(emptyFindings.length, 3);
    });
  });

  describe('TEST-TAUTOLOGY (constant and self-referential assertions)', () => {
    it('flags literal tautologies, self-comparisons, and scalar truthy literals in AST path', () => {
      const code = `
        it('asserts literal-to-literal equality', () => {
          expect(true).toBe(true);
          expect(42).toEqual(42);
          assert.strictEqual('ok', 'ok');
          expect({}).toEqual({});
        });

        it('compares an expression directly to itself', () => {
          const profile = getProfile();
          expect(profile).toBe(profile);
          expect(profile.id).toStrictEqual(profile.id);
          assert.deepStrictEqual(profile, profile);
        });

        it('checks truthiness on always-truthy scalar literals', () => {
          expect('non-empty').toBeTruthy();
          assert.ok(true);
        });
      `;

      const findings = analyzeTestFile('test/tautology.test.js', code, []);
      const tautologies = findings.filter((f) => f.ruleId === 'TEST-TAUTOLOGY');
      assert.equal(tautologies.length, 9);
      assert.ok(tautologies.every((f) => f.severity === 'critical'));
    });
  });

  describe('TEST-SNAPSHOT-ONLY (snapshot checks without invariant assertions)', () => {
    it('flags tests that rely exclusively on snapshots', () => {
      const code = `
        it('matches full snapshot only', () => {
          const rendered = renderInvoice({ id: 10, total: 99 });
          expect(rendered).toMatchSnapshot();
        });

        it('matches inline snapshot only', () => {
          const badge = renderBadge('pro');
          expect(badge).toMatchInlineSnapshot();
        });

        it('matches error snapshot only', () => {
          expect(() => validate(null)).toThrowErrorMatchingSnapshot();
        });
      `;

      const findings = analyzeTestFile('test/snapshotOnly.test.js', code, []);
      const snapFindings = findings.filter((f) => f.ruleId === 'TEST-SNAPSHOT-ONLY');
      assert.equal(snapFindings.length, 3);
      assert.ok(snapFindings.every((f) => f.severity === 'high'));
    });

    it('does NOT flag snapshot assertions paired with concrete behavioral assertions', () => {
      const code = `
        it('verifies concrete fields alongside snapshot', () => {
          const invoice = buildInvoice({ subtotal: 100, taxRate: 0.1 });
          expect(invoice.total).toBe(110);
          expect(invoice).toMatchSnapshot();
        });
      `;

      const findings = analyzeTestFile('test/snapshotValid.test.js', code, []);
      assert.equal(findings.length, 0);
    });
  });

  describe('TEST-OBJECT-TRUTHINESS (object existence and empty structural matchers)', () => {
    it('flags empty structural matchers, literal object/array truthiness, and unguarded typeof object checks', () => {
      const code = `
        it('uses empty structural or permissive object matchers', () => {
          const user = createUser('ada');
          expect(user).toMatchObject({});
          expect(user).toEqual(expect.anything());
          expect(user).toStrictEqual(expect.any(Object));
          expect(user).toEqual(expect.objectContaining({}));
        });

        it('checks truthiness on object or array literals', () => {
          expect({}).toBeTruthy();
          expect([]).toBeDefined();
          assert.ok({});
          assert.ok([]);
        });

        it('checks typeof === object without validating object fields', () => {
          const cfg = loadConfig();
          expect(typeof cfg).toBe('object');
          expect(typeof cfg === 'object').toBe(true);
          assert.ok(typeof cfg === 'object');
          assert.strictEqual(typeof cfg, 'object');
        });
      `;

      const findings = analyzeTestFile('test/objectTruthiness.test.js', code, []);
      const objFindings = findings.filter((f) => f.ruleId === 'TEST-OBJECT-TRUTHINESS');
      assert.equal(objFindings.length, 12);
      assert.ok(objFindings.every((f) => f.severity === 'medium'));
    });

    it('suppresses typeof === object warning when followed by concrete assertions on same target', () => {
      const code = `
        it('guards type before verifying concrete fields', () => {
          const cfg = loadConfig();
          expect(typeof cfg).toBe('object');
          assert.ok(typeof cfg === 'object');
          expect(cfg.port).toBe(3000);
        });
      `;

      const findings = analyzeTestFile('test/typeofGuarded.test.js', code, []);
      assert.equal(findings.length, 0);
    });
  });

  describe('TEST-SHALLOW-TRUTHINESS and target prefix narrowing', () => {
    it('flags unguarded toBeDefined/toBeTruthy/Chai ok/exist and bare assert.ok(obj)', () => {
      const code = `
        it('uses shallow assertions alone', () => {
          const obj = loadUser();
          expect(obj).toBeDefined();
          expect(obj).toBeTruthy();
          expect(obj).to.be.ok;
          expect(obj).to.exist;
          assert.ok(obj);
          assert.ok(obj !== undefined);
          expect(Boolean(obj)).toBe(true);
        });
      `;

      const findings = analyzeTestFile('test/shallow.test.js', code, []);
      const shallowFindings = findings.filter((f) => f.ruleId === 'TEST-SHALLOW-TRUTHINESS');
      assert.equal(shallowFindings.length, 7);
    });

    it('avoids false positive when guard target has concrete property assertion, while catching unverified siblings', () => {
      const code = `
        it('narrows user before checking user.id, but leaves user.profile unverified', () => {
          const user = loadUser();
          expect(user).toBeDefined();
          expect(user.id).toBe(101);
          expect(user.profile).toBeTruthy();
        });
      `;

      const findings = analyzeTestFile('test/prefixNarrowing.test.js', code, []);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].ruleId, 'TEST-SHALLOW-TRUTHINESS');
      assert.match(findings[0].evidence.snippet || '', /user\.profile/);
    });
  });

  describe('False-positive prevention on valid assertions and TS syntax', () => {
    it('does not flag valid concrete matchers, negations, calls, predicates, or dynamic inequality checks', () => {
      const code = `
        it.each([1, 2])('validates dynamic row %s', (n: number) => {
          const user = buildUser(n) as User;
          expect(user).toEqual(expect.objectContaining({ id: n }));
          expect(user).toMatchObject({ role: 'member' });
          expect(user.deletedAt).not.toBeDefined();
          expect(user.isSuspended).not.toBeTruthy();
          expect(emptyMap()).toEqual({});
          expect(auditHook).toHaveBeenCalled();
          expect(() => parseInvalid('')).toThrow();
          assert.ok(isValidEmail(user.email));
          assert.ok(user.credits > 0 && n >= 1);
          expect(nextId()).not.toBe(nextId());
          expect(typeof user).toBe('string');
        });
      `;

      const findings = analyzeTestFile('test/validAssertions.test.ts', code, []);
      assert.equal(findings.length, 0);
    });

    it('actively traverses inside it.each blocks rather than skipping them', () => {
      const code = `
        it.each([1, 2])('flags missing assertion in row %s', (n: number) => {
          buildUser(n);
        });
      `;

      const findings = analyzeTestFile('test/eachWeak.test.ts', code, []);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].ruleId, 'TEST-NO-ASSERTION');
    });

    it('falls back cleanly to regex checks when file syntax is invalid', () => {
      const brokenSyntax = `
        it('broken syntax snippet', () => {
          const x = ;
          expect().toBe();
          expect(true).toBe(true);
          expect(obj).toMatchObject({});
          expect(out).toMatchSnapshot();
          expect(res).toBeDefined();
      `;

      const findings = analyzeTestFile('test/broken.test.js', brokenSyntax, []);
      const ruleIds = new Set(findings.map((f) => f.ruleId));
      assert.ok(ruleIds.has('TEST-EMPTY-ASSERTION'));
      assert.ok(ruleIds.has('TEST-TAUTOLOGY'));
      assert.ok(ruleIds.has('TEST-OBJECT-TRUTHINESS'));
      assert.ok(ruleIds.has('TEST-SNAPSHOT-ONLY'));
      assert.ok(ruleIds.has('TEST-SHALLOW-TRUTHINESS'));
    });
  });

  describe('Repository sample baselines', () => {
    it('preserves exact 4 findings on samples/weak-calculator', () => {
      const calcSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'samples', 'weak-calculator', 'src', 'calculator.js'),
        'utf8'
      );
      const mathSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'samples', 'weak-calculator', 'src', 'mathUtils.js'),
        'utf8'
      );
      const testContent = fs.readFileSync(
        path.join(REPO_ROOT, 'samples', 'weak-calculator', 'test', 'calculator.test.js'),
        'utf8'
      );

      const findings = analyzeTestFile('test/calculator.test.js', testContent, [
        { relativePath: 'src/calculator.js', content: calcSrc },
        { relativePath: 'src/mathUtils.js', content: mathSrc },
      ]);

      assert.equal(findings.length, 4);
      const ruleIds = new Set(findings.map((f) => f.ruleId));
      assert.deepEqual(
        ruleIds,
        new Set([
          'TEST-SHALLOW-TRUTHINESS',
          'TEST-NO-ASSERTION',
          'TEST-TAUTOLOGY',
          'TEST-MISSING-EXCEPTION',
        ])
      );
    });

    it('detects all expanded weak assertion patterns in samples/weak-assertion-patterns without false-flagging the strong test', () => {
      const srcContent = fs.readFileSync(
        path.join(REPO_ROOT, 'samples', 'weak-assertion-patterns', 'src', 'profileService.js'),
        'utf8'
      );
      const testContent = fs.readFileSync(
        path.join(REPO_ROOT, 'samples', 'weak-assertion-patterns', 'test', 'profileService.test.js'),
        'utf8'
      );

      const findings = analyzeTestFile('test/profileService.test.js', testContent, [
        { relativePath: 'src/profileService.js', content: srcContent },
      ]);

      const ruleIds = new Set(findings.map((f) => f.ruleId));
      assert.ok(ruleIds.has('TEST-NO-ASSERTION'));
      assert.ok(ruleIds.has('TEST-EMPTY-ASSERTION'));
      assert.ok(ruleIds.has('TEST-TAUTOLOGY'));
      assert.ok(ruleIds.has('TEST-SNAPSHOT-ONLY'));
      assert.ok(ruleIds.has('TEST-OBJECT-TRUTHINESS'));
      assert.ok(ruleIds.has('TEST-SHALLOW-TRUTHINESS'));
      assert.ok(!ruleIds.has('TEST-MISSING-EXCEPTION'));

      // Verify the strong test (containing concrete field assertions) produces no findings
      assert.ok(
        findings.every((f) => !f.title.includes('strong test: verifies concrete profile fields'))
      );
    });
  });
});
