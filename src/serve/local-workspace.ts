import { WORKSPACE_NATIVE_ZERO_CONNECTION_CAPABILITY } from "../workspace/run-binding.js";
import { WORKSPACE_LIVE_TRACE_CAPABILITY } from "../workspace/runtime-stage-events.js";
import { WORKSPACE_PUBLIC_REASONING_CAPABILITY } from "../workspace/live-reasoning-summary.js";
import { WORKSPACE_LIVE_PLAN_CAPABILITY } from "../workspace/live-plan.js";
import { WORKSPACE_PROVIDER_OUTCOME_CAPABILITY } from "../workspace/provider-outcome.js";
import { WORKSPACE_CONNECTION_PROBE_CAPABILITY } from "../workspace/connection-probe.js";
import { WORKSPACE_CONNECTION_RESPONSES_CAPABILITY } from "../workspace/provider.js";
import { isConnectionId, isCredentialGeneration } from "../workspace/scoped-connections.js";
import { FOLDER_ACCESS_CAPABILITY, FOLDER_ACCESS_DECISIONS, type FolderAccessDecision } from "../workspace/folder-access.js";
import { FOLDER_GRANTS_CAPABILITY } from "../workspace/folder-grants.js";
import { parseWorkspaceQuestionDecision, workspaceQuestionDecisionMessage, WORKSPACE_QUESTION_DECISIONS_CAPABILITY,
  WORKSPACE_READ_ONLY_RELEASE_CAPABILITY } from "../workspace/question-decisions.js";
import { WORKSPACE_INTERACTION_LIFECYCLE_CAPABILITY, WORKSPACE_QUESTION_WITHDRAWAL_CAPABILITY } from "../workspace/user-interaction.js";
import { WORKSPACE_RATE_LIMIT_WAIT_CAPABILITY } from "../workspace/rate-limit-wait.js";
import { WORKSPACE_PAUSED_CLOSEOUT_CAPABILITY } from "../workspace/paused-closeout.js";
import { withClientLocale } from "../i18n/locale.js";
import { publicErrorData } from "../i18n/errors.js";
import { createServer } from "node:http";
import { parseMessageTimingInput } from "../workspace/message-timing.js";
import type { WorkspaceMcpLaunchProvider } from "../workspace/extension-candidate.js";
import type { ReviewedMcpSource } from "../workspace/extension-review.js";
import { availableRuntimePermissionTiers, isRuntimePermissionTier, NativeEngineUnsupportedError, RuntimeTierUnavailableError, runtimeWriteProtection } from "../agent-runtime/execution-policy.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { LocalWorkspaceHost, WorkspaceArchiveError, WORKSPACE_CONNECTION_RESUME_CAPABILITY, type LocalWorkspaceProviderFactory, type WorkspaceDefaultRuntimeRole, type AgentRoutingHostOptions } from "../workspace/local-host.js";
import { AGENT_BOUNDARIES_CONTRACT, AGENT_BOUNDARY_ERRORS, AgentBoundaryContractError } from "../workspace/agent-boundaries-contract.js";
import { AgentBoundaryTransports, type AgentBoundaryTransport } from "../workspace/agent-boundary-transport.js";
import type { AgentHubDirectory } from "../agent-hub/contracts.js";
import { exact, messageBody, plain, positive, text, UUID } from "../workspace/local-state.js";
import type { ArkAcceptanceSlice } from "../workspace/real-key-provider.js";
import { bindPrivateHaraStateFile, readPrivateStateFileSnapshotSync, removePrivateStateFile, writePrivateStateFileSync } from "../security/private-state.js";
import type { ServeHandle, ServeOpts } from "./server.js";
import { workspaceRequestSource } from "../workspace/request-journal.js";
import type { RuntimeLoginSource, WorkspaceRuntimeInstaller } from "../workspace/runtime-install.js";
import { CREDENTIAL_STORAGE_CAPABILITY, CredentialVaultError, type AsyncCredentialVault, type CredentialStorageDescriptor,
  type CredentialVault } from "../workspace/credential-vault.js";
import { isAgentRuntimeId } from "../agent-runtime/bindings.js";
import type { ExtensionCatalogProvider } from "../workspace/extension-catalog.js";
import type { WorkspaceAgentPersonaInput } from "../workspace/agents.js";
import { MediaImportSessions, parseMediaImportChunk } from "../workspace/media-import.js";
import { offerWorkspaceFileLinkNative, WORKSPACE_FILE_LINK_NATIVE_PREFIX, WORKSPACE_FILE_LINK_NATIVE_STATUS, type WorkspaceFileLinkNativePipe } from "../workspace/file-link-native.js";
import { readWorkspaceFileLinkNativeBody, WORKSPACE_FILE_LINKS_CAPABILITY, workspaceFileLinkReferenceRequest, WorkspaceFileLinkTransport } from "../workspace/file-link-transport.js";
import { FILE_PREVIEW_CAPABILITY } from "../workspace/file-preview-contract.js";
import { readWorkspaceFilePreviewNativeBody, WORKSPACE_FILE_PREVIEW_NATIVE_PREFIX, WorkspaceFilePreviewTransport } from "../workspace/file-preview-transport.js";
import { CONVERSATION_DIAGNOSTICS_CAPABILITY, type ConversationDiagnosticScope } from "../workspace/conversation-diagnostics.js";
import {
  WORKSPACE_CHAT_WORK_CAPABILITY,
  WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY,
  WORKSPACE_CHAT_WORK_WEB_SEARCH_CAPABILITY,
  WORKSPACE_LIVE_WEB_SEARCH_CAPABILITY,
  WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY,
  WORKSPACE_LIVE_SUBTASKS_CAPABILITY,
  workSeq,
  workUuid,
} from "../workspace/chat-work.js";
import { parseReplyTarget, replyUnavailable, WORKSPACE_REPLY_TO_CAPABILITY, WorkspaceReplyUnavailableError } from "../workspace/reply-to.js";
import { isWorkspaceAgentId } from "../workspace/agent-binding.js";
import { WORKSPACE_CLAUDE_OUTCOME_CAPABILITY } from "../workspace/claude-outcome-store.js";
import { WORKSPACE_RUNTIME_ADMISSION_REASONS_CAPABILITY } from "../agent-runtime/failure-envelope.js";

