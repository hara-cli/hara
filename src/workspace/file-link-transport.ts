import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WORKSPACE_FILE_LINK_NATIVE_MAX_BODY } from "./file-link-native.js";
import type { LocalWorkspaceHost } from "./local-host.js";
import { exact, plain, text, UUID } from "./local-state.js";

export const WORKSPACE_FILE_LINKS_CAPABILITY = "workspace.file-links.v1";
const BIND_MS = 30_000;
const MAX_BINDINGS = 16;
const BODY_MS = 2_000;
const unavailable = (): never => { throw new Error("Workspace file link unavailable"); };
const uuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export function workspaceFileLinkReferenceRequest(params: Record<string, unknown>) {
  if (!exact(params, ["workspaceId", "expectedGeneration", "agentId", "sessionId", "source"])
    || !text(params.workspaceId) || !text(params.agentId) || !uuid(params.expectedGeneration) || !uuid(params.sessionId)
    || !plain(params.source) || !exact(params.source, ["historyIndex", "digest"]) || typeof params.source.historyIndex !== "number"
    || !Number.isSafeInteger(params.source.historyIndex) || params.source.historyIndex < 0
    || typeof params.source.digest !== "string" || !/^[a-f0-9]{64}$/u.test(params.source.digest)) return;
  return { scope: { workspaceId: params.workspaceId, generation: params.expectedGeneration, agentId: params.agentId, sessionId: params.sessionId },
    source: { historyIndex: params.source.historyIndex, digest: params.source.digest } };
}

export async function readWorkspaceFileLinkNativeBody(request: IncomingMessage): Promise<unknown> {
  const timer = setTimeout(() => request.destroy(), BODY_MS);
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of request) {
      if (!Buffer.isBuffer(chunk) || (length += chunk.length) > WORKSPACE_FILE_LINK_NATIVE_MAX_BODY) return unavailable();
      chunks.push(chunk);
    }
    if (!request.complete || length !== Number(request.headers["content-length"])) return unavailable();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
  } finally { clearTimeout(timer); }
}

/** The parent gets a one-time rendezvous from native HTTP, then attaches one WebSocket.
 * This ID carries no native authority. HTTP calls still require the pipe credential. */
export class WorkspaceFileLinkTransport {
  private readonly bindings = new Map<string, { until: number; clientId?: string }>();

  constructor(private readonly host: LocalWorkspaceHost) {}

  attach(bindingId: unknown, clientId: string): boolean {
    if (!uuid(bindingId)) return false;
    const binding = this.bindings.get(bindingId);
    if (!binding || binding.clientId || performance.now() >= binding.until) return false;
    binding.clientId = clientId;
    return true;
  }

  /** Read-only rendezvous identity for the separately gated preview sub-protocol.
   * Never attaches a client or returns native credentials. */
  bindingIdentity(id:unknown): {clientId?:string}|undefined {
    if (!uuid(id)) return;
    const row=this.bindings.get(id);
    if (!row || !row.clientId && performance.now()>=row.until) return;
    return row.clientId ? {clientId:row.clientId} : {};
  }

  disconnect(clientId: string): void {
    for (const [id, binding] of this.bindings) if (binding.clientId === clientId) this.bindings.delete(id);
  }

  native(action: string, body: unknown): unknown {
    if (!plain(body)) return unavailable();
    if (action === "bind" && exact(body, [])) {
      const now = performance.now();
      for (const [id, binding] of this.bindings) if (!binding.clientId && now >= binding.until) this.bindings.delete(id);
      if (this.bindings.size >= MAX_BINDINGS) return unavailable();
      const bindingId = randomUUID();
      this.bindings.set(bindingId, { until: now + BIND_MS });
      return { bindingId };
    }
    const clientId = uuid(body.bindingId) ? this.bindings.get(body.bindingId)?.clientId : undefined;
    if (!clientId || !uuid(body.id)) return unavailable();
    const hasObservation = action === "register" || action === "confirm";
    if (!exact(body, hasObservation ? ["bindingId", "id", "observed"] : ["bindingId", "id"])) return unavailable();
    switch (action) {
      case "prepare": return this.host.prepareNativeFileLink(clientId, body.id);
      case "register": return { linkId: this.host.registerNativeFileLink(clientId, body.id, body.observed) };
      case "issue": return { ticketId: this.host.issueNativeFileLink(clientId, body.id) };
      case "open": return this.host.openNativeFileLink(clientId, body.id);
      case "confirm": this.host.confirmNativeFileLink(clientId, body.id, body.observed); return {};
      case "discard": this.host.discardNativeFileLink(clientId, body.id); return {};
      default: return unavailable();
    }
  }
}
