// Digests of a keyed list's row keys, which the server writes beside the list
// and hydration compares with the client's keys. Part of the renderer
// (../render.js).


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
  SIP.set(SIP_START);
  sipWords(salt + (typeof key === 'string' ? 's' : 'n') + key, 0, true);
  return digits(sipHi, sipLo);
}

// HalfSipHash-2-4 with a zero key and a 64-bit output, a word being two UTF-16
// code units, its state in SIP. sipWords absorbs the words of `text`, `lead`
// code units after the start; with `finish`, also the last word (the whole
// length and the odd unit) and the finalization, leaving the digest's two
// halves in sipHi and sipLo. A state saved after words every key of a list
// shares (the salt and the key's type) is where each key's digest goes on from
// (_rowKeysInOrder), as what-server's rowKeys (compiled.js) does on its side.
const SIP_START = /* @__PURE__ */ new Int32Array([0, 0xee, 0x6c796765, 0x74656462]);
const SIP = /* @__PURE__ */ new Int32Array(4);
let sipHi = 0;
let sipLo = 0;

function sipRounds(n) {
  let v0 = SIP[0], v1 = SIP[1], v2 = SIP[2], v3 = SIP[3];
  for (let r = 0; r < n; r++) {
    v0 = (v0 + v1) | 0; v1 = (v1 << 5) | (v1 >>> 27); v1 ^= v0; v0 = (v0 << 16) | (v0 >>> 16);
    v2 = (v2 + v3) | 0; v3 = (v3 << 8) | (v3 >>> 24); v3 ^= v2;
    v0 = (v0 + v3) | 0; v3 = (v3 << 7) | (v3 >>> 25); v3 ^= v0;
    v2 = (v2 + v1) | 0; v1 = (v1 << 13) | (v1 >>> 19); v1 ^= v2; v2 = (v2 << 16) | (v2 >>> 16);
  }
  SIP[0] = v0; SIP[1] = v1; SIP[2] = v2; SIP[3] = v3;
}

function sipWord(m) {
  SIP[3] ^= m;
  sipRounds(2);
  SIP[0] ^= m;
}

function sipWords(text, lead, finish) {
  const length = text.length;
  const end = length & ~1;
  for (let i = 0; i < end; i += 2) sipWord(text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16));
  if (!finish) return;
  sipWord(((lead + length) << 16) | (end < length ? text.charCodeAt(end) : 0));
  SIP[2] ^= 0xee;
  sipRounds(4);
  sipHi = SIP[1] ^ SIP[3];
  SIP[1] ^= 0xdd;
  sipRounds(4);
  sipLo = SIP[1] ^ SIP[3];
}

// The state after the words of `text` (of even length), from the start.
function sipPrefix(text) {
  SIP.set(SIP_START);
  sipWords(text, 0, false);
  return SIP.slice();
}

/**
 * @internal Whether `written` (a keyed list's digests, as the server writes
 * them after its salt) is, in order, the digest of each of `keys` under
 * `salt`, with no two of them equal: what inServerOrder needs to adopt the
 * server's rows as the client's in its order, read without making a string
 * for any digest. False leaves the question to the comparison of each digest.
 */
export function _rowKeysInOrder(keys, salt, written) {
  const count = keys.length;
  if (salt.length !== DIGEST_LENGTH || written.length !== count * DIGEST_LENGTH) return false;
  const lead = DIGEST_LENGTH + 1;
  /** @type {Int32Array | null} */
  let strings = null;
  /** @type {Int32Array | null} */
  let numbers = null;
  // The digests' high halves seen so far: two equal ones (two keys of one
  // digest, or the same key twice) leave the list to the full comparison.
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const key = keys[i];
    let state;
    if (typeof key === 'string') state = strings ??= sipPrefix(salt + 's');
    else if (typeof key === 'number' && Number.isFinite(key)) state = numbers ??= sipPrefix(salt + 'n');
    else return false;
    SIP.set(state);
    sipWords('' + key, lead, true);
    const at = i * DIGEST_LENGTH;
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
