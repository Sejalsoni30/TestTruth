import * as parser from '@babel/parser';
import _traverse from '@babel/traverse';

// Handle CommonJS / ESM default export differences for @babel/traverse
const traverse = (_traverse as any).default || _traverse;

export interface RawFinding {
  classification:
    | 'Verified mismatch'
    | 'Surviving mutation'
    | 'Weak assertion'
    | 'Missing scenario'
    | 'Inconclusive';
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  title: string;
  filePath: string;
  line: number;
  column?: number;
  whyUnreliable: string;
  suggestedFix: string;
  confidence: 'high' | 'medium' | 'low';
  confidenceScore: number;
  evidence: {
    snippet?: string;
    actualAssertion?: string;
    details?: string;
  };
  ruleId: string;
}

interface UnwrappedExpectChain {
  expectArgs: any[];
  modifiers: string[];
  matcherName: string | null;
  matcherArgs: any[];
  isChaiChain: boolean;
  chaiTerminalProp?: string;
}

interface PendingWeakFinding {
  finding: RawFinding;
  targetChain?: string;
  contextDependent?: 'truthiness' | 'snapshot' | 'typeof_object';
}

const EXPECT_MODIFIERS = new Set(['not', 'resolves', 'rejects']);
const SNAPSHOT_MATCHERS = new Set([
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toThrowErrorMatchingSnapshot',
  'toThrowErrorMatchingInlineSnapshot',
]);
const SHALLOW_PRESENCE_MATCHERS = new Set(['toBeDefined', 'toBeTruthy']);
const MATCHERS_REQUIRING_EXPECTED_ARG = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toContain',
  'toContainEqual',
  'toMatch',
  'toMatchObject',
  'toHaveLength',
  'toHaveProperty',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeCloseTo',
  'toBeInstanceOf',
  'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveBeenNthCalledWith',
  'toHaveBeenCalledTimes',
  'toReturnWith',
  'toHaveReturnedWith',
]);
const EQUALITY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);
const ASSERT_EQUALITY_METHODS = new Set([
  'strictEqual',
  'equal',
  'deepStrictEqual',
  'deepEqual',
]);
const CHAI_CHAIN_WORDS = new Set([
  'to',
  'be',
  'been',
  'is',
  'that',
  'which',
  'and',
  'has',
  'have',
  'with',
  'at',
  'of',
  'same',
  'but',
  'does',
  'still',
  'eventually',
  'deep',
  'nested',
  'own',
  'ordered',
  'any',
  'all',
]);
const BOOLEAN_PREDICATE_PREFIX = /^(is|has|can|should|will|did|was|were|contains|includes|starts|ends|matches|equals|exists|validate|check)[A-Z0-9_]/;

function getPropertyName(memberNode: any): string | null {
  if (!memberNode || memberNode.computed) {
    if (memberNode?.property?.type === 'StringLiteral') {
      return memberNode.property.value;
    }
    return null;
  }
  if (memberNode.property?.type === 'Identifier') {
    return memberNode.property.name;
  }
  return null;
}

function unwrapTypeWrapper(node: any): any {
  let current = node;
  while (
    current &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'ParenthesizedExpression')
  ) {
    current = current.expression;
  }
  return current;
}

function extractTargetChain(node: any): string | undefined {
  return isPureIdentityChain(node) ?? undefined;
}

function hasStrongAssertionCoveringTarget(
  targetChain: string | undefined,
  strongTargets: Set<string>
): boolean {
  if (!targetChain) return false;
  for (const strong of strongTargets) {
    if (strong === targetChain || strong.startsWith(`${targetChain}.`)) {
      return true;
    }
  }
  return false;
}

function extractTestName(argNode: any): string {
  const node = unwrapTypeWrapper(argNode);
  if (!node) return 'anonymous test';
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.quasis?.length) {
    return node.quasis.map((q: any) => q.value?.cooked || '').join('${...}');
  }
  return 'anonymous test';
}

