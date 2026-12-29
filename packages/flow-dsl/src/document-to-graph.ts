import type { FlowDocumentV1, FlowNode } from "@dzupagent/flow-ast";

import type {
  DerivedGraph,
  DerivedGraphEdge,
  DerivedGraphNode,
} from "./types.js";

interface ProjectionState {
  nodes: DerivedGraphNode[];
  edges: DerivedGraphEdge[];
}

interface ProjectionResult {
  entryIds: string[];
  exitIds: string[];
}

export function documentToGraph(document: FlowDocumentV1): DerivedGraph {
  const state: ProjectionState = { nodes: [], edges: [] };
  projectSequence(document.root.nodes, state);
  return { nodes: state.nodes, edges: state.edges };
}

function projectSequence(
  nodes: FlowNode[],
  state: ProjectionState
): ProjectionResult {
  let entryIds: string[] = [];
  let previousExits: string[] = [];

  for (const node of nodes) {
    const result = projectNode(node, state);
    if (entryIds.length === 0) entryIds = result.entryIds;
    for (const from of previousExits) {
      for (const to of result.entryIds) {
        pushEdge(state, `${from}__${to}`, from, to);
      }
    }
    previousExits = result.exitIds;
  }

  return { entryIds, exitIds: previousExits };
}

function projectNode(node: FlowNode, state: ProjectionState): ProjectionResult {
  const id = node.id ?? `${node.type}_${state.nodes.length + 1}`;
  pushNode(state, id, node.type, labelForNode(node));

  switch (node.type) {
    case "action":
    case "clarification":
    case "complete":
    case "spawn":
    case "classify":
    case "emit":
    case "memory":
    case "set":
    case "checkpoint":
    case "restore":
    case "http":
    case "wait":
    case "subflow":
      return { entryIds: [id], exitIds: [id] };
    case "try_catch": {
      const body = projectSequence(node.body, state);
      for (const entry of body.entryIds)
        pushEdge(state, `${id}__body__${entry}`, id, entry, "body");
      const catchBody = projectSequence(node.catch, state);
      for (const entry of catchBody.entryIds)
        pushEdge(state, `${id}__catch__${entry}`, id, entry, "catch");
      const exits = [...body.exitIds, ...catchBody.exitIds];
      return { entryIds: [id], exitIds: exits.length > 0 ? exits : [id] };
    }
    case "loop": {
      const body = projectSequence(node.body, state);
      for (const entry of body.entryIds)
        pushEdge(state, `${id}__body__${entry}`, id, entry, "body");
      return { entryIds: [id], exitIds: [id] };
    }
    case "sequence": {
      const inner = projectSequence(node.nodes, state);
      if (inner.entryIds.length > 0) {
        for (const entry of inner.entryIds)
          pushEdge(state, `${id}__${entry}`, id, entry);
      }
      return {
        entryIds: [id],
        exitIds: inner.exitIds.length > 0 ? inner.exitIds : [id],
      };
    }
    case "for_each":
    case "persona":
    case "route": {
      const body = projectSequence(node.body, state);
      for (const entry of body.entryIds)
        pushEdge(state, `${id}__${entry}`, id, entry);
      return {
        entryIds: [id],
        exitIds: body.exitIds.length > 0 ? body.exitIds : [id],
      };
    }
    case "branch": {
      const thenBody = projectSequence(node.then, state);
      for (const entry of thenBody.entryIds)
        pushEdge(state, `${id}__then__${entry}`, id, entry, "then");
      const elseEntries: string[] = [];
      let elseExits: string[] = [];
      if (node.else && node.else.length > 0) {
        const elseBody = projectSequence(node.else, state);
        elseEntries.push(...elseBody.entryIds);
        elseExits = elseBody.exitIds;
        for (const entry of elseBody.entryIds)
          pushEdge(state, `${id}__else__${entry}`, id, entry, "else");
      }
      return {
        entryIds: [id],
        exitIds:
          [...thenBody.exitIds, ...elseExits].length > 0
            ? [...thenBody.exitIds, ...elseExits]
            : [id],
      };
    }
    case "approval": {
      const approve = projectSequence(node.onApprove, state);
      for (const entry of approve.entryIds)
        pushEdge(state, `${id}__approve__${entry}`, id, entry, "approve");
      const exits = [...approve.exitIds];
      if (node.onReject && node.onReject.length > 0) {
        const reject = projectSequence(node.onReject, state);
        for (const entry of reject.entryIds)
          pushEdge(state, `${id}__reject__${entry}`, id, entry, "reject");
        exits.push(...reject.exitIds);
      }
      return { entryIds: [id], exitIds: exits.length > 0 ? exits : [id] };
    }
    case "parallel": {
      const branchNames = Array.isArray(node.meta?.["branchNames"])
        ? node.meta!["branchNames"].filter(
            (value): value is string => typeof value === "string"
          )
        : [];
      const exits: string[] = [];
      node.branches.forEach((branch, index) => {
        const projected = projectSequence(branch, state);
        const label = branchNames[index] ?? `branch_${index + 1}`;
        for (const entry of projected.entryIds)
          pushEdge(state, `${id}__${label}__${entry}`, id, entry, label);
        exits.push(...projected.exitIds);
      });
      return { entryIds: [id], exitIds: exits.length > 0 ? exits : [id] };
    }
    case "prompt":
    case "return_to":
    case "agent":
    case "validate":
    case "worker.dispatch":
    case "fleet.dispatch":
    case "fleet.gather":
    case "fleet.contract-net":
    case "knowledge.write":
    case "knowledge.query":
    case "shell.run":
    case "evidence.write":
    case "validate.schema":
    case "adapter.run":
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
      return { entryIds: [id], exitIds: [id] };
    default: {
      const _exhaustive: never = node;
      void _exhaustive;
      return { entryIds: [id], exitIds: [id] };
    }
  }
}

