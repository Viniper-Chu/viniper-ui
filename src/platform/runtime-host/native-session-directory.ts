import type { AgentRuntime } from "../../features/runs/agent-runtime";
import { NativeSessionBindings } from "./native-session-bindings";

type DirectoryRuntime = Pick<AgentRuntime, "getSessionRoute" | "confirmSessionDirectory" | "reserveSessionDeletion"
  | "releaseSessionDeletion" | "deleteSession">;
interface RemovalReceipt { ticket: string; owner: string }

/** Resolves durable desktop identities and holds their execution owners until a shell deletion is decided. */
export class NativeSessionDirectory {
  private readonly removals = new Map<string, RemovalReceipt>();

  constructor(private readonly bindings: NativeSessionBindings, private readonly runtime: DirectoryRuntime,
              private readonly foregroundActive: (nativeId: string) => boolean) {}

  route(nativeId: string, includePending = false) {
    if (this.removals.has(nativeId)) throw new Error("会话正在删除。");
    return this.boundRoute(nativeId, includePending);
  }

  private boundRoute(nativeId: string, includePending: boolean) {
    const binding = this.bindings.get(nativeId);
    if (!binding) return;
    const session = this.runtime.getSessionRoute(binding.harnessSessionId);
    if (session && session.engineId !== "viniper") throw new Error("桌面会话映射指向其他引擎的历史，原记录已保留。");
    return includePending || !binding.pending ? session : undefined;
  }

  nativeIdFor(owner: string): string {
    return this.runtime.getSessionRoute(owner)?.engineId === "viniper" ? this.bindings.nativeIdFor(owner) : "";
  }

  visibleRoutes(visible: ReadonlySet<string> | null) {
    return this.bindings.entries().flatMap(([nativeId, binding]) => {
      if (visible && !visible.has(nativeId)) return [];
      if (this.bindings.nativeIdFor(binding.harnessSessionId) !== nativeId) return [];
      const session = this.runtime.getSessionRoute(binding.harnessSessionId);
      return session?.engineId === "viniper" ? [{nativeId, session}] : [];
    });
  }

  prepare(nativeId: string, ticket: string): Promise<RemovalReceipt> {
    return this.bindings.edit(nativeId, async () => {
      if (!ticket) throw new Error("缺少删除操作标识。");
      const held = this.checkTicket(nativeId, ticket);
      if (held) return held;
      await this.runtime.confirmSessionDirectory();
      const owner = this.bindings.get(nativeId)?.harnessSessionId || "";
      const session = this.boundRoute(nativeId, true);
      if (this.foregroundActive(nativeId) || (session && !this.runtime.reserveSessionDeletion(owner, ticket))) {
        throw new Error("active Harness session cannot be deleted");
      }
      const receipt = {owner, ticket};
      this.removals.set(nativeId, receipt);
      return receipt;
    });
  }

  abort(nativeId: string, ticket: string) {
    return this.bindings.edit(nativeId, async () => {
      this.release(nativeId, ticket);
      return {released: !this.removals.has(nativeId)};
    }, {flushPending:false});
  }

  remove(nativeId: string, receipt?: RemovalReceipt) {
    return this.bindings.edit(nativeId, async () => {
      if (receipt && (!receipt.ticket || typeof receipt.owner !== "string")) throw new Error("缺少已确认的会话删除归属。");
      const held = this.checkTicket(nativeId, receipt?.ticket);
      await this.runtime.confirmSessionDirectory();
      const current = this.bindings.get(nativeId);
      if (receipt && receipt.owner !== (current?.harnessSessionId || "")) {
        if (receipt.owner && this.runtime.getSessionRoute(receipt.owner)) throw new Error("会话映射已改变，原历史需核对。");
        this.release(nativeId, receipt.ticket);
        return {deleted:false, mapping_removed:false, native_session_id:nativeId, receipt};
      }
      if (!held && this.foregroundActive(nativeId)) throw new Error("active Harness session cannot be deleted");
      const session = this.boundRoute(nativeId, true);
      const deleted = session && await this.runtime.deleteSession(session.id, receipt?.ticket);
      if (!deleted && session && this.runtime.getSessionRoute(session.id)) throw new Error("active Harness session cannot be deleted");
      if (current) await this.bindings.replace(nativeId, null);
      this.release(nativeId, receipt?.ticket);
      return {deleted:Boolean(deleted), mapping_removed:true, native_session_id:nativeId, ...(receipt && {receipt})};
    });
  }

  private checkTicket(nativeId: string, ticket: string | undefined) {
    const held = this.removals.get(nativeId);
    if (held && held.ticket !== ticket) throw new Error("会话已有待完成的删除操作。");
    return held;
  }

  private release(nativeId: string, ticket: string | undefined): void {
    const held = this.removals.get(nativeId);
    if (held && held.ticket === ticket) {
      this.runtime.releaseSessionDeletion(held.owner, held.ticket);
      this.removals.delete(nativeId);
    }
  }
}