function isPureLiteral(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  if (!n) return false;
  if (
    n.type === 'StringLiteral' ||
    n.type === 'NumericLiteral' ||
    n.type === 'BooleanLiteral' ||
    n.type === 'NullLiteral' ||
    n.type === 'BigIntLiteral' ||
    n.type === 'RegExpLiteral'
  ) {
    return true;
  }
  if (n.type === 'Identifier' && n.name === 'undefined') {
    return true;
  }
  if (
    n.type === 'TemplateLiteral' &&
    Array.isArray(n.expressions) &&
    n.expressions.length === 0
  ) {
    return true;
  }
  if (n.type === 'UnaryExpression' && (n.operator === '-' || n.operator === '+' || n.operator === '!' || n.operator === 'void')) {
    return isPureLiteral(n.argument);
  }
  if (n.type === 'ArrayExpression') {
    return n.elements.every((el: any) => el && el.type !== 'SpreadElement' && isPureLiteral(el));
  }
  if (n.type === 'ObjectExpression') {
    return n.properties.every(
      (p: any) =>
        p.type === 'ObjectProperty' &&
        !p.computed &&
        isPureLiteral(p.value)
    );
  }
  return false;
}

function isObjectOrArrayLiteral(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  return n?.type === 'ObjectExpression' || n?.type === 'ArrayExpression';
}

function isAlwaysTruthyLiteral(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  if (!n) return false;
  if (isObjectOrArrayLiteral(n)) return true;
  if (n.type === 'BooleanLiteral' && n.value === true) return true;
  if (n.type === 'NumericLiteral' && n.value !== 0) return true;
  if (n.type === 'StringLiteral' && n.value.length > 0) return true;
  return false;
}

function isPureIdentityChain(node: any): string | null {
  const n = unwrapTypeWrapper(node);
  if (!n) return null;
  if (n.type === 'Identifier') {
    return n.name;
  }
  if (n.type === 'MemberExpression' && !n.computed) {
    const objChain = isPureIdentityChain(n.object);
    const prop = getPropertyName(n);
    if (objChain && prop) {
      return `${objChain}.${prop}`;
    }
  }
  return null;
}

function isSamePureReference(a: any, b: any): boolean {
  const chainA = isPureIdentityChain(a);
  const chainB = isPureIdentityChain(b);
  return chainA !== null && chainA === chainB;
}

function isUndefinedLiteralNode(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  if (!n) return false;
  if (n.type === 'Identifier' && n.name === 'undefined') return true;
  if (n.type === 'UnaryExpression' && n.operator === 'void') return true;
  return false;
}

function isNullishLiteralNode(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  if (!n) return false;
  return n.type === 'NullLiteral' || isUndefinedLiteralNode(n);
}

/**
 * Detects shallow null/undefined checks or typeof === 'object' checks inside a boolean expression
 * such as `result !== undefined`, `result != null`, or `typeof obj === 'object'`.
 */
function inspectShallowBooleanExpr(node: any): {
  kind: 'presence' | 'typeof_object';
  targetChain?: string;
} | null {
  const n = unwrapTypeWrapper(node);
  if (!n) return null;

  // Boolean(x) or !!x
  if (n.type === 'CallExpression' && n.callee?.type === 'Identifier' && n.callee.name === 'Boolean' && n.arguments.length >= 1) {
    return { kind: 'presence', targetChain: extractTargetChain(n.arguments[0]) };
  }
  if (
    n.type === 'UnaryExpression' &&
    n.operator === '!' &&
    unwrapTypeWrapper(n.argument)?.type === 'UnaryExpression' &&
    unwrapTypeWrapper(n.argument).operator === '!'
  ) {
    const inner = unwrapTypeWrapper(n.argument).argument;
    return { kind: 'presence', targetChain: extractTargetChain(inner) };
  }

  if (n.type !== 'BinaryExpression') return null;

  const { left, right, operator } = n;
  if (operator === '!==' || operator === '!=') {
    if (isNullishLiteralNode(right)) {
      return { kind: 'presence', targetChain: extractTargetChain(left) };
    }
    if (isNullishLiteralNode(left)) {
      return { kind: 'presence', targetChain: extractTargetChain(right) };
    }
  }

  if (operator === '===' || operator === '==') {
    const typeOfCheck = extractTypeofObjectTarget(left, right) ?? extractTypeofObjectTarget(right, left);
    if (typeOfCheck !== undefined) {
      return { kind: 'typeof_object', targetChain: typeOfCheck || undefined };
    }
  }

  return null;
}

function extractTypeofObjectTarget(maybeTypeof: any, maybeStr: any): string | null | undefined {
  const tNode = unwrapTypeWrapper(maybeTypeof);
  const sNode = unwrapTypeWrapper(maybeStr);
  if (
    tNode?.type === 'UnaryExpression' &&
    tNode.operator === 'typeof' &&
    sNode?.type === 'StringLiteral' &&
    sNode.value === 'object'
  ) {
    return extractTargetChain(tNode.argument) ?? '';
  }
  return undefined;
}

