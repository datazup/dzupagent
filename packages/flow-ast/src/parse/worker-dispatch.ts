import { isProviderId } from "../policy-numbers.js";
import type { WorkerDispatchNode } from "../types.js";
import {
  type ParseContext,
  describeJsType,
  joinPointer,
  parseCommonNodeFields,
} from "./shared.js";

const COMMAND_SURFACES = new Set<
  NonNullable<WorkerDispatchNode["commandSurface"]>
>(["none", "code"]);
const REASONING_EFFORTS = new Set<
  NonNullable<WorkerDispatchNode["reasoningEffort"]>
>(["low", "medium", "high"]);
const RESULT_FORMATS = new Set<NonNullable<WorkerDispatchNode["resultFormat"]>>(
  ["text", "json"],
);

export function parseWorkerDispatch(
  obj: Record<string, unknown>,
  pointer: string,
  ctx: ParseContext,
): WorkerDispatchNode | null {
  const common = parseCommonNodeFields(obj, pointer, ctx);

  const dispatchId = obj.dispatchId;
  if (typeof dispatchId !== "string" || dispatchId.length === 0) {
    ctx.errors.push({
      code: "WRONG_FIELD_TYPE",
      message: `worker.dispatch.dispatchId must be a non-empty string, received ${describeJsType(
        dispatchId,
      )}`,
      pointer: joinPointer(pointer, "dispatchId"),
    });
    return null;
  }

  const role = obj.role;
  if (role !== undefined && (typeof role !== "string" || role.length === 0)) {
    ctx.errors.push({
      code: "WRONG_FIELD_TYPE",
      message: `worker.dispatch.role must be a non-empty string when present, received ${describeJsType(
        role,
      )}`,
      pointer: joinPointer(pointer, "role"),
    });
    return null;
  }

  // Only a step with a role may leave the provider out.
  const provider = obj.provider;
  if (
    !isProviderId(provider) &&
    (provider !== undefined || role === undefined)
  ) {
    ctx.errors.push({
      code: "WRONG_FIELD_TYPE",
      message: `worker.dispatch.provider must be a provider id (a-z, 0-9 and hyphens, first a letter, at most 64 characters), received ${describeJsType(
        provider,
      )}${provider === undefined ? "; without a provider the step needs a role" : ""}`,
      pointer: joinPointer(pointer, "provider"),
    });
    return null;
  }

  const instructions = obj.instructions;
  if (typeof instructions !== "string" || instructions.length === 0) {
    ctx.errors.push({
      code: "WRONG_FIELD_TYPE",
      message: `worker.dispatch.instructions must be a non-empty string, received ${describeJsType(
        instructions,
      )}`,
      pointer: joinPointer(pointer, "instructions"),
    });
    return null;
  }

  const outputKey = obj.outputKey;
  if (typeof outputKey !== "string" || outputKey.length === 0) {
    ctx.errors.push({
      code: "WRONG_FIELD_TYPE",
      message: `worker.dispatch.outputKey must be a non-empty string, received ${describeJsType(
        outputKey,
      )}`,
      pointer: joinPointer(pointer, "outputKey"),
    });
    return null;
  }

  const node: WorkerDispatchNode = {
    type: "worker.dispatch",
    ...common,
    dispatchId,
    ...(provider !== undefined ? { provider } : {}),
    ...(role !== undefined ? { role } : {}),
    instructions,
    outputKey,
  };

  if (typeof obj.model === "string") node.model = obj.model;
  if (obj.reasoningEffort !== undefined) {
    if (
      typeof obj.reasoningEffort === "string" &&
      REASONING_EFFORTS.has(
        obj.reasoningEffort as NonNullable<
          WorkerDispatchNode["reasoningEffort"]
        >,
      )
    ) {
      node.reasoningEffort = obj.reasoningEffort as NonNullable<
        WorkerDispatchNode["reasoningEffort"]
      >;
    } else {
      ctx.errors.push({
        code: "WRONG_FIELD_TYPE",
        message:
          'worker.dispatch.reasoningEffort must be "low", "medium", or "high"',
        pointer: joinPointer(pointer, "reasoningEffort"),
      });
      return null;
    }
  }
  if (typeof obj.systemPrompt === "string")
    node.systemPrompt = obj.systemPrompt;
  if (obj.input !== undefined) {
    if (
      typeof obj.input === "object" &&
      obj.input !== null &&
      !Array.isArray(obj.input)
    ) {
      node.input = obj.input as Record<string, unknown>;
    } else {
      ctx.errors.push({
        code: "EXPECTED_OBJECT",
        message: `worker.dispatch.input must be an object when present, received ${describeJsType(
          obj.input,
        )}`,
        pointer: joinPointer(pointer, "input"),
      });
      return null;
    }
  }
  if (obj.commandSurface !== undefined) {
    if (
      typeof obj.commandSurface === "string" &&
      COMMAND_SURFACES.has(
        obj.commandSurface as NonNullable<WorkerDispatchNode["commandSurface"]>,
      )
    ) {
      node.commandSurface = obj.commandSurface as NonNullable<
        WorkerDispatchNode["commandSurface"]
      >;
    } else {
      ctx.errors.push({
        code: "WRONG_FIELD_TYPE",
        message: 'worker.dispatch.commandSurface must be "none" or "code"',
        pointer: joinPointer(pointer, "commandSurface"),
      });
      return null;
    }
  }
  if (obj.commandAllowlist !== undefined) {
    if (
      Array.isArray(obj.commandAllowlist) &&
      obj.commandAllowlist.every((v): v is string => typeof v === "string")
    ) {
      node.commandAllowlist = obj.commandAllowlist;
    } else {
      ctx.errors.push({
        code: "WRONG_FIELD_TYPE",
        message: "worker.dispatch.commandAllowlist must be an array of strings",
        pointer: joinPointer(pointer, "commandAllowlist"),
      });
      return null;
    }
  }
  if (typeof obj.validationCommand === "string") {
    node.validationCommand = obj.validationCommand;
  }
  if (typeof obj.resultSchema === "string") {
    node.resultSchema = obj.resultSchema;
  }
  if (obj.resultFormat !== undefined) {
    if (
      typeof obj.resultFormat === "string" &&
      RESULT_FORMATS.has(
        obj.resultFormat as NonNullable<WorkerDispatchNode["resultFormat"]>,
      )
    ) {
      node.resultFormat = obj.resultFormat as NonNullable<
        WorkerDispatchNode["resultFormat"]
      >;
    } else {
      ctx.errors.push({
        code: "WRONG_FIELD_TYPE",
        message: 'worker.dispatch.resultFormat must be "text" or "json"',
        pointer: joinPointer(pointer, "resultFormat"),
      });
      return null;
    }
  }

  return node;
}
