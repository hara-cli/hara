import { registerReplyOutputWireScenarios } from "./helpers/workspace-reply-output-wire.mjs";

registerReplyOutputWireScenarios([
  ["openai", "http_error"],
  ["openai", "stream_error"],
  ["openai", "tool_copy"],
  ["openai", "ordinary_tool"],
]);
