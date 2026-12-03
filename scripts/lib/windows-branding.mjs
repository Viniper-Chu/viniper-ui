import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";

const desktopPackage = new URL("../../resources/viniper-ui/desktop/package.json", import.meta.url);

export async function brandWindowsExecutable(executable, version, editorPackage = desktopPackage) {
  const bytes = await readFile(executable);
  const { NtExecutable, NtExecutableResource, Resource, Data } = createRequire(editorPackage)("resedit");
  const image = NtExecutable.from(bytes);
  const resources = NtExecutableResource.from(image);
  const icons = Data.IconFile.from(await readFile(new URL("../../assets/branding/viniper-harness-circuit-node.ico", import.meta.url)));
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  if (!groups.length || !versions.length) throw new Error("Windows executable branding requires native icon and version resources.");
  for (const group of groups) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons.icons.map((item) => item.data));
  }
  for (const info of versions) {
    info.setFileVersion(version);
    info.setProductVersion(version);
    for (const language of info.getAvailableLanguages()) {
      info.setStringValues(language, {
        FileDescription: "Viniper workstation", ProductName: "Viniper workstation",
        CompanyName: "Viniper", InternalName: "Viniper workstation", OriginalFilename: "Viniper workstation.exe",
      });
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(image);
  await writeFile(executable, Buffer.from(image.generate()));
}
