import { acquireDataRootLease } from "../persistence/data-root-lease";
import { createRuntimeClient, RuntimeApplicationClient, RuntimeOwnerService, startRuntimeOwner } from "./local-runtime-host";

export interface RuntimeConnection<T extends RuntimeOwnerService> {
  application: T | RuntimeApplicationClient;
  dispose(): Promise<void>;
}

/** Connect to the existing owner, or open the local application under its writer lease. */
export async function openRuntimeConnection<T extends RuntimeOwnerService & {dispose(): Promise<void>}>(
  dataRoot: string, ownerId: string, createApplication: () => Promise<T>,
): Promise<RuntimeConnection<T>> {
  let client: RuntimeApplicationClient;
  try {
    client = await createRuntimeClient(dataRoot);
  } catch {
    const lease = await acquireDataRootLease(dataRoot, ownerId);
    let application: T;
    try {
      application = await createApplication();
    } catch (error) {
      await lease.release();
      throw error;
    }
    const owner = await startRuntimeOwner({dataRoot, ownerId, service: application, lease,
      shutdownApplication: () => application.dispose()});
    return {application, dispose: owner.dispose};
  }
  return {application: client, dispose: () => client.dispose()};
}
