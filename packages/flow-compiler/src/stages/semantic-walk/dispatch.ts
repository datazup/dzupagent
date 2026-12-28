import type { FlowNode } from "@dzupagent/flow-ast";

import { validateForEachScalarExports } from "./for-each-scalar-exports.js";

import {
  validateConditionExpr,
  validateTypedConditionExpr,
} from "../semantic-condition.js";
import type { WalkContext } from "../semantic-context.js";
import { nodeFieldSpan } from "../semantic-diagnostic.js";
import { validateNodeTemplateReferences } from "../semantic-reference-values.js";
import { resolvePersonaNode } from "../semantic-persona-resolver.js";
import { resolveAgentProfile } from "../semantic-profile-resolver.js";
import { resolveStepRole } from "../semantic-role-resolver.js";
import { resolveAction } from "../semantic-tool-resolver.js";
import { resolveAgent } from "../semantic-toolset-resolver.js";

/**
 * Recursive AST traversal for Stage 3. Dispatches to the appropriate
 * resolver/validator sub-pass for each node variant; structural recursion
 * itself stays in this module.
 */
export async function visit(
  node: FlowNode,
  path: string,
  ctx: WalkContext
): Promise<void> {
  // Action policy depends on resolved tool metadata. Resolve that leaf first;
  // every other node remains reference-first.
  if (node.type !== "action") {
    validateNodeTemplateReferences(node, path, ctx);
  }

  switch (node.type) {
    case "sequence": {
      for (let idx = 0; idx < node.nodes.length; idx++) {
        const child = node.nodes[idx];
        if (child !== undefined) {
          await visit(child, `${path}.nodes[${idx}]`, ctx);
        }
      }
      return;
    }
    case "action": {
      await resolveAction(node, path, ctx);
      validateNodeTemplateReferences(node, path, ctx);
      return;
    }
    case "for_each": {
      validateConditionExpr(
        node.type,
        node.source,
        `${path}.source`,
        "for_each.source",
        ctx
      );
      for (let idx = 0; idx < node.body.length; idx++) {
        const child = node.body[idx];
        if (child !== undefined) {
          await visit(child, `${path}.body[${idx}]`, ctx);
        }
      }
      validateForEachScalarExports(node, path, ctx.errors);
      return;
    }
    case "branch": {
      if (node.typedCondition === undefined) {
        validateConditionExpr(
          node.type,
          node.condition,
          `${path}.condition`,
          "branch.condition",
          ctx
        );
      } else {
        validateTypedConditionExpr(node.type, node.typedCondition, path, ctx);
      }
      for (let idx = 0; idx < node.then.length; idx++) {
        const child = node.then[idx];
        if (child !== undefined) {
          await visit(child, `${path}.then[${idx}]`, ctx);
        }
      }
      if (node.else !== undefined) {
        for (let idx = 0; idx < node.else.length; idx++) {
          const child = node.else[idx];
          if (child !== undefined) {
            await visit(child, `${path}.else[${idx}]`, ctx);
          }
        }
      }
      return;
    }
    case "parallel": {
      for (let bIdx = 0; bIdx < node.branches.length; bIdx++) {
        const branch = node.branches[bIdx];
        if (branch === undefined) continue;
        for (let idx = 0; idx < branch.length; idx++) {
          const child = branch[idx];
          if (child !== undefined) {
            await visit(child, `${path}.branches[${bIdx}][${idx}]`, ctx);
          }
        }
      }
      return;
    }
    case "approval": {
      for (let idx = 0; idx < node.onApprove.length; idx++) {
        const child = node.onApprove[idx];
        if (child !== undefined) {
          await visit(child, `${path}.onApprove[${idx}]`, ctx);
        }
      }
      if (node.onReject !== undefined) {
        for (let idx = 0; idx < node.onReject.length; idx++) {
          const child = node.onReject[idx];
          if (child !== undefined) {
            await visit(child, `${path}.onReject[${idx}]`, ctx);
          }
        }
      }
      return;
    }
    case "clarification": {
      // Leaf — no refs to resolve.
      return;
    }
    case "persona": {
      await resolvePersonaNode(node, path, ctx);
      for (let idx = 0; idx < node.body.length; idx++) {
        const child = node.body[idx];
        if (child !== undefined) {
          await visit(child, `${path}.body[${idx}]`, ctx);
        }
      }
      return;
    }
    case "route": {
      for (let idx = 0; idx < node.body.length; idx++) {
        const child = node.body[idx];
        if (child !== undefined) {
          await visit(child, `${path}.body[${idx}]`, ctx);
        }
      }
      return;
    }
    case "complete": {
      return;
    }
    case "spawn": {
      // waitForCompletion=true is not yet implemented in the Codev FlowRuntime.
      // Warn at compile time so authors know before runtime.
      if (node.waitForCompletion === true) {
        ctx.warnings.push({
          nodeType: node.type,
          nodePath: `${path}.waitForCompletion`,
          code: "UNIMPLEMENTED_AT_RUNTIME",
          message:
            `spawn node "${
              node.id ?? node.templateRef
            }": waitForCompletion=true is not yet implemented — ` +
            `the spawn will fire-and-forget at runtime regardless. ` +
            `Remove waitForCompletion or set it to false to silence this warning.`,
          category: "policy",
        });
      }
      return;
    }
    case "emit": {
      // The `emit` node parses, validates and compiles cleanly, but no runtime
      // executor publishes the `flow:emit` event — the type is declared in the
      // OrchestrationDomainEvent union and never emitted by any call site.
      // Warn at compile time so authors do not ship a silently dead event.
      ctx.warnings.push({
        nodeType: node.type,
        nodePath: `${path}.event`,
        code: "UNIMPLEMENTED_AT_RUNTIME",
        message:
          `emit node "${node.id ?? node.event}": event "${
            node.event
          }" will NOT be published at runtime — ` +
          `the node compiles and validates, but no runtime emitter for "flow:emit" exists. ` +
          `Remove the emit node until a runtime emitter ships to silence this warning.`,
        category: "policy",
      });
      return;
    }
    case "classify":
    case "memory":
    case "checkpoint":
    case "restore":
    case "http":
    case "wait":
    case "subflow":
    case "fleet.dispatch":
    case "fleet.gather":
    case "fleet.contract-net":
    case "knowledge.write":
    case "knowledge.query": {
      // Leaf nodes — no refs to resolve in semantic stage.
      //
      // DECIDED: `classify` and `memory` deliberately get NO semantic-stage
      // UNIMPLEMENTED_AT_RUNTIME warning, unlike `emit` above.
      //
      // Two independent reasons, either of which is sufficient:
      //
      // 1. They are already reported. FLOW_NODE_CAPABILITY_REGISTRY marks both
      //    `status: "partial"`, so `conformanceWarnings()` raises
      //    PARTIAL_NODE_SUPPORT for them at stage 4. A second warning here
      //    would duplicate that, and the registry is the systematic home for
      //    "this node kind lowers incompletely" — per-node warnings are not.
      //
      // 2. The `emit` case does not generalize to them. An emit node is a pure
      //    sink: nothing downstream reads it, so a dead emit is silently and
      //    losslessly dropped, which is exactly what makes it worth warning
      //    about. `classify` and `memory` instead declare output symbols that
      //    later nodes reference. They are also not equally unwired — the
      //    registry records `memory` as "degraded" (skill-chain HAS a memory
      //    projection) versus `classify` as "metadata-only". A blanket "will
      //    not run at runtime" warning would therefore be false for `memory`
      //    on the skill-chain route.
      //
      // Revisit only if the registry status changes; do not re-derive from the
      // fact that these cases fall through to a bare `return`.
      return;
    }
    case "try_catch": {
      for (let idx = 0; idx < node.body.length; idx++) {
        const child = node.body[idx];
        if (child !== undefined)
          await visit(child, `${path}.body[${idx}]`, ctx);
      }
      for (let idx = 0; idx < node.catch.length; idx++) {
        const child = node.catch[idx];
        if (child !== undefined)
          await visit(child, `${path}.catch[${idx}]`, ctx);
      }
      return;
    }
    case "loop": {
      if (node.typedCondition !== undefined) {
        // F-R4: the typed condition carries semantic authority; the legacy
        // string is pinned to the fail-closed shadow by parse/validate, so
        // only the typed form is analyzed. Unattended admission is satisfied
        // by the typed evaluator mandate — arbitrary condition strings stay
        // denied below.
        validateTypedConditionExpr(node.type, node.typedCondition, path, ctx);
      } else {
        if (ctx.admissionProfile === "unattended") {
          ctx.errors.push({
            nodeType: node.type,
            nodePath: `${path}.condition`,
            code: "FLOW_LOOP_CONDITION_RUNTIME_ONLY",
            category: "policy",
            span: nodeFieldSpan(0, node.condition.length),
            message:
              "unattended compilation denies arbitrary loop condition " +
              "strings; author a canonical typedCondition instead (the " +
              "string lowering does not preserve canonical condition " +
              "semantics)",
          });
        }
        validateConditionExpr(
          node.type,
          node.condition,
          `${path}.condition`,
          "loop.condition",
          ctx
        );
      }
      for (let idx = 0; idx < node.body.length; idx++) {
        const child = node.body[idx];
        if (child !== undefined)
          await visit(child, `${path}.body[${idx}]`, ctx);
      }
      return;
    }
    case "agent": {
      // Profile flattening must run BEFORE toolset resolution so a
      // profile-supplied `toolset` is expanded by the same compile pass.
      // After this call the node carries flattened model/provider/
      // instructions/toolset/policy and `node.profile` is stripped.
      resolveAgentProfile(node, path, ctx);
      await resolveAgent(node, path, ctx);
      return;
    }
    case "return_to": {
      validateConditionExpr(
        node.type,
        node.condition,
        `${path}.condition`,
        "return_to.condition",
        ctx
      );
      return;
    }
    case "worker.dispatch":
    case "adapter.run": {
      // A resolved role leaves plain provider/model/effort/persona values, and
      // `node.role` is gone.
      resolveStepRole(node, path, ctx);
      return;
    }
    case "prompt":
    case "validate":
    case "set":
    case "shell.run":
    case "evidence.write":
    case "validate.schema":
    case "adapter.race":
    case "adapter.parallel":
    case "adapter.supervisor":
    case "spdd.import_sources":
    case "spdd.build_source_pack":
    case "spdd.run_analysis":
    case "spdd.generate_canvas":
    case "spdd.validate_canvas":
    case "spdd.review_canvas":
    case "spdd.project_plan":
    case "spdd.arm_dispatch":
    case "spdd.run_validation":
    case "spdd.collect_proof":
    case "spdd.scan_drift":
    case "spdd.create_sync_proposal":
    case "spdd.agent_swarm":
      return;
    default: {
      // Exhaustiveness guard — adding a FlowNode variant without a case fails
      // compilation here.
      const _exhaustive: never = node;
      void _exhaustive;
      return;
    }
  }
}
