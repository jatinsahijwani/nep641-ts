# Error taxonomy

How a failed resolution is reported, and why it is reported that way. This is
the design note the typed errors in stage 3 are built against.

Citations follow [SPEC-NOTES](./SPEC-NOTES.md#citations): `path:line` at the
commits pinned there. `resolver/` means
`intents/crates/signatures/nep641/src/resolver/`. The reference's RPC client is
`near-kit` 0.13.0, the version its `Cargo.lock` resolves.

This note was first written from source alone. It has since been checked against
a live testnet node, and [what that changed](#what-a-live-node-changed) is
listed below. Where a row rests on a recorded response, the recording is in
[`test/fixtures/testnet/`](../test/fixtures/testnet). Not observed, and still
read from source: HTTP 401 and 403, and the node's own timeout, sync and shard
errors.

## Contents

- [Three categories and a fourth state](#three-categories-and-a-fourth-state)
- [The limit of this taxonomy](#the-limit-of-this-taxonomy)
- [Every failure point](#every-failure-point)
- [An error that accepts](#an-error-that-accepts)
- [What a live node changed](#what-a-live-node-changed)
- [What fits none of the three](#what-fits-none-of-the-three)
- [Error precedence](#error-precedence)
- [Do not re-serialize before hashing](#do-not-re-serialize-before-hashing)
- [Shape](#shape)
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

The **Kind** column names the TypeScript variant. **†** marks a
failure that was not in the published mapping.

### Access-key attempt

The caller's account ID is checked first, before any request is made.

| Failure | Source | Category | Kind |
| ------- | ------ | -------- | ---- |
| Account ID is malformed † | no counterpart | `invalid-request` | `invalid-account-id` |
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
`contract-rejected`.

**Confirmed on testnet, with a condition.** The field is there in the answer of
`EXPERIMENTAL_call_function`. The older `query` method has only the sentence
`wasm execution failed with error: MethodResolveError(MethodNotFound)`, inside a
successful result. So the resolver requires the `EXPERIMENTAL_*` methods and
does not fall back to `query`: see
[SPEC-NOTES](./SPEC-NOTES.md#the-resolver-depends-on-experimental_-rpc-methods).

**An account without a contract is also an execution error**, with
`vm_error: { "CompilationError": { "CodeDoesNotExist": ... } }`. `near-kit`
turns it into `ContractNotDeployed` (`rpc.rs:415-427`). An account that does not
exist has a cause of its own, `UNKNOWN_ACCOUNT`.

**The contract's message comes from `vm_error.ExecutionError`**, not from
`data`, which is where the reference takes it (`rpc.rs:439-449`). Both hold the
same text, but `data` holds it as Rust debug output. A contract that panics with
a quote and a line break gives:

| Field | Text |
| ----- | ---- |
| `vm_error.ExecutionError` | `Smart contract panicked: unknown command "reject"`, a real line break, `nothing authorized` |
| `data` | `Function call returned an error: ExecutionError("Smart contract panicked: unknown command \"reject\"\nnothing authorized")` |

Only the first can be shown to a user untouched. Reading it is not matching on
it: the field is chosen by its place in the response. If it is missing, `data`
is used instead.

### Resolver checks

| Failure | Source | Category | Kind |
| ------- | ------ | -------- | ---- |
| Response is for a different block | `resolver/mod.rs:340-348` | `temporary` | `block-mismatch` |
| Payload does not equal `expect` | `resolver/mod.rs:351-358` | `invalid-request` | `expect-mismatch` |
| Depth cap exceeded | `resolver/mod.rs:203-207` | `invalid-request`, a [default](#what-fits-none-of-the-three) | `max-depth-exceeded` |
| Count cap exceeded | `resolver/mod.rs:209-216` | `invalid-request`, a [default](#what-fits-none-of-the-three) | `too-many-sub-authorizations` |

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
- **`expect-mismatch` is charged to the sub-authorization**, the node whose
  payload differed, and carries both strings. They are compared as decoded
  strings, so two payloads that look identical can differ; the message escapes
  everything outside printable ASCII so the difference shows. See
  [SPEC-NOTES](./SPEC-NOTES.md#expect-is-compared-as-a-decoded-string).
- **A cap is the resolver's setting, not a fault in the authorization.** A
  valid multisig fails a resolver left at the defaults, and "sign a new one" is
  the wrong advice for it. So the caps do not really fit `invalid-request`, and
  are listed under [what fits none of the three](#what-fits-none-of-the-three).
  The error carries `limit`, the configured cap and the number the reference's
  error carries, so an integrator can see which setting to raise.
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

**The HTTP status is read before the body.** Rate limiting on testnet arrives as
HTTP 429 with a well-formed JSON-RPC error whose code is `-429`, which has no
`cause`, and whose `id` is not the one that was sent. Read body first, that is
an unrecognised error.

**The JSON-RPC code is not used.** An unknown block, an account that does not
exist, an absent key and a contract panic all came back as `-32000` over HTTP
200. Only `cause.name` separates them.

**"Temporary" can still be a dead end.** An endpoint being retired may answer
429 for good, with the reason in the message. `rpc.testnet.near.org` does. The
message is passed on, so show it to whoever runs the integration.

The remaining `RpcError` variants concern chunks, epochs, receipts,
transactions, shards, contract state size and global contracts. None is an
expected answer to the four calls the resolver makes. Anything unrecognised is
reported as `rpc-rejected` with its message intact.

## An error that accepts

Everywhere else an error means rejection, so mistaking one costs a retry. There
is one exception. When the key lookup answers that the account **does not
exist**, and the account ID is the one the key derives, the resolver *accepts*
(`resolver/access_keys.rs:95-101`, `nep-0641.md:356`).

So that error has to be checked against the pinned block exactly as a successful
result would be. Suppose the owner of an implicit account has created it and
removed the original key. From then on that key must be refused. A node that
answers from an older block, before the account existed, says "does not exist",
and that answer lets the removed key back in. Nothing else in the resolution
would notice: the block was fetched correctly and the signature is genuine.

The check is possible because nodes name the block in errors too, as
`cause.info.block_hash`. Every recorded `UNKNOWN_ACCOUNT`, `UNKNOWN_ACCESS_KEY`
and `CONTRACT_EXECUTION_ERROR` has it. An error that names a different block, or
none, is reported as `block-mismatch` and never accepted. The reference cannot
make this check, because its client drops the hash from errors
(`near-kit-0.13.0/src/client/rpc.rs:312-320`).

The same rule is applied to the errors that reject. Those would be safe to
believe, but the answer could be wrong, and "try again" is the honest report.

## What a live node changed

| Before | Observed | Now |
| ------ | -------- | --- |
| The missing-method field was unconfirmed | Present in `EXPERIMENTAL_call_function`, absent from `query` | `EXPERIMENTAL_*` is required |
| A malformed account ID was an RPC error of its own, `near-kit`'s `InvalidAccount` | A generic `PARSE_ERROR` that does not identify the argument | Checked locally, before any request |
| HTTP 429 was a transport failure | It can carry a JSON-RPC body that looks like an unknown error | The status is read first |
| Contract messages were passed on untouched, with no field named | `data` holds an escaped copy | Taken from `vm_error.ExecutionError` |
| "Checks every response" did not mention errors | Errors name their block too | They are checked, and [one of them has to be](#an-error-that-accepts) |
| "No contract" had no wire shape | `vm_error.CompilationError.CodeDoesNotExist` | Classified on that field |

No failure changed category, and no new kind was needed.

## What fits none of the three

A contract rejection fits none of them, and has its own
[state](#three-categories-and-a-fourth-state). Three more failures do not fit
either. The resolver does know what happened in these, so they are filed under
the nearest category, and that category is a default rather than a finding:

1. **A malformed resolution.** The contract has the method and returned
   something else. The user did nothing wrong, their permissions are fine, and
   retrying will not help. The contract is broken. Filed under `account`.
2. **A refused or unintelligible RPC response.** An expired API key is the
   integrator's problem. Retrying will not fix it, and the user cannot. Filed
   under `temporary`.
3. **A cap exceeded**, `max-depth-exceeded` or `too-many-sub-authorizations`.
   The authorization may be perfectly valid, and the verifier's setting is what
   refuses it. Nothing the user can sign will help; the integrator can raise
   the cap. Filed under `invalid-request`, because the published mapping put it
   there and Gem Wallet's wording, "an invalid **or unsupported** request",
   covers a request this verifier does not support. Against a graph built to
   exhaust the resolver, a cycle for example, the category is exact.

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

### Two cases the table does not cover

- **No block could be fetched.** Neither attempt can finish, but the checks on
  the message itself need no block. If one of them failed, it is reported, as a
  failed key check is above. Otherwise the RPC failure is, with no node.
- **The contract answered, and something failed after.** A mismatched
  `expect` at that node, a cap it runs into, or a failure anywhere below it.
  The contract did not fail, so there is one error and not two. The failure is
  reported, with the node's failed key check attached when there was one, as
  the reference reports its depth cap at default limits
  (`resolver/mod.rs:203-207`). But a key lookup that could not finish is
  reported first, for the reason just given, now applied to the whole graph: a
  key that had answered would have taken precedence and ended the branch, so
  the later failure might not have happened. If several nodes on the path had
  one, the highest is reported. This, too, changes the explanation and never
  the verdict. See
  [SPEC-NOTES](./SPEC-NOTES.md#an-unfinished-key-lookup-below-the-top-level).

### Below the top level

Every node is resolved the same way, so all of the above applies to each
sub-authorization unchanged, and the reported failure names the node it
happened at. When both of a sub-authorization's attempts fail, precedence picks
one exactly as at the top level, and the other is kept. That case needs no kind
of its own: a "both failed" kind would replace a precise category with a vague
one, while the reported failure keeps its own category and `otherAttempt` keeps
the rest. The recordings check it on a sub-authorization whose key check fails
on an account with no contract: the reference reports the access-key error, and
so does this package.

When more than one branch fails, the first to fail ends the resolution and is
the one reported. Which one that is can change from one call to the next. Only
the verdict is guaranteed.

### The other error is kept

The reported error can still be the less useful one. A slightly malformed
access-key blob for an ordinary account reports `no-resolver`, because the
account has no contract. That is correct under the rule and unhelpful to whoever
has to debug it. The shape therefore carries the other attempt's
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
- **Compare `expect` as a string**, not as parsed JSON and not normalized
  (`resolver/mod.rs:351-352`). And when writing a contract, set `expect` to a
  copy of the payload's bytes, never a rebuilt value: see
  [SPEC-NOTES](./SPEC-NOTES.md#expect-is-compared-as-a-decoded-string).

## Shape

Implemented in [`src/resolver/failure.ts`](../src/resolver/failure.ts). In
outline:

```ts
type ResolveFailure = {
  category: "temporary" | "account" | "invalid-request" | "unclassified";
  kind: string; // see the tables above; each kind belongs to one category
  /** Null when it happened before the walk: chain ID or block fetch. */
  node: { accountId: AccountId; path: readonly AccountId[] } | null;
  /** Text from the contract or the RPC node, untouched, when there is any. */
  message?: string; // required on "contract-rejected"
  /** What precedence did not report: the other attempt, or what an unfinished key lookup was put ahead of. */
  otherAttempt?: ResolveFailure | { kind: "not-access-key"; message: string };
  // ...and what is specific to the kind: `accessKey`, `expected` and
  // `received`, `timestamp` and `blockTimestamp`, `limit`
};

class ResolveError extends Nep641Error {
  readonly failure: ResolveFailure;
}
```

It is a discriminated union, so checking `kind` narrows to the right fields.

Two things changed from the sketch this note first proposed:

- **`block-mismatch.received` can be null.** A response may fail to name any
  block, and that is no better than naming the wrong one.
- **A cap error carries `limit`, the configured cap**, as the reference's
  does. It is not a count observed during the walk, which would be partial,
  and would vary when siblings race.

`pending-unsupported`, which 0.3.0 reported for any sub-authorization, is gone.
At the default caps the same authorization is refused with
`max-depth-exceeded`, `limit: 0`, as the reference refuses it.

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
