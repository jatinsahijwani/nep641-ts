//! Generates `test/fixtures/resolution-vectors.json`: which return values of
//! `w_resolve_auth` the reference reads as an `AuthorizationResolution`.
//!
//! Each case goes through the type's own deserializer the way the resolver's
//! client does it: from the returned bytes, with no bytes at all read as `null`
//! (`near-kit-0.13.0/src/types/rpc.rs:1309-1318`).
//!
//! See `README.md` in this directory for how to run it.

use defuse_nep641::AuthorizationResolution;
use serde::Serialize;

#[derive(Serialize)]
struct Fixture {
    resolution_cases: Vec<ResolutionCase>,
}

#[derive(Serialize)]
struct ResolutionCase {
    name: &'static str,
    /// Hex, because not every case is text.
    bytes_hex: String,
    /// What the reference read, or null if it refused.
    resolution: Option<AuthorizationResolution>,
    /// For diagnosis only.
    error: Option<String>,
}

fn case(name: &'static str, bytes: &[u8]) -> ResolutionCase {
    let json = if bytes.is_empty() { b"null" } else { bytes };
    let (resolution, error) = match serde_json::from_slice(json) {
        Ok(resolution) => (Some(resolution), None),
        Err(err) => (None, Some(err.to_string())),
    };
    ResolutionCase {
        name,
        bytes_hex: hex::encode(bytes),
        resolution,
        error,
    }
}

fn main() {
    const ENTRY: &str = r#"{"account_id":"b.near","authorization":"x","expect":"y"}"#;
    let pending = |entries: &str| format!(r#"{{"payload":"p","pending":[{entries}]}}"#);
    let entry = |from: &str, to: &str| {
        assert!(ENTRY.contains(from));
        pending(&ENTRY.replace(from, to))
    };

    let resolution_cases = vec![
        // Shapes.
        case("leaf", br#"{"payload":"p"}"#),
        case(
            "leaf_with_empty_pending",
            br#"{"payload":"p","pending":[]}"#,
        ),
        case("empty_payload", br#"{"payload":""}"#),
        case("whitespace", b" \r\n\t{ \"payload\" : \"p\" } \n"),
        case("pending_one", pending(ENTRY).as_bytes()),
        case(
            "pending_two",
            pending(&format!(" {ENTRY} , {}", ENTRY.replace('b', "c"))).as_bytes(),
        ),
        case("pending_null", br#"{"payload":"p","pending":null}"#),
        case("pending_object", br#"{"payload":"p","pending":{}}"#),
        case("pending_of_strings", pending(r#""x""#).as_bytes()),
        case("payload_missing", br#"{"pending":[]}"#),
        case("payload_null", br#"{"payload":null}"#),
        case("payload_number", br#"{"payload":1}"#),
        case("payload_object", br#"{"payload":{}}"#),
        // Not a resolution at all.
        case("no_bytes", b""),
        case("null", b"null"),
        case("string", br#""p""#),
        case("array", br#"["p",[]]"#),
        case("empty_object", b"{}"),
        case("not_json", b"p"),
        case("trailing_text", br#"{"payload":"p"}x"#),
        case("byte_order_mark", b"\xef\xbb\xbf{\"payload\":\"p\"}"),
        case("invalid_utf8_in_payload", b"{\"payload\":\"\xff\"}"),
        case(
            "invalid_utf8_in_ignored_value",
            b"{\"payload\":\"p\",\"x\":\"\xff\"}",
        ),
        // Sub-authorizations.
        case("entry_unknown_field", entry("{", r#"{"x":1,"#).as_bytes()),
        case("entry_array", pending(r#"["b.near","x","y"]"#).as_bytes()),
        case(
            "entry_account_missing",
            entry(r#""account_id":"b.near","#, "").as_bytes(),
        ),
        case(
            "entry_authorization_missing",
            entry(r#""authorization":"x","#, "").as_bytes(),
        ),
        case(
            "entry_expect_missing",
            entry(r#","expect":"y""#, "").as_bytes(),
        ),
        case("entry_expect_null", entry(r#""y""#, "null").as_bytes()),
        case(
            "entry_account_invalid",
            entry("b.near", "B.near").as_bytes(),
        ),
        // Repeated fields.
        case("duplicate_payload", br#"{"payload":"p","payload":"q"}"#),
        case(
            "duplicate_payload_escaped",
            br#"{"payload":"p","p\u0061yload":"q"}"#,
        ),
        case(
            "duplicate_pending",
            br#"{"payload":"p","pending":[],"pending":[]}"#,
        ),
        case("duplicate_unknown", br#"{"payload":"p","x":1,"x":2}"#),
        case(
            "duplicate_entry_expect",
            entry("{", r#"{"expect":"z","#).as_bytes(),
        ),
        // What serde skips without decoding.
        case("unknown_field", br#"{"payload":"p","extra":{"a":[1]}}"#),
        case(
            "number_out_of_range_ignored",
            br#"{"payload":"p","x":1e999}"#,
        ),
        case("surrogate_in_payload", br#"{"payload":"\ud800"}"#),
        case(
            "surrogate_pair_in_payload",
            br#"{"payload":"\ud83d\udc4b"}"#,
        ),
        case(
            "surrogate_in_expect",
            entry(r#""y""#, r#""\ud800""#).as_bytes(),
        ),
        case(
            "surrogate_in_authorization",
            entry(r#""x""#, r#""\ud800""#).as_bytes(),
        ),
        case(
            "surrogate_in_ignored_value",
            br#"{"payload":"p","x":"\ud800"}"#,
        ),
        case(
            "surrogate_in_ignored_name",
            br#"{"payload":"p","\ud800":1}"#,
        ),
        case(
            "surrogate_in_ignored_entry_name",
            entry("{", r#"{"\ud800":1,"#).as_bytes(),
        ),
    ];

    println!(
        "{}",
        serde_json::to_string_pretty(&Fixture { resolution_cases }).unwrap()
    );
}
