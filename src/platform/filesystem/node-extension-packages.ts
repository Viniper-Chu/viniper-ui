import { requireExtensionEndpoint } from "../../features/extensions/extension-endpoint";
import { validateManifest } from "../../features/extensions/extension-manifest";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ExtensionStageInput, ExtensionPackageFiles, ExtensionVersionState,
  ManagedExtensionManifestV1,
  StagedExtensionPackage,
} from "../../core/extension-contracts";

export interface NodeExtensionPackageOptions {
  dataRoot: string;
  loopbackResolver?: (url: string) => Promise<string>;
}

export interface MarketplaceManifestCheck {
  packagePath: string;
  manifest: ManagedExtensionManifestV1;
}

/**
 * CP5 package boundary. Inspecting a package only reads its manifest and
 * copies inert files into the managed staging directory; it never loads the
 * entry point.
 */
export class NodeExtensionPackages implements ExtensionPackageFiles {
  private readonly stagingRoot: string;

  constructor(private readonly options: NodeExtensionPackageOptions) {
    this.stagingRoot = join(options.dataRoot, "extensions", "staging");
  }

  async stage(input: ExtensionStageInput): Promise<StagedExtensionPackage> {
    const sourcePath = await this.resolveSource(input.location);
    await mkdir(this.stagingRoot, { recursive: true });
    const target = await mkdtemp(join(this.stagingRoot, "extension-stage-"));
    try {
      await cp(sourcePath, target, {recursive: true, verbatimSymlinks: true});
      const manifest = await packageManifest(target, input.source, input.versionOverride);
      if (manifest.entry) await checkedEntry(target, manifest.entry);
      if (input.versionOverride) {
        await writeFile(join(target, "extension.json"), JSON.stringify(manifest, null, 2), "utf8");
      }
      return {stagingId: basename(target), source: input.source, packagePath: target, manifest};
    } catch (error) {
      await this.removeStaged(target);
      throw error;
    }
  }

  skillPath(version: ExtensionVersionState): string {
    return join(version.packagePath, version.entry || "SKILL.md");
  }

  async readSkill(version: ExtensionVersionState): Promise<string> {
    const file = await checkedEntry(version.packagePath, version.entry || "SKILL.md");
    return readFile(file, "utf8");
  }

  async inspectMarketplaceDirectory(input: {
    source: "marketplace-fixture" | "official" | "community" | "custom";
    directory: string;
  }): Promise<MarketplaceManifestCheck[]> {
    const root = resolve(input.directory);
    const entries = await readdir(root, { withFileTypes: true });
    const checks: MarketplaceManifestCheck[] = [];
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, "en"))) {
      if (!entry.isDirectory()) continue;
      const packagePath = join(root, entry.name);
      const manifest = await packageManifest(packagePath, input.source);
      checks.push({ packagePath, manifest });
    }
    return checks;
  }

  async stageMarketplacePackage(input: {
    source: "marketplace-fixture" | "official" | "community" | "custom";
    directory: string;
    packageId: string;
  }): Promise<StagedExtensionPackage> {
    const checks = await this.inspectMarketplaceDirectory(input);
    const match = checks.find((item) => item.manifest.id === input.packageId);
    if (!match) throw new Error("EXTENSION_MARKETPLACE_PACKAGE_NOT_FOUND");
    const staged = await this.stage({source: input.source, location: match.packagePath});
    if (staged.manifest.id === input.packageId) return staged;
    await this.removeStaged(staged.packagePath);
    throw new Error("EXTENSION_MARKETPLACE_PACKAGE_CHANGED");
  }

  async removeStaged(packagePath: string): Promise<void> {
    const resolved = resolve(packagePath);
    const root = resolve(this.stagingRoot);
    if (dirname(resolved) !== root) {
      throw new Error("EXTENSION_STAGING_PATH_INVALID");
    }
    await rm(resolved, { recursive: true, force: true });
  }

  private async resolveSource(location: string): Promise<string> {
    if (isHttpLocation(location)) {
      requireExtensionEndpoint(location, "EXTENSION_SOURCE_URL_INVALID");
      if (!this.options.loopbackResolver) throw new Error("EXTENSION_LOOPBACK_SOURCE_UNAVAILABLE");
      return resolve(await this.options.loopbackResolver(location));
    }
    const sourcePath = resolve(location);
    return sourcePath;
  }
}

async function packageManifest(root: string, source: ExtensionStageInput["source"], versionOverride?: string): Promise<ManagedExtensionManifestV1> {
  const file = await checkedEntry(root, "extension.json");
  const parsed = JSON.parse(await readFile(file, "utf8"));
  return validateManifest({...parsed, source, ...(versionOverride ? {version: versionOverride} : {})});
}

async function checkedEntry(packagePath: string, entry: string): Promise<string> {
  if (!entry || isAbsolute(entry) || entry.split(/[\\/]/u).includes("..")) throw new Error("EXTENSION_ENTRY_PATH_INVALID");
  const root = await realpath(packagePath);
  const file = await realpath(resolve(root, entry));
  const child = relative(root, file);
  if (!child || child === ".." || child.startsWith(".." + sep) || isAbsolute(child)) {
    throw new Error("EXTENSION_ENTRY_PATH_INVALID");
  }
  if (!(await stat(file)).isFile()) throw new Error("EXTENSION_ENTRY_MISSING");
  return file;
}

function isHttpLocation(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}
