#!/usr/bin/env node
// Smoke-check the built package: every export declared in package.json must
// have a built .js and .d.ts, be included in the packed tarball, and import
// successfully through the package name (self-referencing the `exports` map).
// Run `pnpm build` first.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// Named exports each declared subpath must provide (extend when adding one).
const expectedExports = {
  ".": ["machine"],
  "./drizzle": ["withDrizzlePg", "withDrizzleSQLite"],
  "./drizzle/pg": ["withDrizzlePg"],
  "./drizzle/sqlite": ["withDrizzleSQLite"],
  "./redis": ["withRedis"],
};

const failures = [];
const fail = (message) => failures.push(message);

// Files the packed tarball will contain, so a missing `files` entry is caught.
let packedFiles = null;
try {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  packedFiles = new Set(JSON.parse(out.trim())[0].files.map((f) => f.path));
} catch {
  fail("npm pack --dry-run failed; cannot verify tarball contents");
}

for (const subpath of Object.keys(expectedExports)) {
  if (!pkg.exports?.[subpath]) {
    fail(`${subpath}: not declared in package.json exports`);
  }
}

for (const [subpath, conditions] of Object.entries(pkg.exports ?? {})) {
  const label = subpath === "." ? pkg.name : `${pkg.name}${subpath.slice(1)}`;
  for (const [condition, file] of Object.entries(conditions)) {
    const rel = file.replace(/^\.\//, "");
    if (!existsSync(join(root, rel))) {
      fail(
        `${label} (${condition}): missing built file ${file} — run \`pnpm build\` first`,
      );
    } else if (packedFiles && !packedFiles.has(rel)) {
      fail(`${label} (${condition}): ${file} is not included in the packed tarball`);
    }
  }

  let mod;
  try {
    mod = await import(label);
  } catch (error) {
    fail(`${label}: import failed — ${error.message}`);
    continue;
  }

  for (const name of expectedExports[subpath] ?? []) {
    if (typeof mod[name] !== "function") {
      fail(`${label}: expected a \`${name}\` function export`);
    }
  }
}

if (failures.length > 0) {
  for (const message of failures) console.error(`✗ ${message}`);
  process.exit(1);
}

console.log(
  `✓ Built package imports OK for ${Object.keys(pkg.exports).length} declared exports: ${Object.keys(pkg.exports).join(", ")}`,
);
