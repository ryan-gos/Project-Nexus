import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packagesDir = join(root, "packages");

/** Dependency direction enforced by docs/architecture/module-boundaries.md */
const ALLOWED_INTERNAL = {
  contracts: [],
  infrastructure: ["@nexus/contracts"],
  core: ["@nexus/contracts", "@nexus/infrastructure"],
  cli: ["@nexus/contracts", "@nexus/infrastructure", "@nexus/core"],
};

/** Hard rule 9: process.env may only be read by ConfigService / parseEnvConfig. */
const PROCESS_ENV_ALLOWED = new Set([
  "packages/infrastructure/src/config-store.ts",
  "packages/core/src/config.ts",
  "packages/core/src/config-service.ts",
  // Standalone bridge entrypoint: one-time env read; all validation is in parseBridgeConfig.
  "packages/cli/src/bridge/main.ts",
]);

const violations = [];
let filesChecked = 0;

function report(file, line, rule, message) {
  violations.push(`${relative(root, file).replace(/\\/g, "/")}:${line}: [${rule}] ${message}`);
}

async function collectTs(directory, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "dist" || entry.name === "node_modules") continue;
      await collectTs(full, files);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
}

const STATIC_IMPORT_PATTERNS = [
  /^\s*(?:import|export)\b[^"']*\bfrom\s*["']([^"']+)["']/,
  /^\s*\}\s*from\s*["']([^"']+)["']/,
  /^\s*import\s*["']([^"']+)["']/,
];
const DYNAMIC_IMPORT_PATTERN = /\bimport\(\s*["']([^"']+)["']\s*\)/g;

function extractImports(content) {
  const found = [];
  content.split("\n").forEach((lineText, index) => {
    for (const pattern of STATIC_IMPORT_PATTERNS) {
      const match = pattern.exec(lineText);
      if (match !== null) found.push({ specifier: match[1], line: index + 1 });
    }
    for (const match of lineText.matchAll(DYNAMIC_IMPORT_PATTERN)) {
      found.push({ specifier: match[1], line: index + 1 });
    }
  });
  return found;
}

