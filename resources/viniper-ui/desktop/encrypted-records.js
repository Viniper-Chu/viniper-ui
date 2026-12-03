const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { dirname, join } = require("node:path");

function readEncryptedRecords(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return Object.create(null);
    throw new Error("安全存储文件无法读取。");
  }
  try {
    const records = JSON.parse(bytes);
    if (records && typeof records === "object" && !Array.isArray(records)) {
      return Object.assign(Object.create(null), records);
    }
  } catch { /* Never include stored bytes in the error. */ }
  throw new Error("安全存储文件格式异常，已保留原文件。");
}

// Keep the read, conditional edit and replacement together after asynchronous encryption.
function updateEncryptedRecords(file, edit) {
  const records = readEncryptedRecords(file);
  if (edit(records) === false) return;
  const directory = dirname(file);
  const temporary = join(directory, ".vault-" + randomUUID() + ".tmp");
  let owned = false;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(temporary, "wx", 0o600);
    owned = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(records, null, 2), "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    owned = false;
  } catch {
    throw new Error("安全存储文件无法保存。");
  } finally {
    if (owned) fs.rmSync(temporary, { force: true });
  }
}

// A deliberate clear takes precedence over archived ciphertext on later migration.
function clearEncryptedRecord(file, ref) {
  updateEncryptedRecords(file, records => {
    if (records[ref] === null) return false;
    records[ref] = null;
  });
}

module.exports = { readEncryptedRecords, updateEncryptedRecords, clearEncryptedRecord };
