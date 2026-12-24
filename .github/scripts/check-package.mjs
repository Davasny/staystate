#!/usr/bin/env node
// Smoke-check built exports exist, are packed, and import by package name. Run `pnpm build` first.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const expectedExports = {
  ".": ["machine"],
  "./drizzle": ["withDrizzlePg", "withDrizzleSQLite"],
  "./drizzle/pg": ["withDrizzlePg"],
  "./drizzle/sqlite": ["withDrizzleSQLite"],
  "./redis": ["withRedis"],
};

const failures = [];
const fail = (message) => failures.push(message);

let packedFiles = null;
try {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  let parsed;
  try {
    parsed = JSON.parse(out.trim());
  } catch (error) {
    fail(
      `npm pack --dry-run --json: could not parse JSON output — ${error.message}; stdout: ${out.trim().slice(0, 500)}`,
    );
  }

  if (parsed !== undefined) {
    // npm <12: [{ files: [{ path }] }]; npm >=12: { [name]: { files: [{ path }] } }
    const entry = Array.isArray(parsed) ? parsed[0] : parsed?.[pkg.name];
    if (
      !Array.isArray(entry?.files) ||
      entry.files.some((f) => typeof f?.path !== "string")
    ) {
      fail(
        `npm pack --dry-run --json: unexpected output shape — expected files[] for ${pkg.name}; top-level: ${
          Array.isArray(parsed)
            ? `array (length ${parsed.length})`
            : Object.keys(parsed ?? {}).join(", ") || typeof parsed
        }`,
      );
    } else {
      packedFiles = new Set(entry.files.map((f) => f.path));
    }
  }
} catch (error) {
  const detail =
    [error.stderr?.toString().trim(), error.stdout?.toString().trim()]
      .filter(Boolean)
      .join("\n") || error.message;
  fail(
    `npm pack --dry-run --json failed${error.status != null ? ` (exit ${error.status})` : ""}: ${detail}`,
  );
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
