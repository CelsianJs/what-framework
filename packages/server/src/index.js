// What Framework - Server Package Entry
// Re-exports SSR rendering, server actions, forms, revalidation, and adapters.

export * from './render.js';

// Re-export server actions
export {
  action,
  useOptimistic,
  onRevalidate,
  invalidatePath,
  handleActionRequest,
  getRegisteredActions,
  generateCsrfToken,
  validateCsrfToken,
  csrfMetaTag,
} from './actions.js';

// <Form>: the progressive-enhancement form that posts to the action endpoint.
export { Form, ACTION_ENDPOINT } from './form.js';

// Served server actions: wire the /__what_action route (Node + fetch adapters),
// and run a form posted to a page.
export {
  createActionHandler,
  createFormPostHandler,
  nodeActionMiddleware,
  fetchActionHandler,
} from './action-handler.js';

// Revalidation registry — app code calls revalidatePath/revalidateTag; the
// deploy adapter binds a what-isr engine via setRevalidationHandler.
export {
  revalidatePath,
  revalidateTag,
  setRevalidationHandler,
  getRevalidationHandler,
} from './revalidation-registry.js';

// Runtime-neutral deploy adapters. Node-only adapters are re-exported by the
// package's conditional Node entry so browser/edge bundles never resolve Node
// builtins merely because they import a client-safe server action.
export { createRequestHandler, createRouteRenderer } from './adapter/core.js';
export { createCloudflareHandler } from './adapter/cloudflare.js';

// Safe state serialization for inlining into <script> tags
export { serializeState } from './serialize.js';
