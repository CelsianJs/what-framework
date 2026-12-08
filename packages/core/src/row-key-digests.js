// Key digests shared by server rendering and keyed hydration.

// The digits a digest and a salt are written in: none of them is '-' or '>',
// so no run of them ends a comment.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_.';
// The length of a digest (and of a salt): 64 bits, six to a digit.
export const DIGEST_LENGTH = 11;

/**
 * A keyed list's row key as the server writes it (what-server rowKeys) and
 * hydrate() compares it: a 64-bit HalfSipHash-2-4 of the render's `salt`, the
 * key's type and its value, in DIGEST_LENGTH digits, so the page does not
 * carry the key. The salt is random for each render and written beside the
 * digests: no digest can be computed before the page exists, two keys of one
 * list collide by accident with odds of 2^-64, and making one key's digest
 * equal another's under a page's salt takes a preimage of a 64-bit hash. A
 * key with little entropy (a small integer id) can still be confirmed by
 * guessing, page by page. Strings and finite numbers only: null for any other
 * key.
 */
export function _rowKeyDigest(key, salt) {
  if (typeof key !== 'string' && !(typeof key === 'number' && Number.isFinite(key))) return null;
  sipReset();
  sipWords(salt + (typeof key === 'string' ? 's' : 'n') + key, 0, true);
  return digits(sipHi, sipLo);
}

// HalfSipHash-2-4 with a zero key and a 64-bit output, a word being two UTF-16
// code units, its state in scalars (v0..v3). sipWords absorbs the words of `text`,
// `lead` code units after the start; with `finish`, also the last word (the whole
// length and the odd unit) and the finalization, leaving the digest's two
// halves in sipHi and sipLo. A state saved after words every key of a list
// shares (the salt and the key's type) is where each key's digest goes on from
// (_rowKeysInOrder), as what-server's rowKeys (compiled.js) does on its side.
let v0 = 0, v1 = 0, v2 = 0, v3 = 0;
let sipHi = 0;
let sipLo = 0;

function sipRounds(n) {
  let a = v0, b = v1, c = v2, d = v3;
  while (n--) {
    a = (a + b) | 0; b = (b << 5) | (b >>> 27); b ^= a; a = (a << 16) | (a >>> 16);
    c = (c + d) | 0; d = (d << 8) | (d >>> 24); d ^= c;
    a = (a + d) | 0; d = (d << 7) | (d >>> 25); d ^= a;
    c = (c + b) | 0; b = (b << 13) | (b >>> 19); b ^= c; c = (c << 16) | (c >>> 16);
  }
  v0 = a; v1 = b; v2 = c; v3 = d;
}

function sipWord(m) {
  v3 ^= m;
  sipRounds(2);
  v0 ^= m;
}

function sipWords(text, lead, finish) {
  const length = text.length;
  const end = length & ~1;
  for (let i = 0; i < end; i += 2) sipWord(text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16));
  if (!finish) return;
  sipWord(((lead + length) << 16) | (end < length ? text.charCodeAt(end) : 0));
  v2 ^= 0xee;
  sipRounds(4);
  sipHi = v1 ^ v3;
  v1 ^= 0xdd;
  sipRounds(4);
  sipLo = v1 ^ v3;
}

function sipReset() {
  v0 = 0; v1 = 0xee; v2 = 0x6c796765; v3 = 0x74656462;
}

// The state after the words of `text` (of even length), from the start.
function sipPrefix(text) {
  sipReset();
  sipWords(text, 0, false);
  return [v0, v1, v2, v3];
}

/**
 * @internal Whether `written` (from `offset`) holds, in order, the digest of
 * each of `keys` under `salt`, with no two of them equal: what inServerOrder
 * needs to adopt the server's rows as the client's in its order, read without
 * making a string for any digest. False leaves the question to the comparison
 * of each digest.
 */
export function _rowKeysInOrder(keys, salt, written, offset = 0) {
  const count = keys.length;
  if (salt.length !== DIGEST_LENGTH || written.length - offset !== count * DIGEST_LENGTH) return false;
  const lead = DIGEST_LENGTH + 1;
  /** @type {number[] | null} */
  let strings = null;
  /** @type {number[] | null} */
  let numbers = null;
  // The digests' high halves seen so far: two equal ones (two keys of one
  // digest, or the same key twice) leave the list to the full comparison.
  const seen = new Set();
  for (let i = 0, at = offset; i < count; i++, at += DIGEST_LENGTH) {
    const key = keys[i];
    let state;
    if (typeof key === 'string') state = strings ??= sipPrefix(salt + 's');
    else if (typeof key === 'number' && Number.isFinite(key)) state = numbers ??= sipPrefix(salt + 'n');
    else return false;
    v0 = state[0]; v1 = state[1]; v2 = state[2]; v3 = state[3];
    sipWords('' + key, lead, true);
    if (!digitsOf(written, at, sipHi >>> 8, 4) || !digitsOf(written, at + 4, ((sipHi & 0xff) << 16) | (sipLo >>> 16), 4)
      || !digitsOf(written, at + 8, sipLo & 0xffff, 3) || seen.has(sipHi)) return false;
    seen.add(sipHi);
  }
  return true;
}

// Whether `text` holds at `at` the `count` digits of `n`, as digits() writes them.
function digitsOf(text, at, n, count) {
  for (let i = count - 1; i >= 0; i--, n >>>= 6) if (text.charCodeAt(at + i) !== DIGITS.charCodeAt(n & 63)) return false;
  return true;
}

/**
 * @internal A render's salt for its keyed lists' digests (what-server
 * rowKeys): 64 random bits, in the digits of a digest.
 */
export function _rowKeySalt() {
  return digits(randomWord(), randomWord());
}

// Random 32-bit words from the platform's generator, drawn 64 at a time: a
// render takes two for its salt, and a call into the generator for every
// render is a cost a streamed page's profile shows.
/** @type {Uint32Array<ArrayBuffer> | null} */
let randomWords = null;
let randomAt = 0;

function randomWord() {
  const words = (randomWords ??= new Uint32Array(64));
  if (randomAt === 0) crypto.getRandomValues(words);
  const word = words[randomAt];
  randomAt = (randomAt + 1) % words.length;
  return word;
}

// 64 bits, `hi` and `lo`, in DIGEST_LENGTH digits.
function digits(hi, lo) {
  const put = (n, count) => {
    let out = '';
    for (let i = 0; i < count; i++, n >>>= 6) out = DIGITS[n & 63] + out;
    return out;
  };
  return put(hi >>> 8, 4) + put(((hi & 0xff) << 16) | (lo >>> 16), 4) + put(lo & 0xffff, 3);
}