const CAPABILITY = "workspace.local-dev.v2";
function tokenMatches(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string" || !/^[a-f0-9]{64}$/.test(actual) || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function conversationDiagnosticScope(params: Record<string, unknown>): ConversationDiagnosticScope | undefined {
  const hasChannel = Object.hasOwn(params, "channelId");
  const fields = ["workspaceId", "expectedGeneration", "agentId", "sessionId", "runId", "attemptId", ...(hasChannel ? ["channelId"] : [])];
  const channel = hasChannel ? params.channelId : null;
  if (!exact(params, fields)
    || !text(params.workspaceId) || !text(params.agentId)
    || ![params.expectedGeneration, params.sessionId, params.runId, params.attemptId]
      .every(value => typeof value === "string" && UUID.test(value))
    || (channel !== null && (typeof channel !== "string" || !UUID.test(channel)))) return;
  return { workspaceId: params.workspaceId, resourceGeneration: params.expectedGeneration as string, agentId: params.agentId,
    sessionId: params.sessionId as string, runId: params.runId as string, attemptId: params.attemptId as string, channelId: channel };
}
export async function startLocalWorkspaceServe(opts: ServeOpts, input: { root: string; version: string; mode?: "workspace"; hostHome?: string; discoveryHome?: string; legacySourceHome?: string; runtimeLoginHome?: string; credentialVault?: CredentialVault; asyncCredentialVault?: AsyncCredentialVault; credentialStorageDescriptor?: CredentialStorageDescriptor; defaultRuntimeRole?: WorkspaceDefaultRuntimeRole; realKeyFile?: string; realKeySlice?: ArkAcceptanceSlice; allowedOrigins?: readonly string[]; providerFactory?: LocalWorkspaceProviderFactory; extensionCatalog?: ExtensionCatalogProvider; reviewedMcpSources?: () => readonly ReviewedMcpSource[]; mcpReviewHome?: string; mcpLaunchCandidate?: WorkspaceMcpLaunchProvider; runtimeInstallerOptions?: ConstructorParameters<typeof WorkspaceRuntimeInstaller>[1]; backgroundRuntimeDetectionMs?: number; mediaImportIdleMs?: number;
  fileLinksNativePipe?: WorkspaceFileLinkNativePipe;
  agentBoundaries?: { commandControl?: boolean; lifecycleControl?: boolean; routing?: AgentRoutingHostOptions; ownerCredential: string; maxCommandLifetimeMs?: number; externalDirectory?: AgentHubDirectory } }): Promise<ServeHandle> {
  if (opts.host !== "127.0.0.1" || !Number.isSafeInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error("Workspace Dev listens only on explicit IPv4 loopback");
  if (input.agentBoundaries?.lifecycleControl && !input.agentBoundaries.commandControl) throw new AgentBoundaryContractError("AUTHORITY_UNVERIFIED", "lifecycle.bootstrap");
  if (input.agentBoundaries?.routing && !input.agentBoundaries.lifecycleControl) throw new AgentBoundaryContractError("AUTHORITY_UNVERIFIED", "routing.bootstrap");
  const token = opts.token ?? randomBytes(32).toString("hex");
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid Workspace Dev transport token");
  // Separate owner capability supplied only by a trusted native bootstrap. It is never included
  // in the generic transport discovery receipt or returned ServeHandle. CLI defaults stay closed.
  if (input.agentBoundaries?.ownerCredential === token) throw new AgentBoundaryContractError("AUTHORITY_UNVERIFIED", "authority.bootstrap");
  const boundaryTransports = input.agentBoundaries ? new AgentBoundaryTransports(input.agentBoundaries.ownerCredential) : undefined;
  type Client = { id: string; initialized: boolean; credentialEpoch: number; conversationDiagnostics?: boolean; fileLinks?: boolean; chatWork?: boolean; replyTo?: boolean;
    reasoningSummary?: boolean; claudeOutcome?: boolean; runtimeAdmissionReasons?: boolean; boundaryTransport?: AgentBoundaryTransport };
  const origins = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", ...(input.allowedOrigins ?? [])]);
  const dispatch: typeof dispatchMethod = (client, method, params, rpcId, receivedAt) => {
    if (!plain(params)) return Promise.reject(new Error("invalid Workspace RPC parameters"));
    const { clientLocale, ...businessParams } = params;
    return withClientLocale(clientLocale, () => dispatchMethod(client, method, businessParams, rpcId, receivedAt));
  };
  const clients = new Map<WebSocket, Client>();
  let closing = false;
  let nativeFileLinks: ReturnType<typeof offerWorkspaceFileLinkNative>;
  const capability = input.mode === "workspace" ? "workspace.v1" : CAPABILITY;
  const host = new LocalWorkspaceHost(input.root, { boundaryCommandControl: input.agentBoundaries?.commandControl, boundaryLifecycleControl: input.agentBoundaries?.lifecycleControl, boundaryTransports, boundaryRouting: input.agentBoundaries?.routing, boundaryMaxCommandLifetimeMs: input.agentBoundaries?.maxCommandLifetimeMs, boundaryExternalDirectory: input.agentBoundaries?.externalDirectory, mode: input.mode, hostHome: input.hostHome, discoveryHome: input.discoveryHome, legacySourceHome: input.legacySourceHome, runtimeLoginHome: input.runtimeLoginHome, credentialVault: input.credentialVault,
    asyncCredentialVault: input.asyncCredentialVault, credentialStorageDescriptor: input.credentialStorageDescriptor, defaultRuntimeRole: input.defaultRuntimeRole, realKeyFile: input.realKeyFile, realKeySlice: input.realKeySlice, providerFactory: input.providerFactory, extensionCatalog: input.extensionCatalog, reviewedMcpSources: input.reviewedMcpSources, mcpReviewHome: input.mcpReviewHome, mcpLaunchCandidate: input.mcpLaunchCandidate, runtimeInstallerOptions: input.runtimeInstallerOptions, backgroundRuntimeDetectionMs: input.backgroundRuntimeDetectionMs, onChange(event) {
    for (const [client, state] of clients) if (state.initialized && client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ jsonrpc: "2.0", method: "workspace.changed", params: event }));
  }, onLiveTrace(clientId, frame) {
    for (const [socket, state] of clients) if (state.id === clientId && state.initialized && socket.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount > 256 * 1024) return false;
      socket.send(JSON.stringify({ jsonrpc: "2.0", method: "workspace.live-trace", params: frame }));
      return true;
    }
    return false;
  }, onAssistantPreview(clientId, frame) {
    for (const [client, state] of clients) if (state.id === clientId && state.initialized && client.readyState === WebSocket.OPEN) {
      // Only the originating opted-in view; preview is never an initialized-client broadcast.
      if (client.bufferedAmount > 256 * 1024) return false;
      client.send(JSON.stringify({ jsonrpc: "2.0", method: "workspace.assistant.preview", params: frame })); return true;
    }
    return false;
  } });
  await host.initialize();
  const mediaImports = new MediaImportSessions(input.mediaImportIdleMs);
  const fileLinks = new WorkspaceFileLinkTransport(host);
  const filePreviews = new WorkspaceFilePreviewTransport(host,fileLinks,
    ()=>nativeFileLinks?.isCurrent()===true?nativeFileLinks.status.instanceId:undefined,
    owner=>[...clients].some(([socket,state])=>state.id===owner.clientId && state.initialized && state.fileLinks
      && state.credentialEpoch===owner.credentialEpoch && socket.readyState===WebSocket.OPEN));
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store"); response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    if (request.url?.startsWith(WORKSPACE_FILE_PREVIEW_NATIVE_PREFIX)) {
      const native=nativeFileLinks;
      const reject=()=>{if(!response.destroyed){response.writeHead(404);response.end();}};
      if(closing || !native || request.method!=="POST" || !native.accepts(request,true))return reject();
      const action=request.url.slice(WORKSPACE_FILE_PREVIEW_NATIVE_PREFIX.length);
      const pending=new AbortController(), aborted=()=>pending.abort();
      response.once("close",aborted);
      void (async()=>{
        try {
          const body=await readWorkspaceFilePreviewNativeBody(request);
          if(closing || response.destroyed || pending.signal.aborted || !native.accepts(request,true))return reject();
          const result=await filePreviews.native(action,body,pending.signal);
          if(closing || response.destroyed || pending.signal.aborted || !native.accepts(request,true) || !filePreviews.responseCurrent(action,body,result))return reject();
          response.writeHead(200,{"Content-Type":"application/json"});response.end(JSON.stringify(result));
        } catch {reject();}
        finally {response.removeListener("close",aborted);}
      })();
      return;
    }
    if (request.url?.startsWith(WORKSPACE_FILE_LINK_NATIVE_PREFIX)) {
      const native = nativeFileLinks;
      const reject = () => { if (!response.destroyed) { response.writeHead(404); response.end(); } };
      const reply = (body: unknown) => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(body)); };
      if (closing || !native) return reject();
      if (request.method === "GET" && request.url === WORKSPACE_FILE_LINK_NATIVE_STATUS && native.accepts(request)) return reply(native.status);
      if (request.method !== "POST" || !native.accepts(request, true)) return reject();
      const action = request.url.slice(WORKSPACE_FILE_LINK_NATIVE_PREFIX.length);
      void (async () => {
        try {
          const body = await readWorkspaceFileLinkNativeBody(request);
          if (closing || response.destroyed || !native.accepts(request, true)) return reject();
          reply(fileLinks.native(action, body));
        } catch { reject(); }
      })();
      return;
    }
    const match = /^\/workspace-media\/([a-f0-9]{64})(\/path)?$/u.exec(request.url ?? "");
    const authorization = request.headers.authorization;
    if (closing || !match || !authorization?.startsWith("Bearer ") || !tokenMatches(authorization.slice(7), token) || !["GET", "HEAD"].includes(request.method ?? "")) {
      response.writeHead(404); response.end(); return;
    }
    try {
      if (input.agentBoundaries?.commandControl || host.hasProtectedAgentCommands()) throw new Error("Protected media adapter unavailable");
      const media = host.readMedia(match[1]!, request.headers.range, request.method === "HEAD", !!match[2]);
      if (match[2]) { response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify({ path: media.path })); }
      else { response.writeHead(media.status, media.headers); response.end(media.bytes); }
    } catch (error) { response.writeHead(error instanceof RangeError ? 416 : 404); response.end(); }
  });
  const wss = new WebSocketServer({ server, maxPayload: 128 * 1024,
    verifyClient: (info: { origin: string }, done: (allowed: boolean, code?: number, message?: string) => void) => {
      const allowed = !info.origin || origins.has(info.origin); done(allowed, allowed ? undefined : 403, allowed ? undefined : "Forbidden");
    } });
  try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(opts.port, opts.host, resolve); }); }
  catch (error) { wss.close(); server.close(); await host.close(); throw error; }
  const port = (server.address() as { port: number }).port;
  // Private IPC discovery only. Neither stdout logs nor RPC metadata contain this token.
  const receiptFile = bindPrivateHaraStateFile(host.home, [input.mode === "workspace" ? "workspace-runtime" : "workspace-local-dev"], "serve-v2.json");
  const previous = readPrivateStateFileSnapshotSync(receiptFile.path, 4096);
  if (previous) {
    let pid: number | undefined;
    try { const parsed = JSON.parse(previous.text); if (positive(parsed.pid)) pid = parsed.pid; } catch { /* unknown is not dead */ }
    let dead = false; if (pid) { try { process.kill(pid, 0); } catch (error: any) { dead = error?.code === "ESRCH"; } }
    if (!dead) { wss.close(); server.close(); await host.close(); throw new Error("Workspace Dev discovery is already owned or malformed"); }
    removePrivateStateFile(receiptFile.path, previous, receiptFile.directory);
  }
  const receipt = { schemaVersion: 2, instanceId: randomUUID(), pid: process.pid, port, token, capability,
    ...(input.mode === "workspace" ? { executionMode: "workspace" } : input.realKeyFile ? { executionMode: "ark-real-key" } : {}) };
  try { writePrivateStateFileSync(receiptFile, JSON.stringify(receipt) + "\n", { expectedMissing: true }); }
  catch (error) { wss.close(); server.close(); await host.close(); throw error; }
  const ownedReceipt = readPrivateStateFileSnapshotSync(receiptFile.path, 4096)!;
  if (input.fileLinksNativePipe !== undefined) {
    nativeFileLinks = offerWorkspaceFileLinkNative(input.fileLinksNativePipe, host.root, receipt.instanceId, port,
      () => process.platform === "darwin" && input.mode === "workspace" && !input.agentBoundaries && !host.hasProtectedAgentCommands());
  }
  const dispatchMethod = async (client: Client, method: string, params: unknown, rpcId: string | number, receivedAt: number): Promise<unknown> => {
    if (!plain(params)) throw new Error("invalid Workspace RPC parameters");
    if (method === "initialize") {
      // Every reauthentication first retires the old connection authority, including failures.
      boundaryTransports?.disconnect(client.boundaryTransport); client.boundaryTransport = undefined; client.initialized = false; client.credentialEpoch++;
      client.conversationDiagnostics = false;
      client.fileLinks = false;
      client.chatWork = false;
      client.replyTo = false;
      client.reasoningSummary = false;
      client.claudeOutcome = false;
      client.runtimeAdmissionReasons = false;
      host.invalidateFileLinkView(client.id);
      filePreviews.disconnect(client.id);
      fileLinks.disconnect(client.id);
      host.setChatWorkCapability(client.id, false);
      host.setReplyToCapability(client.id, false);
      host.setFolderAccessCapability(client.id, false);
      host.setLiveTraceCapability(client.id, false);
      host.setAssistantPreviewCapability(client.id, false);
      host.setPausedCloseoutCapability(client.id, false);
      if (!tokenMatches(params.token, token)) throw new Error("unauthorized");
      if (params.clientCapabilities !== undefined && (!Array.isArray(params.clientCapabilities) || params.clientCapabilities.length > 32
        || !params.clientCapabilities.every(value => typeof value === "string" && value.length <= 100))) throw new Error("invalid client capabilities");
      if (params.liveTraceReasoningSummary !== undefined && typeof params.liveTraceReasoningSummary !== "boolean")
        throw new Error("invalid Workspace reasoning summary preference");
      client.boundaryTransport = boundaryTransports?.connect(client.id, params.boundaryCredential);
      if (input.agentBoundaries?.commandControl || host.hasProtectedAgentCommands()) host.assertBoundaryTransport(client.boundaryTransport);
      const liveTrace = Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes(WORKSPACE_LIVE_TRACE_CAPABILITY);
      const supportsLiveContent = input.mode === "workspace" && !input.agentBoundaries && !host.hasProtectedAgentCommands();
      client.runtimeAdmissionReasons = supportsLiveContent && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_RUNTIME_ADMISSION_REASONS_CAPABILITY);
      client.claudeOutcome = supportsLiveContent && process.platform !== "win32" && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_CLAUDE_OUTCOME_CAPABILITY);
      host.setLiveTraceCapability(client.id, liveTrace);
      host.setLivePlanCapability(client.id, supportsLiveContent && liveTrace && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_LIVE_PLAN_CAPABILITY));
      host.setLiveWebSearchCapability(client.id, supportsLiveContent && liveTrace && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_LIVE_WEB_SEARCH_CAPABILITY));
      host.setLiveSubtasksCapability(client.id, supportsLiveContent && liveTrace && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_LIVE_SUBTASKS_CAPABILITY));
      client.reasoningSummary = supportsLiveContent && liveTrace && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_PUBLIC_REASONING_CAPABILITY);
      host.setReasoningSummaryEnabled(client.id, client.reasoningSummary && params.liveTraceReasoningSummary === true);
      host.setPausedCloseoutCapability(client.id, Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes(WORKSPACE_PAUSED_CLOSEOUT_CAPABILITY));
      host.setFolderAccessCapability(client.id, Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes(FOLDER_ACCESS_CAPABILITY));
      host.setAssistantPreviewCapability(client.id, Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes("workspace.assistant-preview.v1"));
      host.setExtensionClientCapability(client.id, Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes("workspace.extensions.manager.v1"));
      host.setExtensionOwnerReviewCapability(client.id, Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes("workspace.extensions.owner-review.v1"));
      client.initialized = true;
      const mode = host.modelMode();
      const supportsDiagnostics = host.supportsConversationDiagnostics();
      client.conversationDiagnostics = supportsDiagnostics && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(CONVERSATION_DIAGNOSTICS_CAPABILITY);
      client.fileLinks = Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes(WORKSPACE_FILE_LINKS_CAPABILITY)
        && nativeFileLinks?.isCurrent() === true && fileLinks.attach(params.fileLinkBindingId, client.id);
      const previewFormats=client.fileLinks?filePreviews.attach(params.fileLinkBindingId,client.id,client.credentialEpoch,params.clientCapabilities,params.filePreviewFormats):[];
      client.chatWork = supportsLiveContent && host.supportsChatWork() && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_CHAT_WORK_CAPABILITY);
      const chatWorkCommands = client.chatWork && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY);
      const chatWorkWebSearch = client.chatWork && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_CHAT_WORK_WEB_SEARCH_CAPABILITY);
      const chatWorkSubtasks = client.chatWork && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY);
      host.setChatWorkCapability(client.id, client.chatWork, chatWorkCommands, chatWorkWebSearch, chatWorkSubtasks);
      client.replyTo = supportsLiveContent && host.supportsReplyTo() && Array.isArray(params.clientCapabilities)
        && params.clientCapabilities.includes(WORKSPACE_REPLY_TO_CAPABILITY);
      host.setReplyToCapability(client.id, client.replyTo);
      const initialized = { name: "hara", version: input.version, protocol: 1, provider: input.mode === "workspace" ? "workspace" : mode.syntheticOnly ? "synthetic" : "openai",
        model: mode.budget?.model ?? (input.mode === "workspace" ? "workspace-selected" : "hara-synthetic-v1"), cwd: host.project,
        instanceId: receipt.instanceId,
        ...(input.mode === "workspace" ? { credentialStorage: host.credentialStorageSnapshot() } : {}),
        runtimePlatform: { writeProtection: runtimeWriteProtection(), permissionTiers: availableRuntimePermissionTiers() }, capabilities: [capability, ...(boundaryTransports ? ["workspace.agent-boundaries.authority.v1"] : []), ...(input.agentBoundaries?.commandControl ? ["workspace.agent-command-control.v1", "workspace.agent-command-receipt-lookup.v1"] : [WORKSPACE_QUESTION_DECISIONS_CAPABILITY, WORKSPACE_READ_ONLY_RELEASE_CAPABILITY]), ...(input.agentBoundaries?.lifecycleControl ? ["workspace.agent-lifecycle.v1"] : []), ...(input.agentBoundaries?.routing ? ["workspace.agent-routing.v1"] : []), "workspace.extensions.v1", "workspace.extensions.manager.v1", "workspace.extensions.owner-review.v1", "workspace.user-interaction.v1", "workspace.interaction.v2", WORKSPACE_INTERACTION_LIFECYCLE_CAPABILITY, WORKSPACE_RATE_LIMIT_WAIT_CAPABILITY, WORKSPACE_QUESTION_WITHDRAWAL_CAPABILITY, WORKSPACE_PAUSED_CLOSEOUT_CAPABILITY, "workspace.chat-recovery.v1", "workspace.local-channels.v1", "workspace.local-channels.peer.v1", "workspace.channel-pass.v1", "workspace.channel-queue.v1", "workspace.channel-autonomy.v1", "workspace.colleague-schedules.v1", "workspace.runtime-login-effort.v1", "workspace.runtime-form.v1", "workspace.default-runtime.v1", "workspace.onboarding.v1", "workspace.agents.create-batch.v1", "workspace.media.v1", "workspace.media.states.v1", "workspace.media.import.v1", "workspace.i18n.v1", "workspace.agents.archive.v1", "workspace.agents.appearance.v1", "workspace.runtime-proxy.v1", "workspace.runtime-stage-events.v1", WORKSPACE_LIVE_TRACE_CAPABILITY, "workspace.message-timing.v1", "workspace.assistant-preview.v1","workspace.native-session.v1","workspace.runtime-permissions.v1", WORKSPACE_NATIVE_ZERO_CONNECTION_CAPABILITY, WORKSPACE_PROVIDER_OUTCOME_CAPABILITY, ...(input.mode === "workspace" ? ["workspace.connection-models.v1", "workspace.connection-catalog.v1", WORKSPACE_CONNECTION_PROBE_CAPABILITY, WORKSPACE_CONNECTION_RESPONSES_CAPABILITY, ...(!input.agentBoundaries?.commandControl ? [WORKSPACE_CONNECTION_RESUME_CAPABILITY] : []), CREDENTIAL_STORAGE_CAPABILITY, ...(process.platform === "darwin" && !input.agentBoundaries?.commandControl ? [FOLDER_GRANTS_CAPABILITY, FOLDER_ACCESS_CAPABILITY] : [])] : []), ...(input.realKeyFile ? ["workspace.real-key-slice.v1"] : [])], workspace: host.list(), ...mode };
      if (supportsDiagnostics) initialized.capabilities.push(CONVERSATION_DIAGNOSTICS_CAPABILITY);
      if (supportsLiveContent) initialized.capabilities.push(WORKSPACE_PUBLIC_REASONING_CAPABILITY, WORKSPACE_LIVE_PLAN_CAPABILITY, WORKSPACE_LIVE_WEB_SEARCH_CAPABILITY);
      if (supportsLiveContent && liveTrace && Array.isArray(params.clientCapabilities) && params.clientCapabilities.includes(WORKSPACE_LIVE_SUBTASKS_CAPABILITY)) {
        initialized.capabilities.push(WORKSPACE_LIVE_SUBTASKS_CAPABILITY);
      }
      if (client.fileLinks) initialized.capabilities.push(WORKSPACE_FILE_LINKS_CAPABILITY);
      if (previewFormats.length) initialized.capabilities.push(FILE_PREVIEW_CAPABILITY);
      if (client.chatWork) initialized.capabilities.push(WORKSPACE_CHAT_WORK_CAPABILITY);
      if (chatWorkCommands) initialized.capabilities.push(WORKSPACE_CHAT_WORK_COMMANDS_CAPABILITY);
      if (chatWorkWebSearch) initialized.capabilities.push(WORKSPACE_CHAT_WORK_WEB_SEARCH_CAPABILITY);
      if (client.replyTo) initialized.capabilities.push(WORKSPACE_REPLY_TO_CAPABILITY);
      if (chatWorkSubtasks) initialized.capabilities.push(WORKSPACE_CHAT_WORK_SUBTASKS_CAPABILITY);
      if (client.claudeOutcome) initialized.capabilities.push(WORKSPACE_CLAUDE_OUTCOME_CAPABILITY);
      if (client.runtimeAdmissionReasons) initialized.capabilities.push(WORKSPACE_RUNTIME_ADMISSION_REASONS_CAPABILITY);
      return previewFormats.length?{...initialized,filePreviewFormats:previewFormats}:initialized;
    }
    if (!client.initialized) throw new Error("unauthorized");
    if (input.agentBoundaries?.commandControl || host.hasProtectedAgentCommands()) {
      host.assertBoundaryTransport(client.boundaryTransport);
      if (method.startsWith("workspace.update.")) throw new AgentBoundaryContractError("RUNTIME_UNSUPPORTED", "control.maintenance");
    }
    const fields = (allowed: readonly string[]) => { if (!exact(params, allowed)) throw new Error("unsupported Workspace RPC fields"); };
    if (method === "workspace.live-trace.reasoning-summary.set") {
      fields(["enabled"]);
      if (!client.reasoningSummary || typeof params.enabled !== "boolean") throw new Error("Workspace reasoning summary unavailable");
      return { enabled: host.setReasoningSummaryEnabled(client.id, params.enabled) };
    }
    if (method === "workspace.file-links.references") {
      const requested = client.fileLinks && nativeFileLinks?.isCurrent() && workspaceFileLinkReferenceRequest(params);
      if (requested) {
        try {
          const references=host.fileLinkReferences(client.id,requested.scope,requested.source);
          const preview=filePreviews.owner(client.id,client.credentialEpoch);
          if(preview) {
            try {
              const previewCandidates=host.filePreviewCandidates(preview.owner,requested.scope,requested.source,preview.formats);
              if(previewCandidates.length)return {references,previewCandidates};
            } catch { /* Preview admission cannot change the old P2 response. */ }
          }
          return {references};
        } catch { /* The caller does not receive Host or filesystem details. */ }
      }
      return { references: [] };
    }
    if (method === "workspace.chat-work.read") {
      const { historyIndex, ...identity } = params;
      if (!client.chatWork || Object.hasOwn(params, "channelId") || typeof historyIndex !== "number"
        || !Number.isSafeInteger(historyIndex) || historyIndex < 0 || historyIndex >= 4000) return null;
      const scope = conversationDiagnosticScope(identity);
      const work=scope?host.conversationWork(client.id,{...scope,historyIndex},Boolean(client.fileLinks && nativeFileLinks?.isCurrent())):null;
      const preview=filePreviews.owner(client.id,client.credentialEpoch);
      if(work && preview) {
        // The original Work DTO is validated before this opt-in metadata projection.
        // Old clients never receive a new key; the Desk preview adapter demultiplexes.
        const tools=work.tools.map(tool=>{
          const previewCandidate=tool.ref?host.filePreviewWorkCandidate(preview.owner,work.attemptId,tool.endSeq,preview.formats):undefined;
          return previewCandidate?{...tool,previewCandidate}:tool;
        });
        return {...work,tools};
      }
      return work;
    }
    if (method === "workspace.chat-work.reference") {
      if (!client.chatWork || !client.fileLinks || nativeFileLinks?.isCurrent() !== true ||
        !exact(params, ["attemptId", "kind", "index"]) || params.kind !== "tool" || !workUuid(params.attemptId) || !workSeq(params.index)) return null;
      const referenceId = host.chatWorkReference(client.id, params.attemptId, params.index);
      return referenceId ? { referenceId } : null;
    }
    const readDiagnostic = method === "workspace.conversation-diagnostics.read";
    const exportArchive = method === "workspace.runtime.diagnostics.export" && host.supportsConversationDiagnostics();
    if (readDiagnostic || exportArchive) {
      const scope = exportArchive || client.conversationDiagnostics ? conversationDiagnosticScope(params) : undefined;
      const result = scope && await host.conversationDiagnostic(client.id, scope);
      if (readDiagnostic)
        return result ? { state: "available", record: result.record } : { state: "unavailable" };
      if (!result) throw new Error("Conversation diagnostic unavailable");
      return result.receipt;
    }
    const credentialEpoch = client.credentialEpoch;
    const credentialRequest = { clientId: client.id, assertCurrent() {
      if (closing || !client.initialized || client.credentialEpoch !== credentialEpoch) throw new Error("unauthorized");
      if (input.agentBoundaries?.commandControl || host.hasProtectedAgentCommands()) host.assertBoundaryTransport(client.boundaryTransport);
    } };
    if (["workspace.session.replyIndex.prepare", "workspace.session.replyPreview", "workspace.session.replyExportProjection"].includes(method)) {
      // All negative reference lookups share a fixed shape and response floor. No disk lookup
      // in another Workspace, and no error text, ID, author, or path from a failed read.
      const started = performance.now();
      const extra = method === "workspace.session.replyIndex.prepare" ? []
        : method === "workspace.session.replyPreview" ? ["epoch", "messageId"] : ["epoch", "historyStart"];
      let result: ReturnType<typeof host.prepareReplyIndex> | ReturnType<typeof host.replyPreview> | ReturnType<typeof host.replyExportProjection> = replyUnavailable();
      try {
        if (client.replyTo && exact(params, ["workspaceId", "expectedGeneration", "agentId", "sessionId", "expectedConversationRevision", ...extra])
          && text(params.workspaceId) && typeof params.expectedGeneration === "string" && UUID.test(params.expectedGeneration)
          && isWorkspaceAgentId(params.agentId) && typeof params.sessionId === "string" && UUID.test(params.sessionId)
          && Number.isSafeInteger(params.expectedConversationRevision) && Number(params.expectedConversationRevision) >= 0) {
          credentialRequest.assertCurrent();
          const scope = { workspaceId: params.workspaceId, expectedGeneration: params.expectedGeneration, agentId: params.agentId,
            sessionId: params.sessionId, expectedConversationRevision: Number(params.expectedConversationRevision) };
          if (method === "workspace.session.replyIndex.prepare") result = host.prepareReplyIndex(client.id, scope);
          else if (method === "workspace.session.replyPreview") {
            const target = parseReplyTarget({ sessionId: params.sessionId, epoch: params.epoch, messageId: params.messageId });
            if (target) result = host.replyPreview(client.id, scope, target);
          } else if (typeof params.epoch === "string" && UUID.test(params.epoch) && Number.isSafeInteger(params.historyStart) && Number(params.historyStart) >= 0)
            result = host.replyExportProjection(client.id, scope, params.epoch, Number(params.historyStart));
          credentialRequest.assertCurrent();
        }
      } catch { result = replyUnavailable(); }
      if (result.state === "unavailable") {
        const remaining = 25 - (performance.now() - started);
        if (remaining > 0) await new Promise<void>(resolve => setTimeout(resolve, remaining));
      }
      return result;
    }
    if (method === "workspace.credentialStorage.get") {
      fields([]);
      if (input.mode !== "workspace") throw new Error("Credential storage requires Workspace mode");
      return host.credentialStorageSnapshot();
    }
    if (method === "workspace.message-timing.clock") { fields([]); return { hostAtMs: performance.now() }; }
    if (method === "workspace.list") { fields([]); return host.list(); }
    if (method === "workspace.create") { fields(["label", "expectedRevision"]); if (!text(params.label, 80) || !positive(params.expectedRevision)) throw new Error("invalid Workspace creation"); return host.createWorkspace(params.label, params.expectedRevision); }
    if (method === "workspace.preferences.get") { fields([]); return host.getPreferences(); }
    if (method === "workspace.preferences.set") { fields(["expectedRevision", ...["theme", "executionDetails", "collapseDetails", "alwaysShowTimingDiagnostics", "updates"].filter(key => Object.hasOwn(params, key))]); return host.setPreferences(params.theme, params.expectedRevision as number, params); }
    if (method === "workspace.activity") { fields([]); return host.activity(); }
    if (method === "workspace.update.prepare") { fields(["approved"]); if (params.approved !== true) throw new Error("Explicit restart approval required"); return host.prepareUpdate(client.id); }
    if (method === "workspace.update.release") { fields(["id"]); if (!text(params.id)) throw new Error("Invalid update lease"); host.releaseUpdate(client.id, params.id); return { released: true }; }
    if (method.startsWith("workspace.boundaries.")) {
      // Authenticate the actual connection before any Workspace lookup, parser or metadata read.
      host.assertBoundaryTransport(client.boundaryTransport);
      if (!text(params.workspaceId) || (method !== "workspace.boundaries.linkExternal" && !method.startsWith("workspace.boundaries.routing.") && !text(params.agentId))) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "authority.request");
      const workspaceId = params.workspaceId;
      if (method === "workspace.boundaries.get") {
        fields(["workspaceId", "agentId"]); return host.agentBoundaryView(client.boundaryTransport, workspaceId, params.agentId as string);
      }
      host.assertGeneration(workspaceId, params.expectedGeneration);
      if (method.startsWith("workspace.boundaries.routing.")) {
        if (!input.agentBoundaries?.routing) throw new AgentBoundaryContractError("RUNTIME_UNSUPPORTED", "routing.bootstrap");
        const common = ["workspaceId", "expectedGeneration"];
        if (method === "workspace.boundaries.routing.initialize") {
          fields([...common, "agentId"]); if (!text(params.agentId)) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "routing.manager");
          return host.initializeAgentRouting(client.boundaryTransport, workspaceId, params.agentId);
        }
        if (method === "workspace.boundaries.routing.directory") {
          fields([...common, "channelId"]); if (!text(params.channelId)) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "routing.channel");
          return host.agentRoutingDirectory(client.boundaryTransport, workspaceId, params.channelId);
        }
        if (method === "workspace.boundaries.routing.get") {
          fields([...common, "channelId", "workItemId"]); if (!text(params.channelId) || !text(params.workItemId)) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "routing.workItem");
          return host.agentRoutingProjection(client.boundaryTransport, workspaceId, params.channelId, params.workItemId);
        }
        if (method === "workspace.boundaries.routing.submit") {
          fields([...common, "input"]); return host.submitAgentRouting(client.id, client.boundaryTransport, workspaceId, params.input);
        }
        throw new AgentBoundaryContractError("INVALID_DOCUMENT", "routing.method");
      }
      if (method.startsWith("workspace.boundaries.lifecycle.")) {
        if (!input.agentBoundaries?.lifecycleControl) throw new AgentBoundaryContractError("RUNTIME_UNSUPPORTED", "lifecycle.bootstrap");
        const common = ["workspaceId", "expectedGeneration", "agentId"];
        if (method === "workspace.boundaries.lifecycle.get") {
          fields(common); return host.agentLifecycleStatus(client.boundaryTransport, workspaceId, params.agentId as string);
        }
        if (method === "workspace.boundaries.lifecycle.reconcile") {
          fields(common); return host.reconcileAgentLifecycle(client.boundaryTransport, workspaceId, params.agentId as string);
        }
        if (method === "workspace.boundaries.lifecycle.history.archive") {
          fields([...common, "maximum"]); if (!Number.isSafeInteger(params.maximum) || Number(params.maximum) < 1 || Number(params.maximum) > 8) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "lifecycle.archiveLimit");
          return host.archiveAgentLifecycleHistory(client.boundaryTransport, workspaceId, params.agentId as string, params.maximum as number);
        }
        if (method === "workspace.boundaries.lifecycle.recovery.draft") {
          fields([...common, "input"]); return host.draftAgentLifecycleRecovery(client.boundaryTransport, workspaceId, params.agentId as string,
            params.input as Parameters<LocalWorkspaceHost["draftAgentLifecycleRecovery"]>[3]);
        }
        if (method === "workspace.boundaries.lifecycle.recovery.submit") {
          fields([...common, "recovery", "command", "message"]);
          if (!plain(params.recovery) || params.recovery.agentId !== params.agentId || !plain(params.command) || params.command.agentId !== params.agentId || !messageBody(params.message))
            throw new AgentBoundaryContractError("INVALID_DOCUMENT", "lifecycle.recovery");
          return host.submitAgentLifecycleRecovery(client.id, client.boundaryTransport, workspaceId, params.agentId as string, params.recovery, params.command, { message: params.message });
        }
        throw new AgentBoundaryContractError("INVALID_DOCUMENT", "lifecycle.method");
      }
      if (method === "workspace.boundaries.control.initialize") {
        fields(["workspaceId", "expectedGeneration", "agentId"]); return host.initializeAgentCommandControl(client.boundaryTransport, workspaceId, params.agentId as string);
      }
      if (method === "workspace.boundaries.control.submit") {
        fields(["workspaceId", "expectedGeneration", "agentId", "command", ...["message", "proposal"].filter(key => Object.hasOwn(params, key))]);
        if (!plain(params.command) || params.command.agentId !== params.agentId || params.message !== undefined && !messageBody(params.message)) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "control.request");
        return host.submitAgentBoundaryCommand(client.id, client.boundaryTransport, workspaceId, params.agentId as string, params.command,
          { ...(Object.hasOwn(params, "message") ? { message: params.message as string } : {}), ...(Object.hasOwn(params, "proposal") ? { proposal: params.proposal } : {}) });
      }
      if (method === "workspace.boundaries.control.lookup") {
        fields(["workspaceId", "expectedGeneration", "agentId", "commandId"]);
        if (!text(params.commandId)) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "control.request");
        return host.agentCommandReceiptLookup(client.boundaryTransport, workspaceId, params.agentId as string, params.commandId);
      }
      if (method === "workspace.boundaries.control.receipt") {
        fields(["workspaceId", "expectedGeneration", "agentId", "commandId"]);
        if (!text(params.commandId)) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "control.request");
        return host.agentCommandReceipt(client.boundaryTransport, workspaceId, params.agentId as string, params.commandId);
      }
      if (method === "workspace.boundaries.control.audit.ack") {
        fields(["workspaceId", "expectedGeneration", "agentId", "eventIds"]);
        return host.acknowledgeAgentCommandAudit(client.boundaryTransport, workspaceId, params.agentId as string, params.eventIds);
      }
      if (method === "workspace.boundaries.control.reconcile") {
        fields(["workspaceId", "expectedGeneration", "agentId"]);
        return host.reconcileAgentCommandObservations(client.boundaryTransport, workspaceId, params.agentId as string);
      }
      if (method === "workspace.boundaries.control.inspect" || method === "workspace.boundaries.control.audit") {
        fields(["workspaceId", "expectedGeneration", "agentId"]);
        return method.endsWith(".audit") ? host.agentCommandAudit(client.boundaryTransport, workspaceId, params.agentId as string)
          : host.agentCommandStatus(client.boundaryTransport, workspaceId, params.agentId as string);
      }
      if (method === "workspace.boundaries.prepareProject") {
        fields(["workspaceId", "expectedGeneration", "agentId"]); return host.prepareAgentBoundaryProject(client.boundaryTransport, workspaceId, params.agentId as string);
      }
      if (method === "workspace.boundaries.configure") {
        fields(["workspaceId", "expectedGeneration", "agentId", "expectedRevision", "duty", "boundary", "rights"]);
        return host.configureAgentBoundary(client.boundaryTransport, workspaceId, params.agentId as string,
          { expectedRevision: params.expectedRevision, duty: params.duty, boundary: params.boundary, rights: params.rights });
      }
      if (method === "workspace.boundaries.linkExternal") {
        fields(["workspaceId", "expectedGeneration", "expectedRevision", "externalAgentId", "instanceId", "agentId", "resourceId"]);
        return host.linkAgentBoundaryExecutor(client.boundaryTransport, workspaceId,
          { expectedRevision: params.expectedRevision, externalAgentId: params.externalAgentId, instanceId: params.instanceId, agentId: params.agentId, resourceId: params.resourceId });
      }
      if (method === "workspace.boundaries.draft") {
        fields(["workspaceId", "expectedGeneration", "agentId", "commandId", "rootRequestId", "operation", "lifetimeMs"]);
        return host.draftAgentBoundaryCommand(client.boundaryTransport, workspaceId, params.agentId as string,
          { commandId: params.commandId, rootRequestId: params.rootRequestId, operation: params.operation, lifetimeMs: params.lifetimeMs });
      }
      if (method === "workspace.boundaries.check") {
        fields(["workspaceId", "expectedGeneration", "agentId", "command"]);
        if (!plain(params.command) || params.command.agentId !== params.agentId) throw new AgentBoundaryContractError("INVALID_DOCUMENT", "authority.target");
        return host.checkAgentBoundaryCommand(client.boundaryTransport, workspaceId, params.command);
      }
      throw new AgentBoundaryContractError("INVALID_DOCUMENT", "authority.method");
    }
    const workspaceId = params.workspaceId;
    if (!text(workspaceId)) throw new Error("Workspace must be explicit");
    if (host.agentCommandProtectionActive(workspaceId)) {
      // Legacy mutations and private projections need reviewed C4/C10/C12 adapters. Default deny.
      if (!["workspace.snapshot", "workspace.session.receipt"].includes(method)) throw new AgentBoundaryContractError("RUNTIME_UNSUPPORTED", "control.legacyEntry");
      if (!text(params.agentId)) throw new AgentBoundaryContractError("AUTHORIZATION_DENIED", "control.privateRead");
      const view = host.agentBoundaryView(client.boundaryTransport, workspaceId, params.agentId);
      if (!view.current || !view.policy?.rights.privateRead) throw new AgentBoundaryContractError("AUTHORIZATION_DENIED", "control.privateRead");
    }
    if (method === "workspace.select" || method === "workspace.settings.select") {
      fields(["workspaceId", "expectedRevision"]);
      if (!positive(params.expectedRevision)) throw new Error("invalid Workspace selection");
      host.select(client.id, workspaceId, params.expectedRevision, method === "workspace.settings.select");
      return host.snapshot(workspaceId, undefined, client.id, false, client.claudeOutcome, client.runtimeAdmissionReasons);
    }
    if (method === "workspace.snapshot") {
      fields(["workspaceId", "agentId"]);
      if (params.agentId !== null && !text(params.agentId)) throw new Error("invalid Agent selection");
      return host.snapshot(workspaceId, typeof params.agentId === "string" ? params.agentId : undefined,
        client.id, client.fileLinks && nativeFileLinks?.isCurrent(), client.claudeOutcome, client.runtimeAdmissionReasons);
    }
    if (method === "workspace.media.import") {
      // Chunked so each frame stays under maxPayload. Any refusal, including a stale generation, drops what was staged.
      fields(["workspaceId", "expectedGeneration", "importId", "mime", "index", "total", "bytes", "chunkBase64"]);
      try {
        host.assertGeneration(workspaceId, params.expectedGeneration);
        const image = mediaImports.accept(client.id, parseMediaImportChunk(params));
        if (!image) return { received: (params.index as number) + 1 };
        return host.importMedia(workspaceId, image.mime, image.bytes);
      } catch (error) {
        mediaImports.discard(client.id);
        throw error;
      }
    }
    if (method === "workspace.connection.catalog") {
      if (input.mode !== "workspace") throw new Error("Connection catalog requires Workspace mode");
      const optional = ["providerId", "documentedRef", "query", "cursor", "limit"].filter(key => Object.hasOwn(params, key));
      fields(["workspaceId", "expectedGeneration", ...optional]);
      return host.connectionCatalog(workspaceId, params.expectedGeneration, {
        ...(Object.hasOwn(params, "providerId") ? { providerId: params.providerId } : {}),
        ...(Object.hasOwn(params, "documentedRef") ? { documentedRef: params.documentedRef } : {}),
        ...(Object.hasOwn(params, "query") ? { query: params.query } : {}),
        ...(Object.hasOwn(params, "cursor") ? { cursor: params.cursor } : {}),
        ...(Object.hasOwn(params, "limit") ? { limit: params.limit } : {}),
      });
    }
    host.assertGeneration(workspaceId, params.expectedGeneration);
    if (method === "workspace.folder-access.respond") {
      const change = params.decision === "change_folder";
      fields(["workspaceId", "expectedGeneration", "agentId", "runId", "requestId", "decision", ...(change ? ["path"] : [])]);
      if (!text(params.agentId) || typeof params.runId !== "string" || !UUID.test(params.runId)
        || typeof params.requestId !== "string" || !UUID.test(params.requestId)
        || !FOLDER_ACCESS_DECISIONS.some(decision => decision === params.decision)
        || change && !text(params.path, 4096)) throw new Error("Invalid Workspace folder decision");
      credentialRequest.assertCurrent();
      return host.respondFolderAccess(client.id, workspaceId, params.agentId, params.runId, params.requestId,
        params.decision as FolderAccessDecision, change ? params.path as string : undefined);
    }
    if (["workspace.folder-grants.list", "workspace.folder-grants.register", "workspace.folder-grants.remove"].includes(method)) {
      const common = ["workspaceId", "expectedGeneration", "agentId", "agentEpoch"];
      if (!text(params.agentId) || !positive(params.agentEpoch)) throw new Error("Invalid Workspace folder view");
      credentialRequest.assertCurrent();
      if (method === "workspace.folder-grants.list") {
        fields(common);
        return host.folderGrants(client.id, workspaceId, params.agentId, params.agentEpoch);
      }
      const register = method === "workspace.folder-grants.register";
      fields([...common, "expectedRevision", "confirmed", register ? "path" : "grantId"]);
      if (params.confirmed !== true || !positive(params.expectedRevision)) throw new Error("Explicit Workspace folder confirmation required");
      if (register && text(params.path, 4096)) return host.folderGrants(client.id, workspaceId, params.agentId, params.agentEpoch,
        { kind: "register", path: params.path, expectedRevision: params.expectedRevision });
      if (!register && typeof params.grantId === "string" && UUID.test(params.grantId)) return host.folderGrants(client.id, workspaceId, params.agentId,
        params.agentEpoch, { kind: "remove", grantId: params.grantId, expectedRevision: params.expectedRevision });
      throw new Error("Invalid Workspace folder selection");
    }
    if (method === "workspace.rename") { fields(["workspaceId", "expectedGeneration", "label", "expectedRevision"]);
      if (!text(params.label, 80) || !positive(params.expectedRevision)) throw new Error("Invalid Workspace rename");
      return host.renameWorkspace(workspaceId, params.label, params.expectedRevision); }
    if (method === "workspace.media.register" || method === "workspace.media.describe") {
      fields(["workspaceId", "expectedGeneration", "path"]); if (!text(params.path, 4096)) throw new Error("Invalid Workspace media path");
      return host.registerMedia(workspaceId, params.path, method === "workspace.media.describe", client.id);
    }
    if (method === "workspace.session.paint") {
      fields(["workspaceId", "expectedGeneration", "agentId", "sessionId", "runId", "attemptId", "timing"]);
      const timing = parseMessageTimingInput(params.timing);
      if (!text(params.agentId) || ![params.sessionId, params.runId, params.attemptId].every(value => typeof value === "string" && UUID.test(value)) || !timing) throw new Error("Invalid message paint metadata");
      return host.recordMessagePaint(client.id, workspaceId, params.agentId, params.sessionId as string, params.runId as string, params.attemptId as string, timing);
    }
    if (method === "workspace.runtime.diagnostics.export") {
      fields(["workspaceId", "expectedGeneration", "agentId", "sessionId", "runId", "attemptId"]);
      if (!text(params.agentId) || ![params.sessionId, params.runId, params.attemptId].every(value => typeof value === "string" && UUID.test(value)))
        throw new Error("Invalid Runtime diagnostic identity");
      return host.exportRuntimeDiagnostic(workspaceId, params.agentId, params.sessionId as string, params.runId as string, params.attemptId as string);
    }
    if (method === "workspace.channels.list") { fields(["workspaceId", "expectedGeneration"]); return host.listChannels(workspaceId); }
    if (method === "workspace.channels.create" || method === "workspace.channels.update") {
      fields(["workspaceId", "expectedGeneration", "channelId", "name", "memberIds", "expectedRevision",
        ...(method.endsWith(".update") && Object.hasOwn(params, "autonomy") ? ["autonomy"] : [])]);
      if (typeof params.channelId !== "string" || !UUID.test(params.channelId) || !text(params.name, 80)) throw new Error("invalid local channel");
      return method.endsWith(".create") ? host.createChannel(client.id, workspaceId, params.channelId, params.name, params.memberIds, params.expectedRevision as number)
        : host.updateChannel(client.id, workspaceId, params.channelId, params.name, params.memberIds, params.expectedRevision as number, params.autonomy);
    }
    if (["workspace.channels.select", "workspace.channels.snapshot", "workspace.channels.cancel", "workspace.channels.resumeQueue", "workspace.channels.clearQueue"].includes(method)) {
      fields(["workspaceId", "expectedGeneration", "channelId"]);
      if (typeof params.channelId !== "string" || !UUID.test(params.channelId)) throw new Error("invalid local channel");
      if (method.endsWith(".resumeQueue")) return host.resumeChannelQueue(client.id, workspaceId, params.channelId);
      if (method.endsWith(".clearQueue")) return host.clearChannelQueue(client.id, workspaceId, params.channelId);
      if (method.endsWith(".select")) return host.selectChannel(client.id, workspaceId, params.channelId);
      if (method.endsWith(".cancel")) { host.cancelChannel(client.id, workspaceId, params.channelId); return { state: "draining" }; }
      return host.channelSnapshot(workspaceId, params.channelId, client.id);
    }
    if (method === "workspace.session.pause-question" || method === "workspace.channels.pause-question") {
      const channel = method.startsWith("workspace.channels.");
      fields(["workspaceId", "expectedGeneration", "agentId", "questionId", ...(channel ? ["channelId"] : [])]);
      if (!text(params.agentId) || typeof params.questionId !== "string" || !UUID.test(params.questionId)
        || (channel && (typeof params.channelId !== "string" || !UUID.test(params.channelId)))) throw new Error("invalid pending question pause");
      return host.pauseUserQuestion(client.id, workspaceId, params.agentId, params.questionId, channel ? params.channelId as string : undefined);
    }
    if (method === "workspace.session.answer-async" || method === "workspace.channels.answer-async") {
      const channel = method.startsWith("workspace.channels.");
      fields(["workspaceId", "expectedGeneration", "agentId", "questionId", "message", ...(channel ? ["channelId"] : [])]);
      if (!text(params.agentId) || typeof params.questionId !== "string" || !UUID.test(params.questionId) || !messageBody(params.message, 2000)
        || (channel && (typeof params.channelId !== "string" || !UUID.test(params.channelId)))) throw new Error("invalid async question answer");
      return host.answerAsyncQuestion(client.id, workspaceId, params.agentId, params.questionId, params.message, channel ? params.channelId as string : undefined);
    }
    if (method === "workspace.channels.answer") {
      fields(["workspaceId", "expectedGeneration", "channelId", "agentId", "questionId", "message", "requestId"]);
      if (typeof params.channelId !== "string" || !UUID.test(params.channelId) || !text(params.agentId)
        || typeof params.questionId !== "string" || !UUID.test(params.questionId) || !messageBody(params.message)
        || typeof params.requestId !== "string" || !UUID.test(params.requestId)) throw new Error("invalid channel user answer");
      return host.answerChannel(client.id, workspaceId, params.channelId, params.agentId, params.questionId, params.message, params.requestId);
    }
    if (method === "workspace.channels.send") {
      fields(["workspaceId", "expectedGeneration", "channelId", "message", "requestId", "recipientIds"]);
      if (typeof params.channelId !== "string" || !UUID.test(params.channelId) || !messageBody(params.message) || typeof params.requestId !== "string" || !UUID.test(params.requestId)) throw new Error("invalid local channel message");
      return host.sendChannel(client.id, workspaceId, params.channelId, params.message, params.requestId, params.recipientIds);
    }
    if (method === "workspace.channels.receipt") {
      fields(["workspaceId", "expectedGeneration", "channelId", "requestId"]);
      if (typeof params.channelId !== "string" || !UUID.test(params.channelId) || typeof params.requestId !== "string" || !UUID.test(params.requestId)) throw new Error("invalid local channel receipt");
      return host.channelReceipt(workspaceId, params.channelId, params.requestId);
    }
    if (method === "workspace.extensions.review.list") { fields(["workspaceId", "expectedGeneration"]); return host.mcpOwnerReviews(client.id, workspaceId); }
    if (method === "workspace.extensions.review.cancel") {
      fields(["workspaceId", "expectedGeneration", "recordId"]); if (!text(params.recordId, 80)) throw new Error("Invalid review record");
      return host.cancelMcpOwnerReview(client.id, workspaceId, params.recordId);
    }
    if (method === "workspace.extensions.review.describe") {
      fields(["workspaceId", "expectedGeneration", "recordId"]); if (!text(params.recordId, 80)) throw new Error("Invalid review record");
      return host.describeMcpOwnerReview(client.id, workspaceId, params.recordId);
    }
    if (["workspace.extensions.review.inspect", "workspace.extensions.review.approve", "workspace.extensions.review.revoke"].includes(method)) {
      fields(["workspaceId", "expectedGeneration", "recordId", "confirmed"]);
      if (!text(params.recordId, 80) || typeof params.confirmed !== "boolean") throw new Error("Invalid review decision");
      if (method.endsWith(".inspect")) return host.inspectMcpOwnerReview(client.id, workspaceId, params.recordId, params.confirmed);
      if (method.endsWith(".approve")) return host.approveMcpOwnerReview(client.id, workspaceId, params.recordId, params.confirmed);
      return host.revokeMcpOwnerReview(client.id, workspaceId, params.recordId, params.confirmed);
    }
    if (method === "workspace.extensions.list") {
      fields(["workspaceId", "expectedGeneration"]); return host.workspaceExtensions(workspaceId);
    }
    if (method === "workspace.extensions.describe") {
      fields(["workspaceId", "expectedGeneration", "sourceId"]);
      if (!text(params.sourceId, 256)) throw new Error("Invalid extension source");
      return host.workspaceExtensions(workspaceId, params.sourceId);
    }
    if (method === "workspace.agents.extensions.list") {
      fields(["workspaceId", "expectedGeneration", "agentId", "agentEpoch"]);
      if (!text(params.agentId) || !positive(params.agentEpoch)) throw new Error("Invalid extension colleague");
      return host.agentExtensions(workspaceId, params.agentId, params.agentEpoch);
    }
    if (method === "workspace.extensions.propose") {
      fields(["workspaceId", "expectedGeneration", "change", "expectedRevision"]);
      return host.proposeExtensions(client.id, workspaceId, params.change, params.expectedRevision as number);
    }
    if (method === "workspace.extensions.approve") {
      fields(["workspaceId", "expectedGeneration", "proposalId", "approved", "expectedRevision"]);
      if (typeof params.proposalId !== "string" || !UUID.test(params.proposalId) || typeof params.approved !== "boolean") throw new Error("Invalid extension approval");
      return host.approveExtensions(client.id, workspaceId, params.proposalId, params.approved, params.expectedRevision as number);
    }
    if (method === "workspace.features.list") { fields(["workspaceId", "expectedGeneration"]); return host.workspaceFeatures(workspaceId); }
    if (method === "workspace.tasks") { fields(["workspaceId", "expectedGeneration"]); return host.workspaceTasks(workspaceId); }
    if (method === "workspace.schedule.save") { fields(["workspaceId", "expectedGeneration", "input", "expectedRevision", "approved"]); return host.saveSchedule(workspaceId, params.input, params.expectedRevision as number, params.approved === true); }
    if (method === "workspace.schedule.delete") { fields(["workspaceId", "expectedGeneration", "id", "expectedRevision", "approved"]); if (!text(params.id)) throw new Error("Invalid schedule"); return host.deleteSchedule(workspaceId, params.id, params.expectedRevision as number, params.approved === true); }
    if (method === "workspace.schedule.run") { fields(["workspaceId", "expectedGeneration", "id", "approved"]); if (!text(params.id)) throw new Error("Invalid schedule"); return host.runSchedule(workspaceId, params.id, params.approved === true); }
    if (method === "workspace.features.update") { fields(["workspaceId", "expectedGeneration", "kind", "id", "enabled", "expectedRevision", ...(Object.hasOwn(params, "version") ? ["version"] : [])]); return host.updateFeature(workspaceId, params.kind, params.id, params.enabled, params.expectedRevision as number, params.version); }
    if (method === "workspace.skill.read") { fields(["workspaceId", "expectedGeneration", "id"]); if (!text(params.id)) throw new Error("Invalid skill"); return host.workspaceSkill(workspaceId, params.id); }
    if (method === "workspace.skill.fork") { fields(["workspaceId", "expectedGeneration", "id", "content", "approved", "expectedRevision"]); if (!text(params.id) || params.approved !== true) throw new Error("Private skill fork requires confirmation"); return host.forkWorkspaceSkill(workspaceId, params.id, params.content, params.expectedRevision as number); }
    if (method === "workspace.runtime.proxy.get") { fields(["workspaceId", "expectedGeneration"]); return host.runtimeProxy(workspaceId); }
    if (method === "workspace.runtime.proxy.set") { fields(["workspaceId", "expectedGeneration", "proxyUrl", "expectedRevision"]); return host.setRuntimeProxy(workspaceId, params.proxyUrl, params.expectedRevision as number); }
    if (method === "workspace.runtime.detect") { fields(["workspaceId", "expectedGeneration"]); await host.detectRuntimes(workspaceId); host.assertGeneration(workspaceId, params.expectedGeneration); return host.snapshot(workspaceId, undefined, client.id).runtimes; }
    if (method === "workspace.runtime.registerLocal") { fields(["workspaceId", "expectedGeneration", "runtimeId", "fingerprint", "approved",
      ...(Object.hasOwn(params, "loginSource") ? ["loginSource"] : [])]);
      if (params.approved !== true) throw new Error("Explicit local runtime approval required");
      // A new binding defaults to the host login; `isolated` must be asked for explicitly because it is
      // the mode that makes the user sign in again. The renderer's confirmation card is the human gate.
      if (params.loginSource !== undefined && params.loginSource !== "host" && params.loginSource !== "isolated") throw new Error("Invalid runtime login source");
      host.registerLocalRuntime(workspaceId, params.runtimeId, params.fingerprint, params.loginSource === "isolated" ? "isolated" : "host");
      return { registered: true }; }
    // Switching back and forth reuses `registerLocal` with the same verified fingerprint and a different
    // `loginSource`; no second method name is introduced for the same confirmed decision.
    if (method === "workspace.runtime.loginInstructions") { fields(["workspaceId", "expectedGeneration", "runtimeId"]); return host.runtimeLoginInstructions(workspaceId, params.runtimeId); }
    if (method === "workspace.runtime.formOptions") { fields(["workspaceId", "expectedGeneration", "runtimeId", ...(Object.hasOwn(params, "agentId") ? ["agentId"] : [])]);
      if (params.agentId !== undefined && !text(params.agentId)) throw new Error("Invalid runtime form colleague");
      return host.runtimeFormOptions(workspaceId, params.runtimeId, params.agentId as string | undefined); }
    if (method === "workspace.runtime.listModels") { fields(["workspaceId", "expectedGeneration", "runtimeId"]); return host.listRuntimeModels(workspaceId, params.runtimeId); }
    if (method === "workspace.runtime.selectModel") { fields(["workspaceId", "expectedGeneration", "runtimeId", "modelId", "expectedRevision",
      ...(Object.hasOwn(params, "effort") ? ["effort"] : [])]);
      await host.selectRuntimeModel(workspaceId, params.runtimeId, params.modelId, params.expectedRevision, params.effort); return { selected: true }; }
    if (method === "workspace.runtime.propose") { fields(["workspaceId", "expectedGeneration", "runtimeId"]); return host.proposeRuntime(client.id, workspaceId, params.runtimeId); }
    if (method === "workspace.runtime.approve") { fields(["workspaceId", "expectedGeneration", "proposalId", "approved",
      ...(Object.hasOwn(params, "loginSource") ? ["loginSource"] : [])]);
      if (typeof params.proposalId !== "string" || !UUID.test(params.proposalId) || typeof params.approved !== "boolean") throw new Error("invalid runtime approval");
      if (params.loginSource !== undefined && params.loginSource !== "host" && params.loginSource !== "isolated") throw new Error("Invalid runtime login source");
      return host.approveRuntime(client.id, workspaceId, params.proposalId, params.approved, params.loginSource === "isolated" ? "isolated" : "host"); }
    if (method === "workspace.runtime.cancel") { fields(["workspaceId", "expectedGeneration", "operationId"]);
      if (typeof params.operationId !== "string" || !UUID.test(params.operationId)) throw new Error("invalid runtime operation");
      host.cancelRuntime(workspaceId, params.operationId); return { state: "cancelling" }; }
    if (method === "workspace.agent.select") {
      fields(["workspaceId", "expectedGeneration", "agentId"]);
      if (!text(params.agentId)) throw new Error("invalid Agent selection");
      host.selectAgent(client.id, workspaceId, params.agentId);
      return host.snapshot(workspaceId, params.agentId, client.id, client.fileLinks && nativeFileLinks?.isCurrent(), client.claudeOutcome, client.runtimeAdmissionReasons);
    }
    if (method === "workspace.defaultRuntime.get") { fields(["workspaceId", "expectedGeneration"]); return host.getDefaultRuntime(workspaceId); }
    if (method === "workspace.defaultRuntime.set") {
      fields(["workspaceId", "expectedGeneration", "expectedRevision", "defaultRuntimeId"]);
      return host.setDefaultRuntime(client.id, workspaceId, params.defaultRuntimeId, params.expectedRevision as number);
    }
    if (method === "workspace.onboarding.get") { fields(["workspaceId", "expectedGeneration"]); return host.getOnboarding(workspaceId); }
    if (method === "workspace.onboarding.set") {
      fields(["workspaceId", "expectedGeneration", "expectedRevision", "runId", "step", "engineChoice", "thirdPartySkipped", "dismissed", "completedAt"]);
      const { workspaceId: _workspace, expectedGeneration: _generation, expectedRevision, ...progress } = params;
      return host.setOnboarding(client.id, workspaceId, progress, expectedRevision as number);
    }
    if (method === "workspace.agents.createBatch") {
      fields(["workspaceId", "expectedGeneration", "runId", "rows", "expectedCatalogRevision"]);
      return host.createAgentBatch(client.id, workspaceId, { runId: params.runId, rows: params.rows }, params.expectedCatalogRevision as number);
    }
    if (method === "workspace.agents.setPermissionTier") {
      fields(["workspaceId", "expectedGeneration", "agentId", "permissionTier", "configRevision", "agentEpoch"]);
      if (!text(params.agentId) || !isRuntimePermissionTier(params.permissionTier) || !positive(params.configRevision) || !positive(params.agentEpoch)) throw new Error("Invalid colleague permission update");
      return host.setAgentPermissionTier(workspaceId, params.agentId, params.permissionTier, params.configRevision, params.agentEpoch);
    }
    if (method === "workspace.agents.archiveStatus") {
      fields(["workspaceId", "expectedGeneration", "agentId", "configRevision", "agentEpoch"]);
      if (!text(params.agentId) || !positive(params.configRevision) || !positive(params.agentEpoch)) throw new Error("Invalid colleague archive status");
      return host.agentArchiveStatus(workspaceId, params.agentId, params.configRevision, params.agentEpoch);
    }
    if (method === "workspace.agents.setArchived") {
      fields(["workspaceId", "expectedGeneration", "agentId", "archived", "configRevision", "agentEpoch", ...(Object.hasOwn(params, "confirmedRunIds") ? ["confirmedRunIds"] : [])]);
      if (!text(params.agentId) || typeof params.archived !== "boolean" || !positive(params.configRevision) || !positive(params.agentEpoch))
        throw new Error("Invalid colleague lifecycle update");
      return host.setAgentArchived(workspaceId, params.agentId, params.archived, params.configRevision, params.agentEpoch, params.confirmedRunIds as string[] | undefined);
    }
    if (method === "workspace.agents.setRuntime") {
      fields(["workspaceId", "expectedGeneration", "agentId", "runtimeId", "configRevision", "agentEpoch"]);
      if (!text(params.agentId) || !isAgentRuntimeId(params.runtimeId) || !positive(params.configRevision) || !positive(params.agentEpoch)) throw new Error("invalid Workspace Agent Runtime update");
      return host.setAgentRuntime(workspaceId, params.agentId, params.runtimeId, params.configRevision, params.agentEpoch);
    }
    if (method === "workspace.agents.applyRuntimeForm") {
      fields(["workspaceId", "expectedGeneration", "agentId", "runtimeId", "configRevision", "agentEpoch",
        ...["confirm", "model"].filter(key => Object.hasOwn(params, key))]);
      if (!text(params.agentId) || !isAgentRuntimeId(params.runtimeId) || !positive(params.configRevision) || !positive(params.agentEpoch)) throw new Error("Invalid colleague engine form");
      const confirm = params.confirm, model = params.model;
      if (confirm !== undefined && (!plain(confirm) || !exact(confirm, ["fingerprint", "loginSource"]) || typeof confirm.fingerprint !== "string"
        || confirm.loginSource !== "host" && confirm.loginSource !== "isolated")) throw new Error("Invalid engine confirmation");
      if (model !== undefined && (!plain(model) || !exact(model, ["modelId", "expectedRevision", ...(Object.hasOwn(model, "effort") ? ["effort"] : [])])
        || model.effort !== undefined && model.effort !== null && typeof model.effort !== "string")) throw new Error("Invalid engine model choice");
      return host.applyRuntimeForm(workspaceId, { agentId: params.agentId, runtimeId: params.runtimeId, configRevision: params.configRevision, agentEpoch: params.agentEpoch,
        ...(confirm ? { confirm: { fingerprint: confirm.fingerprint as string, loginSource: confirm.loginSource as RuntimeLoginSource } } : {}),
        ...(model ? { model: { modelId: model.modelId, expectedRevision: model.expectedRevision, ...(Object.hasOwn(model, "effort") ? { effort: model.effort } : {}) } } : {}) });
    }
    if (method === "workspace.agents.updatePersona") {
      fields(["workspaceId", "expectedGeneration", "agentId", "input", "configRevision", "agentEpoch"]);
      if (!text(params.agentId) || !plain(params.input) || !exact(params.input, ["profile"]) || !plain(params.input.profile)
        || !positive(params.configRevision) || !positive(params.agentEpoch)) throw new Error("invalid Workspace Agent persona update");
      const profile = params.input.profile;
      // `accent` and `avatarStyle` are edit-only appearance fields (1.3.0 S2). Validation of the
      // palette/style values themselves happens in the Agent store, which knows the design set.
      if (!exact(profile, ["displayName", ...["title", "emoji", "avatar", "accent", "avatarStyle"].filter(key => Object.hasOwn(profile, key))])
        || !text(profile.displayName, 64)
        || Object.hasOwn(profile, "accent") && typeof profile.accent !== "string"
        || Object.hasOwn(profile, "avatarStyle") && typeof profile.avatarStyle !== "string") throw new Error("invalid Workspace Agent persona profile");
      return host.updateAgentPersona(workspaceId, params.agentId, params.input as unknown as WorkspaceAgentPersonaInput, params.configRevision, params.agentEpoch);
    }
    if (method === "workspace.connection.synthetic") { fields(["workspaceId", "expectedGeneration", "expectedRevision"]); if (!Number.isSafeInteger(params.expectedRevision) || Number(params.expectedRevision) < 0) throw new Error("invalid connection revision"); host.configureSynthetic(workspaceId, params.expectedRevision as number); return host.snapshot(workspaceId, undefined, client.id); }
    if (method === "workspace.connection.approved") { fields(["workspaceId", "expectedGeneration", "expectedRevision"]); if (!Number.isSafeInteger(params.expectedRevision) || Number(params.expectedRevision) < 0) throw new Error("invalid connection revision"); host.configureApprovedConnection(workspaceId, params.expectedRevision as number); return host.snapshot(workspaceId, undefined, client.id); }
    if (method === "workspace.connection.add") { fields(["workspaceId", "expectedGeneration", "input", "expectedRevision"]); const connectionId = await host.configureConnection(workspaceId, params.input, params.expectedRevision as number, credentialRequest); return { configured: true, connectionId }; }
    if (method === "workspace.connection.listModels") { fields(["workspaceId", "expectedGeneration", "agentId", "connectionId"]); if (input.mode !== "workspace" || !text(params.agentId) || !text(params.connectionId)) throw new Error("Invalid connection model request"); return host.listConnectionModels(workspaceId, params.agentId as string, params.connectionId as string, credentialRequest); }
    if (method === "workspace.connection.probe") {
      fields(["workspaceId", "expectedGeneration", "connectionId", "expectedRevision", "expectedConnectionRevision", "expectedCredentialGeneration", "approved"]);
      if (input.mode !== "workspace" || !isConnectionId(params.connectionId) || !positive(params.expectedRevision)
        || !positive(params.expectedConnectionRevision) || !isCredentialGeneration(params.expectedCredentialGeneration) || params.approved !== true)
        throw new Error("Invalid approved Workspace connection probe");
      return host.probeConnection(workspaceId, { connectionId: params.connectionId, expectedRevision: params.expectedRevision,
        expectedConnectionRevision: params.expectedConnectionRevision, expectedCredentialGeneration: params.expectedCredentialGeneration, approved: true }, credentialRequest);
    }
    if (method === "workspace.connection.legacy") { fields(["workspaceId", "expectedGeneration"]); return host.legacyConnections(workspaceId); }
    if (method === "workspace.connection.import") { fields(["workspaceId", "expectedGeneration", "sourceId", "approved", "expectedRevision"]); if (typeof params.sourceId !== "string" || typeof params.approved !== "boolean") throw new Error("Invalid import approval"); await host.importConnection(workspaceId, params.sourceId, params.expectedRevision as number, params.approved, credentialRequest); return { imported: true }; }
    if (method === "workspace.connection.edit") { fields(["workspaceId", "expectedGeneration", "connectionId", "input", "expectedRevision"]); if (typeof params.connectionId !== "string") throw new Error("Invalid connection"); await host.editConnection(workspaceId, params.connectionId, params.input, params.expectedRevision as number, credentialRequest); return { edited: true }; }
    if (method === "workspace.connection.select") { fields(["workspaceId", "expectedGeneration", "connectionId", "expectedRevision", ...(Object.hasOwn(params, "modelId") ? ["modelId"] : []), ...(Object.hasOwn(params, "effort") ? ["effort"] : [])]); if (typeof params.connectionId !== "string" || params.modelId !== undefined && typeof params.modelId !== "string" || params.effort !== undefined && params.effort !== null && typeof params.effort !== "string") throw new Error("Invalid connection selection"); await host.selectConnection(workspaceId, params.connectionId, params.expectedRevision as number, params.modelId as string | undefined, params.effort as string | null | undefined, credentialRequest); return { selected: true }; }
    if (method === "workspace.connection.delete") { fields(["workspaceId", "expectedGeneration", "connectionId", "expectedRevision", "approved"]); if (params.approved !== true || typeof params.connectionId !== "string") throw new Error("Explicit connection deletion approval required"); await host.revokeConnection(workspaceId, params.connectionId, params.expectedRevision as number, credentialRequest); return { deleted: true }; }
    if (method === "workspace.connection.cleanup") {
      fields(["workspaceId", "expectedGeneration", "expectedRevision", "approved", ...(Object.hasOwn(params, "connectionId") ? ["connectionId"] : [])]);
      if (params.approved !== true || params.connectionId !== undefined && typeof params.connectionId !== "string") throw new Error("Explicit credential cleanup approval required");
      await host.cleanupCredentials(workspaceId, params.connectionId as string | undefined, params.expectedRevision as number, credentialRequest);
      return { cleaned: true };
    }
    if (method === "workspace.connection.migration.retry") { fields(["workspaceId", "expectedGeneration", "expectedRevision", "approved"]); if (params.approved !== true) throw new Error("Explicit migration retry approval required"); return host.retryConnectionMigration(workspaceId, params.expectedRevision as number, true, credentialRequest); }
    if (method === "workspace.connection.revoke") { fields(["workspaceId", "expectedGeneration", "connectionId", "expectedRevision"]); if (!text(params.connectionId)) throw new Error("invalid connection"); await host.revokeConnection(workspaceId, params.connectionId, params.expectedRevision as number, credentialRequest); return { revoked: true }; }
    if (method === "workspace.approval.respond") { fields(["workspaceId", "expectedGeneration", "approvalId", "approved", ...(Object.hasOwn(params, "draft") ? ["draft"] : [])]); if (!text(params.approvalId) || typeof params.approved !== "boolean") throw new Error("invalid approval"); host.answerApproval(client.id, workspaceId, params.approvalId, params.approved, params.draft); return { accepted: true }; }
    if (method === "workspace.session.releaseReadOnly") {
      fields(["workspaceId", "expectedGeneration", "agentId", "runId", "expectedRevision", "requestId", "approved"]);
      if (!text(params.agentId) || typeof params.runId !== "string" || !UUID.test(params.runId) || !positive(params.expectedRevision)
        || typeof params.requestId !== "string" || !UUID.test(params.requestId) || params.approved !== true) throw new Error("Invalid Workspace read-only release");
      return host.releaseReadOnlyRecovery(workspaceId, params.agentId, { runId: params.runId, expectedRevision: params.expectedRevision, requestId: params.requestId },
        { source: "ui", channel: "rpc", clientId: client.id, rpcIdHash: createHash("sha256").update(JSON.stringify(rpcId)).digest("hex") }, credentialRequest.assertCurrent);
    }
    if (method === "workspace.session.decide") {
      fields(["workspaceId", "expectedGeneration", "agentId", "requestId", "questionId", "decision"]);
      if (!text(params.agentId) || typeof params.requestId !== "string" || !UUID.test(params.requestId)
        || typeof params.questionId !== "string" || !UUID.test(params.questionId)) throw new Error("Invalid Workspace question decision");
      const decision = parseWorkspaceQuestionDecision(params.decision);
      return host.start(client.id, workspaceId, params.agentId, workspaceQuestionDecisionMessage(decision), params.requestId, true, undefined, undefined,
        { source: "ui", channel: "rpc", clientId: client.id, rpcIdHash: createHash("sha256").update(JSON.stringify(rpcId)).digest("hex") },
        undefined, params.questionId, undefined, { receivedAt }, undefined, credentialRequest.assertCurrent, false, decision);
    }
    if (method === "workspace.session.follow-up-question") {
      fields(["workspaceId", "expectedGeneration", "agentId", "questionId", "requestId", "message"]);
      if (!text(params.agentId) || !messageBody(params.message) || typeof params.requestId !== "string" || !UUID.test(params.requestId)
        || typeof params.questionId !== "string" || !UUID.test(params.questionId)) throw new Error("invalid Workspace question follow-up");
      return host.followUpQuestion(client.id, workspaceId, params.agentId, params.questionId, params.requestId, params.message,
        { source: "ui", channel: "rpc", clientId: client.id, rpcIdHash: createHash("sha256").update(JSON.stringify(rpcId)).digest("hex") },
        credentialRequest.assertCurrent);
    }
    if (method === "workspace.session.answer") {
      const clientTiming = Object.hasOwn(params, "timing") ? parseMessageTimingInput(params.timing) : undefined;
      if (clientTiming === null) throw new Error("Invalid message timing metadata");
      fields(["workspaceId", "expectedGeneration", "agentId", "message", "requestId", "questionId", ...(Object.hasOwn(params, "timing") ? ["timing"] : [])]);
      if (!text(params.agentId) || !messageBody(params.message) || typeof params.requestId !== "string" || !UUID.test(params.requestId)
        || typeof params.questionId !== "string" || !UUID.test(params.questionId)) throw new Error("invalid Workspace user answer");
      return host.start(client.id, workspaceId, params.agentId, params.message, params.requestId, true, undefined, undefined,
        { source: "ui", channel: "rpc", clientId: client.id, rpcIdHash: createHash("sha256").update(JSON.stringify(rpcId)).digest("hex") }, undefined, params.questionId, undefined, { receivedAt, client: clientTiming }, undefined, credentialRequest.assertCurrent);
    }
    if (method === "workspace.session.resumeWithConnection") {
      fields(["workspaceId", "expectedGeneration", "agentId", "requestId", "runId", "expectedConversationRevision",
        "connectionId", "expectedRevision", "expectedConnectionRevision", "expectedCredentialGeneration", "approved"]);
      if (!text(params.agentId) || typeof params.requestId !== "string" || !UUID.test(params.requestId)
        || typeof params.runId !== "string" || !UUID.test(params.runId)
        || !positive(params.expectedConversationRevision) || !positive(params.expectedRevision) || !positive(params.expectedConnectionRevision)
        || !isConnectionId(params.connectionId) || !isCredentialGeneration(params.expectedCredentialGeneration) || params.approved !== true)
        throw new Error("Invalid Workspace connection replacement");
      return host.resumeWithConnection(client.id, workspaceId, params.agentId, params.requestId,
        { runId: params.runId, expectedConversationRevision: params.expectedConversationRevision, connectionId: params.connectionId,
          expectedRevision: params.expectedRevision, expectedConnectionRevision: params.expectedConnectionRevision,
          expectedCredentialGeneration: params.expectedCredentialGeneration, approved: true },
        { source: "ui", channel: "rpc", clientId: client.id, rpcIdHash: createHash("sha256").update(JSON.stringify(rpcId)).digest("hex") },
        credentialRequest.assertCurrent);
    }
    if (method === "workspace.session.send" || method === "workspace.session.resume") {
      const clientTiming = Object.hasOwn(params, "timing") ? parseMessageTimingInput(params.timing) : undefined;
      if (clientTiming === null) throw new Error("Invalid message timing metadata");
      const hasFresh = Object.hasOwn(params, "startFresh");
      if (hasFresh && (method !== "workspace.session.send" || params.startFresh !== true)) throw new Error("Invalid fresh Workspace message intent");
      const hasReply = Object.hasOwn(params, "replyTo");
      const target = hasReply ? parseReplyTarget(params.replyTo) : undefined;
      if (hasReply && (!client.replyTo || !target || method !== "workspace.session.send" || hasFresh || params.source !== "ui"
        || !Number.isSafeInteger(params.expectedConversationRevision) || Number(params.expectedConversationRevision) < 0)) throw new WorkspaceReplyUnavailableError();
      fields(["workspaceId", "expectedGeneration", "agentId", "message", "requestId", ...(hasFresh ? ["startFresh"] : []), ...(Object.hasOwn(params, "source") ? ["source"] : []), ...(Object.hasOwn(params, "timing") ? ["timing"] : []),
        ...(hasReply ? ["replyTo", "expectedConversationRevision"] : [])]);
      if (!text(params.agentId) || !messageBody(params.message) || typeof params.requestId !== "string" || !UUID.test(params.requestId)) throw new Error("invalid Workspace message");
      if (params.source !== undefined && (!workspaceRequestSource(params.source) || !["ui", "cli", "automatic_retry"].includes(params.source))) throw new Error("invalid Workspace request source");
      return host.start(client.id, workspaceId, params.agentId, params.message, params.requestId, method.endsWith(".resume"), undefined, undefined,
        { source: params.source ?? "legacy_rpc", channel: "rpc", clientId: client.id, rpcIdHash: createHash("sha256").update(JSON.stringify(rpcId)).digest("hex") }, undefined, undefined, undefined, { receivedAt, client: clientTiming }, undefined, credentialRequest.assertCurrent, hasFresh,
        undefined, undefined, undefined, target ? { target, expectedConversationRevision: Number(params.expectedConversationRevision) } : undefined);
    }
    if (method === "workspace.session.receipt") {
      fields(["workspaceId", "expectedGeneration", "agentId", "requestId"]);
      if (!text(params.agentId) || typeof params.requestId !== "string" || !UUID.test(params.requestId)) throw new Error("invalid Workspace receipt request");
      const receipt = host.requestReceipt(workspaceId, params.agentId, params.requestId);
      return !client.replyTo && receipt.reason === "reply_to" ? { ...receipt, reason: null } : receipt;
    }
    if (method === "workspace.session.new") {
      fields(["workspaceId", "expectedGeneration", "agentId", "expectedRevision", "expectedNativeRevision", "requestId", "approved"]);
      if (!text(params.agentId) || params.approved !== true || typeof params.requestId !== "string" || !UUID.test(params.requestId)
        || !Number.isSafeInteger(params.expectedRevision) || Number(params.expectedRevision) < 0
        || !Number.isSafeInteger(params.expectedNativeRevision) || Number(params.expectedNativeRevision) < 0) throw new Error("Explicit native session reset approval and current revisions required");
      return host.newNativeSession(client.id, workspaceId, params.agentId, Number(params.expectedRevision), Number(params.expectedNativeRevision), params.requestId);
    }
    if (method === "workspace.session.pause-rate-limit") {
      fields(["workspaceId", "expectedGeneration", "agentId", "runId"]);
      if (!text(params.agentId) || typeof params.runId !== "string" || !UUID.test(params.runId)) throw new Error("invalid rate-limit pause");
      return host.pauseRateLimit(client.id, workspaceId, params.agentId, params.runId);
    }
    if (method === "workspace.session.cancel") {
      fields(["workspaceId", "expectedGeneration", "agentId", "runId"]);
      if (!text(params.agentId) || !text(params.runId)) throw new Error("invalid cancel");
      host.cancel(workspaceId, params.agentId, params.runId, client.id);
      return { state: "draining" };
    }
    throw new Error("unsupported Workspace method; no legacy route or authority fallback");
  };
  wss.on("connection", ws => {
    const client: Client = { id: randomUUID(), initialized: false, credentialEpoch: 0 }; clients.set(ws, client);
    ws.on("error", () => {});
    ws.on("close", () => { client.initialized = false; client.credentialEpoch++; host.invalidateFileLinkView(client.id); filePreviews.disconnect(client.id); fileLinks.disconnect(client.id); mediaImports.discard(client.id); boundaryTransports?.disconnect(client.boundaryTransport); host.disconnect(client.id); clients.delete(ws); });
    ws.on("message", raw => {
      const receivedAt = performance.now();
      void (async () => {
        let id: string | number | null = null;
        try {
          const request: unknown = JSON.parse(raw.toString());
          if (closing || !plain(request) || !exact(request, ["jsonrpc", "id", "method", "params"]) || request.jsonrpc !== "2.0"
            || (typeof request.id !== "string" && typeof request.id !== "number") || !text(request.method, 100)) throw new Error("invalid Workspace RPC request");
          id = request.id; const result = await dispatch(client, request.method, request.params, request.id, receivedAt);
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
        } catch (error) {
          const message = error instanceof Error ? error.message : "Workspace request failed";
          // Fixed classification, not arbitrary provider errors/paths/credentials.
          const safe = message === "unauthorized" ? "unauthorized" : message.includes("真實模型") ? message
            : message.replaceAll(token, "[transport credential]").replaceAll(input.agentBoundaries?.ownerCredential ?? token, "[owner credential]").replaceAll(host.root, "[Dev state]").slice(0, 500);
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: message === "unauthorized" ? -32001 : -32602, message: safe, data: { ...publicErrorData(error, [token, host.root, ...(input.agentBoundaries ? [input.agentBoundaries.ownerCredential] : [])]), ...(error instanceof AgentBoundaryContractError ? { boundary: { contract: AGENT_BOUNDARIES_CONTRACT, code: error.code, retry: AGENT_BOUNDARY_ERRORS[error.code] } } : {}), ...(error instanceof CredentialVaultError ? { domain: error.domain, code: error.code, retry: error.retry } : {}), ...(error instanceof WorkspaceArchiveError ? { archiveReason: error.reason, retryable: true } : {}), ...(error instanceof RuntimeTierUnavailableError || error instanceof NativeEngineUnsupportedError ? { platformReason: error.code } : {}) } } }));
        }
      })();
    });
  });
  host.startScheduler();
  return { port, token, async close() {
    if (closing) return; closing = true; mediaImports.close(); boundaryTransports?.close();
    host.invalidateFilePreviews(); filePreviews.close();
    nativeFileLinks?.close();
    await host.close();
    for (const client of clients.keys()) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections?.(); });
    try { removePrivateStateFile(receiptFile.path, ownedReceipt, receiptFile.directory); } catch { /* foreign replacement retained */ }
  } };
}