function isEmptyObjectExpression(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  return n?.type === 'ObjectExpression' && Array.isArray(n.properties) && n.properties.length === 0;
}

function isExpectAnythingOrAnyObject(node: any): boolean {
  const n = unwrapTypeWrapper(node);
  if (!n || n.type !== 'CallExpression') return false;
  if (n.callee?.type !== 'MemberExpression' || n.callee.object?.name !== 'expect') return false;
  const method = getPropertyName(n.callee);
  if (method === 'anything') return true;
  if (method === 'any' && n.arguments?.[0]?.type === 'Identifier' && n.arguments[0].name === 'Object') {
    return true;
  }
  if (method === 'objectContaining' && isEmptyObjectExpression(n.arguments?.[0])) {
    return true;
  }
  return false;
}

function unwrapExpectChain(expectPath: any): UnwrappedExpectChain {
  const expectArgs: any[] = expectPath.node.arguments || [];
  const modifiers: string[] = [];
  let currentPath: any = expectPath;
  let isChaiChain = false;

  while (
    currentPath.parentPath &&
    currentPath.parentPath.isMemberExpression() &&
    currentPath.parentPath.node.object === currentPath.node
  ) {
    const memberPath = currentPath.parentPath;
    const propName = getPropertyName(memberPath.node);
    if (!propName) break;

    if (EXPECT_MODIFIERS.has(propName)) {
      modifiers.push(propName);
      currentPath = memberPath;
      continue;
    }

    if (propName === 'to' || isChaiChain) {
      isChaiChain = true;
      if (propName === 'not') {
        modifiers.push('not');
      }
      const nextParent = memberPath.parentPath;
      if (nextParent?.isCallExpression() && nextParent.node.callee === memberPath.node) {
        return {
          expectArgs,
          modifiers,
          matcherName: propName,
          matcherArgs: nextParent.node.arguments || [],
          isChaiChain: true,
        };
      }
      if (CHAI_CHAIN_WORDS.has(propName) || nextParent?.isMemberExpression()) {
        currentPath = memberPath;
        continue;
      }
      return {
        expectArgs,
        modifiers,
        matcherName: null,
        matcherArgs: [],
        isChaiChain: true,
        chaiTerminalProp: propName,
      };
    }

    // Standard Jest/Vitest matcher call
    if (memberPath.parentPath?.isCallExpression() && memberPath.parentPath.node.callee === memberPath.node) {
      return {
        expectArgs,
        modifiers,
        matcherName: propName,
        matcherArgs: memberPath.parentPath.node.arguments || [],
        isChaiChain: false,
      };
    }

    break;
  }

  return {
    expectArgs,
    modifiers,
    matcherName: null,
    matcherArgs: [],
    isChaiChain,
  };
}

function isTestWrapperCall(callee: any): boolean {
  if (!callee) return false;
  if (callee.type === 'Identifier') {
    return callee.name === 'test' || callee.name === 'it';
  }
  if (callee.type === 'MemberExpression' && callee.object?.type === 'Identifier') {
    const objName = callee.object.name;
    const propName = getPropertyName(callee);
    if ((objName === 'test' || objName === 'it') && propName) {
      return (
        propName === 'it' ||
        propName === 'only' ||
        propName === 'skip' ||
        propName === 'concurrent'
      );
    }
  }
  // Support parameterized test.each(...)('title', fn) and it.each(...)('title', fn)
  if (callee.type === 'CallExpression' && callee.callee?.type === 'MemberExpression') {
    const objName = callee.callee.object?.name;
    const propName = getPropertyName(callee.callee);
    if ((objName === 'test' || objName === 'it') && propName === 'each') {
      return true;
    }
  }
  return false;
}

function getAssertMethod(callee: any): { method: string; isDirectCall: boolean } | null {
  if (!callee) return null;
  if (callee.type === 'Identifier' && callee.name === 'assert') {
    return { method: 'ok', isDirectCall: true };
  }
  if (callee.type === 'MemberExpression') {
    const prop = getPropertyName(callee);
    if (!prop) return null;
    // Handle `assert.strictEqual` or `t.assert.strictEqual` (Node subtest context)
    if (callee.object?.type === 'Identifier' && callee.object.name === 'assert') {
      return { method: prop, isDirectCall: false };
    }
    if (
      callee.object?.type === 'MemberExpression' &&
      getPropertyName(callee.object) === 'assert'
    ) {
      return { method: prop, isDirectCall: false };
    }
  }
  return null;
}

