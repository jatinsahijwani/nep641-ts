/**
 * The parts of a JSON text that `JSON.parse` discards.
 *
 * `JSON.parse` keeps the last of a repeated key and says nothing, so once it
 * has run there is no way to tell that a key was repeated, or in what order
 * the keys came. serde sees both, and rejects blobs on the strength of them.
 * These functions recover that information from the text.
 *
 * None of them is a parser. They assume text that `JSON.parse` has **already
 * accepted**, and do not validate anything.
 */

/** Index just past the string literal opening at `start`. */
function endOfString(json: string, start: number): number {
  let i = start + 1;
  while (json[i] !== '"') {
    i += json[i] === "\\" ? 2 : 1;
  }
  return i + 1;
}

/** Index just past the value starting at `start`. */
function endOfValue(json: string, start: number): number {
  let depth = 0;
  let i = start;
  do {
    const char = json[i];
    if (char === '"') {
      i = endOfString(json, i);
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
    i += 1;
  } while (depth > 0 || (i < json.length && !/[\s,\]}]/.test(json[i]!)));
  return i;
}

function skipWhitespace(json: string, start: number): number {
  let i = start;
  while (/\s/.test(json[i] ?? "")) {
    i += 1;
  }
  return i;
}

/**
 * The entries of a JSON object, in order, repeats included. Keys are decoded;
 * values are left as text.
 *
 * @param json the text of a valid JSON **object**.
 */
export function objectEntries(json: string): [key: string, value: string][] {
  const entries: [string, string][] = [];
  let i = skipWhitespace(json, skipWhitespace(json, 0) + 1);

  while (json[i] !== "}") {
    const keyEnd = endOfString(json, i);
    const key = JSON.parse(json.slice(i, keyEnd)) as string;

    // Past the colon.
    const valueStart = skipWhitespace(json, skipWhitespace(json, keyEnd) + 1);
    const valueEnd = endOfValue(json, valueStart);
    entries.push([key, json.slice(valueStart, valueEnd)]);

    i = skipWhitespace(json, valueEnd);
    if (json[i] === ",") {
      i = skipWhitespace(json, i + 1);
    }
  }

  return entries;
}

/**
 * The elements of a JSON array, left as text.
 *
 * @param json the text of a valid JSON **array**.
 */
export function arrayElements(json: string): string[] {
  const elements: string[] = [];
  let i = skipWhitespace(json, skipWhitespace(json, 0) + 1);

  while (json[i] !== "]") {
    const end = endOfValue(json, i);
    elements.push(json.slice(i, end));

    i = skipWhitespace(json, end);
    if (json[i] === ",") {
      i = skipWhitespace(json, i + 1);
    }
  }

  return elements;
}

/**
 * Read one object's known fields as text, rejecting what serde's derived
 * deserializers reject and `JSON.parse` lets through: a known field that
 * repeats, and any field name with an unpaired surrogate.
 *
 * @param json the text of a valid JSON **object**.
 * @param what names the object in error messages.
 * @param fail throws the caller's own error.
 */
export function knownFields(
  json: string,
  known: readonly string[],
  what: string,
  fail: (message: string) => never,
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

/** What {@link scan} finds in a JSON text. */
export interface JsonTokens {
  /** Every string, decoded, keys included. */
  strings: string[];
  /** Every number, as written. */
  numbers: string[];
  /** How deeply arrays and objects nest. A bare scalar is zero. */
  depth: number;
}

/**
 * Collect the tokens of a JSON text, at any depth.
 *
 * @param json any valid JSON text.
 */
export function scan(json: string): JsonTokens {
  const tokens: JsonTokens = { strings: [], numbers: [], depth: 0 };
  const number = /[-+.\deE]+/y;
  let depth = 0;
  let i = 0;

  while (i < json.length) {
    const char = json[i]!;
    if (char === '"') {
      const end = endOfString(json, i);
      tokens.strings.push(JSON.parse(json.slice(i, end)) as string);
      i = end;
      continue;
    }
    if (/[-\d]/.test(char)) {
      number.lastIndex = i;
      const literal = number.exec(json)![0];
      tokens.numbers.push(literal);
      i += literal.length;
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
      tokens.depth = Math.max(tokens.depth, depth);
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
    i += 1;
  }

  return tokens;
}

const U64_MAX = 2n ** 64n - 1n;
const I32_MAX = 2 ** 31 - 1;

/**
 * Whether serde_json reads a number literal without `number out of range`.
 *
 * Comparing `Number(literal)` with infinity is close and not the same.
 * serde_json trades accuracy for speed: it keeps the digits that fit in a
 * `u64`, then multiplies by a power of ten. Near the largest double that
 * overflows for some numbers JavaScript reads as finite, and the other way
 * round. So its arithmetic is ported instead, from
 * `serde_json-1.0.151/src/de.rs:460-622` and `:638-672`. That is the default
 * build, without the `float_roundtrip` feature, which the reference does not
 * enable.
 *
 * @param literal a valid JSON number.
 */
export function isNumberInRange(literal: string): boolean {
  const [, integer, fraction = "", sign, power = "0"] =
    /^-?(\d+)(?:\.(\d+))?(?:[eE]([-+]?)(\d+))?$/.exec(literal)!;

  let significand = 0n;
  let exponent = 0;

  // Integer digits past the first that does not fit only scale the result.
  let full = false;
  for (const digit of integer!) {
    const next = significand * 10n + BigInt(digit);
    full ||= next > U64_MAX;
    if (full) {
      exponent += 1;
    } else {
      significand = next;
    }
  }

  // Fraction digits past it are dropped.
  for (const digit of fraction) {
    const next = significand * 10n + BigInt(digit);
    if (next > U64_MAX) {
      break;
    }
    significand = next;
    exponent -= 1;
  }

  if (significand === 0n || (sign === "-" && Number(power) > I32_MAX)) {
    return true;
  }
  if (Number(power) > I32_MAX) {
    return false;
  }
  exponent += sign === "-" ? -Number(power) : Number(power);

  // The reference's table of powers stops at 1e308.
  return (
    exponent < 0 ||
    (exponent <= 308 &&
      Number.isFinite(Number(significand) * Number(`1e${exponent}`)))
  );
}

/**
 * Whether a string contains half of a surrogate pair.
 *
 * JavaScript strings may; Rust's cannot, because such a string has no UTF-8
 * encoding. `TextEncoder` silently substitutes U+FFFD, so hashing one would
 * cover different text from the one that was read.
 */
export function hasLoneSurrogate(value: string): boolean {
  // Under the `u` flag a complete pair is a single code point outside this
  // category, so only unpaired halves match.
  return /\p{Surrogate}/u.test(value);
}
