import { readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packagesDir = join(root, "packages");

const packages = await readdir(packagesDir, { withFileTypes: true });
let removed = 0;
for (const entry of packages) {
  if (!entry.isDirectory()) continue;
  const dist = join(packagesDir, entry.name, "dist");
  await rm(dist, { recursive: true, force: true });
  removed += 1;
}
process.stdout.write(`clean: removed dist output for ${removed} package(s)\n`);