function createEmptyAssertionFinding(
  filePath: string,
  line: number,
  testName: string,
  snippet: string,
  reason: string
): RawFinding {
  return {
    classification: 'Weak assertion',
    severity: 'critical',
    title: `Empty or Missing-Argument Assertion in "${testName}"`,
    filePath,
    line,
    whyUnreliable: reason,
    suggestedFix:
      'Pass both the actual expression under test and an explicit expected value (e.g. expect(result).toBe(expected)).',
    confidence: 'high',
    confidenceScore: 0.99,
    evidence: {
      snippet,
      actualAssertion: snippet,
    },
    ruleId: 'TEST-EMPTY-ASSERTION',
  };
}

function createTautologyFinding(
  filePath: string,
  line: number,
  testName: string,
  snippet: string
): RawFinding {
  return {
    classification: 'Weak assertion',
    severity: 'critical',
    title: `Tautological Assertion in "${testName}"`,
    filePath,
    line,
    whyUnreliable:
      'The assertion compares a constant literal against itself or compares a reference to itself, validating none of the system-under-test behavior.',
    suggestedFix:
      'Replace constant or self-referential assertion with an assertion checking the real output against an expected value.',
    confidence: 'high',
    confidenceScore: 0.99,
    evidence: {
      snippet,
      actualAssertion: snippet,
    },
    ruleId: 'TEST-TAUTOLOGY',
  };
}

function createObjectTruthinessFinding(
  filePath: string,
  line: number,
  testName: string,
  snippet: string,
  why: string,
  suggestedFix: string
): RawFinding {
  return {
    classification: 'Weak assertion',
    severity: 'medium',
    title: `Object/Type Truthiness-Only Check in "${testName}"`,
    filePath,
    line,
    whyUnreliable: why,
    suggestedFix,
    confidence: 'high',
    confidenceScore: 0.94,
    evidence: {
      snippet,
      actualAssertion: snippet,
    },
    ruleId: 'TEST-OBJECT-TRUTHINESS',
  };
}

function createShallowTruthinessFinding(
  filePath: string,
  line: number,
  testName: string,
  snippet: string
): RawFinding {
  return {
    classification: 'Weak assertion',
    severity: 'medium',
    title: `Shallow Assertion in "${testName}"`,
    filePath,
    line,
    whyUnreliable:
      'Checking only that a result is defined or truthy allows arbitrary incorrect calculations or corrupted objects to pass without verifying correctness.',
    suggestedFix:
      'Assert exact expected fields or output values rather than shallow presence.',
    confidence: 'high',
    confidenceScore: 0.95,
    evidence: {
      snippet,
      actualAssertion: snippet,
    },
    ruleId: 'TEST-SHALLOW-TRUTHINESS',
  };
}

function createSnapshotOnlyFinding(
  filePath: string,
  line: number,
  testName: string,
  snippet: string
): RawFinding {
  return {
    classification: 'Weak assertion',
    severity: 'high',
    title: `Snapshot-Only Assertion in "${testName}"`,
    filePath,
    line,
    whyUnreliable:
      'This test relies solely on snapshot matching without verifying any concrete behavioral invariant or property value, making silent snapshot regressions easy to overlook.',
    suggestedFix:
      'Add explicit assertions validating critical fields and invariants alongside or instead of snapshots (e.g. expect(result.status).toBe(200)).',
    confidence: 'high',
    confidenceScore: 0.92,
    evidence: {
      snippet,
      actualAssertion: snippet,
    },
    ruleId: 'TEST-SNAPSHOT-ONLY',
  };
}

