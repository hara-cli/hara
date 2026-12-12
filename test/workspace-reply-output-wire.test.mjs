import { registerReplyOutputWireScenarios } from "./helpers/workspace-reply-output-wire.mjs";

registerReplyOutputWireScenarios([
  ["openai", "reasoning_final"],
  ["openai", "reasoning_tool"],
  ["anthropic", "thinking_tool"],
  ["anthropic", "opaque_tool"],
]);
