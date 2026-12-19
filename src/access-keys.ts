/**
 * `AccessKeyAuthorization`: the standardized blob for accounts governed by
 * full-access keys.
 *
 * Every other kind of NEP-641 authorization is a blob a contract defines and
 * only that contract can read. This one is standardized, because a regular
 * NEAR account has no contract to define anything — so it is specified in the
 * NEP itself and verified entirely offchain.
 *
 * Ported from `nep641/src/access_keys.rs`. Spec section:
 * `Access-key authorization`.
 *
 * ## Why the parser is fussy
 *
 * A resolver tries **both** interpretations of every blob it is handed: this
 * one, and a `w_resolve_auth` view call on the contract
 * (`nep-0641.md:359-361`). So a contract-defined blob must not accidentally
 * parse as an `AccessKeyAuthorization`, which is what the
 * `deny_unknown_fields` on the outer struct is for — the comment at
 * `access_keys.rs:24` says so in as many words: *"reduce collisions with other
 * authorization schemas on offchain resolver"*.
 *
 * That strictness is exactly one level deep, and the depth is measured rather
 * than assumed — see {@link parseAccessKeyAuthorization}.
 */

import { Nep641Error } from "./errors.js";
import {
  hasLoneSurrogate,
  isNumberInRange,
  objectEntries,
  scan,
} from "./json.js";
import {
  type PublicKey,
  type Signature,
  formatPublicKey,
  formatSignature,
  parsePublicKey,
  parseSignature,
} from "./keys.js";
import {
  type AccountId,
  type OffchainMessage,
  isValidAccountId,
} from "./message.js";
import { nep413Prehash, toNep413Payload } from "./nep413.js";
import { nanosToRfc3339, rfc3339ToNanos } from "./timestamp.js";
import { verifySignature } from "./verify.js";

/**
 * The signing schema, and whatever metadata that schema needs.
 *
 * A discriminated union on `schema`, mirroring the Rust enum
 * (`access_keys.rs:82-93`), which is `#[non_exhaustive]` — only NEP-413 exists
 * today and more are expected.
 *
 * ## `extra` is not here
 *
 * On the wire this is `{"schema": "nep413", "extra": {...}}`, because serde
 * serializes the enum *adjacently tagged*: `tag = "schema"` names the variant
 * and `content = "extra"` holds its body (`access_keys.rs:77`). The Rust
 * variant itself has no `extra` field — it is `Nep413 { callback_url }` — so
 * neither does this type. `extra` is a serialization envelope and lives at the
 * serialization boundary with the rest of the snake_case.
 *
 * Adjacent tagging also means `extra` is written **unconditionally**, so an
 * authorization with no callback URL is `{"schema":"nep413","extra":{}}` and
 * not `{"schema":"nep413"}`. The NEP prints only the populated form
 * (`nep-0641.md:320`); the empty one is confirmed by the
 * `parse_cases.extra_empty` and `parse_cases.extra_absent` vectors, which
 * accept and reject respectively.
 */
export type AccessKeySchema = {
  schema: "nep413";
  /**
   * Optional callback URL for browser wallets: where to send the user after
   * signing. `via.extra.callback_url` on the wire.
   *
   * It is part of the signed NEP-413 payload, so it is not merely transport
   * metadata — changing it invalidates the signature.
   */
  callbackUrl?: string;
};

/**
 * A complete access-key authorization.
 *
 * Wire field names are snake_case (`access_key`, not `accessKey`); the mapping
 * lives in {@link parseAccessKeyAuthorization} and
 * {@link formatAccessKeyAuthorization} and nowhere else.
 */
export interface AccessKeyAuthorization {
  /** The signed offchain message. */
  msg: OffchainMessage;
  /** Signature schema and the metadata used while signing. */
  via: AccessKeySchema;
  /**
   * The access key that signed.
   *
   * Named for what it must be: a key with `FullAccess` permission on
   * `msg.signer_id`. Nothing in this stage checks that — it needs chain state,
   * and lands with the resolver in stage 3.
   */
  accessKey: PublicKey;
  /** The signature over the NEP-413 prehash. */
  signature: Signature;
}

/**
 * An authorization blob is not a well-formed `AccessKeyAuthorization`.
 *
 * The only error {@link parseAccessKeyAuthorization} throws. When a field's own
 * parser rejected it, that error is the `cause`.
 */
export class AuthorizationParseError extends Nep641Error {}

const TOP_LEVEL_FIELDS = ["msg", "via", "access_key", "signature"] as const;
const MESSAGE_FIELDS = [
  "chain_id",
  "signer_id",
  "path",
  "timestamp",
  "payload",
] as const;
const SCHEMA_FIELDS = ["schema", "extra"] as const;
const EXTRA_FIELDS = ["callback_url"] as const;