export function analyzeTestFile(
  filePath: string,
  content: string,
  sourceFiles: Array<{ relativePath: string; content: string }>
): RawFinding[] {
  const findings: RawFinding[] = [];
  const lines = content.split('\n');

  let ast: any;
  try {
    ast = parser.parse(content, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'typescript'],
    });
  } catch {
    // If Babel parser fails, perform regex-based fallback
    return analyzeWithRegexFallback(filePath, content, lines);
  }

  traverse(ast, {
    CallExpression(testPath: any) {
      if (!isTestWrapperCall(testPath.node.callee)) return;

      const args: any[] = testPath.node.arguments || [];
      const testName = extractTestName(args[0]);
      const fnArgIndex = args.findIndex(
        (a, idx) =>
          idx >= 1 &&
          (a?.type === 'ArrowFunctionExpression' || a?.type === 'FunctionExpression')
      );
      if (fnArgIndex === -1) return;

      const testStartLine = testPath.node.loc?.start.line || 1;
      const testEndLine = testPath.node.loc?.end.line || testStartLine;

      let assertionCount = 0;
      let strongAssertionCount = 0;
      const strongTargetRoots = new Set<string>();
      const pendingFindings: PendingWeakFinding[] = [];

      const fnPath = testPath.get(`arguments.${fnArgIndex}`);
      fnPath.traverse({
        CallExpression(innerPath: any) {
          // Do not merge nested subtest blocks into parent's counts
          if (isTestWrapperCall(innerPath.node.callee)) {
            innerPath.skip();
            return;
          }

          const lineNum = innerPath.node.loc?.start?.line || testStartLine;
          const snippet = lines[lineNum - 1]?.trim() || '';

          // 1. Jest / Vitest / Chai expect(...) assertions
          if (
            innerPath.node.callee?.type === 'Identifier' &&
            innerPath.node.callee.name === 'expect'
          ) {
            assertionCount++;
            const chain = unwrapExpectChain(innerPath);
            const hasNegation = chain.modifiers.includes('not');

            // 1a. Missing argument to expect() or dangling expect(x) with no matcher
            if (chain.expectArgs.length === 0) {
              pendingFindings.push({
                finding: createEmptyAssertionFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  'expect() was called with no target expression, so it does not validate any application value.'
                ),
              });
              return;
            }

            const actualNode = chain.expectArgs[0];
            const actualChain = extractTargetChain(actualNode);

            if (!chain.matcherName && !chain.chaiTerminalProp) {
              pendingFindings.push({
                finding: createEmptyAssertionFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  'expect(...) was invoked without chaining any assertion matcher (e.g. .toBe(...) or .toEqual(...)).'
                ),
              });
              return;
            }

            // Handle Chai property assertions (expect(obj).to.be.ok / .exist)
            if (chain.isChaiChain && !chain.matcherName) {
              if (
                (chain.chaiTerminalProp === 'ok' || chain.chaiTerminalProp === 'exist') &&
                !hasNegation
              ) {
                pendingFindings.push({
                  finding: createShallowTruthinessFinding(filePath, lineNum, testName, snippet),
                  targetChain: actualChain,
                  contextDependent: 'truthiness',
                });
              } else {
                strongAssertionCount++;
                if (actualChain) strongTargetRoots.add(actualChain);
              }
              return;
            }

            const matcher = chain.matcherName!;
            const matcherArgs = chain.matcherArgs;

            // 1b. Matcher requires expected argument but received none (e.g. expect(x).toBe())
            if (MATCHERS_REQUIRING_EXPECTED_ARG.has(matcher) && matcherArgs.length === 0) {
              pendingFindings.push({
                finding: createEmptyAssertionFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  `Assertion matcher .${matcher}() was called with no expected argument.`
                ),
              });
              return;
            }

            // 1c. Snapshot assertions (weak when test relies exclusively on snapshots)
            if (SNAPSHOT_MATCHERS.has(matcher)) {
              pendingFindings.push({
                finding: createSnapshotOnlyFinding(filePath, lineNum, testName, snippet),
                targetChain: actualChain,
                contextDependent: 'snapshot',
              });
              return;
            }

            // 1d. Tautologies & structural empty object assertions
            if (EQUALITY_MATCHERS.has(matcher) && matcherArgs.length >= 1) {
              const expectedNode = matcherArgs[0];

              if (isExpectAnythingOrAnyObject(expectedNode) && !hasNegation) {
                pendingFindings.push({
                  finding: createObjectTruthinessFinding(
                    filePath,
                    lineNum,
                    testName,
                    snippet,
                    'Matching an object only against expect.anything(), expect.any(Object), or expect.objectContaining({}) accepts arbitrary empty or malformed objects without asserting properties.',
                    'Assert expected object keys and values using .toEqual({ ... }) or .toMatchObject({ key: expectedValue }).'
                  ),
                });
                return;
              }

              if ((isPureLiteral(actualNode) && isPureLiteral(expectedNode)) || isSamePureReference(actualNode, expectedNode)) {
                pendingFindings.push({
                  finding: createTautologyFinding(filePath, lineNum, testName, snippet),
                });
                return;
              }

              // Check `expect(typeof obj).toBe('object')`
              const unwrappedActual = unwrapTypeWrapper(actualNode);
              const unwrappedExpected = unwrapTypeWrapper(expectedNode);
              if (
                !hasNegation &&
                unwrappedActual?.type === 'UnaryExpression' &&
                unwrappedActual.operator === 'typeof' &&
                unwrappedExpected?.type === 'StringLiteral' &&
                unwrappedExpected.value === 'object'
              ) {
                const typeofChain = extractTargetChain(unwrappedActual.argument);
                pendingFindings.push({
                  finding: createObjectTruthinessFinding(
                    filePath,
                    lineNum,
                    testName,
                    snippet,
                    'Checking only `typeof value === "object"` passes for `{}` or even `null` and `[]` without verifying any object fields.',
                    'Assert concrete properties and structure on the object (e.g. expect(obj).toMatchObject({ id: 1 })).'
                  ),
                  targetChain: typeofChain,
                  contextDependent: 'typeof_object',
                });
                return;
              }
            }

            // 1e. Empty toMatchObject({}) matches any non-null object
            if (
              matcher === 'toMatchObject' &&
              !hasNegation &&
              matcherArgs.length >= 1 &&
              isEmptyObjectExpression(matcherArgs[0])
            ) {
              pendingFindings.push({
                finding: createObjectTruthinessFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  'expect(value).toMatchObject({}) matches any object regardless of missing or corrupted properties.',
                  'Specify concrete expected fields inside toMatchObject({ key: value }).'
                ),
              });
              return;
            }

            // 1f. Shallow presence/truthiness matchers (`toBeTruthy`, `toBeDefined`)
            if (SHALLOW_PRESENCE_MATCHERS.has(matcher) && !hasNegation) {
              if (isObjectOrArrayLiteral(actualNode)) {
                pendingFindings.push({
                  finding: createObjectTruthinessFinding(
                    filePath,
                    lineNum,
                    testName,
                    snippet,
                    'Truthiness or definedness check on an object or array literal is unconditionally true and tests no runtime behavior.',
                    'Assert the actual output of the function under test against concrete expected values.'
                  ),
                });
                return;
              }
              if (isAlwaysTruthyLiteral(actualNode)) {
                pendingFindings.push({
                  finding: createTautologyFinding(filePath, lineNum, testName, snippet),
                });
                return;
              }

              pendingFindings.push({
                finding: createShallowTruthinessFinding(filePath, lineNum, testName, snippet),
                targetChain: actualChain,
                contextDependent: 'truthiness',
              });
              return;
            }

            // 1g. Wrapped shallow boolean check inside .toBe(true) / .toEqual(true)
            if (
              EQUALITY_MATCHERS.has(matcher) &&
              !hasNegation &&
              matcherArgs.length >= 1 &&
              unwrapTypeWrapper(matcherArgs[0])?.type === 'BooleanLiteral' &&
              unwrapTypeWrapper(matcherArgs[0]).value === true
            ) {
              const shallowInfo = inspectShallowBooleanExpr(actualNode);
              if (shallowInfo) {
                if (shallowInfo.kind === 'typeof_object') {
                  pendingFindings.push({
                    finding: createObjectTruthinessFinding(
                      filePath,
                      lineNum,
                      testName,
                      snippet,
                      'Checking only `typeof value === "object"` passes for empty objects or `null` without validating object fields.',
                      'Assert concrete expected properties on the returned object.'
                    ),
                    targetChain: shallowInfo.targetChain,
                    contextDependent: 'typeof_object',
                  });
                } else {
                  pendingFindings.push({
                    finding: createShallowTruthinessFinding(filePath, lineNum, testName, snippet),
                    targetChain: shallowInfo.targetChain,
                    contextDependent: 'truthiness',
                  });
                }
                return;
              }
            }

            // Valid concrete assertion
            strongAssertionCount++;
            if (actualChain) {
              strongTargetRoots.add(actualChain);
            }
            return;
          }

          // 2. Node assert / assert.* assertions
          const assertInfo = getAssertMethod(innerPath.node.callee);
          if (!assertInfo) return;

          assertionCount++;
          const assertArgs: any[] = innerPath.node.arguments || [];
          const { method } = assertInfo;

          if (method === 'ok') {
            if (assertArgs.length === 0) {
              pendingFindings.push({
                finding: createEmptyAssertionFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  'assert() / assert.ok() was called with no arguments.'
                ),
              });
              return;
            }

            const condArg = assertArgs[0];
            if (isObjectOrArrayLiteral(condArg)) {
              pendingFindings.push({
                finding: createObjectTruthinessFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  'assert.ok() called with an object or array literal is unconditionally true and tests no behavior.',
                  'Assert an actual expression or state change against its expected value.'
                ),
              });
              return;
            }
            if (isAlwaysTruthyLiteral(condArg)) {
              pendingFindings.push({
                finding: createTautologyFinding(filePath, lineNum, testName, snippet),
              });
              return;
            }

            const shallowInfo = inspectShallowBooleanExpr(condArg);
            if (shallowInfo) {
              if (shallowInfo.kind === 'typeof_object') {
                pendingFindings.push({
                  finding: createObjectTruthinessFinding(
                    filePath,
                    lineNum,
                    testName,
                    snippet,
                    'Checking only `typeof value === "object"` passes for `{}` or `null` without verifying object fields.',
                    'Assert concrete properties on the object (e.g. assert.deepStrictEqual(obj, { id: 1 })).'
                  ),
                  targetChain: shallowInfo.targetChain,
                  contextDependent: 'typeof_object',
                });
              } else {
                pendingFindings.push({
                  finding: createShallowTruthinessFinding(filePath, lineNum, testName, snippet),
                  targetChain: shallowInfo.targetChain,
                  contextDependent: 'truthiness',
                });
              }
              return;
            }

            // Bare variable truthiness check `assert.ok(obj)` (excluding predicate calls or comparisons)
            const unwrappedArg = unwrapTypeWrapper(condArg);
            if (
              (unwrappedArg?.type === 'Identifier' &&
                !BOOLEAN_PREDICATE_PREFIX.test(unwrappedArg.name)) ||
              unwrappedArg?.type === 'MemberExpression'
            ) {
              const bareChain = extractTargetChain(unwrappedArg);
              pendingFindings.push({
                finding: createShallowTruthinessFinding(filePath, lineNum, testName, snippet),
                targetChain: bareChain,
                contextDependent: 'truthiness',
              });
              return;
            }

            strongAssertionCount++;
            const condChain = extractTargetChain(condArg);
            if (condChain) strongTargetRoots.add(condChain);
            return;
          }

          if (ASSERT_EQUALITY_METHODS.has(method)) {
            if (assertArgs.length < 2) {
              pendingFindings.push({
                finding: createEmptyAssertionFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  `assert.${method}() requires both an actual and expected argument.`
                ),
              });
              return;
            }

            const [actualArg, expectedArg] = assertArgs;
            if ((isPureLiteral(actualArg) && isPureLiteral(expectedArg)) || isSamePureReference(actualArg, expectedArg)) {
              pendingFindings.push({
                finding: createTautologyFinding(filePath, lineNum, testName, snippet),
              });
              return;
            }

            const typeofChain =
              extractTypeofObjectTarget(actualArg, expectedArg) ??
              extractTypeofObjectTarget(expectedArg, actualArg);
            if (typeofChain !== undefined) {
              pendingFindings.push({
                finding: createObjectTruthinessFinding(
                  filePath,
                  lineNum,
                  testName,
                  snippet,
                  'Checking only `typeof value === "object"` passes for `{}` or `null` without validating object fields.',
                  'Assert concrete fields using assert.deepStrictEqual(actual, expected).'
                ),
                targetChain: typeofChain || undefined,
                contextDependent: 'typeof_object',
              });
              return;
            }

            strongAssertionCount++;
            const chainA = extractTargetChain(actualArg);
            if (chainA) strongTargetRoots.add(chainA);
            return;
          }

          // Other assert.* methods (assert.throws, assert.rejects, assert.match, etc.)
          strongAssertionCount++;
        },
      });

      // Evaluate findings for this test block
      if (assertionCount === 0) {
        findings.push({
          classification: 'Weak assertion',
          severity: 'critical',
          title: `Run-Only Test: "${testName}" has 0 assertions`,
          filePath,
          line: testStartLine,
          whyUnreliable:
            'This test executes code paths but verifies no postconditions or output. Any logic bug that does not trigger an unhandled crash will be reported as passing.',
          suggestedFix:
            'Add explicit assertions verifying return values or state mutations (e.g. assert.strictEqual(result, expected)).',
          confidence: 'high',
          confidenceScore: 0.98,
          evidence: {
            snippet: lines.slice(testStartLine - 1, Math.min(testEndLine, testStartLine + 5)).join('\n'),
            details: `Test function "${testName}" made 0 assertion calls.`,
          },
          ruleId: 'TEST-NO-ASSERTION',
        });
        return;
      }

      // Filter context-dependent weak checks cleanly to avoid false positives when valid assertions verify the same target
      const emittedLines = new Set<string>();
      for (const item of pendingFindings) {
        if (item.contextDependent === 'snapshot' && strongAssertionCount > 0) {
          continue; // Valid test combines snapshot with explicit invariant assertions
        }

        if (
          (item.contextDependent === 'truthiness' || item.contextDependent === 'typeof_object') &&
          hasStrongAssertionCoveringTarget(item.targetChain, strongTargetRoots)
        ) {
          continue; // Null/type guard narrowing `targetChain` before explicit field/value assertions
        }

        const dedupKey = `${item.finding.ruleId}:${item.finding.line}`;
        if (!emittedLines.has(dedupKey)) {
          emittedLines.add(dedupKey);
          findings.push(item.finding);
        }
      }
    },
  });

  // Cross-file check: Uncovered exceptions
  for (const src of sourceFiles) {
    if (src.content.includes('throw new Error') || src.content.includes('throw Error')) {
      const hasExceptionCheck =
        content.includes('assert.throws') ||
        content.includes('.toThrow') ||
        content.includes('assert.rejects') ||
        content.includes('.rejects') ||
        content.includes('try {') ||
        content.includes('try{');

      if (!hasExceptionCheck) {
        findings.push({
          classification: 'Missing scenario',
          severity: 'high',
          title: `Missing Exception Test for ${src.relativePath}`,
          filePath,
          line: 1,
          whyUnreliable: `Source file "${src.relativePath}" contains explicit error handling (throw new Error), but no test verifies this exception condition.`,
          suggestedFix:
            'Add a test checking that the function throws an expected error when supplied invalid or boundary arguments.',
          confidence: 'medium',
          confidenceScore: 0.9,
          evidence: {
            details: `Source file ${src.relativePath} has throw Error statements that are never asserted with assert.throws() or .toThrow().`,
          },
          ruleId: 'TEST-MISSING-EXCEPTION',
        });
      }
    }
  }

  return findings;
}

