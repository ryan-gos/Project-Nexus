import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packagesDir = join(root, "packages");

async function collectTests(directory, files) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      await collectTests(full, files);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
}

const files = [];
const packages = await readdir(packagesDir, { withFileTypes: true });
for (const entry of packages) {
  if (!entry.isDirectory()) continue;
  await collectTests(join(packagesDir, entry.name, "test"), files);
}
// Root-level cross-package acceptance suites (e.g. the Wave 01 Foundation acceptance test).
await collectTests(join(root, "tests"), files);
files.sort();

if (files.length === 0) {
  process.stderr.write("test: no test files found\n");
  process.exit(1);
}

process.stdout.write(`test: running ${files.length} file(s)\n`);
const result = spawnSync(
  process.execPath,
  ["--disable-warning=ExperimentalWarning", "--test", "--test-reporter=spec", ...files],
  { cwd: root, stdio: "inherit" },
);
if (result.error !== undefined) {
  process.stderr.write(`test: failed to start node --test: ${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
