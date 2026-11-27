/**
 * Leaf type module for the A2A caller scope (RF-SEC-05).
 *
 * Kept free of imports so that `a2a/v1/identity.ts` can depend on it without
 * importing `routes/a2a/helpers.ts`, which would close an import cycle through
 * `a2a/v1/request-handler.ts`. `routes/a2a/helpers.ts` re-exports this type.
 */

/**
 * Authenticated caller scope extracted from the Hono context. When the auth
 * middleware is disabled (`apiKey` absent), both fields are `undefined` and
 * route handlers MUST treat the request as un-scoped — preserving the legacy
 * single-tenant default.
 */
export interface A2ACallerScope {
  ownerId: string | undefined;
  tenantId: string | undefined;
}
