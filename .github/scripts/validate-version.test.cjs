#!/usr/bin/env node

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compareSemver, isPrerelease, parseSemver } = require('./validate-version.cjs');

const scriptPath = path.join(__dirname, 'validate-version.cjs');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`✗ ${name} - ${error.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message = '') {
  if (actual !== expected) {
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)} ${message}`);
  }
}

// Run the CLI in a temp dir with a stub package.json (never mutates the repo's).
function runCli(args, currentVersion) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-version-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', version: currentVersion }),
    );
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    return { ok: false, stdout: error.stdout?.toString().trim() ?? '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('Running validate-version.cjs test suite');
console.log('========================================\n');

// --- Parsing: valid versions ---
for (const version of [
  '0.0.0',
  '1.2.3',
  '10.20.30',
  '1.0.0-alpha',
  '1.0.0-alpha.1',
  '1.0.0-0.3.7',
  '1.0.0-0',
  '1.0.0-x-y-z.-',
  '1.0.0-alpha+001',
  '1.0.0+21AF26D3',
  '1.0.0-rc.1+build.5',
]) {
  check(`parse: ${version} is valid`, () => assert(parseSemver(version) !== null, 'expected valid'));
}

// --- Parsing: invalid versions ---
for (const version of [
  'v1.0.0',
  '1.0',
  '1.0.0.0',
  '01.2.3',
  '1.02.3',
  '1.2.03',
  '1.0.0-alpha.01',
  '1.0.0-01',
  '1.0.0-alpha..1',
  '1.0.0-',
  '1.0.0+',
  '1.0.0-alpha.',
  '1.0.0-alpha_beta',
  ' 1.0.0',
  '1.0.0 ',
  '',
]) {
  check(`parse: ${JSON.stringify(version)} is invalid`, () =>
    assertEqual(parseSemver(version), null),
  );
}

// --- Ordering (SemVer 2.0.0 precedence examples) ---
const chain = [
  '1.0.0-alpha',
  '1.0.0-alpha.1',
  '1.0.0-alpha.beta',
  '1.0.0-beta',
  '1.0.0-beta.2',
  '1.0.0-beta.11',
  '1.0.0-rc.1',
  '1.0.0',
];
for (let i = 0; i < chain.length - 1; i++) {
  check(`order: ${chain[i]} < ${chain[i + 1]}`, () => {
    assert(compareSemver(chain[i], chain[i + 1]) < 0, 'expected less');
    assert(compareSemver(chain[i + 1], chain[i]) > 0, 'expected greater');
  });
}

check('order: numeric prerelease identifiers compare numerically', () => {
  assert(compareSemver('1.0.0-1', '1.0.0-2') < 0, '1 < 2');
  assert(compareSemver('1.0.0-2', '1.0.0-10') < 0, '2 < 10');
  assert(compareSemver('1.0.0-rc.2', '1.0.0-rc.10') < 0, 'rc.2 < rc.10');
  assert(compareSemver('1.0.0-1', '1.0.0-alpha') < 0, 'numeric < alphanumeric');
});

check('order: core numbers compare numerically', () => {
  assert(compareSemver('1.2.0', '1.10.0') < 0, '1.2.0 < 1.10.0');
  assert(compareSemver('2.0.0', '10.0.0') < 0, '2.0.0 < 10.0.0');
});

check('order: build metadata is ignored', () => {
  assertEqual(compareSemver('1.0.0+build', '1.0.0'), 0);
  assertEqual(compareSemver('1.0.0-rc.1+build', '1.0.0-rc.1'), 0);
});

check('order: invalid input returns null', () => {
  assertEqual(compareSemver('1.0.0', 'nope'), null);
  assertEqual(compareSemver('nope', '1.0.0'), null);
});

// --- Prerelease classification: ALL prereleases, not just -rc ---
for (const version of [
  '1.0.0-alpha',
  '1.0.0-alpha.1',
  '1.0.0-beta.11',
  '1.0.0-rc.1',
  '1.0.0-1',
  '1.0.0-0.3.7',
  '1.0.0-next.2',
  '1.0.0-preview+build',
]) {
  check(`classify: ${version} is a prerelease`, () => assertEqual(isPrerelease(version), true));
}

for (const version of ['1.0.0', '0.2.0', '1.0.0+build', '1.0.0+build-1', '2.0.0+imaginary.bias-1']) {
  check(`classify: ${version} is not a prerelease`, () =>
    assertEqual(isPrerelease(version), false),
  );
}

// --- CLI: version bump validation against a stub package.json ---
const cliCases = [
  { name: '1.0.0-rc1 -> 1.0.0-rc2', version: '1.0.0-rc2', current: '1.0.0-rc1', shouldPass: true },
  { name: '1.0.0-rc1 -> 1.0.0 (promote to stable)', version: '1.0.0', current: '1.0.0-rc1', shouldPass: true },
  { name: '1.0.0-alpha.1 -> 1.0.0-alpha.2 (numeric bump)', version: '1.0.0-alpha.2', current: '1.0.0-alpha.1', shouldPass: true },
  { name: '1.0.0-alpha.2 -> 1.0.0-alpha.10 (numeric, not lexicographic)', version: '1.0.0-alpha.10', current: '1.0.0-alpha.2', shouldPass: true },
  { name: '0.1.0 -> 0.2.0', version: '0.2.0', current: '0.1.0', shouldPass: true },
  { name: 'downgrade 1.0.0 -> 0.9.0', version: '0.9.0', current: '1.0.0', shouldPass: false },
  { name: 'same version 1.0.0 -> 1.0.0', version: '1.0.0', current: '1.0.0', shouldPass: false },
  { name: 'same precedence, build only 1.0.0 -> 1.0.0+build', version: '1.0.0+build', current: '1.0.0', shouldPass: false },
  { name: 'stable -> its prerelease 1.0.0 -> 1.0.0-rc1', version: '1.0.0-rc1', current: '1.0.0', shouldPass: false },
  { name: 'v prefix v2.0.0', version: 'v2.0.0', current: '1.0.0', shouldPass: false },
  { name: 'bad format 1.0', version: '1.0', current: '1.0.0', shouldPass: false },
  { name: 'leading zero 01.0.0', version: '01.0.0', current: '1.0.0', shouldPass: false },
  { name: 'numeric prerelease leading zero 1.0.0-01', version: '1.0.0-01', current: '1.0.0', shouldPass: false },
];

for (const testCase of cliCases) {
  check(`cli: ${testCase.name}`, () => {
    const result = runCli([testCase.version], testCase.current);
    assertEqual(result.ok, testCase.shouldPass);
  });
}

// --- CLI: --classify ---
for (const [version, expected] of [
  ['1.0.0-alpha.1', 'true'],
  ['1.0.0-beta', 'true'],
  ['1.0.0-rc.1', 'true'],
  ['1.0.0-1', 'true'],
  ['1.0.0', 'false'],
  ['1.0.0+build-1', 'false'],
]) {
  check(`cli --classify: ${version} -> ${expected}`, () => {
    const result = runCli(['--classify', version], '1.0.0');
    assertEqual(result.ok, true);
    assertEqual(result.stdout, expected);
  });
}

check('cli --classify: invalid version fails', () => {
  assertEqual(runCli(['--classify', 'nope'], '1.0.0').ok, false);
});

check('cli: missing version fails', () => {
  assertEqual(runCli([], '1.0.0').ok, false);
});

console.log('\n========================================');
console.log(`Results: ${passed} passed, ${failed} failed`);

if (failed > 0) {
  process.exit(1);
}
