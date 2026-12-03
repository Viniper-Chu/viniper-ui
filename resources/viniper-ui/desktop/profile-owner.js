const fs = require("node:fs");
const path = require("node:path");

function isPackagedWorkstationExecutable(execPath) {
  const value = String(execPath || "");
  const executableName = path.basename(value, path.extname(value));
  return executableName.toLocaleLowerCase("en-US") === "viniper workstation";
}

const desktopProfiles = new Set(["stable", "preview", "formal-runtime"]);

function selectDesktopProfile({ requestedProfile, envPreview, packaged, execPath, metadataProfile, previewMarker }) {
  const requested = String(requestedProfile || "").trim().toLowerCase();
  if (!packaged && desktopProfiles.has(requested)) return requested;

  // Installed lanes retain their existing metadata and legacy preview rules.
  if (envPreview !== "0" && metadataProfile !== "stable") {
    if (envPreview === "1" || metadataProfile === "preview" || previewMarker
        || (packaged && !metadataProfile && isPackagedWorkstationExecutable(execPath))) return "preview";
  }
  const fallback = String(requestedProfile || metadataProfile || "").trim().toLowerCase();
  return fallback === "stable" ? "stable" : "formal-runtime";
}

function sharesServerDataDir(status, expectedDir) {
  if (status?.ok !== true || !desktopProfiles.has(status.active_profile)) return false;
  if (typeof status.data_dir !== "string" || !path.isAbsolute(status.data_dir) || typeof expectedDir !== "string" || !path.isAbsolute(expectedDir)) return false;
  const actual = path.resolve(status.data_dir);
  const expected = path.resolve(expectedDir);
  if (actual === expected) return true;
  try {
    const left = fs.statSync(actual, { bigint: true });
    const right = fs.statSync(expected, { bigint: true });
    return left.isDirectory() && right.isDirectory() && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
  } catch {
    return false;
  }
}

function statusMatchesProfile(status, expected) {
  if (status?.ok !== true) return false;
  if (expected.version && status.version !== expected.version) return false;
  if (expected.releaseRevision != null && status.release_revision !== expected.releaseRevision) return false;
  if (Boolean(status.preview) !== Boolean(expected.preview)) return false;
  if (String(status.active_profile || "") !== String(expected.activeProfile || "")) return false;
  if (String(status.product_name || "") !== String(expected.productName || "")) return false;
  if (expected.dataDir && !sharesServerDataDir(status, expected.dataDir)) return false;
  return true;
}

module.exports = {
  selectDesktopProfile,
  statusMatchesProfile,
  sharesServerDataDir,
};
