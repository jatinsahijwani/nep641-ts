//! Generates the cross-implementation test vectors under `test/fixtures/`.
//!
//! This links the Rust reference implementation directly, so every value it
//! prints is produced by the same code paths a deployed contract is verified
//! against. Nothing here reimplements the standard.
//!
//! See `README.md` in this directory for how to run it.

use defuse_nep641::{OffchainMessage, Timestamp};
use serde::Serialize;

/// One test vector: an input message and everything the reference derives
/// from it.
#[derive(Serialize)]
struct Vector {
    /// Short identifier, also used as the test name on the TypeScript side.
    name: &'static str,
    /// What this case is meant to pin down.
    note: &'static str,

    // Input, as the TypeScript side will reconstruct it.
    chain_id: String,
    signer_id: String,
    path: Vec<String>,
    /// Timestamp as a decimal string: nanoseconds overflow a JSON number.
    timestamp_nanos: String,
    /// The same instant rendered by the reference's own RFC-3339 formatter.
    timestamp_rfc3339: String,
    payload: String,

    // Derived by the reference.
    /// Borsh encoding of the message, i.e. the hash preimage after the
    /// domain separator.
    borsh_hex: String,
    /// `SHA3-256(DOMAIN_SEPARATOR || borsh_hex)`.
    hash_hex: String,
    /// The message serialized to JSON by serde, verbatim.
    ///
    /// Kept as a string rather than a parsed value so that field order is
    /// preserved: serde emits struct fields in declaration order, which a
    /// `serde_json::Value` would sort alphabetically.
    json: String,
    /// NEP-413 `recipient`, whose timestamp is truncated to whole seconds.
    nep413_recipient: String,
    /// NEP-413 `nonce`. Equal to `hash_hex`; emitted so the TypeScript side
    /// can assert that equality rather than assume it.
    nep413_nonce_hex: String,
}

fn vector(
    name: &'static str,
    note: &'static str,
    chain_id: &str,
    signer_id: &str,
    path: &[&str],
    timestamp: &str,
    payload: &str,
) -> Vector {
    let msg = OffchainMessage {
        chain_id: chain_id.to_string(),
        signer_id: signer_id.parse().expect("signer_id"),
        path: path.iter().map(|id| id.parse().expect("path")).collect(),
        timestamp: timestamp.parse::<Timestamp>().expect("timestamp"),
        payload: payload.to_string(),
    };

    let nep413 = msg.clone().into_nep413_payload(None);

    Vector {
        name,
        note,
        chain_id: msg.chain_id.clone(),
        signer_id: msg.signer_id.to_string(),
        path: msg.path.iter().map(ToString::to_string).collect(),
        timestamp_nanos: msg.timestamp.as_nanos().to_string(),
        timestamp_rfc3339: msg.timestamp.to_string(),
        payload: msg.payload.clone(),
        borsh_hex: hex::encode(borsh::to_vec(&msg).expect("borsh")),
        hash_hex: hex::encode(msg.hash()),
        json: serde_json::to_string(&msg).expect("json"),
        nep413_recipient: nep413.recipient.clone(),
        nep413_nonce_hex: hex::encode(nep413.nonce),
    }
}

fn main() {
    // A 64-character hex string, i.e. an ed25519 implicit account ID.
    let implicit = "9c1a2b3d4e5f60718293a4b5c6d7e8f9012345678909876543210fedcba98765";

    let vectors = vec![
        // The two cases the reference asserts in its own doctests. Present so
        // the generated file is self-contained and can be diffed against them.
        vector(
            "doctest_hash",
            "the hash() doctest, message.rs:203-214",
            "mainnet",
            "extension.near",
            &["wallet.near"],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        vector(
            "doctest_nep413",
            "the into_nep413_payload() doctest, message.rs:238-258",
            "mainnet",
            "extension.near",
            &["wallet.near", "v1.signer"],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        // Path length. An empty path is the case where the Borsh count prefix
        // is the only thing distinguishing "present and empty" from "absent".
        vector(
            "path_empty",
            "top-level authorization; empty path still encodes a zero count",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        vector(
            "path_deep",
            "four-element path; orientation errors are invisible below depth 2",
            "mainnet",
            "leaf.near",
            &["a.near", "b.near", "c.near", "top.near"],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        // Timestamp rendering. These pin the subsecond formatting rule, which
        // the reference's own tests leave ambiguous between 1 and 8 digits.
        vector(
            "ts_epoch",
            "timestamp zero; no fractional part is emitted",
            "mainnet",
            "wallet.near",
            &[],
            "1970-01-01T00:00:00Z",
            "Hello, Near!",
        ),
        vector(
            "ts_whole_second",
            "zero subseconds; no fractional part",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00Z",
            "Hello, Near!",
        ),
        vector(
            "ts_one_digit",
            "trailing zeros stripped: .100000000 renders as .1",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.100000000Z",
            "Hello, Near!",
        ),
        vector(
            "ts_two_digits",
            "trailing zeros stripped to two digits",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.120000000Z",
            "Hello, Near!",
        ),
        vector(
            "ts_milliseconds",
            "three digits, the precision a JavaScript Date produces",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123Z",
            "Hello, Near!",
        ),
        vector(
            "ts_one_nanosecond",
            "smallest non-zero subsecond; nine significant digits",
            "mainnet",
            "wallet.near",
            &[],
            "1970-01-01T00:00:00.000000001Z",
            "Hello, Near!",
        ),
        vector(
            "ts_max_subsecond",
            "all nine digits significant",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.999999999Z",
            "Hello, Near!",
        ),
        vector(
            "ts_offset_normalised",
            "non-UTC offset parses to the same instant as its Z form",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T03:28:00.123456789-04:00",
            "Hello, Near!",
        ),
        // String encoding. Length prefixes are byte counts, not character
        // counts, so multi-byte text is where a port diverges silently.
        vector(
            "payload_empty",
            "empty payload; bare zero length prefix",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "",
        ),
        vector(
            "payload_unicode",
            "multi-byte payload; byte length differs from character count",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "こんにちは, Near! \u{1F310} \u{00E9}\u{0301}",
        ),
        vector(
            "payload_json",
            "a pretty-printed JsonPayload, the recommended payload shape",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "{\n  \"domain\": \"example.app\",\n  \"action\": \"Login\",\n  \"msg\": \"{\\\"nonce\\\":\\\"d9f3\\\"}\"\n}",
        ),
        vector(
            "payload_long",
            "payload past a single hash block",
            "mainnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            &"x".repeat(1000),
        ),
        // Account IDs.
        vector(
            "implicit_account",
            "64-character implicit account ID",
            "mainnet",
            implicit,
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        vector(
            "account_max_length",
            "64-character named account ID, the protocol maximum",
            "mainnet",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        vector(
            "account_min_length",
            "two-character account ID, the protocol minimum",
            "mainnet",
            "ab",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        // Chain ID.
        vector(
            "chain_testnet",
            "a different chain binds to a different hash",
            "testnet",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
        vector(
            "chain_empty",
            "empty chain_id; degenerate but encodable",
            "",
            "wallet.near",
            &[],
            "2026-08-05T07:28:00.123456789Z",
            "Hello, Near!",
        ),
    ];

    println!(
        "{}",
        serde_json::to_string_pretty(&vectors).expect("serialize vectors")
    );
}
