//! Generates `test/fixtures/access-key-vectors.json`, the stage-2 test vectors.
//!
//! Like its sibling `main.rs`, this links the Rust reference implementation
//! directly, so every verdict it records — every signature that verifies, every
//! blob that parses — comes from the same code a deployed contract is verified
//! against. Nothing here reimplements the standard.
//!
//! Signatures are produced with `ed25519-dalek` and `k256` from fixed seeds,
//! which are the very crates `defuse-crypto` verifies against rather than a
//! second implementation, and every signed vector is asserted to verify (or,
//! for the negative cases, not to verify) before it is emitted.
//!
//! See `README.md` in this directory for how to run it.

use curve25519_dalek::{
    EdwardsPoint, Scalar, constants::EIGHT_TORSION, edwards::CompressedEdwardsY,
    traits::IsIdentity,
};
use defuse_crypto::{
    ed25519::{Ed25519PublicKey, Ed25519Signature},
    secp256k1::{Secp256k1RecoverableSignature, Secp256k1UncompressedPublicKey},
};
use defuse_nep413::{Nep413, Nep413Payload};
use defuse_nep461::OffchainMessage as _;
use defuse_nep641::{
    OffchainMessage, Timestamp,
    access_keys::{AccessKeyAuthorization, AccessKeySchema, PublicKey, Signature},
};
use ed25519_dalek::{Signer, SigningKey};
use k256::ecdsa::SigningKey as K256SigningKey;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha512};

// ---------------------------------------------------------------------------
// Output shape
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct Fixture {
    /// NEP-461 offchain prefix tag, `2^31 + 413`. Emitted so the TypeScript
    /// side asserts the constant rather than hard-coding it twice.
    nep413_prefix_tag: u32,
    /// Group A: the NEP-413 mapping and prehash, unsigned.
    nep413_payloads: Vec<PayloadVector>,
    /// Groups B and C: signed authorizations that verify.
    signed: Vec<SignedVector>,
    /// Groups D and E: blobs that parse but must not verify.
    verify_cases: Vec<VerifyCase>,
    /// Group F: the JSON parse accept/reject boundary.
    parse_cases: Vec<ParseCase>,
    /// Group F, continued: account ID validation, which happens on JSON
    /// deserialization only.
    account_id_cases: Vec<AccountIdCase>,
    /// Group G: implicit account derivation.
    implicit_accounts: Vec<ImplicitAccount>,
}

/// An `OffchainMessage` as the TypeScript side will reconstruct it.
#[derive(Serialize, Clone)]
struct MessageFields {
    chain_id: String,
    signer_id: String,
    path: Vec<String>,
    /// Nanoseconds as a decimal string: they overflow a JSON number.
    timestamp_nanos: String,
    timestamp_rfc3339: String,
    payload: String,
}

#[derive(Serialize)]
struct PayloadVector {
    name: &'static str,
    note: &'static str,
    msg: MessageFields,
    callback_url: Option<String>,

    // Derived by the reference.
    /// `payload.message`, i.e. `msg.payload`.
    message: String,
    /// `payload.nonce`, which is the stage-1 canonical hash.
    nonce_hex: String,
    /// `payload.recipient`, timestamp truncated to whole seconds.
    recipient: String,
    /// The payload as serde emits it, verbatim, so field order and the base64
    /// `nonce` encoding are both pinned.
    payload_json: String,
    /// Borsh encoding of the payload alone.
    payload_borsh_hex: String,
    /// Borsh encoding of `(prefix_tag, payload)`, i.e. the SHA-256 preimage.
    prehash_preimage_hex: String,
    /// `SHA-256(prehash_preimage)`. **Not** the stage-1 hash.
    prehash_hex: String,
    /// The stage-1 `SHA3-256` hash, emitted alongside so the TypeScript side
    /// asserts the two differ instead of assuming it.
    offchain_message_hash_hex: String,
}

#[derive(Serialize)]
struct SignedVector {
    name: &'static str,
    note: &'static str,
    curve: &'static str,
    msg: MessageFields,
    callback_url: Option<String>,
    access_key: String,
    signature: String,
    prehash_hex: String,
    implicit_account_id: String,
    /// The complete authorization blob, as the reference serializes it.
    authorization: String,
    /// Always true here; recorded rather than assumed.
    verifies: bool,
}

#[derive(Serialize)]
struct VerifyCase {
    name: &'static str,
    note: &'static str,
    authorization: String,
    verifies: bool,
}

#[derive(Serialize)]
struct ParseCase {
    name: &'static str,
    note: &'static str,
    blob: String,
    parses: bool,
    /// The reference's own error text, for diagnosis. Not asserted on.
    error: Option<String>,
}

/// One account ID run through the blob parser, so the verdict is the
/// reference's own `AccountId` deserializer rather than a restatement of its
/// rules.
#[derive(Serialize)]
struct AccountIdCase {
    account_id: String,
    parses: bool,
}

