const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildProfile, formatSummary } = require('../src/profileService');

// Minimal Jest-like expectation helper so `node --test` executes without external dependencies.
const ANY_SYMBOL = Symbol('anything');
function createMatchers(actual, negated = false) {
  const check = (pass, message) => {
    const ok = negated ? !pass : pass;
    if (!ok) {
      throw new assert.AssertionError({ message });
    }
  };
  return {
    get not() {
      return createMatchers(actual, !negated);
    },
    toBe(expected) {
      check(Object.is(actual, expected), `Expected ${actual} to be ${expected}`);
    },
    toEqual(expected) {
      if (expected === ANY_SYMBOL) {
        check(actual !== null && actual !== undefined, 'Expected value to match anything');
        return;
      }
      if (expected && expected.__typeMatcher) {
        check(expected.__typeMatcher(actual), 'Expected value to match type matcher');
        return;
      }
      if (expected && expected.__partialObject) {
        for (const [k, v] of Object.entries(expected.__partialObject)) {
          assert.deepStrictEqual(actual?.[k], v);
        }
        return;
      }
      assert.deepStrictEqual(actual, expected);
    },
    toMatchObject(subset) {
      check(actual !== null && typeof actual === 'object', 'Expected an object');
      for (const [k, v] of Object.entries(subset || {})) {
        assert.deepStrictEqual(actual[k], v);
      }
    },
    toBeDefined() {
      check(actual !== undefined, 'Expected value to be defined');
    },
    toBeTruthy() {
      check(Boolean(actual), 'Expected value to be truthy');
    },
    toMatchSnapshot() {
      check(actual !== undefined, 'Snapshot placeholder');
    },
  };
}

function expect(actual) {
  return createMatchers(actual, false);
}
expect.anything = () => ANY_SYMBOL;
expect.any = (ctor) => ({
  __typeMatcher: (val) => (ctor === Object ? val !== null && typeof val === 'object' : val instanceof ctor),
});
expect.objectContaining = (partial) => ({ __partialObject: partial });

describe('profileService — weak assertion samples', () => {
  it('runs buildProfile without checking the result', () => {
    buildProfile('ada', 'admin');
  });

  it('uses empty expect() or omitted matcher expected arguments', () => {
    const profile = buildProfile('ada', 'admin');
    expect().toBe();
    expect(profile);
    expect(profile.note).toBe();
  });

  it('uses tautological assertions that always pass', () => {
    const profile = buildProfile('grace', 'editor');
    expect(true).toBe(true);
    expect(profile).toBe(profile);
  });

  it('relies solely on snapshot assertions without value checks', () => {
    const summary = formatSummary(buildProfile('grace', 'editor'));
    expect(summary).toMatchSnapshot();
  });

  it('checks only object existence or empty structural matchers', () => {
    const profile = buildProfile('margaret', 'admin');
    expect(profile).toMatchObject({});
    expect(profile).toEqual(expect.any(Object));
    expect(profile).toEqual(expect.objectContaining({}));
    assert.ok(typeof profile === 'object');
  });

  it('relies only on shallow truthiness/definedness checks', () => {
    const profile = buildProfile('barbara', 'viewer');
    expect(profile).toBeDefined();
    assert.ok(profile);
  });

  it('strong test: verifies concrete profile fields and throws on invalid input', () => {
    const profile = buildProfile('Linus', 'admin');
    expect(profile).toBeDefined();
    expect(profile.username).toBe('linus');
    expect(profile.role).toBe('admin');
    expect(profile.permissions).toEqual(['read', 'write', 'delete']);
    assert.strictEqual(formatSummary(profile), 'linus (admin)');
    assert.throws(() => buildProfile('', 'admin'), /Username is required/);
  });
});