function pushNode(
  state: ProjectionState,
  id: string,
  type: FlowNode["type"],
  label: string
): void {
  if (state.nodes.some((node) => node.id === id)) return;
  state.nodes.push({ id, type, label });
}

function pushEdge(
  state: ProjectionState,
  id: string,
  source: string,
  target: string,
  label?: string
): void {
  if (state.edges.some((edge) => edge.id === id)) return;
  state.edges.push({ id, source, target, ...(label ? { label } : {}) });
}

function labelForNode(node: FlowNode): string {
  if (node.name) return node.name;
  switch (node.type) {
    case "action":
      return node.toolRef;
    case "branch":
      return "if";
    case "approval":
      return "approval";
    case "clarification":
      return "clarify";
    case "persona":
      return node.personaId;
    case "route":
      return node.strategy;
    case "parallel":
      return "parallel";
    case "for_each":
      return node.as;
    case "complete":
      return "complete";
    case "sequence":
      return "sequence";
    case "spawn":
      return node.templateRef;
    case "classify":
      return node.outputKey;
    case "emit":
      return node.event;
    case "memory":
      return `${node.operation}:${node.tier}`;
    case "set":
      return `set:${Object.keys(node.assign).length} keys`;
    case "checkpoint":
      return node.label ?? `checkpoint:${node.captureOutputOf}`;
    case "restore":
      return `restore:${node.checkpointLabel}`;
    case "try_catch":
      return "try/catch";
    case "loop":
      return `loop:${node.condition}`;
    case "http":
      return `${node.method ?? "GET"} ${node.url}`;
    case "wait":
      return `wait:${node.durationMs}ms`;
    case "subflow":
      return `subflow:${node.flowRef}`;
    case "prompt":
      return `prompt:${node.outputKey ?? "result"}`;
    case "return_to":
      return `return_to:${node.targetId}`;
    case "agent":
      return `agent:${node.agentId}`;
    case "validate":
      return node.ref ? `validate:${node.ref}` : "validate";
    case "worker.dispatch":
      return `worker.dispatch:${node.dispatchId}`;
    case "fleet.dispatch":
      return `fleet.dispatch:${node.mode}`;
    case "fleet.gather":
      return `fleet.gather:${node.source}`;
    case "fleet.contract-net":
      return "fleet.contract-net";
    case "knowledge.write":
      return `knowledge.write:${node.scope}`;
    case "knowledge.query":
      return `knowledge.query:${node.output}`;
    case "shell.run":
      return `shell.run:${node.output}`;
    case "evidence.write":
      return `evidence.write:${node.output}`;
    case "validate.schema":
      return `validate.schema:${node.output}`;
    case "adapter.run":
      if (node.role && node.provider === undefined && !node.tags?.length)
        return `adapter.run:role=${node.role}`;
      return `adapter.run:${node.provider ?? (node.tags ?? []).join(",")}`;
    case "adapter.race":
      return `adapter.race:${node.providers.join(",")}`;
    case "adapter.parallel":
      return `adapter.parallel:${node.merge ?? "all"}`;
    case "adapter.supervisor":
      return `adapter.supervisor:${node.specialists?.join(",") ?? "auto"}`;
    case "spdd.import_sources":
      return `spdd.import_sources:${node.spddRunId}`;
    case "spdd.build_source_pack":
      return `spdd.build_source_pack:${node.spddRunId}`;
    case "spdd.run_analysis":
      return `spdd.run_analysis:${node.spddRunId}`;
    case "spdd.generate_canvas":
      return `spdd.generate_canvas:${node.spddRunId}`;
    case "spdd.validate_canvas":
      return `spdd.validate_canvas:${node.spddRunId}`;
    case "spdd.review_canvas":
      return `spdd.review_canvas:${node.spddRunId}`;
    case "spdd.project_plan":
      return `spdd.project_plan:${node.spddRunId}`;
    case "spdd.arm_dispatch":
      return `spdd.arm_dispatch:${node.spddRunId}`;
    case "spdd.run_validation":
      return `spdd.run_validation:${node.spddRunId}`;
    case "spdd.collect_proof":
      return `spdd.collect_proof:${node.spddRunId}`;
    case "spdd.scan_drift":
      return `spdd.scan_drift:${node.spddRunId}`;
    case "spdd.create_sync_proposal":
      return `spdd.create_sync_proposal:${node.spddRunId}`;
    case "spdd.agent_swarm":
      return `spdd.agent_swarm:${node.spddRunId}`;
    default: {
      const _exhaustive: never = node;
      void _exhaustive;
      return "node";
    }
  }
}
