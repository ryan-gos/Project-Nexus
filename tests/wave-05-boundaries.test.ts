import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readSource(path: string): Promise<string> {
  return await readFile(join(repoRoot, path), "utf8");
}

async function exists(relativePath: string): Promise<boolean> {
  try {
    await readFile(join(repoRoot, relativePath), "utf8");
    return true;
  } catch {
    return false;
  }
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

interface ImportEdge {
  specifier: string;
  typeOnly: boolean;
  line: number;
}

function extractImports(source: string): ImportEdge[] {
  const lines = source.split(/\r?\n/);
  const edges: ImportEdge[] = [];
  let buffer = "";
  let startLine = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (buffer === "") {
      if (!/^import\b/.test(line) && !/^export\s+(?:type\s+)?(?:\{|\*)/.test(line)) continue;
      startLine = index + 1;
      buffer = line;
    } else {
      buffer = buffer + " " + line;
    }
    const fromMatch = /\bfrom\s+["']([^"']+)["']/.exec(buffer);
    const sideEffectMatch = /^import\s+["']([^"']+)["']/.exec(buffer);
    const specifier =
      fromMatch !== null ? fromMatch[1] : sideEffectMatch !== null ? sideEffectMatch[1] : undefined;
    const localReexport = specifier === undefined && buffer.endsWith(";") && !/\bfrom\b/.test(buffer);
    if (specifier !== undefined || localReexport) {
      if (specifier !== undefined) {
        const typeOnly = /^(?:import|export)\s+type\b/.test(buffer);
        edges.push({ specifier, typeOnly, line: startLine });
      }
      buffer = "";
    }
  }
  return edges;
}

function collectExportNames(source: string): Set<string> {
  const names = new Set<string>();
  const pattern =
    /^export\s+(?:declare\s+)?(?:async\s+)?(?:interface|type|const|let|var|function|class|enum)\s*\*?\s*([A-Za-z_$][\w$]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  return names;
}

function reexportLines(source: string): string[] {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("export * from"))
    .sort();
}

async function collectTs(dir: string, files: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      await collectTs(full, files);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
}

const WAVE_05_MODULES: Record<string, readonly string[]> = {
  "packages/core/src/tool-registry.ts": [
    "TOOL_SOURCE_ID_PATTERN",
    "ToolSourceTool",
    "ToolCatalog",
    "ToolSource",
    "ToolRegistryOptions",
    "ToolBinding",
    "ToolRegistry",
  ],
  "packages/cli/src/omniroute-skills.ts": [
    "OMNIROUTE_SOURCE_ID",
    "OMNIROUTE_AGENT_ID",
    "OmniRouteSkillOptions",
    "OmniRouteSkillAdapter",
    "OmniRouteSkillsAgentOptions",
    "createOmniRouteSkillsAgentFactory",
    "resolveOmniRouteSkillAllowlist",
    "runSkillsCommand",
  ],
};

const WAVE_05_SUITES = [
  "packages/core/test/tool-registry.test.ts",
  "packages/cli/test/omniroute-skill-adapter.test.ts",
  "tests/wave-05-omniroute.test.ts",
  "tests/wave-05-boundaries.test.ts",
];

describe("Wave 05 additive API vs Wave 04 baseline", () => {
  it("adds exactly the two Wave 05 modules with the expected named exports", async () => {
    for (const [file, expected] of Object.entries(WAVE_05_MODULES)) {
      assert.ok(await exists(file), "missing Wave 05 module " + file);
      const current = collectExportNames(await readSource(file));
      assert.deepEqual([...current].sort(), [...expected].sort(), file + " exports");
    }
  });

  it("keeps contracts, infrastructure and the CLI index unchanged and core additive by one", async () => {
    assert.equal(reexportLines(await readSource("packages/contracts/src/index.ts")).length, 13);
    assert.equal(reexportLines(await readSource("packages/infrastructure/src/index.ts")).length, 10);
    assert.equal(reexportLines(await readSource("packages/cli/src/index.ts")).length, 0);
    const coreIndex = reexportLines(await readSource("packages/core/src/index.ts"));
    assert.equal(coreIndex.length, 22);
    assert.ok(coreIndex.includes('export * from "./tool-registry.js";'), "core index must re-export tool-registry");
assert.ok(coreIndex.includes('export * from "./cost-budget.js";'), "core index must re-export cost-budget");
  });

  it("leaves the shared provider and agent contracts untouched", async () => {
    const provider = await readSource("packages/contracts/src/provider.ts");
    const agent = await readSource("packages/contracts/src/agent.ts");
    for (const name of ["ToolDefinition", "ToolCall", "ToolCallResult"]) {
      assert.ok(provider.includes("interface " + name), "provider.ts must keep " + name);
    }
    for (const name of ["AgentToolSpec", "AgentToolPolicy", "AgentToolDecision"]) {
      assert.ok(agent.includes(name), "agent.ts must keep " + name);
    }
    const contractFiles: string[] = [];
    await collectTs(join(repoRoot, "packages/contracts/src"), contractFiles);
    assert.equal(contractFiles.length, 14, "contracts keep the same 14 source files including index.ts");
    const packageNames = (await readdir(join(repoRoot, "packages"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(packageNames, ["cli", "contracts", "core", "infrastructure"], "no new packages in Wave 05");
  });
});

describe("Wave 05 dependency direction and safety guards", () => {
  it("keeps the new modules on allowed package roots and node builtins only", async () => {
    const registry = extractImports(await readSource("packages/core/src/tool-registry.ts"));
    assert.deepEqual(
      [...new Set(registry.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort(),
      ["@nexus/contracts"],
      "tool-registry.ts may import only @nexus/contracts externally",
    );
    assert.deepEqual(
      [...new Set(registry.filter((edge) => edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort(),
      [],
      "tool-registry.ts needs no local imports",
    );
    const adapter = extractImports(await readSource("packages/cli/src/omniroute-skills.ts"));
    assert.deepEqual(
      [...new Set(adapter.filter((edge) => !edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort(),
      ["@nexus/contracts", "@nexus/core", "@nexus/infrastructure"],
      "omniroute-skills.ts may import only the three package roots",
    );
    assert.deepEqual(
      [...new Set(adapter.filter((edge) => edge.specifier.startsWith(".")).map((edge) => edge.specifier))].sort(),
      [],
      "omniroute-skills.ts needs no local imports",
    );
  });

  it("keeps the new source free of console, env reads, node:sqlite and explicit any", async () => {
    const source = await readSource("packages/cli/src/omniroute-skills.ts");
    for (const line of source.split(/\r?\n/)) {
      assert.equal(/\bconsole\s*\./.test(line), false, "use the injected Logger instead of console");
      assert.equal(/process\.env/.test(line), false, "read config through ConfigService/parseEnvConfig only");
      assert.equal(/node:sqlite/.test(line), false, "the CLI must not import node:sqlite");
      assert.equal(/(?::\s*any\b|\bas\s+any\b|<any>)/.test(line), false, "explicit any is not allowed");
      assert.equal(/@ts-ignore|@ts-nocheck/.test(line), false, "@ts-ignore / @ts-nocheck are not allowed");
    }
    assert.match(source, /ConfigService/, "the CLI must resolve configuration through ConfigService");
    assert.match(source, /ToolRegistry/, "the CLI must register the source into the tool registry");
    assert.equal(/export\s+default/.test(source), false, "named exports only");
  });

  it("keeps every package free of external runtime dependencies", async () => {
    for (const name of ["cli", "contracts", "core", "infrastructure"]) {
      const pkg = JSON.parse(await readSource("packages/" + name + "/package.json")) as {
        dependencies?: Record<string, string>;
      };
      for (const dependency of Object.keys(pkg.dependencies ?? {})) {
        assert.ok(dependency.startsWith("@nexus/"), name + " must not depend on " + dependency);
      }
    }
  });
});

describe("Wave 05 documentation consistency", () => {
  it("indexes every ADR file exactly once", async () => {
    const index = await readSource("docs/architecture/adr/README.md");
    const adrDirectory = join(repoRoot, "docs/architecture/adr");
    const files = (await readdir(adrDirectory)).filter((name) => /^ADR-\d{3}-.+\.md$/.test(name));
    const fileNumbers = files.map((name) => Number(/^ADR-(\d{3})-/.exec(name)?.[1]));
    const rowNumbers = [...index.matchAll(/^\|\s*ADR-(\d{3})\s*\|/gm)].map((match) => Number(match[1]));

    assert.equal(new Set(fileNumbers).size, fileNumbers.length, "ADR files must have unique numbers");
    assert.equal(new Set(rowNumbers).size, rowNumbers.length, "ADR index rows must have unique numbers");
    assert.deepEqual(
      [...rowNumbers].sort((left, right) => left - right),
      [...fileNumbers].sort((left, right) => left - right),
      "ADR index rows must exactly match the ADR files on disk",
    );
  });

  it("indexes ADR-037 as Accepted with a Wave 05 row and a matching ADR file", async () => {
    const index = await readSource("docs/architecture/adr/README.md");
    const row = /^\|\s*ADR-037\s*\|(.+)$/m.exec(index);
    assert.ok(row !== null, "ADR index must contain ADR-037");
    assert.ok(row[1]?.includes("Accepted") === true, "ADR-037 must be Accepted");
    assert.ok(row[1]?.includes("Wave 05") === true, "ADR-037 row must be tagged Wave 05");
    assert.ok(row[1]?.includes("OmniRoute") === true, "ADR-037 row must mention OmniRoute");
    assert.ok(row[1]?.includes("tool registry") === true, "ADR-037 row must mention the tool registry");
    const files = await readdir(join(repoRoot, "docs/architecture/adr"));
    assert.ok(files.some((name) => name.startsWith("ADR-037-")), "missing ADR-037 file");
  });

  it("keeps ADR-037 and docs/wave-05/omniroute-skills.md aligned with the new modules", async () => {
    const adr = await readSource("docs/architecture/adr/ADR-037-omniroute-skill-adapter.md");
    const doc = await readSource("docs/wave-05/omniroute-skills.md");
    for (const name of Object.values(WAVE_05_MODULES).flat()) {
      assert.ok(adr.includes(name), "ADR-037 must document " + name);
      assert.ok(doc.includes(name), "omniroute-skills.md must document " + name);
    }
    for (const term of ["tool-denied", "timeout", "cancelled", "redacted", "additionalProperties", "message/send", "3.x"]) {
      assert.ok(adr.includes(term), "ADR-037 missing " + term);
      assert.ok(doc.includes(term), "omniroute-skills.md missing " + term);
    }
    assert.ok(doc.includes("ADR-037"), "omniroute-skills.md must link ADR-037");
    for (const suite of WAVE_05_SUITES) {
      assert.ok(doc.includes(suite), "omniroute-skills.md must reference " + suite);
      assert.ok(await exists(suite), "suite referenced in the report must exist: " + suite);
    }
  });

  it("lists the Wave 05 suites in contracts.md section 9 and every listed file exists", async () => {
    const contracts = await readSource("docs/architecture/contracts.md");
    const start = contracts.indexOf("## 9. Contract tests");
    assert.ok(start >= 0, "contracts.md must have section 9");
    const end = contracts.indexOf("## 10.", start);
    const section9 = end > start ? contracts.slice(start, end) : contracts.slice(start);
    assert.ok(section9.includes("Wave 05"), "contracts.md section 9 must have Wave 05 rows");
    for (const suite of WAVE_05_SUITES) {
      assert.ok(section9.includes(suite), "contracts.md section 9 must list " + suite);
      assert.ok(await exists(suite), "suite listed in contracts.md must exist: " + suite);
    }
  });
});

describe("Wave 05 CI and root suite guards", () => {
  it("ships the four Wave 05 suites with no skipped, only or todo tests", async () => {
    const testFiles = await readdir(join(repoRoot, "tests"));
    for (const file of WAVE_05_SUITES) {
      if (file.startsWith("tests/")) {
        assert.ok(testFiles.includes(file.replace("tests/", "")), file + " must exist");
      }
      const source = await readSource(file);
      for (const forbidden of [
        /\.skip\s*\(/,
        /\.only\s*\(/,
        /\.todo\s*\(/,
        /skip:\s*true/,
        /only:\s*true/,
        /todo:\s*true/,
      ]) {
        assert.equal(forbidden.test(source), false, file + " must not skip/only/todo: " + String(forbidden));
      }
      assert.ok(/^\s*(?:it|describe)\(/m.test(source), file + " must contain tests");
    }
  });

  it("runs npm run verify on an ubuntu+windows matrix", async () => {
    const ci = await readSource(".github/workflows/ci.yml");
    assert.match(ci, /ubuntu-latest/);
    assert.match(ci, /windows-latest/);
    assert.match(ci, /npm run verify/);
    assert.match(ci, /node-version:\s*"24"/);
    const pkg = JSON.parse(await readSource("package.json")) as { scripts?: Record<string, string> };
    const verify = pkg.scripts?.verify ?? "";
    for (const step of ["format:check", "lint", "build", "typecheck", "test"]) {
      assert.match(verify, new RegExp(step), "verify must include " + step);
    }
  });
});