/**
 * The deepest nesting serde_json reads: it counts down from 128 and fails on
 * reaching zero (`serde_json-1.0.151/src/de.rs:63`, `:1372-1387`).
 */
const MAX_DEPTH = 127;
/** Objects already open around `extra`: the blob and `via`. */
const EXTRA_DEPTH = 2;

function fail(message: string): never {
  throw new AuthorizationParseError(message);
}

/**
 * Run a field's own parser, reporting a failure as a failure of the blob.
 *
 * The reference does the same: a bad key, signature or timestamp all come back
 * as one `serde_json::Error` (`resolver/access_keys.rs:26`).
 */
function parseField<T>(what: string, parse: () => T): T {
  try {
    return parse();
  } catch (cause) {
    throw new AuthorizationParseError(
      `${what} is invalid: ${(cause as Error).message}`,
      { cause },
    );
  }
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  object: Record<string, unknown>,
  key: string,
  what: string,
): string {
  const value = object[key];
  if (value === undefined) {
    fail(`${what} is missing required field ${JSON.stringify(key)}`);
  }
  if (typeof value !== "string") {
    fail(`${what}.${key} must be a string`);
  }
  return value;
}

function accountId(value: unknown, what: string): AccountId {
  if (typeof value !== "string") {
    fail(`${what} must be a string`);
  }
  // The reference validates account IDs on deserialization and only there
  // (`near-account-id-2.6.0/src/serde.rs`). Skipping it here would accept
  // blobs the reference rejects, which matters precisely because a resolver
  // uses "did this parse?" to decide which error to report
  // (`nep-0641.md:361`).
  if (!isValidAccountId(value)) {
    fail(`${what} is not a valid NEAR account ID: ${JSON.stringify(value)}`);
  }
  return value;
}

function parseMessage(value: unknown): OffchainMessage {
  const object = asObject(value, "msg");

  // No `deny_unknown_fields` on `OffchainMessage` (`message.rs:15-19`), so
  // unknown keys here are **ignored**, not rejected — confirmed by the
  // `parse_cases.unknown_field_in_msg` vector, which the reference accepts.
  // The strictness that keeps a foreign blob from parsing as an access-key
  // authorization is one level up and nowhere else.

  const path = object["path"];
  if (path !== undefined && !Array.isArray(path)) {
    fail("msg.path must be an array of account IDs");
  }

  const timestamp = requiredString(object, "timestamp", "msg");

  return {
    chainId: requiredString(object, "chain_id", "msg"),
    signerId: accountId(object["signer_id"], "msg.signer_id"),
    // `serde(default)` (`message.rs:48-52`): an absent path is an empty one,
    // which is what a top-level authorization has.
    path: (path ?? []).map((element: unknown, index: number) =>
      accountId(element, `msg.path[${index}]`),
    ),
    timestamp: parseField("msg.timestamp", () => rfc3339ToNanos(timestamp)),
    payload: requiredString(object, "payload", "msg"),
  };
}

function parseSchema(value: unknown): AccessKeySchema {
  const object = asObject(value, "via");

  // Serde's adjacently-tagged deserializer looks for the tag and content keys
  // and **ignores** anything else, which is not obvious and is the reason for
  // the `parse_cases.unknown_field_in_via` vector — the reference accepts it.
  const schema = requiredString(object, "schema", "via");
  if (schema !== "nep413") {
    fail(
      `unsupported signing schema ${JSON.stringify(schema)}; ` +
        `only "nep413" is defined`,
    );
  }

  // `extra` is required even when empty: adjacent tagging always writes the
  // content field, so its absence is a parse error, not an empty body.
  // `parse_cases.extra_absent` records the rejection.
  if (object["extra"] === undefined) {
    fail('via is missing required field "extra"');
  }
  const extra = asObject(object["extra"], "via.extra");

  const callbackUrl = extra["callback_url"];
  // `serde(default)` plus `Option<String>` (`access_keys.rs:87-92`): absent
  // and null both mean no callback URL.
  if (callbackUrl === undefined || callbackUrl === null) {
    return { schema: "nep413" };
  }
  if (typeof callbackUrl !== "string") {
    fail("via.extra.callback_url must be a string");
  }

  return { schema: "nep413", callbackUrl };
}

/**
 * Read one object's known fields as text, rejecting what serde rejects and
 * `JSON.parse` lets through.
 */