#[derive(Serialize)]
struct ImplicitAccount {
    name: &'static str,
    curve: &'static str,
    public_key: String,
    implicit_account_id: String,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn hex32(s: &str) -> [u8; 32] {
    hex::decode(s)
        .expect("hex")
        .try_into()
        .expect("32 bytes")
}

fn message(
    chain_id: &str,
    signer_id: &str,
    path: &[&str],
    timestamp: &str,
    payload: &str,
) -> OffchainMessage {
    OffchainMessage {
        chain_id: chain_id.to_string(),
        signer_id: signer_id.parse().expect("signer_id"),
        path: path.iter().map(|id| id.parse().expect("path")).collect(),
        timestamp: timestamp.parse::<Timestamp>().expect("timestamp"),
        payload: payload.to_string(),
    }
}

fn fields(msg: &OffchainMessage) -> MessageFields {
    MessageFields {
        chain_id: msg.chain_id.clone(),
        signer_id: msg.signer_id.to_string(),
        path: msg.path.iter().map(ToString::to_string).collect(),
        timestamp_nanos: msg.timestamp.as_nanos().to_string(),
        timestamp_rfc3339: msg.timestamp.to_string(),
        payload: msg.payload.clone(),
    }
}

fn prehash_preimage(payload: &Nep413Payload) -> Vec<u8> {
    borsh::to_vec(&(Nep413::OFFCHAIN_PREFIX_TAG, payload)).expect("borsh")
}

/// The default signing key, RFC 8032 test vector 1.
fn ed25519_key() -> SigningKey {
    SigningKey::from_bytes(&hex32(
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    ))
}

fn secp256k1_key() -> K256SigningKey {
    K256SigningKey::from_slice(&hex32(
        "c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721",
    ))
    .expect("secp256k1 secret")
}

fn ed25519_public(key: &SigningKey) -> PublicKey {
    PublicKey::Ed25519(Ed25519PublicKey(key.verifying_key().to_bytes()))
}

fn ed25519_sign(key: &SigningKey, prehash: &[u8; 32]) -> Signature {
    Signature::Ed25519(Ed25519Signature(key.sign(prehash).to_bytes()))
}

fn secp256k1_public(key: &K256SigningKey) -> PublicKey {
    PublicKey::Secp256k1(Secp256k1UncompressedPublicKey::from(key.verifying_key()))
}

fn secp256k1_sign(key: &K256SigningKey, prehash: &[u8; 32]) -> Signature {
    let (sig, recovery_id) = key.sign_prehash_recoverable(prehash);
    let mut buf = [0u8; 65];
    buf[..64].copy_from_slice(&sig.to_bytes());
    buf[64] = recovery_id.to_byte();
    Signature::Secp256k1(Secp256k1RecoverableSignature(buf))
}

/// Build an authorization and the prehash its signature covers.
fn authorize(
    msg: &OffchainMessage,
    callback_url: Option<String>,
    public_key: PublicKey,
    sign: impl FnOnce(&[u8; 32]) -> Signature,
) -> (AccessKeyAuthorization, [u8; 32]) {
    let payload = msg.clone().into_nep413_payload(callback_url.clone());
    let prehash = Nep413::prehash(&payload);
    let auth = AccessKeyAuthorization {
        msg: msg.clone(),
        via: AccessKeySchema::Nep413 { callback_url },
        access_key: public_key,
        signature: sign(&prehash),
    };
    (auth, prehash)
}

fn blob(auth: &AccessKeyAuthorization) -> String {
    String::from(auth)
}

/// Record a case that must parse but must not verify.
fn rejected(name: &'static str, note: &'static str, auth: &AccessKeyAuthorization) -> VerifyCase {
    let verifies = auth.verify();
    assert!(!verifies, "{name}: expected verification to fail");
    VerifyCase {
        name,
        note,
        authorization: blob(auth),
        verifies,
    }
}

/// Record whether a blob deserializes as an `AccessKeyAuthorization`.
fn parse_case(name: &'static str, note: &'static str, value: &Value) -> ParseCase {
    raw_parse_case(name, note, serde_json::to_string(value).expect("json"))
}

/// The same, for text a `serde_json::Value` cannot hold: repeated keys,
/// significant key order, and escapes that do not decode.
fn raw_parse_case(name: &'static str, note: &'static str, blob: String) -> ParseCase {
    let result = serde_json::from_str::<AccessKeyAuthorization>(&blob);
    ParseCase {
        name,
        note,
        parses: result.is_ok(),
        error: result.err().map(|e| e.to_string()),
        blob,
    }
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

fn payload_vectors() -> Vec<PayloadVector> {
    let cases: Vec<(&'static str, &'static str, OffchainMessage, Option<&str>)> = vec![
        (
            "doctest_nep413",
            "the into_nep413_payload() doctest, message.rs:238-258",
            message(
                "mainnet",
                "extension.near",
                &["wallet.near", "v1.signer"],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            Some("https://wallet.com/callback"),
        ),
        (
            "spec_example",
            "the recipient example printed in nep-0641.md:337",
            message(
                "mainnet",
                "extension.near",
                &["wallet.near", "v1.signer"],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "no_callback_url",
            "callback_url absent; Option is a bare 0x00 in borsh",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "empty_callback_url",
            "present but empty; 0x01 then a zero length prefix, not 0x00",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            Some(""),
        ),
        (
            "path_empty",
            "top-level; recipient names the signer alone, with no arrow",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "path_deep",
            "four hops; recipient joins them bottom-up after the signer",
            message(
                "mainnet",
                "leaf.near",
                &["a.near", "b.near", "c.near", "top.near"],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "timestamp_whole_second",
            "already whole; truncation must not add or remove anything",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "timestamp_epoch",
            "timestamp zero truncates to the bare epoch",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "1970-01-01T00:00:00.999999999Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "message_empty",
            "empty payload becomes an empty NEP-413 message",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "",
            ),
            None,
        ),
        (
            "message_unicode",
            "multi-byte message and callback URL; borsh lengths are byte counts",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "こんにちは, Near! \u{1F310}",
            ),
            Some("https://wallet.example/コールバック"),
        ),
        (
            "chain_testnet",
            "chain_id leads the recipient string",
            message(
                "testnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
    ];

    cases
        .into_iter()
        .map(|(name, note, msg, callback_url)| {
            let callback_url = callback_url.map(ToString::to_string);
            let payload = msg.clone().into_nep413_payload(callback_url.clone());

            PayloadVector {
                name,
                note,
                msg: fields(&msg),
                callback_url,
                message: payload.message.clone(),
                nonce_hex: hex::encode(payload.nonce),
                recipient: payload.recipient.clone(),
                payload_json: serde_json::to_string(&payload).expect("json"),
                payload_borsh_hex: hex::encode(borsh::to_vec(&payload).expect("borsh")),
                prehash_preimage_hex: hex::encode(prehash_preimage(&payload)),
                prehash_hex: hex::encode(Nep413::prehash(&payload)),
                offchain_message_hash_hex: hex::encode(msg.hash()),
            }
        })
        .collect()
}

fn signed_vectors() -> Vec<SignedVector> {
    let ed = ed25519_key();
    let k1 = secp256k1_key();

    let cases: Vec<(&'static str, &'static str, &'static str, OffchainMessage, Option<&str>)> = vec![
        (
            "ed25519_top_level",
            "top-level authorization signed with a full-access ed25519 key",
            "ed25519",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "ed25519_callback_url",
            "same, with a browser wallet callback URL in via.extra",
            "ed25519",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            Some("https://wallet.example/cb"),
        ),
        (
            "ed25519_deep_path",
            "delegated authorization two hops below the top-level resolver",
            "ed25519",
            message(
                "mainnet",
                "extension.near",
                &["wallet.near", "v1.signer"],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "ed25519_json_payload",
            "a pretty-printed JsonPayload, the recommended payload shape",
            "ed25519",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "{\n  \"domain\": \"example.app\",\n  \"action\": \"Login\",\n  \"msg\": \"{\\\"nonce\\\":\\\"d9f3\\\"}\"\n}",
            ),
            None,
        ),
        (
            "secp256k1_top_level",
            "top-level authorization signed with a full-access secp256k1 key",
            "secp256k1",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
        (
            "secp256k1_callback_url",
            "same, with a callback URL",
            "secp256k1",
            message(
                "mainnet",
                "wallet.near",
                &[],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            Some("https://wallet.example/cb"),
        ),
        (
            "secp256k1_deep_path",
            "delegated secp256k1 authorization",
            "secp256k1",
            message(
                "mainnet",
                "extension.near",
                &["wallet.near", "v1.signer"],
                "2026-08-05T07:28:00.123456789Z",
                "Hello, Near!",
            ),
            None,
        ),
    ];

    cases
        .into_iter()
        .map(|(name, note, curve, msg, callback_url)| {
            let callback_url = callback_url.map(ToString::to_string);

            let (auth, prehash) = if curve == "ed25519" {
                authorize(&msg, callback_url.clone(), ed25519_public(&ed), |p| {
                    ed25519_sign(&ed, p)
                })
            } else {
                authorize(&msg, callback_url.clone(), secp256k1_public(&k1), |p| {
                    secp256k1_sign(&k1, p)
                })
            };

            let verifies = auth.verify();
            assert!(verifies, "{name}: reference failed to verify its own signature");

            SignedVector {
                name,
                note,
                curve,
                msg: fields(&msg),
                callback_url,
                access_key: auth.access_key.to_string(),
                signature: auth.signature.to_string(),
                prehash_hex: hex::encode(prehash),
                implicit_account_id: auth.access_key.to_implicit_account_id().to_string(),
                authorization: blob(&auth),
                verifies,
            }
        })
        .collect()
}

fn verify_cases() -> Vec<VerifyCase> {
    let ed = ed25519_key();
    let k1 = secp256k1_key();

    let msg = message(
        "mainnet",
        "wallet.near",
        &[],
        "2026-08-05T07:28:00.123456789Z",
        "Hello, Near!",
    );

    let (ed_auth, prehash) = authorize(&msg, None, ed25519_public(&ed), |p| ed25519_sign(&ed, p));
    let (k1_auth, _) = authorize(&msg, None, secp256k1_public(&k1), |p| secp256k1_sign(&k1, p));

    let mut cases = Vec::new();

    // --- Group D: tampering and curve rules ------------------------------

    {
        // ed25519 access key, secp256k1 signature.
        let mut auth = ed_auth.clone();
        auth.signature = k1_auth.signature.clone();
        cases.push(rejected(
            "curve_mismatch_key_ed25519",
            "curves must match; access_keys.rs:126-127 falls through to false",
            &auth,
        ));
    }
    {
        // secp256k1 access key, ed25519 signature.
        let mut auth = k1_auth.clone();
        auth.signature = ed_auth.signature.clone();
        cases.push(rejected(
            "curve_mismatch_key_secp256k1",
            "the mirror case",
            &auth,
        ));
    }
    {
        let mut auth = ed_auth.clone();
        auth.msg.payload = "Goodbye, Near!".to_string();
        cases.push(rejected(
            "tampered_payload",
            "payload is the NEP-413 message and is also inside the nonce",
            &auth,
        ));
    }
    {
        let mut auth = ed_auth.clone();
        auth.msg.timestamp = "2026-08-05T07:29:00.123456789Z".parse().expect("timestamp");
        cases.push(rejected(
            "tampered_timestamp",
            "timestamp reaches the signature through both nonce and recipient",
            &auth,
        ));
    }
    {
        let mut auth = ed_auth.clone();
        auth.msg.chain_id = "testnet".to_string();
        cases.push(rejected(
            "tampered_chain_id",
            "chain_id leads the recipient string",
            &auth,
        ));
    }
    {
        let mut auth = ed_auth.clone();
        auth.msg.path = vec!["v1.signer".parse().expect("path")];
        cases.push(rejected(
            "tampered_path",
            "path is bound through both nonce and recipient",
            &auth,
        ));
    }
    {
        // A callback URL that was not signed for.
        let mut auth = ed_auth.clone();
        auth.via = AccessKeySchema::Nep413 {
            callback_url: Some("https://evil.example/cb".to_string()),
        };
        cases.push(rejected(
            "tampered_callback_url",
            "via.extra.callback_url is part of the signed NEP-413 payload",
            &auth,
        ));
    }
    {
        // Recovery byte out of range. Never used in verification, still checked:
        // access_keys.rs:120-122 -> secp256k1.rs:322-333 -> RecoveryId::from_byte.
        let Signature::Secp256k1(sig) = &k1_auth.signature else {
            unreachable!()
        };
        let mut bytes = sig.0;
        bytes[64] = 4;
        let mut auth = k1_auth.clone();
        auth.signature = Signature::Secp256k1(Secp256k1RecoverableSignature(bytes));
        cases.push(rejected(
            "secp256k1_recovery_byte_out_of_range",
            "byte 64 must be 0..=3 even though verification never recovers",
            &auth,
        ));
    }
    {
        // High-S signature: same curve point, malleated. secp256k1.rs:47-51.
        let Signature::Secp256k1(sig) = &k1_auth.signature else {
            unreachable!()
        };
        let inner = k256::ecdsa::Signature::from_slice(&sig.0[..64]).expect("signature");
        let (r, s) = inner.split_scalars();
        let high = k256::ecdsa::Signature::from_scalars(r.to_bytes(), (-*s).to_bytes())
            .expect("high-S signature");
        let mut bytes = [0u8; 65];
        bytes[..64].copy_from_slice(&high.to_bytes());
        bytes[64] = sig.0[64];
        let mut auth = k1_auth.clone();
        auth.signature = Signature::Secp256k1(Secp256k1RecoverableSignature(bytes));
        cases.push(rejected(
            "secp256k1_high_s",
            "malleability guard rejects the negated-S form of a valid signature",
            &auth,
        ));
    }

    // --- Group E: the ed25519 strictness boundary ------------------------

    {
        // Low-order public key. `is_weak()` rejects before any equation runs.
        // ed25519.rs:18-22. This encoding is the order-8 generator.
        let mut auth = ed_auth.clone();
        auth.access_key = PublicKey::Ed25519(Ed25519PublicKey(hex32(
            "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
        )));
        cases.push(rejected(
            "ed25519_small_order_key",
            "low-order public keys forge signatures for almost any message",
            &auth,
        ));
    }
    {
        // s = L exactly, the smallest non-canonical scalar. signature.rs:89-94.
        let Signature::Ed25519(sig) = &ed_auth.signature else {
            unreachable!()
        };
        let mut bytes = sig.0;
        bytes[32..].copy_from_slice(&hex32(
            "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010",
        ));
        let mut auth = ed_auth.clone();
        auth.signature = Signature::Ed25519(Ed25519Signature(bytes));
        cases.push(rejected(
            "ed25519_non_canonical_s",
            "s must be reduced: 0 <= s < L",
            &auth,
        ));
    }
    {
        // R encoded with y >= p. Never decoded by the reference, which
        // byte-compares R, so it can never match a canonical recomputation.
        let Signature::Ed25519(sig) = &ed_auth.signature else {
            unreachable!()
        };
        let mut bytes = sig.0;
        bytes[..32].copy_from_slice(&hex32(
            "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        ));
        let mut auth = ed_auth.clone();
        auth.signature = Signature::Ed25519(Ed25519Signature(bytes));
        cases.push(rejected(
            "ed25519_non_canonical_r",
            "R is compared as bytes, so a non-canonical encoding cannot match",
            &auth,
        ));
    }
    {
        // The case that separates cofactorless from cofactored verification.
        //
        // A' = A + T with T of order 8. Signing honestly against A' gives
        //     [s]B - [k]A' = R - [k]T
        // which is *not* R, so the reference's byte-compare rejects; but
        // multiplying through by the cofactor kills [k]T, so any verifier
        // using the cofactored equation accepts. A' is not itself low order,
        // so `is_weak()` does not catch it.
        //
        // Constructed here rather than signed with a wallet because no wallet
        // produces it; the verdict recorded below is still the reference's.
        let a = Scalar::from_bytes_mod_order(hex32(
            "1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f000",
        ));
        let t = EIGHT_TORSION[1];
        assert!(t.is_small_order(), "torsion point must be low order");

        let a_point = EdwardsPoint::mul_base(&a) + t;
        assert!(
            !a_point.is_small_order(),
            "the public key itself must not be low order, or is_weak() catches it"
        );
        let a_bytes = a_point.compress().to_bytes();

        // Rebuild the message this key signs: the NEP-413 prehash is unchanged
        // by the key, so `prehash` from above is exactly it.
        let r = Scalar::from_bytes_mod_order(hex32(
            "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
        ));
        let r_point = EdwardsPoint::mul_base(&r);
        let r_bytes = r_point.compress().to_bytes();

        let mut h = Sha512::new();
        h.update(r_bytes);
        h.update(a_bytes);
        h.update(prehash);
        let k = Scalar::from_bytes_mod_order_wide(&h.finalize().into());
        let s = r + k * a;

        // Prove both halves of the claim before emitting the vector.
        let difference = EdwardsPoint::mul_base(&s) - a_point * k - r_point;
        assert!(
            !difference.is_identity(),
            "cofactorless verification must fail"
        );
        assert!(
            difference.mul_by_cofactor().is_identity(),
            "cofactored verification must succeed"
        );

        let mut bytes = [0u8; 64];
        bytes[..32].copy_from_slice(&r_bytes);
        bytes[32..].copy_from_slice(&s.to_bytes());

        let mut auth = ed_auth.clone();
        auth.access_key = PublicKey::Ed25519(Ed25519PublicKey(a_bytes));
        auth.signature = Signature::Ed25519(Ed25519Signature(bytes));

        // Sanity: the key really does decompress, so this is not being
        // rejected for a boring reason.
        assert!(
            CompressedEdwardsY::from_slice(&a_bytes)
                .expect("length")
                .decompress()
                .is_some(),
            "public key must decompress"
        );

        cases.push(rejected(
            "ed25519_torsion_public_key",
            "cofactored verifiers accept this; the reference is cofactorless and rejects",
            &auth,
        ));
    }

    cases
}

fn parse_cases() -> Vec<ParseCase> {
    let ed = ed25519_key();
    let msg = message(
        "mainnet",
        "wallet.near",
        &[],
        "2026-08-05T07:28:00.123456789Z",
        "Hello, Near!",
    );
    let (auth, _) = authorize(&msg, None, ed25519_public(&ed), |p| ed25519_sign(&ed, p));
    let valid: Value = serde_json::from_str(&blob(&auth)).expect("json");

    // A message with a non-empty path, so the `path` cases have something to
    // remove that is not already absent.
    let deep = message(
        "mainnet",
        "extension.near",
        &["wallet.near"],
        "2026-08-05T07:28:00.123456789Z",
        "Hello, Near!",
    );
    let (deep_auth, _) = authorize(&deep, None, ed25519_public(&ed), |p| ed25519_sign(&ed, p));
    let deep_value: Value = serde_json::from_str(&blob(&deep_auth)).expect("json");

    let with = |f: &dyn Fn(&mut Value)| {
        let mut v = valid.clone();
        f(&mut v);
        v
    };

    vec![
        parse_case("baseline", "the unmodified blob the reference emitted", &valid),
        parse_case(
            "baseline_with_path",
            "path present and non-empty",
            &deep_value,
        ),
        parse_case(
            "path_absent",
            "path has serde(default); message.rs:48-52",
            &with(&|v| {
                v["msg"].as_object_mut().expect("msg").remove("path");
            }),
        ),
        parse_case(
            "path_empty",
            "explicitly empty path, the form the reference skips when writing",
            &with(&|v| {
                v["msg"]["path"] = json!([]);
            }),
        ),
        parse_case(
            "extra_empty",
            "no callback URL; callback_url has serde(default)",
            &with(&|v| {
                v["via"]["extra"] = json!({});
            }),
        ),
        parse_case(
            "extra_absent",
            "adjacent tagging and a missing content field",
            &with(&|v| {
                v["via"].as_object_mut().expect("via").remove("extra");
            }),
        ),
        parse_case(
            "unknown_top_level_field",
            "deny_unknown_fields on AccessKeyAuthorization; access_keys.rs:20-26",
            &with(&|v| {
                v["surplus"] = json!(1);
            }),
        ),
        parse_case(
            "unknown_field_in_msg",
            "OffchainMessage carries no deny_unknown_fields; message.rs:15-19",
            &with(&|v| {
                v["msg"]["surplus"] = json!(1);
            }),
        ),
        parse_case(
            "unknown_field_in_extra",
            "the Nep413 variant body carries no deny_unknown_fields either",
            &with(&|v| {
                v["via"]["extra"]["surplus"] = json!(1);
            }),
        ),
        parse_case(
            "unknown_field_in_via",
            "adjacent tagging accepts only the tag and content keys",
            &with(&|v| {
                v["via"]["surplus"] = json!(1);
            }),
        ),
        parse_case(
            "callback_url_null",
            "serde reads null into an Option as None",
            &with(&|v| {
                v["via"]["extra"]["callback_url"] = Value::Null;
            }),
        ),
        parse_case(
            "callback_url_not_a_string",
            "callback_url is a String when present",
            &with(&|v| {
                v["via"]["extra"]["callback_url"] = json!(7);
            }),
        ),
        parse_case(
            "extra_null",
            "the content field must be the variant body, not null",
            &with(&|v| {
                v["via"]["extra"] = Value::Null;
            }),
        ),
        parse_case(
            "path_not_an_array",
            "path is a Vec<AccountId>",
            &with(&|v| {
                v["msg"]["path"] = json!("wallet.near");
            }),
        ),
        parse_case(
            "unknown_schema",
            "only nep413 exists today",
            &with(&|v| {
                v["via"]["schema"] = json!("nep999");
            }),
        ),
        parse_case(
            "missing_signature",
            "every field except path and callback_url is required",
            &with(&|v| {
                v.as_object_mut().expect("object").remove("signature");
            }),
        ),
        parse_case(
            "missing_via",
            "via is required",
            &with(&|v| {
                v.as_object_mut().expect("object").remove("via");
            }),
        ),
        parse_case(
            "uppercase_curve_prefix",
            "access_keys.rs:200-208 matches the curve literally, unlike fmt.rs:20",
            &with(&|v| {
                let key = v["access_key"].as_str().expect("key").to_string();
                v["access_key"] = json!(key.replace("ed25519:", "Ed25519:"));
            }),
        ),
        parse_case(
            "prefixless_key",
            "a bare base58 key is accepted by parse_base58 but not here",
            &with(&|v| {
                let key = v["access_key"].as_str().expect("key").to_string();
                v["access_key"] = json!(key.replace("ed25519:", ""));
            }),
        ),
        parse_case(
            "unknown_curve",
            "curves outside the enum are rejected at parse time",
            &with(&|v| {
                let key = v["access_key"].as_str().expect("key").to_string();
                v["access_key"] = json!(key.replace("ed25519:", "p256:"));
            }),
        ),
        parse_case(
            "key_all_zero",
            "base58 '1' is a zero byte, so this is a well-formed 32-byte key; \
             parsing validates length, never the curve point",
            &with(&|v| {
                v["access_key"] = json!("ed25519:11111111111111111111111111111111");
            }),
        ),
        parse_case(
            "key_too_short",
            "31 zero bytes; exact-length base58 decoding, fmt.rs:59-71",
            &with(&|v| {
                v["access_key"] = json!("ed25519:1111111111111111111111111111111");
            }),
        ),
        parse_case(
            "key_too_long",
            "the same check from the other side",
            &with(&|v| {
                let key = v["access_key"].as_str().expect("key").to_string();
                v["access_key"] = json!(format!("{key}1"));
            }),
        ),
        parse_case(
            "signature_wrong_length",
            "an ed25519 signature is exactly 64 bytes, not 32",
            &with(&|v| {
                v["signature"] = json!("ed25519:11111111111111111111111111111111");
            }),
        ),
        parse_case(
            "via_not_an_object",
            "via must be the adjacently-tagged object, not a bare tag string",
            &with(&|v| {
                v["via"] = json!("nep413");
            }),
        ),
        parse_case(
            "timestamp_not_rfc3339",
            "Timestamp parses RFC-3339 only",
            &with(&|v| {
                v["msg"]["timestamp"] = json!("1785828480123456789");
            }),
        ),
        parse_case(
            "invalid_signer_id",
            "AccountId is validated on deserialization",
            &with(&|v| {
                v["msg"]["signer_id"] = json!("NOT A VALID ACCOUNT");
            }),
        ),
        parse_case(
            "contract_defined_blob",
            "a blob meant for w_resolve_auth must not parse as an access-key one",
            &json!({ "signed": { "message": "hello" }, "proof": "0xdead" }),
        ),
    ]
}

/// Blobs that are valid JSON to `JSON.parse` and not necessarily to serde.
///
/// Written as text because the point is the text: which keys repeat, what
/// order they come in, and which escapes they contain.
fn raw_parse_cases() -> Vec<ParseCase> {
    let ed = ed25519_key();
    let msg = message(
        "mainnet",
        "wallet.near",
        &[],
        "2026-08-05T07:28:00.123456789Z",
        "Hello, Near!",
    );
    let (auth, _) = authorize(&msg, None, ed25519_public(&ed), |p| ed25519_sign(&ed, p));
    let (key, signature) = (auth.access_key.to_string(), auth.signature.to_string());

    const VIA: &str = r#""schema":"nep413","extra":{}"#;
    let fields = r#""chain_id":"mainnet","signer_id":"wallet.near","timestamp":"2026-08-05T07:28:00.123456789Z","payload":"Hello, Near!""#;

    // Each takes the *inside* of an object, so a case can append to it.
    let blob = |msg: &str, via: &str, rest: &str| {
        format!(
            r#"{{"msg":{{{msg}}},"via":{{{via}}},"access_key":"{key}","signature":"{signature}"{rest}}}"#
        )
    };
    let top = |rest: &str| blob(fields, VIA, rest);
    let in_msg = |rest: &str| blob(&format!("{fields}{rest}"), VIA, "");
    let in_via = |via: &str| blob(fields, via, "");
    let payload = |escaped: &str| blob(&fields.replace("Hello, Near!", escaped), VIA, "");

    // An unknown field inside `extra`, on either side of the tag.
    let extra_after = |x: &str| in_via(&format!(r#""schema":"nep413","extra":{{"x":{x}}}"#));
    let extra_before = |x: &str| in_via(&format!(r#""extra":{{"x":{x}}},"schema":"nep413""#));
    let nested = |depth: usize| "[".repeat(depth) + &"]".repeat(depth);

    let cases = vec![
        ("raw_baseline", "the template the cases below modify", top("")),
        // Repeats of a field serde knows, in each of the four objects it reads.
        (
            "duplicate_msg",
            "a repeated field of AccessKeyAuthorization",
            top(&format!(r#","msg":{{{fields}}}"#)),
        ),
        (
            "duplicate_via",
            "a repeated field of AccessKeyAuthorization",
            top(&format!(r#","via":{{{VIA}}}"#)),
        ),
        (
            "duplicate_access_key",
            "a repeated field of AccessKeyAuthorization",
            top(&format!(r#","access_key":"{key}""#)),
        ),
        (
            "duplicate_signature",
            "a repeated field of AccessKeyAuthorization",
            top(&format!(r#","signature":"{signature}""#)),
        ),
        (
            "duplicate_chain_id",
            "a repeated field of OffchainMessage",
            in_msg(r#","chain_id":"mainnet""#),
        ),
        (
            "duplicate_signer_id",
            "a repeated field of OffchainMessage",
            in_msg(r#","signer_id":"wallet.near""#),
        ),
        (
            "duplicate_path",
            "a repeated field of OffchainMessage; path is optional, not repeatable",
            in_msg(r#","path":[],"path":[]"#),
        ),
        (
            "duplicate_timestamp",
            "a repeated field of OffchainMessage",
            in_msg(r#","timestamp":"2026-08-05T07:28:00.123456789Z""#),
        ),
        (
            "duplicate_payload",
            "two different payloads; JSON.parse keeps the last, which is the signed one",
            blob(&format!(r#""payload":"Something else",{fields}"#), VIA, ""),
        ),
        (
            "duplicate_payload_escaped",
            "keys are compared after unescaping",
            in_msg(r#","p\u0061yload":"Hello, Near!""#),
        ),
        (
            "duplicate_schema",
            "a repeated tag",
            in_via(&format!(r#"{VIA},"schema":"nep413""#)),
        ),
        (
            "duplicate_extra",
            "a repeated content field",
            in_via(&format!(r#"{VIA},"extra":{{}}"#)),
        ),
        (
            "duplicate_callback_url",
            "a repeated field of the variant body, null both times",
            in_via(r#""schema":"nep413","extra":{"callback_url":null,"callback_url":null}"#),
        ),
        (
            "duplicate_callback_url_extra_first",
            "the same, with the content ahead of the tag",
            in_via(r#""extra":{"callback_url":null,"callback_url":null},"schema":"nep413""#),
        ),
        // Repeats of a field serde does not know are skipped with it.
        (
            "duplicate_unknown_in_msg",
            "an ignored field may repeat",
            in_msg(r#","x":1,"x":2"#),
        ),
        (
            "duplicate_unknown_in_via",
            "an ignored field may repeat",
            in_via(&format!(r#"{VIA},"x":1,"x":2"#)),
        ),
        (
            "duplicate_unknown_in_extra",
            "an ignored field may repeat",
            in_via(r#""schema":"nep413","extra":{"x":1,"x":2}"#),
        ),
        (
            "duplicate_inside_unknown",
            "the value of an ignored field is not inspected",
            in_msg(r#","x":{"a":1,"a":2}"#),
        ),
        // Escapes that name half a character.
        ("surrogate_pair", "a whole character", payload(r"\ud83d\ude00")),
        ("surrogate_high", "a high surrogate alone", payload(r"\ud800")),
        ("surrogate_low", "a low surrogate alone", payload(r"\udc00")),
        (
            "surrogate_reversed",
            "both halves, wrong way round",
            payload(r"\ude00\ud83d"),
        ),
        (
            "surrogate_in_chain_id",
            "chain_id is an unconstrained String too",
            blob(&fields.replace("mainnet", r"\ud800"), VIA, ""),
        ),
        (
            "surrogate_in_callback_url",
            "and so is callback_url",
            in_via(r#""schema":"nep413","extra":{"callback_url":"\ud800"}"#),
        ),
        (
            "surrogate_in_unknown_key_in_msg",
            "a key has to be decoded before it can be ignored",
            in_msg(r#","\ud800":1"#),
        ),
        (
            "surrogate_in_unknown_key_in_via",
            "a key has to be decoded before it can be ignored",
            in_via(&format!(r#"{VIA},"\ud800":1"#)),
        ),
        (
            "surrogate_in_unknown_key_in_extra",
            "a key has to be decoded before it can be ignored",
            in_via(r#""schema":"nep413","extra":{"\ud800":1}"#),
        ),
        (
            "surrogate_in_unknown_value",
            "an ignored value is never decoded",
            in_msg(r#","x":["\ud800",{"\ud800":1}]"#),
        ),
        // The one place key order matters.
        (
            "extra_first",
            "content ahead of the tag is accepted",
            in_via(r#""extra":{},"schema":"nep413""#),
        ),
        (
            "surrogate_in_extra_after_schema",
            "tag already known, so the variant body is read directly and x ignored",
            in_via(r#""schema":"nep413","extra":{"x":"\ud800"}"#),
        ),
        (
            "surrogate_in_extra_before_schema",
            "tag not known yet, so the whole body is buffered, decoding x",
            in_via(r#""extra":{"x":"\ud800"},"schema":"nep413""#),
        ),
        (
            "surrogate_nested_in_extra_before_schema",
            "buffering decodes at every depth",
            in_via(r#""extra":{"x":[{"\ud800":1}]},"schema":"nep413""#),
        ),
        (
            "number_out_of_range_in_extra_after_schema",
            "an ignored number is never converted",
            extra_after("1e999"),
        ),
        (
            "number_out_of_range_in_extra_before_schema",
            "buffering converts it, and there is no f64 for it",
            extra_before("1e999"),
        ),
        (
            "number_negative_out_of_range_in_extra_before_schema",
            "the same below zero",
            extra_before("-1e999"),
        ),
        (
            "number_finite_but_rejected",
            "below f64::MAX, but serde_json's fast arithmetic overflows on it",
            extra_before("179769313.486231576524225e300"),
        ),
        (
            "number_infinite_but_accepted",
            "rounds to infinity when converted exactly, and serde_json stays below",
            extra_before("179769313486.231586e297"),
        ),
        (
            "depth_over_limit_in_extra_after_schema",
            "an ignored value is skipped without recursion",
            extra_after(&nested(125)),
        ),
        (
            "depth_at_limit_in_extra_before_schema",
            "124 arrays inside the blob, via and extra: 127 levels",
            extra_before(&nested(124)),
        ),
        (
            "depth_over_limit_in_extra_before_schema",
            "one more level reaches serde_json's recursion limit",
            extra_before(&nested(125)),
        ),
    ];

    cases
        .into_iter()
        .map(|(name, note, blob)| raw_parse_case(name, note, blob))
        .collect()
}

/// Account IDs, valid and invalid, placed in `msg.signer_id` and run through
/// the blob parser.
///
/// The lists are the ones `near-account-id` tests itself against
/// (`near-account-id-2.6.0/src/test_data.rs`), which is a private module, so
/// they are repeated here as *inputs*. Every `parses` verdict below is still
/// produced by the reference's own deserializer.
fn account_id_cases() -> Vec<AccountIdCase> {
    const OK: [&str; 24] = [
        "aa",
        "a-a",
        "a-aa",
        "100",
        "0o",
        "com",
        "near",
        "bowen",
        "b-o_w_e-n",
        "b.owen",
        "bro.wen",
        "a.ha",
        "a.b-a.ra",
        "system",
        "over.9000",
        "google.com",
        "illia.cheapaccounts.near",
        "0o0ooo00oo00o",
        "alex-skidanov",
        "10-4.8-2",
        "b-o_w_e-n",
        "no_lols",
        "0123456789012345678901234567890123456789012345678901234567890123",
        "near.a",
    ];
    const BAD: [&str; 24] = [
        "a",
        "A",
        "Abc",
        "-near",
        "near-",
        "-near-",
        "near.",
        ".near",
        "near@",
        "@near",
        "неар",
        "@@@@@",
        "0__0",
        "0_-_0",
        "0_-_0",
        "..",
        "a..near",
        "nEar",
        "_bowen",
        "hello world",
        "abcdefghijklmnopqrstuvwxyz.abcdefghijklmnopqrstuvwxyz.abcdefghijklmnopqrstuvwxyz",
        "01234567890123456789012345678901234567890123456789012345678901234",
        "some-complex-address@gmail.com",
        "sub.buy_d1gitz@atata@b0-rg.c_0_m",
    ];

    let ed = ed25519_key();
    let msg = message(
        "mainnet",
        "wallet.near",
        &[],
        "2026-08-05T07:28:00.123456789Z",
        "Hello, Near!",
    );
    let (auth, _) = authorize(&msg, None, ed25519_public(&ed), |p| ed25519_sign(&ed, p));
    let valid: Value = serde_json::from_str(&blob(&auth)).expect("json");

    let mut cases: Vec<AccountIdCase> = OK
        .into_iter()
        .chain(BAD)
        .map(|account_id| {
            let mut v = valid.clone();
            v["msg"]["signer_id"] = json!(account_id);
            let blob = serde_json::to_string(&v).expect("json");

            AccountIdCase {
                account_id: account_id.to_string(),
                parses: serde_json::from_str::<AccessKeyAuthorization>(&blob).is_ok(),
            }
        })
        .collect();

    // The same check applies to every element of `path`, not just `signer_id`.
    for account_id in ["ok.near", "-bad"] {
        let mut v = valid.clone();
        v["msg"]["path"] = json!([account_id]);
        let blob = serde_json::to_string(&v).expect("json");
        cases.push(AccountIdCase {
            account_id: format!("path:{account_id}"),
            parses: serde_json::from_str::<AccessKeyAuthorization>(&blob).is_ok(),
        });
    }

    cases
}

fn implicit_accounts() -> Vec<ImplicitAccount> {
    let keys: Vec<(&'static str, &'static str, PublicKey)> = vec![
        (
            "ed25519_rfc8032",
            "ed25519",
            ed25519_public(&ed25519_key()),
        ),
        (
            "ed25519_schema_example",
            "ed25519",
            "ed25519:5TagutioHgKLh7KZ1VEFBYfgRkPtqnKm9LoMnJMJugxm"
                .parse()
                .expect("public key"),
        ),
        (
            "ed25519_all_zero",
            "ed25519",
            PublicKey::Ed25519(Ed25519PublicKey([0u8; 32])),
        ),
        (
            "secp256k1_test_key",
            "secp256k1",
            secp256k1_public(&secp256k1_key()),
        ),
        (
            "secp256k1_schema_example",
            "secp256k1",
            "secp256k1:3aMVMxsoAnHUbweXMtdKaN1uJaNwsfKv7wnc97SDGjXhyK62VyJwhPUPLZefKVthcoUcuWK6cqkSU4M542ipNxS3"
                .parse()
                .expect("public key"),
        ),
    ];

    keys.into_iter()
        .map(|(name, curve, public_key)| ImplicitAccount {
            name,
            curve,
            implicit_account_id: public_key.to_implicit_account_id().to_string(),
            public_key: public_key.to_string(),
        })
        .collect()
}

fn main() {
    let fixture = Fixture {
        nep413_prefix_tag: Nep413::OFFCHAIN_PREFIX_TAG,
        nep413_payloads: payload_vectors(),
        signed: signed_vectors(),
        verify_cases: verify_cases(),
        parse_cases: parse_cases().into_iter().chain(raw_parse_cases()).collect(),
        account_id_cases: account_id_cases(),
        implicit_accounts: implicit_accounts(),
    };

    println!(
        "{}",
        serde_json::to_string_pretty(&fixture).expect("serialize fixture")
    );
}
