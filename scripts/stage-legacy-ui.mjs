import { access, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function requireHarnessBuild(repositoryRoot) {
  await access(join(repositoryRoot, "dist/src/platform/bootstrap/create-harness-application.js"));
}

export async function copyCompiledHarness(repositoryRoot, runtimeRoot) {
  const source = join(repositoryRoot, "dist", "src");
  const destination = join(runtimeRoot, "dist", "src");
  await cp(source, destination, { recursive: true });
  return destination;
}

/**
 * Stage the workstation static renderer and its HTTP/Application Port
 * runtime without copying the previous desktop installation or dependency
 * caches. The current TypeScript build is overlaid into harness-runtime so
 * the desktop UI uses the current tool-loop and persistence implementation.
 */
export async function stageLegacyUi({ repositoryRoot, stagePortable, desktopProfile = "preview" }) {
  const sourceRoot = join(repositoryRoot, "resources", "viniper-ui");
  await access(join(sourceRoot, "static", "index.html"));
  await access(join(sourceRoot, "server.py"));
  await requireHarnessBuild(repositoryRoot);

  const appRoot = join(stagePortable, "resources", "app");
  const runtimeRoot = join(stagePortable, "resources", "viniper-ui");
  await mkdir(appRoot, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });

  const desktopPackage = JSON.parse(await readFile(join(sourceRoot, "desktop", "package.json"), "utf8"));
  const runtimeFiles = desktopPackage.build.extraResources.find(group =>
    group.from === ".." && group.to === "viniper-ui" && group.filter.includes("server.py"));
  if (!runtimeFiles) throw new Error("Desktop package has no Python host resource group.");
  for (const pattern of runtimeFiles.filter) {
    const directory = pattern.endsWith("/**");
    const name = directory ? pattern.slice(0, -3) : pattern;
    if (!/^[\w.-]+$/u.test(name) || name === ".." || name === ".") {
      throw new Error(`Unsupported desktop runtime resource: ${pattern}`);
    }
    const source = join(sourceRoot, name);
    await cp(source, join(runtimeRoot, name), {
      recursive: directory,
      // The compiled tree below comes from the newest build, even if a
      // development runtime copy still contains an older version.
      filter: path => path !== join(sourceRoot, "harness-runtime", "dist", "src"),
    });
  }
  for (const file of desktopPackage.build.files.filter(file => file.endsWith(".js"))) {
    await cp(join(sourceRoot, "desktop", file), join(appRoot, file));
  }

  // The packaged desktop shell uses this explicit profile marker instead of
  // inferring a release lane from the executable name.  Preview and Stable
  // therefore remain independently identifiable while sharing the same
  // Workstation-compatible data root.
  const packagePath = join(appRoot, "package.json");
  let packageJson = {};
  try {
    packageJson = JSON.parse(await readFile(packagePath, "utf8"));
  } catch {
    packageJson = {};
  }
  await writeFile(
    packagePath,
    `${JSON.stringify({ ...packageJson, viniperProfile: desktopProfile }, null, 2)}\n`,
    "utf8",
  );

  const runtimeDist = await copyCompiledHarness(repositoryRoot, join(runtimeRoot, "harness-runtime"));

  // The restored desktop shell resolves its vendor TypeScript from the
  // harness-runtime root, which is intentionally included in the verified
  // static bundle.
  await access(join(runtimeRoot, "harness-runtime", "vendor", "typescript.js"));

  return {
    runtimeRoot,
    staticIndex: join(runtimeRoot, "static", "index.html"),
    desktopMain: join(appRoot, "main.js"),
    harnessDist: runtimeDist,
    vendorTypeScript: join(runtimeRoot, "harness-runtime", "vendor", "typescript.js"),
  };
}
