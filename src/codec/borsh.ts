/**
 * The Borsh boundary.
 *
 * This is the **only** module in the package that imports the `borsh` package.
 * Everything else goes through the facade below.
 *
 * The reason for the quarantine is that the canonical hash needs exactly five
 * Borsh primitives — u32 length prefixes, u64 little-endian, UTF-8 strings,
 * `Vec`, and struct field ordering — which is a small enough surface to inline
 * by hand later, dropping a dependency from the signing path. Keeping the
 * dependency behind one module means that change would touch this file and no
 * call sites.
 *
 * Accordingly, {@link BorshSchema} is deliberately narrower than the schema
 * type the `borsh` package accepts: it describes only what NEP-641 actually
 * uses. It is structurally compatible with the upstream type, so no
 * translation happens at run time.
 */

import { deserialize as borshDeserialize, serialize as borshSerialize } from "borsh";

/** Unsigned 32-bit integer, little-endian. Used for length and count prefixes. */
export const U32 = "u32" as const;

/** Unsigned 64-bit integer, little-endian. Decodes to a `bigint`. */
export const U64 = "u64" as const;

/** UTF-8 string, prefixed with its byte length as a {@link U32}. */
export const STRING = "string" as const;

/** The scalar schemas NEP-641 uses. */
export type BorshScalarSchema = typeof U32 | typeof U64 | typeof STRING;

/** A variable-length sequence, prefixed with its element count as a {@link U32}. */
export interface BorshVecSchema {
  array: { type: BorshSchema };
}

/** A struct, serialized as its fields in declaration order with no framing. */
export interface BorshStructSchema {
  struct: Record<string, BorshSchema>;
}

/** The subset of Borsh schemas this package needs. */
export type BorshSchema =
  | BorshScalarSchema
  | BorshVecSchema
  | BorshStructSchema;

/** A variable-length sequence of `type`. */
export function vec(type: BorshSchema): BorshVecSchema {
  return { array: { type } };
}

/** A struct with the given fields, serialized in the order they appear here. */
export function struct(fields: Record<string, BorshSchema>): BorshStructSchema {
  return { struct: fields };
}

/**
 * Serialize a value to Borsh bytes.
 *
 * Type checking is left on: a mismatch between the value and the schema is a
 * programming error that would otherwise surface as a wrong hash, which is far
 * harder to diagnose than a thrown error.
 */
export function serialize(schema: BorshSchema, value: unknown): Uint8Array {
  return borshSerialize(schema, value, true);
}

/** Deserialize Borsh bytes according to `schema`. */
export function deserialize(schema: BorshSchema, bytes: Uint8Array): unknown {
  return borshDeserialize(schema, bytes, true);
}
