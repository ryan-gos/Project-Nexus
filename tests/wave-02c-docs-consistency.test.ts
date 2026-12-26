import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

const ROOT = new URL("../", import.meta.url);

async function read(relative: string): Promise<string> {
  return readFile(new URL(relative, ROOT), "utf8");
}

describe("Wave 02-C documentation consistency", () => {
  it("documents persistence-failed in contracts.md and never says it is missing", async () => {
    const contracts = await read("docs/architecture/contracts.md");
    assert.match(contracts, /persistence-failed/, "contracts.md must list persistence-failed");
    const adr = await read("docs/architecture/adr/ADR-018-sqlite-session-store.md");
    assert.doesNotMatch(adr, /not yet listed/i, "ADR-018 must not claim persistence-failed is missing");
    const persistence = await read("docs/wave-02c/session-persistence.md");
    assert.doesNotMatch(persistence, /not yet listed/i, "session-persistence doc must not claim the category is missing");
  });

  it("reserves the kernel providerRuntime service key in contracts.md", async () => {
    const contracts = await read("docs/architecture/contracts.md");
    const reserved = contracts.split("\n").find((line) => line.includes("Wave 01 reserves `nexus.core.*`"));
    assert.ok(reserved, "reserved service key paragraph must exist");
    assert.match(reserved as string, /providerRuntime/, "reserved keys must include providerRuntime");
  });

  it("lists every Wave 02-C verification suite in the contract test map", async () => {
    const contracts = await read("docs/architecture/contracts.md");
    for (const suite of [
      "tests/wave-02c-session-persistence.test.ts",
      "tests/wave-02c-kernel-composition.test.ts",
      "tests/wave-02c-runtime-hardening.test.ts",
      "tests/wave-02c-boundaries.test.ts",
      "tests/wave-02c-docs-consistency.test.ts",
    ]) {
      assert.ok(contracts.includes(suite), `contracts.md §9 must reference ${suite}`);
    }
  });

  it("states the JSON vs structuredClone divergence for circular metadata", async () => {
    const contracts = await read("docs/architecture/contracts.md");
    assert.match(contracts, /circular references/i);
    assert.match(contracts, /structuredClone/);
    const adr = await read("docs/architecture/adr/ADR-018-sqlite-session-store.md");
    assert.match(adr, /circular/i);
    assert.doesNotMatch(adr, /mirrors\n?   `InMemorySessionStore` semantics exactly/i,
      "ADR-018 must not claim exact mirroring given the JSON divergence");
    const persistence = await read("docs/wave-02c/session-persistence.md");
    assert.match(persistence, /circular/i);
  });

  it("describes root test collection and typecheck coverage in the infrastructure README", async () => {
    const readme = await read("docs/infrastructure/README.md");
    assert.match(readme, /tests\/\*\*\/\*.ts/, "README must mention tests/**/*.ts typecheck coverage");
    assert.match(readme, /tests\/\*\*\/\*.test.ts/, "README must mention tests/**/*.test.ts collection");
  });

  it("records the Wave 02-C acceptance report and its gate results", async () => {
    const report = await read("docs/wave-02c/acceptance-report.md");
    assert.match(report, /449 tests/, "report must record the verified test count");
    assert.match(report, /0 skipped/, "report must record zero skipped tests");
    assert.match(report, /557d402/, "report must record the C4 merge commit");
    assert.match(report, /1de5ca4/, "report must record the verified baseline commit");
  });
});