function checkFields(
  json: string,
  known: readonly string[],
  what: string,
): Map<string, string> {
  const fields = new Map<string, string>();

  for (const [key, value] of objectEntries(json)) {
    // Every key is decoded to find out whether it is known, so a bad escape
    // fails even in a field that would have been ignored.
    if (hasLoneSurrogate(key)) {
      fail(`${what} has a field name with an unpaired surrogate`);
    }
    // Ignored fields may repeat, and their values are never looked at.
    if (!known.includes(key)) {
      continue;
    }
    if (fields.has(key)) {
      fail(`duplicate field ${JSON.stringify(key)} in ${what}`);
    }
    fields.set(key, value);
  }

  return fields;
}

/**
 * Reject the blobs `JSON.parse` accepts and serde does not.
 *
 * - **A repeated field.** serde's derived deserializers reject the second
 *   occurrence; `JSON.parse` keeps it and drops the first. Without this check
 *   a blob carrying two payloads parses here, and verifies if the last one is
 *   the one that was signed.
 * - **An unpaired surrogate**, such as `"\ud800"`. It is not text Rust can
 *   represent.
 *
 * - **A number out of range, or nesting too deep**, but only inside an `extra`
 *   that comes before `schema`. Nowhere else does serde read a number, or
 *   descend into a value it is going to ignore.
 *
 * Each rule applies only to what serde actually reads, which is why this is not
 * a blanket check over the whole text. Every branch is pinned by a
 * `duplicate_*`, `surrogate_*`, `number_*` or `depth_*` case in `parse_cases`.
 *
 * @param json a blob already known to have the right structure.
 */
function checkText(json: string): void {
  // Not an escape but the half character itself. A Rust `&str` cannot hold
  // one, so there is no reference verdict to match: it could never be asked.
  if (hasLoneSurrogate(json)) {
    fail("authorization contains an unpaired surrogate");
  }

  const top = checkFields(json, TOP_LEVEL_FIELDS, "authorization");
  const msg = checkFields(top.get("msg")!, MESSAGE_FIELDS, "msg");
  const via = checkFields(top.get("via")!, SCHEMA_FIELDS, "via");
  const extraJson = via.get("extra")!;
  const extra = checkFields(extraJson, EXTRA_FIELDS, "via.extra");

  // The other fields have grammars that already exclude surrogates.
  const strings = [
    msg.get("chain_id")!,
    msg.get("payload")!,
    extra.get("callback_url") ?? "null",
  ].flatMap((value) => scan(value).strings);

  // Adjacent tagging (`access_keys.rs:77`) needs the tag to know what `extra`
  // is. If `extra` comes first serde buffers it whole, decoding values it
  // would otherwise have skipped.
  if ([...via.keys()][0] === "extra") {
    const buffered = scan(extraJson);
    strings.push(...buffered.strings);

    if (!buffered.numbers.every(isNumberInRange)) {
      fail("via.extra contains a number out of range");
    }
    if (EXTRA_DEPTH + buffered.depth > MAX_DEPTH) {
      fail("via.extra is nested too deeply");
    }
  }

  if (strings.some(hasLoneSurrogate)) {
    fail("authorization contains an unpaired surrogate escape");
  }
}

/**
 * Parse an authorization blob.
 *
 * The accept/reject boundary is not reasoned about here — it is measured. The
 * generated `parse_cases` vectors run each shape through
 * `serde_json::from_str::<AccessKeyAuthorization>` in the reference and record
 * the verdict, and this function is asserted against all of them. Three of
 * those verdicts are not what the structure suggests:
 *
 * | Blob | Verdict | Why |
 * | ---- | ------- | --- |
 * | unknown key at the top level | **reject** | `deny_unknown_fields`, `access_keys.rs:20-26` |
 * | unknown key inside `msg` | **accept** | `OffchainMessage` has no such attribute |
 * | unknown key inside `via` | **accept** | adjacent tagging reads two keys and ignores the rest |
 * | unknown key inside `via.extra` | **accept** | the variant body has no such attribute either |
 *
 * Two more are not what `JSON.parse` suggests: a repeated field and an
 * unpaired surrogate are both **rejected**. See {@link checkText}.
 *
 * So the collision-avoidance the NEP relies on is exactly one level deep. A
 * foreign blob is kept out by its top-level keys and by nothing else.
 *
 * @throws {AuthorizationParseError} if the blob is not a well-formed
 * authorization, and for no other reason. A malformed key or signature has a
 * `ParseCurveError` as its `cause`; a malformed timestamp has a
 * `TimestampFormatError`.
 */