function analyzeWithRegexFallback(
  filePath: string,
  _content: string,
  lines: string[]
): RawFinding[] {
  const findings: RawFinding[] = [];
  lines.forEach((line, idx) => {
    const lineNum = idx + 1;
    const trimmed = line.trim();
    if (/expect\(\s*\)/.test(trimmed) || /\.(toBe|toEqual|toStrictEqual)\(\s*\)/.test(trimmed)) {
      findings.push(
        createEmptyAssertionFinding(
          filePath,
          lineNum,
          'unparsed test',
          trimmed,
          'Assertion call is missing its target or expected argument.'
        )
      );
    } else if (
      trimmed.includes('expect(true).toBe(true)') ||
      trimmed.includes('assert.strictEqual(true, true)')
    ) {
      findings.push(createTautologyFinding(filePath, lineNum, 'unparsed test', trimmed));
    } else if (/\.toMatchObject\(\s*\{\s*\}\s*\)/.test(trimmed)) {
      findings.push(
        createObjectTruthinessFinding(
          filePath,
          lineNum,
          'unparsed test',
          trimmed,
          'Empty toMatchObject({}) matches any object without verifying fields.',
          'Specify concrete expected fields inside toMatchObject().'
        )
      );
    } else if (/\.toMatch(Inline)?Snapshot\(/.test(trimmed)) {
      findings.push(createSnapshotOnlyFinding(filePath, lineNum, 'unparsed test', trimmed));
    } else if (
      trimmed.includes('.toBeDefined()') ||
      trimmed.includes('.toBeTruthy()') ||
      trimmed.includes('assert.ok(result !== undefined)')
    ) {
      findings.push(createShallowTruthinessFinding(filePath, lineNum, 'unparsed test', trimmed));
    }
  });
  return findings;
}
