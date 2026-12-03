const { join } = require("node:path");
const [platform, root] = process.argv.slice(2);
const { acquireDataRootLease, DataRootBusyError } = require(join(platform, "persistence/data-root-lease.js"));

let lease;
process.once("disconnect", async () => { await lease?.release(); });
process.once("message", async () => {
  try {
    lease = await acquireDataRootLease(root, "recovery contender");
    process.send("acquired");
  } catch (error) {
    process.send(error instanceof DataRootBusyError ? "busy" : "unexpected error");
  }
});
process.send("ready");
