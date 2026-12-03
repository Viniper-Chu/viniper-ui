/** Identity of a host-resolved project. Keep legal filename characters intact. */
export function projectRootKey(value: string, platform: NodeJS.Platform = process.platform): string {
  if (!value) return "";
  if (platform !== "win32") return value.replace(/\/+$/u, "") || "/";
  const native = value.replaceAll("/", "\\").toLocaleLowerCase("en-US");
  const trimmed = native.replace(/\\+$/u, "");
  if (/^[a-z]:$/u.test(trimmed) && native !== trimmed) return trimmed + "\\";
  return trimmed || "\\";
}

export function sameProjectRoot(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && projectRootKey(left) === projectRootKey(right));
}
