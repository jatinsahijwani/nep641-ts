# Live checks against testnet

```sh
npm run live
```

Runs every recorded scenario again, live against testnet, and compares each
outcome with the verdict the Rust reference gave on that scenario. It needs
Node and this repository: no Rust, no clone of the reference, no key. Every
request is a read.

It prints the package version and commit, and says if the working tree has
local changes. Then the endpoint, one line per resolution with the caps it ran
at and the block it was pinned to, and the verdicts it skipped and why. It ends
with one line meant to be quoted as it stands:

```text
nep641-ts 0.4.0 (abc1234), live on testnet 2026-12-24 UTC: 43 resolutions run, 43 agreed with the verdicts the Rust reference gave on the recorded answers, 0 disagreed. 25 top-level, 18 nested over 15 recorded graphs; 5 verdicts not reproducible live were skipped. Reproduce: npm run live
```

The date is the day the run started, in UTC, whatever the local time zone.
That line is an example of the format, not a result. **Quote the line your own
run printed, not this one.** The exit status is non-zero if anything
disagreed.

## What is compared

Each resolution is compared with the reference's verdict in
`test/fixtures/resolver-verdicts.json`: the same payload when it accepts, and
when it refuses, an error of the kind that stands for the reference's, charged
to the same node. Those verdicts were computed over the recorded answers. Run
live, the chain may since have changed, so a disagreement means either a bug or
a change of state. Running the reference live too, below, tells the two apart.

The counts are kept apart on purpose:

- **resolutions run**: how many times the resolver was called. One recorded
  graph is resolved under several caps, so this is more than the number of
  graphs.
- **recorded graphs**: how many distinct graphs of sub-authorizations those
  nested resolutions cover.
- **skipped**: verdicts in the fixtures that cannot be reproduced live. The
  derived ones replace a recorded answer with one testnet never gave, and
  `key-before-rotation` was recorded before its key was deleted on purpose. The
  script refuses to run if a verdict is neither run nor skipped, so the totals
  always add up.

Public endpoints rate-limit. An answer of HTTP 429 is waited out and retried,
and the number waited out is printed. It never counts as a result.

Options:

```sh
npm run live -- --endpoint URL    # another testnet endpoint
npm run live -- --list            # print the scenarios as JSON, and exit
npm run live -- --against FILE    # compare with the reference run live, below
```

## Running the reference live as well

**Requires the reference clone and a Rust toolchain.** Not part of
`npm run live`, whose point is that anyone can run it. Clone the reference as
described in [tools/vectors](../vectors/README.md#regenerating), then:

```sh
cargo build --release --manifest-path tools/vectors/Cargo.toml --bin nep641-resolver-live

npm run --silent live -- --list > scenarios.json
./tools/vectors/target/release/nep641-resolver-live < scenarios.json > reference-live.json
npm run live -- --against reference-live.json
```

The second step runs the reference's own `RpcResolver`, through its own RPC
client, on the same scenarios at the same caps. The last step resolves them
again with this package and compares the two. Both run against the chain as it
is, a few minutes apart, so they can still differ if the state changes in
between.

The reference reaches the endpoint through a small local proxy that waits out
rate limiting, as `npm run live` does in its transport. This is not cosmetic.
Without it, a 429 during the reference's key lookup is reported as the
contract's error, because an RPC error there falls through to the contract
attempt (`resolver/mod.rs:331-336`). On a run without the proxy, that turned
`key-over-contract`, an authorization the reference accepts, into a refusal
reported as a contract panic, and `key-after-rotation` into `no contract`
instead of a missing key. Paced runs of the same two scenarios agreed every
time. This is the behaviour this package departs from in
[SPEC-NOTES R2](../../docs/SPEC-NOTES.md#divergences-from-the-reference).
