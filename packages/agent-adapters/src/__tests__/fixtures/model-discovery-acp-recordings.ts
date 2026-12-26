/**
 * Sanitized ACP stdout recordings. Session IDs are synthetic, and the
 * recordings contain no credentials, host paths, endpoints, or raw provider
 * content. They are parser fixtures only, not live qualification evidence.
 */

export const GEMINI_0_35_3_ACP_MODEL_RECORDING = [
  '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}',
  '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"00000000-0000-4000-8000-000000000001","models":{"availableModels":[{"modelId":"auto-gemini-2.5","name":"Auto (Gemini 2.5)","description":"Let Gemini CLI choose a model for the task"},{"modelId":"gemini-2.5-pro","name":"gemini-2.5-pro"},{"modelId":"gemini-2.5-flash","name":"gemini-2.5-flash"},{"modelId":"gemini-2.5-flash-lite","name":"gemini-2.5-flash-lite"}],"currentModelId":"auto-gemini-2.5"}}}',
].join("\n");

export const QWEN_0_21_9_ACP_MODEL_RECORDING = [
  '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}',
  '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"00000000-0000-4000-8000-000000000002","models":{"availableModels":[{"modelId":"qwen3-coder-plus(qwen-oauth)","name":"Qwen3 Coder Plus","description":"Coding Plan model","_meta":{"contextLimit":1000000}},{"modelId":"qwen3-max-preview(qwen-oauth)","name":"Qwen3 Max Preview","description":"Coding Plan model","_meta":{"contextLimit":262144}}],"currentModelId":"qwen3-coder-plus(qwen-oauth)"}}}',
].join("\n");

/** OpenCode answers with `configOptions` only; ACP removed `models`. Shortened to three models. */
export const OPENCODE_1_19_6_ACP_MODEL_RECORDING = [
  '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"agentInfo":{"name":"OpenCode","version":"1.19.6"}}}',
  '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"00000000-0000-4000-8000-000000000003","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"opencode/big-pickle","options":[{"value":"opencode/big-pickle","name":"OpenCode/Big Pickle"},{"value":"opencode/deepseek-v4.1-flash-free","name":"OpenCode/DeepSeek V4.1 Flash 1214 Free"},{"value":"opencode/flint-v1.1-free","name":"OpenCode/Flint 1.1 Free"}]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"build","description":"The default agent. Executes tools based on configured permissions."},{"value":"plan","name":"plan","description":"Plan mode. Disallows all edit tools."}]}]}}',
].join("\n");
