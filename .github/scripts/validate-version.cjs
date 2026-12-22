#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

// Official SemVer 2.0.0 grammar: no leading zeros in core or numeric
// prerelease identifiers, and no empty prerelease/build identifiers.
const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function parseParts(version) {
  if (typeof version !== 'string') {
    return null;
  }
  const match = version.match(SEMVER_REGEX);
  if (!match) {
    return null;
  }
  return {
    // BigInt keeps the comparison exact for arbitrarily large numbers.
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4] ? match[4].split('.') : null,
    build: match[5] || null,
  };
}

// Simple semver parser (no dependencies)
function parseSemver(version) {
  const parsed = parseParts(version);
  if (!parsed) {
    return null;
  }
  return {
    major: Number(parsed.major),
    minor: Number(parsed.minor),
    patch: Number(parsed.patch),
    prerelease: parsed.prerelease ? parsed.prerelease.join('.') : null,
    build: parsed.build,
  };
}

// A version is a prerelease iff it has a prerelease part. A hyphen inside
// build metadata (e.g. 1.0.0+build-1) does not make it a prerelease.
function isPrerelease(version) {
  const parsed = parseParts(version);
  return parsed !== null && parsed.prerelease !== null;
}

function compareIdentifiers(a, b) {
  if (a === b) {
    return 0;
  }
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    // Numeric identifiers compare numerically (2 < 10), not lexicographically.
    if (BigInt(a) < BigInt(b)) return -1;
    if (BigInt(a) > BigInt(b)) return 1;
    return 0;
  }
  // Numeric identifiers have lower precedence than non-numeric ones.
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : 1;
}

function compareSemver(v1, v2) {
  const parsed1 = parseParts(v1);
  const parsed2 = parseParts(v2);

  if (!parsed1 || !parsed2) {
    return null;
  }

  // Compare major.minor.patch (build metadata is ignored for precedence).
  for (const key of ['major', 'minor', 'patch']) {
    if (parsed1[key] < parsed2[key]) return -1;
    if (parsed1[key] > parsed2[key]) return 1;
  }

  // A version without a prerelease has higher precedence than one with.
  if (!parsed1.prerelease && !parsed2.prerelease) {
    return 0;
  }
  if (!parsed1.prerelease) return 1;
  if (!parsed2.prerelease) return -1;

  // Compare identifier by identifier; a larger set wins when all equal so far.
  const length = Math.max(parsed1.prerelease.length, parsed2.prerelease.length);
  for (let i = 0; i < length; i++) {
    if (i >= parsed1.prerelease.length) return -1;
    if (i >= parsed2.prerelease.length) return 1;
    const result = compareIdentifiers(parsed1.prerelease[i], parsed2.prerelease[i]);
    if (result !== 0) return result;
  }
  return 0;
}

function main() {
  const args = process.argv.slice(2);

  // `--classify <version>` prints `true`/`false` for isPrerelease, without
  // comparing against package.json. Used by the release workflow.
  if (args[0] === '--classify') {
    const version = args[1];
    if (!version || args.length !== 2 || !parseParts(version)) {
      console.error(`::error::Invalid semver: ${version ?? ''}`);
      process.exit(1);
    }
    console.log(String(isPrerelease(version)));
    return;
  }

  const newVersion = args[0];

  if (!newVersion || args.length !== 1) {
    console.error('::error::Usage: validate-version.cjs <new-version>');
    process.exit(1);
  }

  // Read current version from package.json
  const packageJsonPath = path.join(process.cwd(), 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const currentVersion = packageJson.version;

  // Validate: no 'v' prefix
  if (newVersion.startsWith('v')) {
    console.error(`::error::Invalid semver format: ${newVersion} (remove 'v' prefix)`);
    process.exit(1);
  }

  // Validate: valid semver
  if (!parseSemver(newVersion)) {
    console.error(`::error::Invalid semver: ${newVersion}`);
    process.exit(1);
  }

  // Validate: new version is greater than current
  const comparison = compareSemver(newVersion, currentVersion);
  if (comparison === null) {
    console.error(`::error::Failed to compare versions: ${newVersion} vs ${currentVersion}`);
    process.exit(1);
  }

  if (comparison <= 0) {
    console.error(`::error::New version (${newVersion}) must be greater than current version (${currentVersion})`);
    process.exit(1);
  }

  // Success
  console.log(`✓ Version bump: ${currentVersion} -> ${newVersion}`);
}

if (require.main === module) {
  main();
}

module.exports = { parseSemver, compareSemver, isPrerelease };
