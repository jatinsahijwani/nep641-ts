# Error taxonomy

How a failed resolution is reported, and why it is reported that way. This is
the design note the typed errors in stage 3 are built against. Of what it
describes, only the [parser change](#audit-of-the-existing-errors) is
implemented so far.

Citations follow [SPEC-NOTES](./SPEC-NOTES.md#citations): `path:line` at the
commits pinned there. `resolver/` means
`intents/crates/signatures/nep641/src/resolver/`. The reference's RPC client is
`near-kit` 0.13.0, the version its `Cargo.lock` resolves.

Everything here is **read from source**. Nothing has been exercised against a
live node yet.

## Contents

- [Three categories and a fourth state](#three-categories-and-a-fourth-state)
- [The limit of this taxonomy](#the-limit-of-this-taxonomy)
- [Every failure point](#every-failure-point)
- [What fits none of the three](#what-fits-none-of-the-three)
- [Error precedence](#error-precedence)
- [Do not re-serialize before hashing](#do-not-re-serialize-before-hashing)
- [Proposed shape](#proposed-shape)
- [Audit of the existing errors](#audit-of-the-existing-errors)
- [Calls made](#calls-made)

---

## Three categories and a fourth state

The request came from Gem Wallet in the NEP-641 forum thread: a documented
taxonomy, so that wallets can "present clearer errors instead of treating every
verification failure as a generic rejection". Asked for specifics, they named
the distinction that matters to a user:

> whether the issue is temporary and can be retried, related to the account or
> its permissions, or caused by an invalid or unsupported request

| Category | What it tells the user | Published contents |
| -------- | ---------------------- | ------------------ |
| `temporary` | Nothing is known to be wrong. Try again. | RPC unavailable, pinned block missing, block consistency mismatch |
| `account` | The account, as it stands on chain, does not allow this. | key absent, key not `FullAccess`, no `w_resolve_auth` method, delegation declined by the contract |
| `invalid-request` | This authorization will not work. Sign a new one. | signature failure, `chain_id` / `signer_id` / `path` mismatch, future timestamp, `expect` mismatch, depth or count caps exceeded |

Those three are the whole surface for anything the resolver can attribute. There
is a fourth state for what it cannot:

| State | What it tells the user | Contents |
| ----- | ---------------------- | -------- |
| `unclassified` | The account's contract refused, and only its message says why. | contract rejections, with the raw message |

**A consumer must show that message.** It is the only explanation that exists.
An `unclassified` failure presented as a bare "something went wrong" is the
generic rejection this taxonomy is meant to replace.

### How this refines the published mapping

The published mapping lists "delegation declined by the contract" under account.
That stands wherever the resolver can tell that a delegation was declined. From
a contract rejection it cannot. A wallet contract refusing a disabled extension
and one refusing a bad signature both produce a panic with some text in it.

Filing every rejection under account would tell a user with a bad signature that
their account is at fault. So anything opaque goes to `unclassified` instead.
This follows from the limit published alongside the mapping, quoted below, which
already said some contract failures would land in a general bucket. The fourth
state is that bucket, given a name.

In practice no failure point below can currently be identified as a declined
delegation, so there is no variant for one. If the standard ever gives contracts
a structured way to say so, it belongs under `account`.

### What "retry" means

Retrying means running the whole resolution again against a newly fetched block,
not resending the failed call. A block the node does not have will still be
missing on the second request.

## The limit of this taxonomy

As already stated publicly:

> The resolver can classify its own checks precisely since it performs them.
> Contract-side failures come back as free-form panic strings, and the spec
> deliberately keeps them that way. So for anything a contract rejects, you get
> a category based on what the resolver knows plus the raw message passed
> through untouched. Some contract failures will land in a general bucket, and
> I would rather say that now than imply the taxonomy is exhaustive.

The source bears this out. The spec has no error variant: invalid
authorizations panic, the panic only SHOULD explain why, and resolvers treat
any view-call failure as a failed branch (`nep-0641.md:161-163`). The reference
keeps the message as an opaque string (`resolver/contract.rs:69-70`).

**Decision:** panic strings are never matched against. The reference wallet
happens to panic with `invalid signature` or `extension '...' is not enabled`
(`intents/contracts/wallet/src/error.rs:13-32`), but that wording belongs to
one contract and is not part of the standard.

## Every failure point

The **Kind** column names the proposed TypeScript variant. **†** marks a
failure that was not in the published mapping.

### Access-key attempt

| Failure | Source | Category | Kind |
| ------- | ------ | -------- | ---- |
| Blob is not an `AccessKeyAuthorization` † | `resolver/access_keys.rs:26` | none, see [precedence](#error-precedence) | not reported alone |
| `chain_id` mismatch | `resolver/access_keys.rs:29-31` | `invalid-request` | `chain-id-mismatch` |
| `signer_id` mismatch | `resolver/access_keys.rs:34-36` | `invalid-request` | `signer-id-mismatch` |
| `path` mismatch | `resolver/access_keys.rs:39-41` | `invalid-request` | `path-mismatch` |
| Encoding failure † | raised by this package's encoder | `invalid-request` | `encoding-failure` |
| Signature failure | `resolver/access_keys.rs:44-46` | `invalid-request` | `invalid-signature` |
| Block lookup failed | `resolver/access_keys.rs:60`, `:69` | by RPC error, below | |
| Timestamp later than the block | `resolver/access_keys.rs:72-74` | `invalid-request` | `timestamp-in-future` |
| Account exists, key absent | `resolver/access_keys.rs:93` | `account` | `key-absent` |
| Key exists, not `FullAccess` | `resolver/access_keys.rs:79-83` | `account` | `key-not-full-access` |
| Account does not exist, and is not this key's implicit account † | `resolver/access_keys.rs:97-101` | `account` | `account-not-found` |
| Key lookup failed for any other reason | `resolver/access_keys.rs:104` | by RPC error, below | |

Notes:

- **The reference reports the three key failures as one.** All of them become
  `NoFullAccess` (`resolver/access_keys.rs:107-109`). The published mapping
  separates "absent" from "not `FullAccess`", and the resolver does know which
  occurred, so this package keeps them apart. Full-access gas keys pass;
  function-call gas keys are rejected along with ordinary function-call keys.
- **`invalid-signature` covers several causes**: curve mismatch, a malformed
  point, a low-order key, an out-of-range recovery byte. The reference returns
  a bare `false` for all of them (`access_keys.rs:106-128`), and telling them
  apart would not change what the user does next.

### Contract attempt

| Failure | Source | Category | Kind |
| ------- | ------ | -------- | ---- |
| Account does not exist, or has no contract † | `resolver/contract.rs:40-42` | `account` | `no-resolver` |
| Contract has no `w_resolve_auth` method | `resolver/contract.rs:43-46`, as a panic | `account` | `no-resolver` |
| Contract rejected the authorization, for any reason | `resolver/contract.rs:43-50` | `unclassified` | `contract-rejected` |
| Contract ran out of gas or trapped † | `resolver/contract.rs:43-46`, `nep-0641.md:640` | `unclassified` | `contract-rejected` |
| Returned value is not an `AuthorizationResolution` † | `resolver/contract.rs:55` | `account` | `malformed-resolution` |
| Any other RPC error | `resolver/contract.rs:51` | by RPC error, below | |

**The reference does not recognise a missing method.** It produces
`ContractError::NoResolve` only for `AccountNotFound` and
`ContractNotDeployed`. A contract without `w_resolve_auth` comes back from the
node as a contract execution error
(`near-kit-0.13.0/src/client/rpc.rs:449-455`, and its test at `:1910-1944`), so
the reference reports it as `ContractError::Panic`, carrying text that mentions
`MethodNotFound`.

The published mapping promises this case as its own failure, and it can be kept
without reading the message: the node also returns a structured
`vm_error: { "MethodResolveError": "MethodNotFound" }`. This package classifies
on that field. If an endpoint omits it, the failure falls back to
`contract-rejected`. The recorded testnet fixture in stage 3 has to confirm the
field is really there.

### Resolver checks

| Failure | Source | Category | Kind |
| ------- | ------ | -------- | ---- |
| Response is for a different block | `resolver/mod.rs:340-348` | `temporary` | `block-mismatch` |
| Payload does not equal `expect` | `resolver/mod.rs:351-358` | `invalid-request` | `expect-mismatch` |
| Depth cap exceeded | `resolver/mod.rs:203-207` | `invalid-request` | `max-depth-exceeded` |
| Count cap exceeded | `resolver/mod.rs:211-216` | `invalid-request` | `too-many-sub-authorizations` |
| Non-empty `pending`, until stage 4 † | no counterpart | `invalid-request` | `pending-unsupported` |

Notes:

- **The block check follows the spec where the reference does not.** The
  resolver SHOULD check that each response refers to the requested block
  (`nep-0641.md:371`). The reference skips this on its default top-level request
  (`resolver/mod.rs:343`) and never applies it to the key lookup
  (`resolver/access_keys.rs:112-116`). This package checks every response.
  Behaviour differs only for a response from a block other than the one
  requested, which means a buggy RPC or a race, and accepting one defeats the
  purpose of block pinning. See
  [SPEC-NOTES](./SPEC-NOTES.md#the-block-check-is-skipped-where-it-matters-most).
- **Depth is checked before count.** With both caps at their default of zero,
  any `pending` entry reports the depth cap. Both name the node that *returned*
  `pending`, not the child that would have been resolved.
- **A cap is the resolver's setting, not a fault in the authorization.** A
  valid multisig fails a resolver left at the defaults. The category stands,
  since "unsupported request" is what Gem Wallet's wording covers, and the
  error carries the limit so an integrator can see which setting to raise.
- **Siblings race.** They resolve concurrently and the first failure ends the
  walk (`resolver/mod.rs:235`), so when several fail, which one is reported can
  vary between runs.

### RPC errors

The reference wraps all of these in `ResolveErrorKind::Rpc`
(`resolver/error.rs:38-39`) with no further distinction. They can come from the
chain ID lookup (`resolver/mod.rs:39`), the block fetch, the key lookup or the
view call. Line numbers are in `near-kit-0.13.0/src/error.rs`.

| Failure | Source | Category | Kind |
| ------- | ------ | -------- | ---- |
| Transport failure, timeout, HTTP 408, 429 or 5xx | `:173`, `:176`, `:183`, `:292` | `temporary` | `rpc-unavailable` |
| Node not synced, shard unavailable, internal error | `:279`, `:282`, `:285` | `temporary` | `rpc-unavailable` |
| Block unknown to the node | `:244` | `temporary` | `block-not-found` |
| Request refused, e.g. HTTP 401 or 403 † | `:176`, `:193` | `temporary` | `rpc-rejected` |
| Response is not understood † | `:186`, `:189`, `:289` | `temporary` | `rpc-rejected` |
| Account ID refused as malformed † | `:204` | `invalid-request` | `invalid-account-id` |

The last row cannot happen in Rust, where an `AccountId` is valid by
construction. Here it is a string, so a bad one can reach the resolver from its
caller.

The remaining `RpcError` variants concern chunks, epochs, receipts,
transactions, shards, contract state size and global contracts. None is an
expected answer to the four calls the resolver makes. Anything unrecognised is
reported as `rpc-rejected` with its message intact.

## What fits none of the three

A contract rejection fits none of them, and has its own
[state](#three-categories-and-a-fourth-state). Two more failures do not fit
either. The resolver does know what happened in these, so they are filed under
the nearest category, and that category is a default rather than a finding:

1. **A malformed resolution.** The contract has the method and returned
   something else. The user did nothing wrong, their permissions are fine, and
   retrying will not help. The contract is broken. Filed under `account`.
2. **A refused or unintelligible RPC response.** An expired API key is the
   integrator's problem. Retrying will not fix it, and the user cannot. Filed
   under `temporary`.

The reasons are under [Calls made](#calls-made).

One failure is kept out of the taxonomy entirely: **resolver misconfiguration**,
such as a depth cap above the count cap, which the reference treats as a panic
(`resolver/mod.rs:109-113`). It is a bug in the calling code, found before any
authorization is involved, and is thrown as an ordinary error.

Checking that the resolved payload is the one the dApp issued, and has not been
used before, is also outside. The NEP leaves both to the dApp
(`nep-0641.md:382`, `:429`).

## Error precedence

Both interpretations are tried at every node, so when both fail there are two
errors and one has to be reported.

| Access-key attempt | Reference reports | This package reports |
| ------------------ | ----------------- | -------------------- |
| did not parse | the contract error | the same |
| parsed, then failed a key check | the access-key error | the same |
| parsed, then could not finish because of an RPC failure | the contract error | **the RPC failure** |

The reference's rule is at `resolver/mod.rs:331-336`.

**A JSON parse failure is not an access-key error.** It becomes
`ResolveErrorKind::JSON`, not `::AccessKey`, and falls through to the contract
error. A blob meant for a contract should not produce a complaint about access
keys.

The same Rust variant is also what a malformed contract response produces
(`resolver/contract.rs:55`). Since the access-key one always falls through, a
`JSON` error that reaches a caller of the reference is always the contract's.
This package gives the two separate names.

### Where this departs from the reference

Take an ordinary account with no contract. The key lookup times out. The
contract attempt still gets its answer, "no contract", and the reference reports
that, because an RPC error is not `::AccessKey` either.

A timeout is temporary and "no contract" is permanent. Reporting the permanent
one when the truth is temporary tells users their account is unsupported because
the network had a bad moment, which is exactly the failure Gem Wallet asked to
have prevented. So once the blob has parsed, any `temporary` failure in the
access-key attempt is reported ahead of the contract error.

**This is a difference in classification, not in verdict.** The rule only runs
when both attempts have already failed, so the authorization is rejected either
way. Whether it is accepted or rejected is identical to the reference. Only the
explanation differs.

The spec leaves room for it. `nep-0641.md:361` assigns the access-key error to a
blob that "failed key verification" and does not mention verification that could
not finish.

The opposite case stays with the reference: a failed key check is reported even
if the contract attempt timed out, because there the spec is explicit.

### The other error is kept

The reported error can still be the less useful one. A slightly malformed
access-key blob for an ordinary account reports `no-resolver`, because the
account has no contract. That is correct under the rule and unhelpful to whoever
has to debug it. The proposed shape therefore carries the other attempt's
failure as well.

## Do not re-serialize before hashing

This is a usage rule, not an error type. It is here because breaking it produces
a verification failure with no visible cause: the reconstructed bytes differ
from the signed ones, and all the verifier can say is `invalid-signature`.

Credit to GitSerge-crypto, who verifies NEP-413-style signatures in production
and raised it on [near/NEPs#654][neps654]. Their verifiers hash the bytes they
were handed and never re-serialize first. They call this "the half people get
wrong when they validate a message by reconstructing it".

NEP-641 needs the rule stated with some care, because a verifier here *does*
rebuild one preimage. The signature covers a hash of the Borsh encoding, and
Borsh is not what travels on the wire. That is safe only because Borsh has one
encoding for a given set of field values. JSON does not. So the field values
must survive untouched:

- **`payload` is a string, even when it contains JSON.** Never parse it and
  stringify it again. Key order, whitespace and escaping are all signed.
- **`timestamp` keeps full nanosecond precision.** Passing it through `Date`
  drops digits that are part of the hash.
- **`callback_url` is signed.** Do not normalize it as a URL.
- **Forward the original blob.** Pass `w_resolve_auth` the string that arrived,
  not `formatAccessKeyAuthorization(parseAccessKeyAuthorization(blob))`.
  Sub-authorizations are opaque too (`nep-0641.md:367`).
- **Compare `expect` as a string**, not as parsed JSON
  (`resolver/mod.rs:351-352`).

## Proposed shape

A sketch to review, not an API commitment.

```ts
/** Where in the graph it happened. `path` is bottom-up, as everywhere here. */
interface ResolutionNode {
  accountId: AccountId;
  path: readonly AccountId[];
}

interface FailureBase {
  /** Null when it happened before the walk: chain ID or block fetch. */
  node: ResolutionNode | null;
  /** Text from the contract or the RPC node, untouched, when there is any. */
  message?: string;
  /** The attempt that precedence did not report, when both failed. */
  otherAttempt?: ResolveFailure | { kind: "not-access-key"; message: string };
}

type TemporaryFailure = FailureBase & { category: "temporary" } & (
    | { kind: "rpc-unavailable" }
    | { kind: "rpc-rejected" }
    | { kind: "block-not-found"; requested: string }
    | { kind: "block-mismatch"; requested: string; received: string }
  );

type AccountFailure = FailureBase & { category: "account" } & (
    | { kind: "key-absent"; accessKey: PublicKey }
    | { kind: "key-not-full-access"; accessKey: PublicKey }
    | { kind: "account-not-found"; accessKey: PublicKey }
    | { kind: "no-resolver" }
    | { kind: "malformed-resolution" }
  );

type InvalidRequestFailure = FailureBase & { category: "invalid-request" } & (
    | { kind: "invalid-account-id" }
    | { kind: "chain-id-mismatch"; expected: string; received: string }
    | { kind: "signer-id-mismatch"; expected: AccountId; received: AccountId }
    | {
        kind: "path-mismatch";
        expected: readonly AccountId[];
        received: readonly AccountId[];
      }
    | { kind: "invalid-signature" }
    | { kind: "encoding-failure" }
    | { kind: "timestamp-in-future"; timestamp: bigint; blockTimestamp: bigint }
    | { kind: "expect-mismatch"; expected: string; received: string }
    | { kind: "max-depth-exceeded"; limit: number }
    | { kind: "too-many-sub-authorizations"; limit: number }
    | { kind: "pending-unsupported" } // removed in stage 4
  );

/** `message` is required: it is all there is to show. */
type UnclassifiedFailure = FailureBase & {
  category: "unclassified";
  kind: "contract-rejected";
  message: string;
};

type ResolveFailure =
  | TemporaryFailure
  | AccountFailure
  | InvalidRequestFailure
  | UnclassifiedFailure;

class ResolveError extends Nep641Error {
  readonly failure: ResolveFailure;
}
```

A wallet that wants three messages, plus the contract's own words for the fourth
state, switches on `category`. One that wants more switches on `kind`. New kinds
may be added later, so a `switch` on `kind` needs a default that falls back to
the category. `ResolveErrorKind` is `#[non_exhaustive]` for the same reason
(`resolver/error.rs:21`).

`node` corresponds to `account_id` and `rev_path` on `ResolveError`
(`resolver/error.rs:10-17`), with the orientation this package uses.

## Audit of the existing errors

The stage 1 and 2 classes carry a message and nothing else: no category, no
kind, no node. That suits functions that run offline and know nothing of a
graph.

| Class | Thrown for | Against the taxonomy |
| ----- | ---------- | -------------------- |
| `Nep641Error` | base class | Stays as the base. `ResolveError` extends it. |
| `AuthorizationParseError` | blob is the wrong shape | **Changed**, see below. Never reported alone by the resolver. |
| `ParseCurveError` | malformed key or signature string | **Changed**, see below. |
| `TimestampFormatError` | timestamp is not RFC-3339 | **Changed**, see below. |
| `TimestampRangeError` | a value cannot be encoded | Becomes `encoding-failure` inside the resolver. |
| `MessageEncodingError` | a field has the wrong runtime type, or a nonce is not 32 bytes | Outside. A bug in the calling code, not a failed authorization. |
| `Nep413PayloadParseError` | malformed NEP-413 payload JSON | Outside. The resolver never reads that format. |

**One signature had to change.** `parseAccessKeyAuthorization` threw three
unrelated classes for one outcome, while precedence depends on a single
question: did it parse? Rust answers with one `serde_json::Error`
(`resolver/access_keys.rs:26`). It now throws only `AuthorizationParseError`,
with the specific error as its `cause`. This is a breaking change and ships in
0.3.0. `ParseCurveError` and `TimestampFormatError` are still thrown by the
functions that raise them directly.

`verifyAccessKeyAuthorization` keeps its signature. It can throw an encoding
error, as documented. The resolver catches that and treats it as a failed key
check, so it takes precedence over the contract error.

The answer to "did it parse?" also has to match the reference. In 0.2.0 it
accepted blobs the reference rejects. That is fixed in 0.2.1, and
[SPEC-NOTES](./SPEC-NOTES.md#jsonparse-accepts-blobs-serde-rejects) lists the
few cases where this package is still the stricter of the two.

## Calls made

Three questions were left to judgement. What was chosen, and why:

1. **A future timestamp stays `invalid-request`.** That is what was published.
   It is not quite permanent, though: if a fast clock or a lagging node caused
   it, the same authorization becomes valid once the chain catches up. So the
   error carries both timestamps, and a wallet can say "try again shortly" when
   the gap is small.
2. **The two remaining misfits take the nearest category.**
   `malformed-resolution` is under `account`, because the account's contract is
   what has to change. `rpc-rejected` is under `temporary`, because the
   published mapping puts RPC trouble there and the user is not at fault.
   Neither is `unclassified`: that state means the cause is unknown, and here it
   is known. Code that retries automatically should check `kind`, since
   retrying alone will not clear `rpc-rejected`.
3. **A missing block stays `temporary`.** That is right for a block the resolver
   has just fetched, which is the only kind stage 3 uses. It would be wrong for
   an old block chosen by the caller, which the node may have discarded for
   good. Revisit this if the resolver ever accepts one.

[neps654]: https://github.com/near/NEPs/pull/654
