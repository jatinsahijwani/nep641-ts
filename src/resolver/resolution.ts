/**
 * What `w_resolve_auth` returns.
 *
 * Ported from `nep641/src/lib.rs:164-301`. Spec section: `Types`.
 */

import { Nep641Error } from "../errors.js";
import { arrayElements, hasLoneSurrogate, knownFields } from "../json.js";
import { type AccountId, isValidAccountId } from "../message.js";

/** A sub-authorization that must resolve before the payload is accepted. */
export interface PendingAuthorization {
  accountId: AccountId;
  /** Opaque. Passed on exactly as received. */
  authorization: string;
  /** The payload it must resolve to. */
  expect: string;
}

export interface AuthorizationResolution {
  payload: string;
  /** Empty for a leaf: the contract alone authorizes `payload`. */
  pending: PendingAuthorization[];
}

/** The contract returned something that is not a resolution. */
export class ResolutionParseError extends Nep641Error {}

function fail(message: string): never {
  throw new ResolutionParseError(message);
}

function fieldsOf(
  json: string,
  known: readonly string[],
  what: string,
): Map<string, string> {
  if (!/^\s*\{/.test(json)) {
    fail(`${what} must be an object`);
  }
  return knownFields(json, known, what, fail);
}

/** A required string field. */
function text(fields: Map<string, string>, key: string, what: string): string {
  const json = fields.get(key);
  if (json === undefined) {
    return fail(`${what} is missing required field ${JSON.stringify(key)}`);
  }
  const value: unknown = JSON.parse(json);
  if (typeof value !== "string") {
    return fail(`${what}.${key} must be a string`);
  }
  if (hasLoneSurrogate(value)) {
    fail(`${what}.${key} contains an unpaired surrogate`);
  }
  return value;
}

function parsePending(json: string, index: number): PendingAuthorization {
  const what = `pending[${index}]`;
  const fields = fieldsOf(
    json,
    ["account_id", "authorization", "expect"],
    what,
  );
  const accountId = text(fields, "account_id", what);
  if (!isValidAccountId(accountId)) {
    fail(`${what}.account_id is not a valid NEAR account ID`);
  }
  return {
    accountId,
    authorization: text(fields, "authorization", what),
    expect: text(fields, "expect", what),
  };
}

/**
 * Parse the bytes a contract returned.
 *
 * The boundary is the reference's own, measured by the `resolution_cases`
 * vectors. It is stricter in two ways, neither of which a contract following
 * the standard can run into: an array in place of an object is refused, and so
 * is invalid UTF-8 in a field that would have been ignored.
 *
 * @throws {ResolutionParseError} and nothing else.
 */
export function parseAuthorizationResolution(
  bytes: Uint8Array,
): AuthorizationResolution {
  let json: string;
  try {
    // `ignoreBOM` means "do not strip it": serde does not, and then refuses it.
    json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
    JSON.parse(json);
  } catch (cause) {
    throw new ResolutionParseError("the returned value is not JSON", { cause });
  }

  const fields = fieldsOf(json, ["payload", "pending"], "resolution");
  const payload = text(fields, "payload", "resolution");

  // `serde(default)` (`lib.rs:186-190`): absent means empty, null does not.
  const pending = fields.get("pending") ?? "[]";
  if (!pending.startsWith("[")) {
    fail("resolution.pending must be an array");
  }
  return { payload, pending: arrayElements(pending).map(parsePending) };
}
