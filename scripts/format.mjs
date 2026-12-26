import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const writeMode = process.argv.includes("--write");

const EXCLUDED_DIRS = new Set(["node_modules", "dist", ".git", "coverage", ".nexus"]);
const INCLUDED_EXTENSIONS = new Set([".ts", ".mjs", ".js", ".json", ".md", ".yml", ".yaml"]);
const EXCLUDED_FILES = new Set(["package-lock.json"]);

async function collect(directory, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) await collect(join(directory, entry.name), files);
    } else if (entry.isFile()) {
      if (EXCLUDED_FILES.has(entry.name)) continue;
      if (INCLUDED_EXTENSIONS.has(extname(entry.name))) files.push(join(directory, entry.name));
    }
  }
}

function normalize(content) {
  let result = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  result = result
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
  result = result.replace(/\n{3,}/g, "\n\n");
  result = `${result.replace(/^\n+/, "").trimEnd()}\n`;
  return result;
}

const files = [];
await collect(root, files);
files.sort();

const changed = [];
for (const file of files) {
  const original = await readFile(file, "utf8");
  const formatted = normalize(original);
  if (original !== formatted) {
    changed.push(relative(root, file).replace(/\\/g, "/"));
    if (writeMode) await writeFile(file, formatted, "utf8");
  }
}

if (writeMode) {
  process.stdout.write(`format: rewrote ${changed.length} file(s)\n`);
} else if (changed.length > 0) {
  process.stdout.write(`format:check failed — run "npm run format" for:\n`);
  for (const file of changed) process.stdout.write(`  ${file}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`format:check passed (${files.length} files)\n`);
}
