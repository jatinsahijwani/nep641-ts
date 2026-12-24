# Spec notes

Observations from porting [NEP-641][nep641] to TypeScript: things the spec does
not say, places where the prose and the reference implementation disagree, and
the decisions that had to be made as a result.

This package is ported from the Rust reference implementation, not from the
spec prose. **Where the two disagree, the code wins** — it is what deployed
contracts are verified against — and the disagreement is recorded here.

If you are implementing NEP-641 in another language, this is the document to
read. Everything below was verified against source; nothing is inferred from
the prose alone.

The findings are counted in two lists at the end, and the two are different
kinds of thing:

- **[Divergences from the reference](#divergences-from-the-reference)**: inputs
  on which this package's output differs from the Rust reference's, whether in
  the verdict or only in how a failure is reported.
- **[Choices where the spec is silent](#choices-where-the-spec-is-silent)**:
  questions the spec leaves open, or answers only ambiguously, and how they
  were settled. In each of these this package does what the reference does,
  or produces the same bytes.

Until 0.4.0 both kinds were counted together in one table of 13, and 11 of
those entries were not divergences. The
[correction](#correction-to-the-count-before-040) gives their old and new
numbers.

## Citations

Two reference trees, pinned at the commits these notes were written against:

| Tree | Repository | Commit |
| ---- | ---------- | ------ |
| `intents/` | [`near/intents`](https://github.com/near/intents) | `ec1e75adb964a6688d5b93777521340224fd19ce` (2026-08-13) |
| `nep-0641.md` | [`near/NEPs`](https://github.com/near/NEPs) | `e5be32dd19fa08775088e7647d7b332b5535ddc5` (2026-08-12) |

Line numbers are cited as `path:line` and are only meaningful at those commits.
Both trees are gitignored; see the [generator README](../tools/vectors/README.md)
for how to obtain them.

Findings marked **verified against reference vectors** are checked on every
`npm test` run, against output from binaries that link the reference crate
directly — `test/vectors.test.ts` for the stage-1 envelope, and
`test/access-keys.test.ts`, `test/verify.test.ts`, `test/nep413.test.ts` and
`test/keys.test.ts` for stage 2. For stage 3, `test/resolver/` replays responses
recorded from testnet, and compares the outcome with what the reference's own
resolver makes of the same responses. Stage 4 does the same for graphs of
sub-authorizations, in `test/resolver/nested.test.ts`. Findings marked **read
from source** are not yet exercised by code here.

---

## Contents

- [Borsh layout of `OffchainMessage`](#borsh-layout-of-offchainmessage)
- [`path` is always Borsh-encoded](#path-is-always-borsh-encoded)
- [Timestamp has three representations](#timestamp-has-three-representations)
- [Pre-epoch timestamps are unrepresentable](#pre-epoch-timestamps-are-unrepresentable)
- [RFC-3339 subsecond formatting](#rfc-3339-subsecond-formatting)
- [Path orientation: the `rev_path` trap](#path-orientation-the-rev_path-trap)
- [A JavaScript-specific hazard: `u64` and `number`](#a-javascript-specific-hazard-u64-and-number)
- [Three hash functions live in this code path](#three-hash-functions-live-in-this-code-path)
- [`deny_unknown_fields` is one level deep](#deny_unknown_fields-is-one-level-deep)
- [`AccessKeySchema` is adjacently tagged](#accesskeyschema-is-adjacently-tagged)
- [ed25519 verification is cofactorless](#ed25519-verification-is-cofactorless)
- [The secp256k1 recovery byte is checked but unused](#the-secp256k1-recovery-byte-is-checked-but-unused)
- [Two parsers for `"<curve>:<base58>"`](#two-parsers-for-curvebase58)
- [Account IDs are validated on the way in only](#account-ids-are-validated-on-the-way-in-only)
- [`JSON.parse` accepts blobs serde rejects](#jsonparse-accepts-blobs-serde-rejects)
- [The block check is skipped where it matters most](#the-block-check-is-skipped-where-it-matters-most)
- [`JSON.parse` rounds the block timestamp](#jsonparse-rounds-the-block-timestamp)
- [The resolver depends on `EXPERIMENTAL_*` RPC methods](#the-resolver-depends-on-experimental_-rpc-methods)
- [The depth and count caps](#the-depth-and-count-caps)
- [`expect` is compared as a decoded string](#expect-is-compared-as-a-decoded-string)
- [The spec's algorithm and the reference reach the same verdicts](#the-specs-algorithm-and-the-reference-reach-the-same-verdicts)
- [After the first failure](#after-the-first-failure)
- [An unfinished key lookup, below the top level](#an-unfinished-key-lookup-below-the-top-level)
- [Findings recorded for later stages](#findings-recorded-for-later-stages)
- [Divergences from the reference](#divergences-from-the-reference)
- [Choices where the spec is silent](#choices-where-the-spec-is-silent)

---

## Borsh layout of `OffchainMessage`

**Status:** verified against reference vectors.

`OffchainMessage` derives `BorshSerialize` with no field-level overrides except
on `timestamp` (`intents/crates/signatures/nep641/src/message.rs:21-25`), so
fields serialize in declaration order:

| # | Field | Rust type | Borsh encoding |
| - | ----- | --------- | -------------- |
| 1 | `chain_id` | `String` | u32 LE byte length, then UTF-8 |
| 2 | `signer_id` | `AccountId` | u32 LE byte length, then UTF-8 |
| 3 | `path` | `Vec<AccountId>` | u32 LE element count, then each element |
| 4 | `timestamp` | `Timestamp` | u64 LE nanoseconds |
| 5 | `payload` | `String` | u32 LE byte length, then UTF-8 |

`AccountId` is worth stating explicitly because it looks like it might be
special and is not. Its Borsh implementation delegates straight to the inner
`Box<str>` (`near-account-id-2.6.0/src/borsh.rs:9-13`), making it byte-identical
to a `String`. There is no length quirk and no validation on the write path —
validation happens only on *de*serialization
(`near-account-id-2.6.0/src/borsh.rs:21-32`).

The canonical hash prefixes a domain separator to the hasher state before the
Borsh bytes (`message.rs:216-227`), with the separator defined at
`message.rs:94`:

```text
SHA3-256( b"NEAR_NEP641_OFFCHAIN_MESSAGE/V1" || borsh(msg) )
```

This layout is not taken on trust. It reproduces both hashes asserted in the
reference doctests exactly — see `test/hash.test.ts`.

## `path` is always Borsh-encoded

**Status:** verified against reference vectors. Answers a question the spec
leaves genuinely open.

`path` carries `skip_serializing_if = "Vec::is_empty"`, which makes it easy to
assume it vanishes from the canonical hash when empty. It does not.

The attribute is nested inside a `cfg_attr(feature = "serde", ...)` block
(`message.rs:48-52`) and therefore applies **only to JSON**. The Borsh
`cfg_attr` block (`message.rs:21-25`) carries no field-level attribute for
`path` at all.

So a top-level message with an empty path still contributes its four-byte
little-endian count of zero to the hash preimage. The spec reproduces the
`skip_serializing_if` annotation in its type listing
(`nep-0641.md:235`) without saying which encoding it governs, so a reader
working from the prose alone has no way to tell.

The generated vectors confirm both halves of this at once. For the `path_empty`
case the reference emits

```json
{"chain_id":"mainnet","signer_id":"wallet.near","timestamp":"...","payload":"..."}
```

with no `path` key at all, while its Borsh encoding of the same message is

```text
07000000 6d61696e6e6574                    chain_id  "mainnet"
0b000000 77616c6c65742e6e656172            signer_id "wallet.near"
00000000                                   path      present, empty
15cdd70c1fd8c818                           timestamp
0c000000 48656c6c6f2c204e65617221          payload   "Hello, Near!"
```

Absent from JSON, present in Borsh, in the same message.

## Timestamp has three representations

**Status:** verified.

The spec names two ("RFC-3339 string in JSON, `u64` nanoseconds in Borsh",
`nep-0641.md:239`). There are three, and conflating any two is a bug.

| Context | Representation | Source |
| ------- | -------------- | ------ |
| Borsh (the canonical hash) | u64 LE **nanoseconds** | `message.rs:69-82` |
| JSON wire | RFC-3339 string, full nanosecond precision | `defuse-time/src/lib.rs:17-25`, `:213-218` |
| NEP-413 `recipient` | RFC-3339 **truncated to whole seconds** | `message.rs:273-281` |

The third is the one the spec's field comment does not prepare you for. The
`recipient` string is built with `self.timestamp.truncate_subsecs()`
(`message.rs:280`), which zeroes the nanosecond field
(`defuse-time/src/lib.rs:130-135`). The spec does document this in the NEP-413
mapping table (`nep-0641.md:331`) and explains the reasoning — truncation is
cosmetic, to reduce UI clutter, and full precision stays bound through the
`nonce`, which is the canonical hash over the untruncated value.

The practical consequence: **the `recipient` a user sees and the `timestamp`
that is hashed are not the same value.** Truncating before hashing, or hashing
before building the recipient without truncating, both produce signatures no
contract will accept.

This package makes the distinction unavoidable by storing `timestamp` as a
`bigint` of nanoseconds and requiring an explicit conversion at each boundary.

## Pre-epoch timestamps are unrepresentable

**Status:** verified. Not mentioned anywhere in the spec.

The Borsh conversion chain is `Timestamp` → `as_nanos() -> i128`
(`defuse-time/src/lib.rs:139-141`) → `u64::try_from`
(`defuse-time/src/borsh.rs:93-96`, applied at `:24-28`). The final conversion
is fallible, and for any timestamp before 1970-01-01T00:00:00Z it fails: Rust
returns an `io::Error` and the message cannot be serialized or hashed at all.

`Timestamp` itself is perfectly capable of representing pre-epoch instants —
`defuse-time` round-trips negative nanosecond values in its own tests
(`defuse-time/src/lib.rs:244-254`) — so the restriction is introduced solely by
the `u64` chosen for the Borsh representation.

The spec says only "UNIX timestamp at the time of signing", with no stated
range.

**Decision:** reject negative nanoseconds with a typed error at the boundary
rather than let JavaScript's `BigInt.asUintN` wrap silently. A wrapped value
would produce a plausible-looking hash that no contract would ever accept,
failing at the wallet rather than at the call site. This matters more in
TypeScript than in Rust, where the type system makes the failure unavoidable.

In practice no legitimate signing client is affected: the timestamp is "now,
minus about 60 seconds" (`nep-0641.md:255`).

## RFC-3339 subsecond formatting

**Status:** read from the formatter implementation, then verified against
reference vectors.

The JSON representation goes through `Display`, which uses the `time` crate's
well-known `Rfc3339` format (`defuse-time/src/lib.rs:213-218`). The subsecond
rule is not something you can guess, and getting it wrong breaks JSON
round-tripping of any `AccessKeyAuthorization`:

1. If the nanosecond component is **zero, no fractional part is emitted at
   all** — not `.0`, not `.000000000`. The formatter guards on non-zero before
   writing the decimal point (`time-0.3.54/src/formatting/formattable.rs:868-875`).
2. Otherwise the nanoseconds are padded to nine digits and **trailing zeros are
   stripped**, keeping at least one digit
   (`time-0.3.54/src/num_fmt.rs:387-440`).

So:

| Nanoseconds | Rendered |
| ----------- | -------- |
| `0` | `2026-08-05T07:28:00Z` |
| `100000000` | `2026-08-05T07:28:00.1Z` |
| `123456789` | `2026-08-05T07:28:00.123456789Z` |
| `120000000` | `2026-08-05T07:28:00.12Z` |

The reference's own tests show only the first and third cases
(`defuse-time/src/lib.rs:292-301`), which is exactly the pair that leaves the
trailing-zero rule ambiguous — both are consistent with "always nine digits or
none". The 1-to-8 digit cases had to be read out of the formatter, and are now
pinned by generated vectors (`ts_one_digit`, `ts_two_digits`,
`ts_milliseconds`) that put the reference's actual output in the fixture file.

This is worth dwelling on as a porting hazard. An implementation that always
emits nine digits passes every test the reference ships, and still produces a
JSON envelope that differs from the reference's for any timestamp whose
nanosecond component ends in a zero — which is *every* timestamp a JavaScript
client produces, since `Date.now()` is millisecond-precision and leaves the low
six digits zero.

Because `recipient` is always truncated to whole seconds, it always takes case
1 and never carries a fractional part.

Parsing is more permissive than formatting: offsets are accepted and normalized
to UTC (`defuse-time/src/lib.rs:303-320`), so `2026-06-25T09:53:42.123456789-04:00`
and `2026-06-25T13:53:42.123456789Z` parse to the same instant. This package
matches that on the parse side and always emits the `Z` form.

## Path orientation: the `rev_path` trap

**Status:** verified. The single most consequential porting decision here.

The spec states one orientation for `path`, bottom-up — direct parent first,
top-level resolver last — and applies it to both the `w_resolve_auth` argument
and the signed `OffchainMessage.path`, which contracts compare for plain
equality (`nep-0641.md:214`). Its own pseudo-code descends by *prepending*:

```text
sub_path = [account] + path             # prepend parent ID (bottom-up)
```

— `nep-0641.md:410`

The Rust reference uses the **opposite internal convention**. It stores the
path top-level-first, names it `rev_path`, and descends by *appending*:

```rust
rev_path.push(account_id);              // resolver/mod.rs:219
```

It then reverses at the two boundaries where orientation becomes observable —
serialization:

```rust
#[serde_as(as = "Reversed")]
#[serde(rename = "path")]
pub rev_path: &'a [AccountId],          // client.rs:22-24
```

and signed-path comparison:

```rust
if !auth.msg.path.iter().eq(rev_path.iter().rev()) {   // resolver/access_keys.rs:39
```

Both approaches emit identical bytes. The NEP explicitly permits either:
"Resolvers may keep the path top-down internally for cheap appends and reverse
on serialization" (`nep-0641.md:87`).

**Why this is a trap.** The field is named `path` in the type and `rev_path` in
the resolver, and they hold opposite orientations. A port that follows the Rust
resolver's structure while naming its variable `path` — the obvious thing to do
— emits a reversed path. Nothing catches it: the JSON is well-formed, the types
are right, the contract simply reports an invalid path or an invalid signature.
Worse, it is invisible at depth 0 and 1, where a path of length 0 or 1 is its
own reverse. **The first failing case is depth 2**, which is exactly the case a
test suite is least likely to cover.

**Decision:** use the spec's bottom-up orientation everywhere — in the type, in
memory, and on the wire — and descend by prepending (`[account, ...path]`).
There is no reversal anywhere in this package, so there is no reversal to
misplace. The cost is allocating a new array per descent instead of pushing;
paths are bounded by the depth cap and are typically length 0 to 2, so this is
irrelevant in practice. The Rust reference's choice makes sense in Rust, where
`Vec::push` avoids a reallocation on a hot path; that trade-off does not carry
over.

## A JavaScript-specific hazard: `u64` and `number`

**Status:** verified. Not a spec issue at all — a porting trap specific to
JavaScript, recorded here because anyone else porting NEP-641 to JavaScript
will hit it.

The `borsh` npm package accepts a plain `number` wherever the schema says
`u64`, and converts it without complaint:

```js
serialize("u64", 1785914880123456789n)  // 15cdd70c1fd8c818  — correct
serialize("u64",  1785914880123456789)  // 00cdd70c1fd8c818  — silently wrong
```

The two differ in the first byte. The `number` literal has already been rounded
to the nearest double before the encoder ever sees it, so what gets encoded is
a different instant, and the result is a perfectly well-formed message with a
plausible-looking canonical hash that no contract will ever accept.

Every realistic nanosecond timestamp is past `Number.MAX_SAFE_INTEGER`
(9007199254740991, about 1970-04-15 in nanoseconds), so this is not an edge
case — it is what happens to any implementation that reaches for `number`
first.

This package types `timestamp` as `bigint`, which stops it at compile time for
TypeScript callers, and additionally checks the runtime type when serializing,
since JavaScript callers get no such protection. The check lives in
`src/codec/schema.ts`.

## Three hash functions live in this code path

**Status:** verified against reference vectors.

Three different 32-byte hashes appear between building a message and deriving
an account ID. None of them will ever complain about being handed the wrong
preimage, and two of them differ only in a padding byte.

| Hash | Used for | Preimage | Source |
| ---- | -------- | -------- | ------ |
| **SHA3-256** | the canonical message hash | `DOMAIN_SEPARATOR ‖ borsh(msg)` | `message.rs:216-227` |
| **SHA-256** | the NEP-413 prehash | `borsh((u32 2147484061, payload))` | `nep413/src/lib.rs:31-39` |
| **Keccak-256** | secp256k1 implicit account IDs | the 64-byte public key | `access_keys.rs:164` |

The first two are *chained*, not alternatives: the canonical hash becomes the
NEP-413 payload's `nonce`, and the prehash is then taken over the payload
containing it. Substituting either for the other produces a well-formed 32-byte
value, a well-formed signature, and a verification failure with no diagnostic
anywhere.

The third is the classic trap. `defuse_digest::sha3::Keccak256` is **legacy
Keccak**, not SHA3-256, despite living in a module called `sha3` — the two
differ only in the domain-padding byte. Deriving an implicit account with
SHA3-256 gives a plausible 20-byte address belonging to nobody.

This package keeps them in separate modules with names that cannot be confused
(`offchainMessageHash`, `nep413Prehash`, and the derivation inside
`toImplicitAccountId`), and the generated vectors carry both the canonical hash
and the prehash for every case so the tests assert they differ rather than
assuming it.

## `deny_unknown_fields` is one level deep

**Status:** verified against reference vectors.

An offchain resolver tries **both** interpretations of every blob it is given:
`AccessKeyAuthorization`, and a `w_resolve_auth` view call on the contract
(`nep-0641.md:359-361`). So a contract-defined blob must not accidentally parse
as an access-key authorization. That is what `#[serde(deny_unknown_fields)]` at
`access_keys.rs:25` is for, and the comment above it says so:

> reduce collisions with other authorization schemas on offchain resolver

The attribute sits on `AccessKeyAuthorization` and on nothing else. Measured,
by running each shape through `serde_json::from_str` in the reference:

| Unknown field in | Verdict |
| ---------------- | ------- |
| the top-level object | **rejected** |
| `msg` | accepted — `OffchainMessage` has no such attribute (`message.rs:15-19`) |
| `via` | accepted — see below |
| `via.extra` | accepted — the `Nep413` variant body has no such attribute |

The `via` row is the surprising one, and it is why this was measured rather
than reasoned about. Serde's adjacently-tagged deserializer looks for its tag
key and its content key and ignores everything else; it does not reject
strangers.

So the collision avoidance is real but shallow: a foreign blob is kept out by
its top-level key names and by nothing else. A contract-defined blob that
happened to use exactly `msg`, `via`, `access_key` and `signature`, with
compatible types, would be read as an access-key authorization no matter what
else it contained.

Two related defaults, both confirmed the same way: `msg.path` has
`serde(default)` (`message.rs:48-52`) so an absent path is an empty one, and
`callback_url` has `serde(default)` (`access_keys.rs:87-92`) so absent and
`null` both mean no callback URL.

## `AccessKeySchema` is adjacently tagged

**Status:** verified against reference vectors.

`#[serde(tag = "schema", content = "extra")]` (`access_keys.rs:77`) is serde's
**adjacently**-tagged representation, not the internally-tagged one the wire
shape suggests at a glance. Two consequences.

First, `extra` is written **unconditionally**, so an authorization with no
callback URL is:

```json
{ "schema": "nep413", "extra": {} }
```

and not `{"schema": "nep413"}`. The NEP shows only the populated form
(`nep-0641.md:320`). This was recorded as a prediction in stage 1 and is now
measured from both sides: `parse_cases.extra_empty` is accepted and
`parse_cases.extra_absent` is **rejected** with `missing field 'extra'`.

Second, `extra` is not a field of the Rust variant. The variant is
`Nep413 { callback_url }`; `extra` is only the name serde gives the container
it puts the variant body in. So this package's domain type is
`{ schema: "nep413", callbackUrl?: string }` with no `extra`, and the envelope
is added and removed at the serialization boundary along with the snake_case.

## ed25519 verification is cofactorless

**Status:** verified against reference vectors.

This is the finding most likely to produce a working-looking port that accepts
authorizations no contract will.

`Ed25519::verify` (`crypto/src/ed25519.rs:17-38`) is an explicit low-order-key
rejection followed by dalek's ordinary `verify()` — **not** `verify_strict()`.
Unpacked:

| Check | Reference | Source |
| ----- | --------- | ------ |
| small-order `A` | rejected | `ed25519.rs:18-22` |
| non-canonical `A` encoding, `y ≥ p` | **accepted**, `y` is reduced | `verifying.rs:175-183` |
| `s` outside `[0, ℓ)` | rejected | `signature.rs:89-94` |
| small-order `R` | accepted | not checked; `verify_strict` would (`:380`) |
| equation | **cofactorless**: recompute `-[k]A + [s]B`, compare *compressed bytes* | `verifying.rs:221-226, 557-563` |

`@noble/curves`' high-level `verify` differs on two of those rows. It uses the
**cofactored** equation — `RkA.subtract(SB).clearCofactor().is0()` — and under
`zip215: false` it also rejects a non-canonical `A` that the reference accepts.
So the two disagree in *both* directions, and one of those directions is a
false accept in an authorization library.

The gap is not hypothetical, and the generated `verify_cases.ed25519_torsion_public_key`
vector demonstrates it. Take `A' = A + T` for a torsion point `T` of order 8,
and sign honestly against it. Then

```text
[s]B - [k]A' = R - [k]T
```

which is not `R`, so the byte comparison fails and the reference rejects. But
multiplying through by the cofactor kills `[k]T`, so any cofactored verifier
accepts. `A'` is not itself low order, so the `is_weak()` check does not catch
it either.

The generator asserts **both** halves before emitting the vector — that the
cofactorless difference is non-zero, and that it vanishes under
`mul_by_cofactor` — so the vector cannot silently stop testing what it is for.

This package therefore spells the equation out over `@noble/curves`' point API
rather than calling `verify`: permissive decode of `A`, explicit small-order
rejection, canonical `s`, cofactorless byte comparison of `R`. Nothing there
implements field or group arithmetic; only the order of composition is ported.
`test/verify.test.ts` asserts that the library's own `verify` accepts the
torsion signature and that this package rejects it, so if `@noble/curves` ever
changes its equation, the test says so instead of quietly agreeing.

## The secp256k1 recovery byte is checked but unused

**Status:** verified against reference vectors.

A NEAR secp256k1 signature is 65 bytes: `r ‖ s` and a recovery id. NEP-641
verification never recovers a public key — it has one already — so the recovery
byte looks like it could be ignored. It cannot.

`AccessKeySchema::verify` converts the recoverable signature into a plain one
before verifying (`access_keys.rs:120-122`), and that conversion goes through
`TryFrom<&Secp256k1RecoverableSignature> for (Signature, RecoveryId)`
(`secp256k1.rs:322-333`), which calls `RecoveryId::from_byte` and returns
`None` for anything above 3. A blob whose 65th byte is `0x04` fails
verification for that reason alone.

A port that slices off the first 64 bytes and hands them to a verifier accepts
blobs the reference rejects. `verify_cases.secp256k1_recovery_byte_out_of_range`
pins it.

Two more secp256k1 rules in the same neighbourhood, both easy to miss: the
prehash must be **exactly** 32 bytes or verification returns false rather than
hashing it (`secp256k1.rs:22-25`), and high-`S` signatures are rejected as
malleable (`:47-51`). `@noble/curves` handles the second by default; the first
has to be written.

## Two parsers for `"<curve>:<base58>"`

**Status:** verified against reference vectors.

The reference has two ways to read a curve-prefixed string, and they do not
agree.

| | `TypedCurve::parse_base58` (`crypto/src/fmt.rs:17-28`) | `PublicKey::from_str` (`access_keys.rs:196-209`) |
| - | ---- | ---- |
| curve name | case-**in**sensitive (`:20`) | matched literally |
| missing prefix | falls back to bare base58 (`:24-26`) | rejected |
| length | exact | exact |

Inside an `AccessKeyAuthorization` the strict one applies, so `"Ed25519:..."`
and a prefixless key are both rejected —
`parse_cases.uppercase_curve_prefix` and `parse_cases.prefixless_key`. This
package implements the strict one and only the strict one.

Neither parser validates the curve point. An all-zero key of the right length
parses cleanly (`parse_cases.key_all_zero`) and fails later, at verification.
Length is checked exactly, and the reference goes out of its way to do so: the
comment at `fmt.rs:64-65` records that the obvious `into_array_const()` would
zero-**pad** a short input rather than fail, which is why it counts the decoded
bytes itself.

## Account IDs are validated on the way in only

**Status:** verified against reference vectors.

Stage 1 recorded that `AccountId` is validated on Borsh *de*serialization and
never on the write path. The same asymmetry holds for JSON, and the reading
half now matters: `parse_cases.invalid_signer_id` is **rejected** by the
reference, so a port that treats account IDs as opaque strings accepts blobs
the reference does not — which matters precisely because a resolver uses "did
this parse?" to decide which of two errors to report (`nep-0641.md:361`).

So this package validates account IDs when reading an authorization blob, and
nowhere else. Hashing an invalid ID still produces a hash rather than an error,
exactly as in Rust.

The rules are 2 to 64 bytes of lowercase alphanumerics and the separators `-`,
`_`, `.`, with no separator leading, trailing, or adjacent to another
(`near-account-id-2.6.0/src/validation.rs:43-95`). Uppercase is invalid, not
merely discouraged. The crate documents an equivalent regex but implements a
character scan to avoid compiling one; the scan is what is ported here, so it
can be read against the original line by line. The `account_id_cases` vectors
run the 48 identifiers that crate tests itself with through the reference's own
deserializer, plus two more confirming that `path` elements are validated too.

## `JSON.parse` accepts blobs serde rejects

**Status:** verified against reference vectors. Not a spec issue. Every
JavaScript implementation will hit it, and version 0.2.0 of this package did.

Four kinds of blob are valid to `JSON.parse` and not to serde. All four can
carry a genuine signature, so a parser that lets them through goes on to verify
authorizations the reference refuses to read.

**A repeated field.** `JSON.parse` keeps the last occurrence and drops the
others without a word. serde's derived deserializers reject the second one,
with `duplicate field`, in structs
(`serde_derive-1.0.229/src/de/struct_.rs:269`) and in the tag and content of an
adjacently-tagged enum (`.../de/enum_adjacently.rs:154-157`).

This is the most dangerous one, because the two values can say different things:

```json
{ "msg": { "payload": "Something else", "payload": "Hello, Near!", ... }, ... }
```

If the last `payload` is the one that was signed, a parser built on
`JSON.parse` accepts this blob and its signature then **verifies**. The
reference refuses to read it. `parse_cases.duplicate_payload` is exactly that
blob.

**An unpaired surrogate**, such as `"\ud800"`. JavaScript strings can hold half
of a surrogate pair. Rust strings cannot, so `serde_json` rejects the escape
(`serde_json-1.0.151/src/read.rs:900-960`). In `payload` the signature would
fail anyway, since `TextEncoder` replaces the half with U+FFFD and the hash then
covers different text. In the name of an ignored field nothing else would catch
it.

**A number out of range**, such as `1e999`. `JSON.parse` reads it as infinity.

**Nesting too deep.** `serde_json` counts down from 128 and fails on reaching
zero (`de.rs:63`, `:1372-1387`), so 127 levels are read and 128 are not.

None of these is a blanket rule. Each covers only what serde actually reads:

| Where | Repeated field | Surrogate escape | Number or nesting |
| ----- | -------------- | ---------------- | ----------------- |
| a known field of the blob, `msg`, `via` or `extra` | rejected | rejected | no known field takes either |
| the name of an unknown field in those objects | accepted | rejected, the name must be decoded first | n/a |
| the value of an unknown field | accepted | accepted, it is skipped undecoded (`read.rs:1025-1041`) | accepted, likewise |
| an unknown field of `extra`, if `extra` comes **before** `schema` | accepted | rejected | rejected |

The last row is the odd one. Adjacent tagging needs the tag to know what
`extra` contains. When `extra` comes first serde has to buffer it, and buffering
reads values it would otherwise have skipped. So these two objects get
different verdicts, with the same content and the same valid signature:

```json
{ "schema": "nep413", "extra": { "x": 1e999 } }
{ "extra": { "x": 1e999 }, "schema": "nep413" }
```

The first is accepted and verifies. The second is rejected. Nothing in an
unknown field is signed, so anyone holding a valid authorization can add one
without breaking the signature. That cannot change what was authorized, but it
would leave this package accepting a blob the reference refuses.

Two details that are easy to get wrong:

- **Keys are compared after unescaping**, so `"p\u0061yload"` repeats
  `"payload"`.
- **"Out of range" is not the same as infinite in JavaScript.** `serde_json`
  keeps the digits that fit in a `u64` and multiplies by a power of ten, which
  near the largest double gives a different answer from exact conversion, in
  both directions. `number_finite_but_rejected` and
  `number_infinite_but_accepted` pin one of each. Its arithmetic is ported
  rather than approximated (`de.rs:460-622`, `:638-672`).

By the time `JSON.parse` returns, the evidence is gone, and a reviver does not
help: it runs on the finished object. This package goes back to the text
(`src/json.ts`) once the structure is known to be sound.

**What remains is all in the strict direction.** The reference accepts these and
this package does not:

- arrays in place of objects for the blob, `msg` and `via`;
- `{"nep413": null}` as a schema;
- in timestamps, a leap second, more than nine fractional digits, and a
  separator such as `_` between date and time.

No client is known to write any of them, and refusing one is a failed parse, not
an authorization the reference would have refused.

The same rules decide what counts as an `AuthorizationResolution`, the value
`w_resolve_auth` returns. They are measured by the `resolution_cases` vectors.
There, too, what remains is on the strict side: an array in place of an object,
and invalid UTF-8 inside a field that would have been ignored.

## The block check is skipped where it matters most

**Status:** the key lookup is verified against the reference, which accepts a key
read from another block (`derived.stale-key-lookup` in
`resolver-verdicts.json`). The default top-level request is read from source.

A resolver pins one block and reads everything at it, so that the whole graph is
judged against a single chain state. The spec asks for the pin to be verified:
the resolver "SHOULD check each RPC response refers to the requested block"
(`nep-0641.md:371`), and the rationale describes the hash as "checked in every
response" (`:123`).

The reference has the check (`resolver/mod.rs:340-348`) and misses two cases:

- **The default top-level request.** The comparison covers a block requested by
  hash or by height. Anything else falls to `_ => false`
  (`resolver/mod.rs:343`), and the default is to request by finality (`:45`). So
  a top-level authorization, which is all the reference resolves at its default
  limits, is not checked.
- **The key lookup, always.** The node returns a `block_hash` with the access
  key. The reference ignores it and reports the hash from its separate `block`
  call (`resolver/access_keys.rs:112-116`), so the check that follows compares
  the block with itself.

**Decision:** follow the spec. Fetch the final block first, request everything
by its hash, and check every response against it, the key lookup included.
Responses that carry an error are checked too. For an implicit account one of
those is what makes the resolver accept: see
[ERRORS](./ERRORS.md#an-error-that-accepts).

Behaviour differs only for a response from a block other than the one requested,
which means a buggy RPC or a race. Accepting one defeats the purpose of pinning:
the key could be read from a state in which it had not been revoked yet.

## `JSON.parse` rounds the block timestamp

**Status:** verified against recorded testnet responses. Not a spec issue. A
JavaScript hazard that can change a verdict.

An authorization must not be later than the block it is resolved at
(`nep-0641.md:352`, `resolver/access_keys.rs:72`). The obvious way to check that
is wrong. A block header carries its timestamp twice:

```json
{ "timestamp": 1797677113777985945, "timestamp_nanosec": "1797677113777985945" }
```

The first is a JSON number of nanoseconds, about two hundred times larger than
`Number.MAX_SAFE_INTEGER`. `JSON.parse` returns the nearest double and reports
nothing. For the block above that is `1797677113777986048`, which is 103 ns
**later** than the truth. Wrapping the result in `BigInt` does not help, because
the digits are already gone.

Doubles of this size are 256 apart, so the error is at most 128 ns, in either
direction. Rounding up accepts a message signed up to that much after the block,
which the reference rejects. Rounding down rejects one it accepts. The window is
tiny and no honest client will hit it, but a verifier has to agree with the
reference on every input, not on most of them.

**Decision:** read `timestamp_nanosec`, the string. A block without it is an
unusable response, not a reason to fall back to the number.

This has the same root cause as
[the `u64` finding](#a-javascript-specific-hazard-u64-and-number): a nanosecond
timestamp is a `u64`, and a JavaScript `number` cannot hold one. That one is
about writing the value, where this package can insist on a `bigint`. This one is
about reading it, and the loss happens inside `JSON.parse`, before any code of
ours runs. Typing the field as `bigint` would not catch it.

## The resolver depends on `EXPERIMENTAL_*` RPC methods

**Status:** verified against recorded testnet responses.

The reference looks keys up with `EXPERIMENTAL_view_access_key` and calls
contracts with `EXPERIMENTAL_call_function`, through its client
(`near-kit-0.13.0/src/client/rpc.rs:546`, `:615`). The spec says only "view
call" and names no method.

The choice matters, because the stable `query` method answers the same questions
without structure. Recorded at the same block:

| Question | `EXPERIMENTAL_*` | `query` |
| -------- | ---------------- | ------- |
| an absent key | `error.cause.name: "UNKNOWN_ACCESS_KEY"` | `result.error`, a sentence |
| a missing method | `error.cause.info.vm_error` | `result.error`, a sentence |

Note that `query` reports both as a **success**, with HTTP 200 and a `result`.

**Decision:** require the `EXPERIMENTAL_*` methods, with no fallback. Falling
back would mean matching on prose, which [ERRORS](./ERRORS.md) rules out.

**These names are not stable.** The prefix says so, and nearcore may rename the
methods when it stabilises them. The symptom would be every resolution failing
with `rpc-rejected` and the method's name as the message, from a node that
answers `METHOD_NOT_FOUND`. An endpoint that does not offer them looks the same.
Both names are in one file, `src/resolver/rpc.ts`.

## The depth and count caps

**Status:** verified against the reference, over recorded testnet responses and
over its own builder.

The spec says only that resolvers SHOULD cap "total sub-authorization count and
recursion depth" (`nep-0641.md:375`). What each cap measures, and when it is
checked, is the reference's (`resolver/mod.rs:201-216`), and its pseudo-code
agrees (`nep-0641.md:405-408`):

| | Depth | Count |
| - | ----- | ----- |
| Default | 0 (`resolver/mod.rs:48`) | 0 (`:47`) |
| Measures | the length of the path of the node that **asks** | every pending entry in the whole graph, counted each time it appears |
| Checked | when a node returns a non-empty `pending` (`:203`) | when a node's entries arrive, before any of them is resolved (`:209-211`) |
| Refused when | `path.length >= maxDepth` | the running total `> maxSubAuthorizations` |
| Charged to | the node that asked | the node that asked |
| The error carries | the configured cap (`:205`) | the configured cap (`:213-214`) |

So `maxDepth: N` lets a node whose path is `N` long resolve, as a leaf only.
Depth is checked before count, so with both at zero any `pending` entry
reports the depth cap. The `chain-3` recording is resolved at depth 3, where it
is accepted, and at depth 2, where its node at depth 2 is refused; the reference
agrees on both, and on the node.

**The number in the error is the configured cap, never a count observed during
the walk.** `MaxDepthExceeded(usize)` and `TooManySubAuthorizations(usize)` are
built from `self.max_depth` and `self.max_sub_auths`. The recorded verdicts
confirm it: the reference reports `2` for the fan-out refused at a count cap of
2, and `3` for the cycle stopped at a depth cap of 3.

**Repeats count, and are resolved again.** The spec does not say whether two
identical entries are one sub-authorization or two. The reference counts both
and resolves both, and so does this package: the `fan-3` recording asks the
same account for the same blob twice. Reusing the first result would not be an
optimization. It would accept wherever the reference re-resolves, a divergence
in the verdict as soon as the two resolutions could differ. A cycle is
permitted "while finite" (`nep-0641.md:128`), and it is the caps that make it
finite: the `cycle` recording asks its own account forever and is stopped by
the depth cap, as the reference stops it.

**The builder's coupling is kept, without the order.** `with_max_depth` asserts
`max_depth <= max_sub_auths` and panics otherwise (`resolver/mod.rs:109-113`),
which makes the two setters order-dependent: calling `with_max_depth` first
panics whatever the values. The constraint is sound — each level of depth takes
at least one sub-authorization — but the ordering rule is an artefact of a Rust
builder. This package takes both caps in one options object and throws a
`RangeError` when depth exceeds count.

That equivalence is measured, not argued. The vector generator calls the
reference's setters, in the one order that can succeed, for every pair from 0 to
4, and records where it panics: 10 of the 25. `test/resolver/recursion.test.ts`
requires a `RangeError` at exactly those 10, and none at the other 15.
Non-finite and non-integer caps are refused too, which a `usize` cannot be.

**Bounded work.** Whatever the caps, one resolution visits at most
`1 + maxSubAuthorizations` nodes, and makes at most a key lookup and a view
call for each, plus one request for the block. That is checked on the cycle at
caps up to 25. A single node can still ask for `maxSubAuthorizations` entries
at once, and they are resolved at once, as in the reference: the README says
so, and puts concurrency limits in the transport.

## `expect` is compared as a decoded string

**Status:** verified against recorded testnet responses and the reference.

Each pending entry names the payload its sub-authorization must resolve to,
and the caller checks `sub.payload == expect` (`nep-0641.md:94`, `:400`): the
entry must return "exactly its `expect`" (`:366`). The spec does not say
exactly *what* is compared: the bytes on the wire, the decoded text, or the
JSON the text might contain.

The reference compares two Rust `String`s (`resolver/mod.rs:351-352`). Each is
what `serde_json` decoded from a JSON string: `expect` from the parent's
resolution, and the payload from the child's resolution, or from the signed
message if the child resolved through a key. `String` equality is byte
equality of UTF-8. So the comparison is:

- **insensitive to escaping**: `\u00e9` and a raw `é` decode to the same bytes;
- **sensitive to Unicode normalization**: nothing is normalized;
- **not JSON-aware**: a payload that contains JSON is compared as text.

Five recordings pin it, each differing from its counterpart in one way only.
The bytes are as the contracts returned them:

| Recording | `expect` on the wire | payload on the wire | Decoded | Verdict |
| --------- | -------------------- | ------------------- | ------- | ------- |
| `expect-escaped` | `"caf\u00e9"`: `63 61 66 5c 75 30 30 65 39` | `"café"`: `63 61 66 c3 a9` | both `63 61 66 c3 a9` | accepted |
| `expect-astral` | `"\ud83d\ude00"`: `5c 75 64 38 33 64 5c 75 64 65 30 30` | `"😀"`: `f0 9f 98 80` | both U+1F600, `f0 9f 98 80` | accepted |
| `expect-key-leaf` | `"caf\u00e9"` | the signed message's `payload`, `café` | both `63 61 66 c3 a9` | accepted |
| `expect-nfd` | `"café"`: `63 61 66 c3 a9` | `"café"`: `63 61 66 65 cc 81` | U+00E9 against U+0065 U+0301 | **refused** |
| `expect-json-whitespace` | `"{\"a\":1}"` | `"{\"a\": 1}"` | differ by one byte, `20` | **refused** |

The last two are the ones that will be hit in production. In `expect-nfd` the
two payloads render identically, in any font, and are different strings:
precomposed `é` is one code point, and `e` followed by a combining acute accent
is two. Text that passes through an input method, a clipboard or a
normalizing library can arrive in either form. In `expect-json-whitespace` the
two payloads are the same JSON value. A contract that parses a payload and
writes it out again with a different formatter produces this, and the
reference's own recommended `JsonPayload` is pretty-printed
(`nep641/src/message.rs:333-339`), so a compact re-serialization of it would
never match.

Both are refused by the reference, and by this package. Neither is wrong: the
standard compares what was signed, and anything looser would accept a payload
the signers never saw in that form. But they are refused with an error that, in
the reference, prints both strings as they are
(`resolver/error.rs:29`), which for `expect-nfd` shows the same word twice.
This package's message escapes everything outside printable ASCII, so the same
failure reads `resolved to "cafe\u0301", but its parent expects "caf\u00e9"`.

**In JavaScript**, `===` on the decoded strings gives the same answer. It
compares UTF-16 code units, and two strings have equal code units exactly when
they have equal code points, provided neither holds an unpaired surrogate. A
resolution with one is refused when it is parsed, as `serde_json` refuses it,
so none reaches the comparison. Calling `normalize()` first, or comparing
parsed JSON, would accept the last two rows, which the reference refuses, and
the `expect-nfd` and `expect-json-whitespace` tests would fail.

**For contract authors:** set `expect` to a copy of the bytes, never a rebuilt
value. "Typical wallets set `expect` to their own payload" (`nep-0641.md:94`),
and copying it is the only form that cannot drift.

## The spec's algorithm and the reference reach the same verdicts

**Status:** the verdicts are verified against the reference on 20 resolutions.
That which error is reported can vary is read from source.

The spec's caller-side algorithm is informative (`nep-0641.md:386`), and it is
written as one loop over a stack (`:395-412`). The reference resolves siblings
concurrently, taking each as it finishes (`resolver/mod.rs:199-238`). Beyond
that they agree: the same checks, in the same order — `expect`, then depth,
then count — with the same comparisons, and the spec permits the concurrency
(`:429`).

**No input was found on which the two reach different verdicts.** Without a
failure, both visit every node, so both see the same depths and the same total.
With a failure, both refuse. What can differ is *which* failure is reported,
and only in a graph where more than one branch can fail. The spec's stack
reports the same one every time, and the reference reports whichever finishes
first.

This package follows the spec's semantics with the reference's control flow:
siblings at once, the first failure ends the resolution. Its tests compare the
verdict and the payload on every recording. They compare the error, and the
node it is charged to, only because no recorded graph admits two failures, and
a test checks that by resolving each failing one ten times with every answer
delayed at random.

## After the first failure

**Status:** verified by unit test.

"Any failure or mismatch MUST fail the whole verification immediately"
(`nep-0641.md:366`). The spec does not say what becomes of the work already
started. The reference returns on the first error (`resolver/mod.rs:235`) and
drops the pool of futures, cancelling the requests in flight with them.

A JavaScript promise cannot be cancelled, and `RpcTransport` takes no signal:
adding one would change its signature, and `AbortSignal.any` is missing from
Node 18, which this package supports. So the resolution returns at once, the
requests already in flight finish and are not read, and no new request starts.
That last part is what bounds the work, and a test checks it: a branch that
answers after the result is known, asking for more, gets nothing further sent.

## An unfinished key lookup, below the top level

**Status:** verified by unit test on a chain made of recorded responses. No
recording covers it, and the reference cannot be compared here: it reports the
contract's path.

When a key lookup could not finish and the contract answered, the contract's
answer is used, as in the reference and the spec (`nep-0641.md:424-425`). If
that answer is a leaf, it is accepted. If it asks for sub-authorizations, the
walk continues below it.

But a key that had answered would have taken precedence and ended the branch
(`:101-105`), with nothing below it and with its own signed payload. So any
failure that follows — a mismatched `expect` at that node, a cap it runs into,
or any failure in the branch below it — might not have happened. The reference
reports that failure. This package reports the unfinished lookup, as
`temporary`, with the failure attached as `otherAttempt`. Where several such
nodes lie on the path, the highest is reported, since its key would have ended
everything below it.

This extends the top-level rule of
[R2](#divergences-from-the-reference) to the whole graph: never report a
permanent failure when a temporary one might have succeeded. It changes the
reported failure and never the verdict, because it runs only once the
resolution has already failed.

## Findings recorded for later stages

**Status:** read from source, not yet exercised by code here. Recorded now so
they are not rediscovered later; each will be confirmed against generated
vectors when its stage lands.

### `JsonPayload` formatting has not been ported yet

The recommended payload structure is serialized as **pretty-printed** JSON by
the reference (`nep641/src/message.rs:333-339`), and payloads are compared
**byte for byte** — a dApp accepts only the payload it issued. So a payload
built in TypeScript and one built in Rust have to be formatted identically,
character for character.

`JSON.stringify(value, null, 2)` and `serde_json::to_string_pretty` agree on
the easy cases and are not guaranteed to agree on escaping, non-ASCII text, or
control characters. Until that is measured against generated vectors, a
TypeScript-issued `JsonPayload` may not match what a Rust contract expects, and
the mismatch would surface as an authorization that verifies and is then
rejected for the wrong payload.

Deferred to stage 3, with vectors covering the escaping cases. Until then, code
here builds `JsonPayload` values but does not claim to format them
interoperably.

### Key and signature sizes

**Status:** verified against reference vectors.

| Type | Bytes | Source |
| ---- | ----: | ------ |
| ed25519 public key | 32 | `crypto/src/ed25519.rs:95-98` |
| ed25519 signature | 64 | `crypto/src/ed25519.rs:173-176` |
| secp256k1 public key | 64 | `crypto/src/secp256k1.rs:188-191` |
| secp256k1 recoverable signature | 65 | `crypto/src/secp256k1.rs:273-276` |

The secp256k1 public key is **uncompressed with the leading `0x04` stripped**,
which is NEAR's convention and not the SEC1 default — 64 bytes, not 65. The
signature is recoverable, so 65 bytes including the recovery id. Wire form for
both is `"<curve>:<base58>"` with exact-length checking
(`access_keys.rs:193-210`, `:253-270`).

### Error precedence when both interpretations fail

The access-key error surfaces only when the blob parsed as an
`AccessKeyAuthorization` *and* then failed a key check. A JSON parse failure
becomes `ResolveErrorKind::JSON`, not `::AccessKey`, and so falls through to
the contract error (`resolver/mod.rs:331-336`). Matches `nep-0641.md:361`.

This is the right behaviour and worth stating: a blob that was never meant to
be an access-key authorization should not produce a confusing access-key error
message.

An RPC error during the key lookup is not `::AccessKey` either, so the reference
lets it fall through in the same way, and a timeout can be reported as "no
contract". This package reports the RPC failure instead. That changes how a
rejection is explained, never whether the authorization is rejected. See
[ERRORS](./ERRORS.md#where-this-departs-from-the-reference).

---

## Divergences from the reference

### Correction to the count before 0.4.0

Before 0.4.0 this file counted **13** entries in one table, *Summary of
disagreements*, and that number was quoted as 13 divergences from the
reference. It overstated them. **11 of the 13 were not divergences**: they are
choices where the spec is silent, and in each this package already did what the
reference does. They have moved to
[Choices where the spec is silent](#choices-where-the-spec-is-silent). Only 2
of the 13 were divergences, and they stay in this list.

| Before | Now | Entry |
| -----: | --- | ----- |
| 1 | S1 | Internal `path` orientation |
| 2 | S2 | Pre-epoch timestamps |
| 3 | S3 | `extra` with no callback URL |
| 4 | S4 | Depth cap above count cap |
| 5 | S5 | `nonce` JSON encoding |
| 6 | S6 | `path` in Borsh when empty |
| 7 | S7 | Subsecond rendering |
| 8 | S8 | Unknown fields below the top level |
| 9 | S9 | ed25519 equation |
| 10 | S10 | secp256k1 recovery byte |
| 11 | S11 | Curve prefix case |
| 12 | R1 | A response naming a block other than the one requested |
| 13 | R2 | An RPC failure during the key lookup |

The list below has 8 entries, not 2, because the recount also went the other
way. R4 to R8 were already true of the code, and were described in this file
or in [ERRORS](./ERRORS.md) without being counted in the table. R3 is new in
0.4.0.

### The list

Every input known on which this package's output differs from the Rust
reference's. **8 entries.** In 3 the verdict differs, and all 3 are in the
strict direction: this package refuses something the reference accepts. No
input is known on which this package accepts something the reference refuses.
In the other 5 only the reported failure differs.

| # | What differs | Reference | This package | Kind | Verified |
| - | ------------ | --------- | ------------ | ---- | -------- |
| R1 | A response, error or not, naming a block other than the one requested | skipped by default at the top level (`resolver/mod.rs:343`), never checked for the key lookup (`resolver/access_keys.rs:112-116`) | refused as `block-mismatch`, following the spec's SHOULD (`nep-0641.md:371`) | verdict, strict | by recording, derived |
| R2 | An RPC failure during the key lookup, when the contract attempt also failed | the contract's error (`resolver/mod.rs:331-336`) | the RPC failure | reported failure | by recording, derived |
| R3 | A key lookup that could not finish, on a node whose contract answered, followed by a failure at or below that node | the later failure | the unfinished lookup, the later failure attached | reported failure | by unit test |
| R4 | Access-key blobs with an array for an object, `{"nep413": null}` as a schema, or a timestamp with a leap second, more than nine fractional digits, or a separator such as `_` between date and time | read | refused | verdict, strict | read from source |
| R5 | A resolution that is an array, or holds an array for an entry, or invalid UTF-8 in a value it ignores | read | refused as `malformed-resolution` | verdict, strict | by vector |
| R6 | Account exists and the key is absent; key is not `FullAccess`; account does not exist and is not the key's | one error, `NoFullAccess` (`resolver/access_keys.rs:107-109`) | three kinds | reported failure | by recording |
| R7 | A contract with no `w_resolve_auth` method | `ContractError::Panic` | `no-resolver`, from `vm_error` | reported failure | by recording |
| R8 | The text of a contract's panic | `data`, as Rust debug output (`near-kit-0.13.0/src/client/rpc.rs:439-449`) | `vm_error.ExecutionError`, as the contract wrote it | reported failure | by recording |

R1 is the one that matters most, and the one where the spec and the reference
disagree: the spec asks for the check, and the reference performs it only in
part. R4 and R5 are refusals no known client can run into. R2, R3 and R6 to R8
are about telling a user what happened: see [ERRORS](./ERRORS.md).

## Choices where the spec is silent

Questions the spec does not answer, or answers only ambiguously, and how they
were settled. **15 entries.** In each of these this package does what the
reference does, or produces the same bytes, so none is a divergence. They are
listed because an implementer working from the prose alone would have to guess
each one, and could guess wrong.

| # | Question | Spec | Reference | Taken | Verified |
| - | -------- | ---- | --------- | ----- | -------- |
| S1 | Internal `path` orientation | bottom-up, and explicitly left open (`:87`, `:410`) | top-level first, reversed on serialization (`client.rs:22-24`) | **Spec's.** Same bytes on the wire; no reversal to misplace. | by vector, by recording at depth 2 |
| S2 | Pre-epoch timestamps | unmentioned | unrepresentable (`u64`) | **Reference's.** A typed error. | by source |
| S3 | `extra` with no callback URL | populated form only (`:320`) | always written, and required on read | **Reference's.** | by vector |
| S4 | Depth cap above count cap | caps independent (`:375`) | an order-dependent panic (`resolver/mod.rs:109-113`) | **Reference's constraint**, as a `RangeError` from one options object | by vector, at every pair to 4 |
| S5 | `nonce` JSON encoding | unstated (`:330`) | base64 (`nep413/src/lib.rs:74`) | **Reference's.** | by vector |
| S6 | `path` in Borsh when empty | ambiguous (`:235`) | always encoded | **Reference's.** | by vector |
| S7 | Subsecond rendering | unmentioned | trailing zeros stripped | **Reference's.** | by vector |
| S8 | Unknown fields below the top level | "reduce collisions" (`:291`) | ignored in `msg`, `via` and `extra` | **Reference's.** One level deep. | by vector |
| S9 | ed25519 equation | "curves MUST match" and no more (`:342`) | cofactorless, plus a weak-key check | **Reference's**, ported by hand | by vector |
| S10 | secp256k1 recovery byte | unmentioned | range-checked though never used | **Reference's.** | by vector |
| S11 | Curve prefix case | unmentioned (`:300-303`) | case-sensitive here, case-insensitive one crate away | **Reference's strict parser.** | by vector |
| S12 | What the count cap counts, and when | "cap total sub-authorization count" (`:375`) | every entry, repeats included, as entries arrive (`resolver/mod.rs:209-216`) | **Reference's.** No result reused. | by recording |
| S13 | What `expect` equality compares | "exactly its `expect`" (`:366`) | decoded strings: escapes ignored, no normalization, not JSON (`resolver/mod.rs:351-352`) | **Reference's.** | by recording |
| S14 | Order of resolution, and which failure is reported | one loop over a stack, informative (`:386`, `:395-412`); siblings MAY run at once (`:429`) | siblings at once, first failure wins (`resolver/mod.rs:199-238`) | **Reference's.** Same verdicts either way. | by recording |
| S15 | Work in flight after the first failure | "fail ... immediately" (`:366`) | dropped, which cancels it (`resolver/mod.rs:235`) | Left to finish unread; nothing new starts | by unit test |

None of these is an error in the NEP. S1 and S14 are freedoms the spec grants
outright; the rest are details that only become visible at the byte level,
which is what a reference implementation is for.

If the NEP were revised, the ones worth a sentence each are S6, S7 and S2 —
whether `path` is encoded when empty, how subsecond digits are rendered, and
what range a timestamp may take — S9 and S10, the two verification rules that
decide whether a signature is accepted, and S13, how `expect` is compared.

S9 would be worth the most. "All native NEAR Protocol key types SHOULD be
supported; `access_key` and `signature` curves MUST match" (`:342`) is the
entire specification of signature verification, and it leaves the choice
between the cofactored and cofactorless ed25519 equations to the implementer.
The two disagree on real inputs, and an implementation that picks the more
permissive one accepts authorizations that deployed contracts reject.

S13 is the one integrators will hit. Two payloads a person reads as identical
can fail the comparison, and the spec's "exactly" does not warn them.

[nep641]: https://github.com/near/NEPs/blob/master/neps/nep-0641.md
