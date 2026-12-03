/**
 * FNV-1a 64 over the UTF-8 bytes of a string, as 16 hex digits. Must equal `fs::content_hash` in
 * Rust (it hashes the bytes on disk): the autosave sends the hash of the text it last saw on disk
 * and the write is refused when the file no longer has it.
 */
export function contentHash(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]!) >>> 0;
    // (hi:lo) * 0x100000001b3 = (hi:lo) * 0x1b3 + ((lo << 40) mod 2^64)
    const loProd = lo * 0x1b3;
    const carry = Math.floor(loProd / 0x100000000);
    const newLo = loProd % 0x100000000;
    const newHi = (hi * 0x1b3 + carry) % 0x100000000;
    hi = (newHi + ((lo << 8) >>> 0)) >>> 0;
    lo = newLo;
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}
