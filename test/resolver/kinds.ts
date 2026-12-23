/** Which of our kinds may stand for each error of the reference. */
export const KINDS: Record<string, string[]> = {
  "AccessKey::FromTheFuture": ["timestamp-in-future"],
  "AccessKey::InvalidChainId": ["chain-id-mismatch"],
  "AccessKey::InvalidPath": ["path-mismatch"],
  "AccessKey::InvalidSignerId": ["signer-id-mismatch"],
  "AccessKey::InvalidSignature": ["invalid-signature"],
  // Kept apart here. `access-key.test.ts` checks which is which.
  "AccessKey::NoFullAccess": [
    "key-absent",
    "key-not-full-access",
    "account-not-found",
  ],
  "Contract::NoResolve": ["no-resolver"],
  // Includes a missing method, which the reference does not recognise.
  "Contract::Panic": ["contract-rejected", "no-resolver"],
  InvalidPayload: ["expect-mismatch"],
  JSON: ["malformed-resolution"],
  MaxDepthExceeded: ["max-depth-exceeded"],
  // The reference does not tell RPC failures apart (`resolver/error.rs:38-39`).
  Rpc: ["rpc-unavailable", "rpc-rejected", "block-not-found", "block-mismatch"],
  TooManySubAuthorizations: ["too-many-sub-authorizations"],
};
