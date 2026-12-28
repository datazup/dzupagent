import type { FlowDiagnosticCategory } from "./primitives.js";
import type { FlowNode } from "./nodes.js";

// Validation errors produced by Stage 3 semantic validator
export interface ValidationError {
  nodeType: FlowNode["type"];
  nodePath: string; // dot-notation path in the AST, e.g. "root.nodes[2].body[0]"
  code: ValidationErrorCode;
  message: string;
  category?: FlowDiagnosticCategory;
}

export type ValidationErrorCode =
  | "UNRESOLVED_TOOL_REF"
  | "UNRESOLVED_PERSONA_REF"
  | "EMPTY_BODY"
  | "INVALID_CONDITION"
  | "INVALID_ENUM_VALUE"
  | "WRONG_FIELD_TYPE"
  | "MISSING_REQUIRED_FIELD"
  | "DUPLICATE_NODE_ID"
  | "RESOLVER_INFRA_ERROR"
  | "UNRESOLVED_TOOLSET_REF"
  | "MISSING_TOOLSET_RESOLVER"
  | "INVALID_TOOLSET_RESOLVER_RESULT"
  | "TOOLSET_RESOLVER_INFRA_ERROR"
  | "UNRESOLVED_PROFILE_REF"
  | "MISSING_PROFILE_REGISTRY"
  | "PROFILE_RESOLVER_INFRA_ERROR"
  | "UNRESOLVED_ROLE_REF"
  // Always a WARNING: the trace of a role that was resolved.
  | "ROLE_RESOLVED"
  | "INVALID_REFERENCE"
  | "UNSAFE_DATA_FLOW"
  | "CREDENTIAL_HANDLE_INTERPOLATION"
  | "CREDENTIAL_HANDLE_TRANSFORM_FORBIDDEN"
  | "CREDENTIAL_HANDLE_NOT_ALLOWED"
  | "PRIMITIVE_INPUT_CLASSIFICATION_DENIED"
  | "PRIMITIVE_REDACTION_REQUIRED"
  | "TOOL_SECURITY_POLICY_REQUIRED"
  | "INVALID_TOOL_SECURITY_POLICY"
  | "UNATTENDED_STRICT_ADMISSION_REQUIRED"
  | "UNATTENDED_INPUT_CLASSIFICATION_REQUIRED"
  | "FLOW_LOOP_CONDITION_RUNTIME_ONLY"
  | "STRUCTURED_TYPED_LOOP_BODY_UNSUPPORTED"
  | "PARALLEL_INTERACTION_UNSUPPORTED"
  | "PARALLEL_ERROR_PROPAGATION_UNSUPPORTED"
  | "PARALLEL_RECURSIVE_CONTROL_UNSUPPORTED"
  | "PARALLEL_SUSPENSION_UNSUPPORTED"
  | "PARALLEL_TERMINAL_UNSUPPORTED"
  | "FOR_EACH_BODY_NODE_UNSUPPORTED"
  | "FOR_EACH_CONCURRENCY_UNSUPPORTED"
  | "FOR_EACH_INTERACTION_UNSUPPORTED"
  | "FOR_EACH_RECURSIVE_CONTROL_UNSUPPORTED"
  | "FOR_EACH_SUSPENSION_UNSUPPORTED"
  | "FOR_EACH_TERMINAL_UNSUPPORTED"
  | "unreachable_after_complete"
  // Retained for compatibility with diagnostics emitted before the canonical
  // flow-ast reachability pass became the compiler source of truth.
  | "FLOW_UNREACHABLE_AFTER_TERMINAL"
  | "output_key_collision"
  | "AMBIGUOUS_LOOP_BODY_OUTPUT"
  | "INVALID_TEMPLATE_FRONTMATTER"
  | "MISSING_REQUIRED_SECTION"
  | "UNKNOWN_FRONTMATTER_KEY"
  | "SPDD_ORDERING_VIOLATION"
  // Emitted as a WARNING, never an error: the node is well-formed and the
  // author has nothing to fix — the runtime behavior is what is missing.
  | "UNIMPLEMENTED_AT_RUNTIME";
