import type { ResolutionNode, ResolveFailure } from "./failure.js";
import type { AuthorizationResolution } from "./resolution.js";
import type { PinnedBlock } from "./rpc.js";
import type { RpcTransport } from "./transport.js";

/** Everything both interpretations of a blob need to know. */
export interface AttemptContext {
  transport: RpcTransport;
  node: ResolutionNode;
  block: PinnedBlock;
}

/** The outcome of one interpretation. Attempts return failures, never throw. */
export type Attempt =
  | { ok: true; resolution: AuthorizationResolution }
  | { ok: false; failure: ResolveFailure };