const packages = (await readdir(packagesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());

for (const entry of packages) {
  const pkgName = entry.name;
  const pkgDir = join(packagesDir, pkgName);
  const srcDir = join(pkgDir, "src");
  const pkgJsonPath = join(pkgDir, "package.json");
  const pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8"));
  const declared = new Set([
    ...Object.keys(pkgJson.dependencies ?? {}),
    ...Object.keys(pkgJson.devDependencies ?? {}),
  ]);
  const allowedInternal = ALLOWED_INTERNAL[pkgName];
  if (allowedInternal === undefined) {
    violations.push(`packages/${pkgName}/package.json:1: [unknown-package] no dependency rule registered for package "${pkgName}"`);
    continue;
  }

  for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const dependency of Object.keys(pkgJson[section] ?? {})) {
      if (!dependency.startsWith("@nexus/")) {
        report(pkgJsonPath, 1, "runtime-dependency", `"${dependency}" in ${section} is not permitted; packages must stay free of runtime dependencies`);
      } else if (!allowedInternal.includes(dependency)) {
        report(pkgJsonPath, 1, "dependency-direction", `"${dependency}" is not an allowed dependency of @nexus/${pkgName}`);
      }
    }
  }

  const files = [];
  await collectTs(srcDir, files);

  for (const file of files) {
    filesChecked += 1;
    const content = await readFile(file, "utf8");
    const lines = content.split("\n");

    lines.forEach((lineText, index) => {
      const line = index + 1;
      if (/\bconsole\s*\./.test(lineText)) report(file, line, "no-console", "use the injected Logger instead of console");
      if (/@ts-ignore|@ts-nocheck/.test(lineText)) report(file, line, "no-ts-ignore", "@ts-ignore / @ts-nocheck are not allowed");
      if (/(?::\s*any\b|\bas\s+any\b|<any>)/.test(lineText)) report(file, line, "no-explicit-any", "explicit any is not allowed");
      if (
        /^\s*export\s+default\b/.test(lineText) ||
        /^\s*export\s*\{[^}]*\bas\s+default\b[^}]*\}/.test(lineText)
      ) {
        report(file, line, "no-default-export", "use named exports");
      }
      if (/^\s*(?:export\s+)?(?:const\s+)?enum\s+[A-Za-z_$]/.test(lineText)) {
        report(file, line, "erasable-syntax", "enum is not erasable TypeScript; use an as const object with a union type");
      }
      if (/^\s*(?:export\s+)?(?:declare\s+)?namespace\s+[A-Za-z_$]/.test(lineText)) {
        report(file, line, "erasable-syntax", "namespace is not erasable TypeScript");
      }
      if (pkgName !== "contracts" && /\bclass\s+[A-Za-z_$][\w$]*\s+extends\s+Error\b/.test(lineText)) {
        report(file, line, "nexus-error", "errors must extend NexusError subclasses from @nexus/contracts");
      }
      if (/\b(TODO|FIXME)\b/.test(lineText) && !/\b(?:TODO|FIXME)\([^)]+\)/.test(lineText)) {
        report(file, line, "todo-owner", "TODO/FIXME must name an owner, e.g. TODO(owner)");
      }
      if (/\bthrow\s+["'`]/.test(lineText)) {
        report(file, line, "no-throw-raw-string", "throw a NexusError subclass instead of a raw string");
      }
      if (/\bnew\s+Error\s*\(/.test(lineText)) {
        report(file, line, "nexus-error", "errors must derive from NexusError subclasses in @nexus/contracts");
      }
      if (
        /\bprocess\s*\.\s*env\b/.test(lineText) &&
        !PROCESS_ENV_ALLOWED.has(relative(root, file).replace(/\\/g, "/"))
      ) {
        report(file, line, "no-process-env", "read config through ReadonlyConfig / ConfigService; process.env is only allowed in ConfigService / parseEnvConfig");
      }
    });

    const PARAMETER_PROPERTY =
      /(?:^|,|\()\s*(?:(?:public|private|protected)\s+(?:readonly\s+)?|readonly\s+)[A-Za-z_$][\w$]*\s*[?:=,)]/;
    for (const match of content.matchAll(/\bconstructor\s*\(([\s\S]*?)\)\s*(?:\{|:)/g)) {
      if (PARAMETER_PROPERTY.test(match[1] ?? "")) {
        const line = content.slice(0, match.index ?? 0).split("\n").length;
        report(file, line, "erasable-syntax", "constructor parameter properties are not erasable TypeScript");
      }
    }

    for (const { specifier, line } of extractImports(content)) {

      if (specifier.startsWith(".")) {
        if (specifier.endsWith(".ts")) {
          report(file, line, "import-extension", `import "${specifier}" must use the emitted ".js" extension`);
        } else if (!specifier.endsWith(".js") && !specifier.endsWith(".json") && !specifier.endsWith(".node")) {
          report(file, line, "import-extension", `relative import "${specifier}" must include the ".js" extension`);
        }
        const target = resolve(dirname(file), specifier);
        if (!(target + sep).startsWith(pkgDir + sep) || target.includes(`${sep}src${sep}..${sep}`)) {
          report(file, line, "import-boundary", `relative import "${specifier}" escapes package "${pkgName}"`);
        }
        continue;
      }

      if (specifier.startsWith("node:")) continue;

      if (specifier.startsWith("@nexus/")) {
        const targetPkg = specifier.slice("@nexus/".length);
        if (targetPkg.includes("/")) {
          report(file, line, "import-boundary", `"${specifier}" must import a package through its public root`);
          continue;
        }
        if (!allowedInternal.includes(specifier)) {
          report(file, line, "dependency-direction", `"${specifier}" is not allowed in @nexus/${pkgName} (allowed: ${allowedInternal.join(", ") || "none"})`);
        }
        if (!declared.has(specifier)) {
          report(file, line, "undeclared-dependency", `"${specifier}" must be listed in packages/${pkgName}/package.json dependencies`);
        }
        if (targetPkg === pkgName) {
          report(file, line, "self-import", `"${specifier}" must import its own source via relative paths`);
        }
        continue;
      }

      report(file, line, "external-dependency", `package "${specifier}" is not permitted in Wave 01 source (zero runtime dependencies)`);
    }
  }
}

if (violations.length > 0) {
  process.stdout.write(`lint failed with ${violations.length} violation(s):\n`);
  for (const violation of violations) process.stdout.write(`  ${violation}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`lint passed (${filesChecked} source files)\n`);
}
