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

// Temp-dir stub package.json, so CLI runs never mutate the repo's.
function runCli(args, currentVersion) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-version-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: currentVersion }));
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

check('parse: valid forms accepted, leading zeros/empties rejected', () => {
  for (const v of ['0.0.0', '1.2.3', '1.0.0-alpha.1', '1.0.0-0.3.7', '1.0.0-rc.1+build.5']) {
    assert(parseSemver(v) !== null, `${v} should parse`);
  }
  for (const v of ['v1.0.0', '1.0', '01.2.3', '1.0.0-01', '1.0.0-alpha.01', '1.0.0-alpha..1']) {
    assertEqual(parseSemver(v), null, v);
  }
});

check('order: SemVer precedence chain', () => {
  const chain = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta',
    '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
  for (let i = 0; i < chain.length - 1; i++) {
    assert(compareSemver(chain[i], chain[i + 1]) < 0, `${chain[i]} < ${chain[i + 1]}`);
    assert(compareSemver(chain[i + 1], chain[i]) > 0, `${chain[i + 1]} > ${chain[i]}`);
  }
});

check('order: numeric identifiers compare numerically, core too; build ignored', () => {
  assert(compareSemver('1.0.0-2', '1.0.0-10') < 0, '2 < 10, not lexicographic');
  assert(compareSemver('1.0.0-rc.2', '1.0.0-rc.10') < 0, 'rc.2 < rc.10');
  assert(compareSemver('1.0.0-1', '1.0.0-alpha') < 0, 'numeric < alphanumeric');
  assert(compareSemver('1.2.0', '1.10.0') < 0, 'core numeric');
  assertEqual(compareSemver('1.0.0+build', '1.0.0'), 0);
  assertEqual(compareSemver('1.0.0', 'nope'), null);
});

check('classify: any prerelease part counts, build hyphen does not', () => {
  for (const [v, expected] of [
    ['1.0.0-alpha.1', true], ['1.0.0-1', true], ['1.0.0-rc.1', true],
    ['1.0.0', false], ['1.0.0+build-1', false],
  ]) {
    assertEqual(isPrerelease(v), expected, v);
  }
});

// [current, newVersion, shouldPass]
for (const [current, version, shouldPass] of [
  ['1.0.0-rc1', '1.0.0-rc2', true],
  ['1.0.0-rc1', '1.0.0', true],
  ['0.1.0', '0.2.0', true],
  ['1.0.0-alpha.2', '1.0.0-alpha.10', true],
  ['1.0.0', '1.0.0-rc1', false],
  ['1.0.0', '0.9.0', false],
  ['1.0.0', '1.0.0', false],
  ['1.0.0', '1.0.0+build', false],
  ['1.0.0', 'v2.0.0', false],
  ['1.0.0', '2.0.0-01', false],
]) {
  check(`cli: ${current} -> ${version}`, () => {
    assertEqual(runCli([version], current).ok, shouldPass);
  });
}

check('cli --classify: numeric prerelease, build hyphen, invalid, missing arg', () => {
  assertEqual(runCli(['--classify', '1.0.0-1'], '1.0.0').stdout, 'true');
  assertEqual(runCli(['--classify', '1.0.0+build-1'], '1.0.0').stdout, 'false');
  assertEqual(runCli(['--classify', 'nope'], '1.0.0').ok, false);
  assertEqual(runCli([], '1.0.0').ok, false);
});

console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
