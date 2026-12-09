import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest as parseManifest } from "@lumi/module-runtime";

const ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const SKIP: Record<string, true> = {
  node_modules: true,
  scripts: true,
  ".lumi": true,
  dist: true,
  coverage: true,
};
const ALLOWED_PACKAGES = [
  "@lumi/addon-kit",
  "@lumi/module-kit",
  "@lumi/module-contracts",
  "@lumi/ui",
];

function isAllowedImport(specifier: string): boolean {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) {
    return true;
  }
  if (specifier === "discord.js" || specifier === "zod") return true;
  return ALLOWED_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
  );
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function validateManifest(
  dir: string,
  raw: string,
): { errors: string[]; entry: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      errors: [`manifest.json is not valid JSON: ${(error as Error).message}`],
      entry: "index.ts",
    };
  }

  const rawEntry =
    parsed && typeof parsed === "object"
      ? (parsed as { entry?: unknown }).entry
      : undefined;
  const entry =
    typeof rawEntry === "string" && rawEntry.length > 0 ? rawEntry : "index.ts";

  const result = parseManifestSafe(parsed);
  if (!result.ok) return { errors: result.errors, entry };
  return {
    errors:
      result.manifest.name === dir
        ? []
        : [`manifest.name "${result.manifest.name}" must match directory "${dir}"`],
    entry,
  };
}

function parseManifestSafe(
  value: unknown,
): { ok: true; manifest: ReturnType<typeof parseManifest> } | { ok: false; errors: string[] } {
  try {
    return { ok: true, manifest: parseManifest(value) };
  } catch (error) {
    const issues = (error as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues;
    if (!issues) return { ok: false, errors: [(error as Error).message] };
    return {
      ok: false,
      errors: issues.map(
        (issue) => `manifest.${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    };
  }
}

async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      out.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

async function validateImports(addonDir: string): Promise<string[]> {
  const errors: string[] = [];
  const files = await listTsFiles(addonDir);
  for (const file of files) {
    const source = await fs.readFile(file, "utf8");
    const specifiers = [
      ...source.matchAll(
        /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g,
      ),
    ].map((match) => match[1]).filter((value): value is string => value !== undefined);

    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) {
        if (!specifier.endsWith(".js")) {
          errors.push(`${path.relative(addonDir, file)}: relative import "${specifier}" must end in .js`);
        }
        const resolved = path.resolve(path.dirname(file), specifier);
        if (!resolved.startsWith(addonDir + path.sep)) {
          errors.push(`${path.relative(addonDir, file)}: import "${specifier}" escapes the addon`);
        }
        continue;
      }
      if (!isAllowedImport(specifier)) {
        errors.push(`${path.relative(addonDir, file)}: import "${specifier}" is not part of the addon API`);
      }
    }
  }
  return errors;
}

async function validateAddon(name: string): Promise<string[]> {
  const dir = path.join(ROOT, name);
  const errors: string[] = [];
  const manifestPath = path.join(dir, "manifest.json");

  if (!(await exists(manifestPath))) {
    return ["missing manifest.json"];
  }

  const manifestRaw = await fs.readFile(manifestPath, "utf8");
  const { errors: manifestErrors, entry } = validateManifest(name, manifestRaw);
  errors.push(...manifestErrors);

  const entryPath = path.join(dir, entry);
  if (!(await exists(entryPath))) {
    errors.push(`entry file "${entry}" does not exist`);
  } else {
    const source = await fs.readFile(entryPath, "utf8");
    if (!/\bexport\s+default\b/.test(source)) {
      errors.push(`entry file "${entry}" must default-export the module`);
    }
  }

  if (!(await exists(path.join(dir, "README.md")))) {
    errors.push("missing README.md");
  }

  errors.push(...(await validateImports(dir)));
  return errors;
}

async function main(): Promise<void> {
  const entries = await fs.readdir(ROOT, { withFileTypes: true });
  const addons = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        !SKIP[entry.name],
    )
    .map((entry) => entry.name)
    .sort();

  if (addons.length === 0) {
    console.error("No addons found.");
    process.exit(1);
  }

  let failures = 0;
  for (const addon of addons) {
    const errors = await validateAddon(addon);
    if (errors.length === 0) {
      console.log(`ok   ${addon}`);
      continue;
    }
    failures += 1;
    console.error(`FAIL ${addon}`);
    for (const error of errors) console.error(`     - ${error}`);
  }

  console.log(`\n${addons.length - failures}/${addons.length} addons passed.`);
  if (failures > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