export function parseAccessKeyAuthorization(
  json: string,
): AccessKeyAuthorization {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new AuthorizationParseError("authorization is not valid JSON", {
      cause,
    });
  }

  const object = asObject(value, "authorization");

  // `#[serde(deny_unknown_fields)]` (`access_keys.rs:25`), whose stated purpose
  // is to "reduce collisions with other authorization schemas on offchain
  // resolver" (`:24`). This is the check that stops a contract-defined blob
  // being mistaken for an access-key one.
  for (const key of Object.keys(object)) {
    if (!(TOP_LEVEL_FIELDS as readonly string[]).includes(key)) {
      fail(
        `unknown field ${JSON.stringify(key)} in authorization; expected one ` +
          `of ${TOP_LEVEL_FIELDS.map((f) => JSON.stringify(f)).join(", ")}`,
      );
    }
  }

  if (object["msg"] === undefined) {
    fail('authorization is missing required field "msg"');
  }
  if (object["via"] === undefined) {
    fail('authorization is missing required field "via"');
  }

  const accessKey = requiredString(object, "access_key", "authorization");
  const signature = requiredString(object, "signature", "authorization");

  const auth: AccessKeyAuthorization = {
    msg: parseMessage(object["msg"]),
    via: parseSchema(object["via"]),
    accessKey: parseField("access_key", () => parsePublicKey(accessKey)),
    signature: parseField("signature", () => parseSignature(signature)),
  };

  // Last, because it relies on the structure having been checked.
  checkText(json);

  return auth;
}

/**
 * Serialize an authorization to its blob form.
 *
 * Field order follows the Rust struct declaration, which is what
 * `serde_json::to_string` emits (`access_keys.rs:29-41`). JSON object order is
 * not semantically meaningful, but matching it makes a blob produced here
 * diffable against one produced there, which is the difference between a
 * five-minute and a five-hour debugging session.
 *
 * `path` is omitted when empty and `callback_url` when absent, matching the
 * `skip_serializing_if` attributes at `message.rs:48-52` and
 * `access_keys.rs:87-92`. `extra` is always written, empty or not.
 */
export function formatAccessKeyAuthorization(
  auth: AccessKeyAuthorization,
): string {
  const msg: Record<string, unknown> = {
    chain_id: auth.msg.chainId,
    signer_id: auth.msg.signerId,
  };
  if (auth.msg.path.length > 0) {
    msg["path"] = auth.msg.path;
  }
  msg["timestamp"] = nanosToRfc3339(auth.msg.timestamp);
  msg["payload"] = auth.msg.payload;

  const extra: Record<string, unknown> = {};
  if (auth.via.callbackUrl !== undefined) {
    extra["callback_url"] = auth.via.callbackUrl;
  }

  return JSON.stringify({
    msg,
    via: { schema: auth.via.schema, extra },
    access_key: formatPublicKey(auth.accessKey),
    signature: formatSignature(auth.signature),
  });
}

/**
 * The NEP-413 prehash this authorization's signature must cover.
 *
 * Exposed because it is the one value worth printing when a signature will not
 * verify and the reason is not obvious.
 */
export function accessKeyAuthorizationPrehash(
  auth: AccessKeyAuthorization,
): Uint8Array {
  return nep413Prehash(toNep413Payload(auth.msg, auth.via.callbackUrl));
}

/**
 * Verify an authorization's signature.
 *
 * Ported from `AccessKeySchema::verify` (`access_keys.rs:95-130`): rebuild the
 * NEP-413 payload from the message and the schema metadata, take its prehash,
 * and check the signature against `access_key`. Curves must match.
 *
 * ## What this does *not* check
 *
 * A true result means the signature is genuine and covers every field of the
 * message. It does **not** mean the authorization is valid. Still outstanding,
 * all of it needing chain state and all of it stage 3
 * (`resolver/access_keys.rs:28-109`, `nep-0641.md:346-357`):
 *
 * - `msg.chain_id` matching the resolver's chain;
 * - `msg.signer_id` matching the account being resolved;
 * - `msg.path` matching the current resolution path;
 * - `msg.timestamp` not being later than the pinned block's timestamp;
 * - `access_key` actually being a `FullAccess` key on that account at that
 *   block — or, for an account that does not exist yet, the account ID being
 *   the one this key implicitly derives.
 *
 * @returns whether the signature is valid. Never throws for a cryptographic
 * failure; a malformed key, a malformed signature and a good signature over
 * the wrong bytes are all `false`.
 * @throws {TimestampRangeError} if the timestamp cannot be encoded, since the
 * prehash cannot then be computed at all.
 */
export function verifyAccessKeyAuthorization(
  auth: AccessKeyAuthorization,
): boolean {
  return verifySignature(
    auth.accessKey,
    accessKeyAuthorizationPrehash(auth),
    auth.signature,
  );
}
