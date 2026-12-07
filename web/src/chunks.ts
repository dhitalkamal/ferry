// Chunked file sealing. Pure WebCrypto; no DOM, no network.

export const CHUNK_SIZE = 8 * 1024 * 1024;
export const CHUNK_OVERHEAD = 28; // iv(12) + tag(16)
export const SEALED_CHUNK = CHUNK_SIZE + CHUNK_OVERHEAD;
export const MAX_FILE_BYTES = 10 * 1024 ** 3;

const enc = new TextEncoder();
const subtle = globalThis.crypto.subtle;

function checkSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("file size must be a non-negative integer");
  if (size > MAX_FILE_BYTES) throw new Error("file is larger than 10 GiB");
}

export function chunkCount(size: number): number {
  checkSize(size);
  return Math.max(1, Math.ceil(size / CHUNK_SIZE));
}

function checkIndex(size: number, i: number): number {
  const count = chunkCount(size);
  if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error("chunk index out of range");
  return count;
}

export function sealedSize(size: number): number {
  return size + CHUNK_OVERHEAD * chunkCount(size);
}

export function plainRange(size: number, i: number): { start: number; end: number } {
  checkIndex(size, i);
  return { start: i * CHUNK_SIZE, end: Math.min(size, (i + 1) * CHUNK_SIZE) };
}

export function sealedRange(size: number, i: number): { start: number; end: number } {
  const p = plainRange(size, i);
  const start = i * SEALED_CHUNK;
  return { start, end: start + (p.end - p.start) + CHUNK_OVERHEAD };
}

export function chunkAad(rid: string, fid: string, i: number, last: boolean): string {
  return `${rid}:file:${fid}:${i}:${last ? 1 : 0}`;
}

function aadFor(rid: string, fid: string, i: number, count: number): Uint8Array<ArrayBuffer> {
  return enc.encode(chunkAad(rid, fid, i, i === count - 1));
}

function checkCount(i: number, count: number): void {
  if (!Number.isInteger(count) || count < 1 || count > chunkCount(MAX_FILE_BYTES)) {
    throw new Error("bad chunk count");
  }
  if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error("chunk index out of range");
}

export async function sealChunk(
  key: CryptoKey,
  rid: string,
  fid: string,
  i: number,
  count: number,
  plain: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  checkCount(i, count);
  if (plain.length > CHUNK_SIZE) throw new Error("chunk is larger than 8 MiB");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadFor(rid, fid, i, count) }, key, plain),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

export async function openChunk(
  key: CryptoKey,
  rid: string,
  fid: string,
  i: number,
  count: number,
  sealed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  checkCount(i, count);
  if (sealed.length < CHUNK_OVERHEAD || sealed.length > SEALED_CHUNK) throw new Error("sealed chunk has a bad length");
  if (i < count - 1 && sealed.length !== SEALED_CHUNK) throw new Error("sealed chunk has a bad length");
  const iv = sealed.slice(0, 12);
  const ct = sealed.slice(12);
  return new Uint8Array(
    await subtle.decrypt({ name: "AES-GCM", iv, additionalData: aadFor(rid, fid, i, count) }, key, ct),
  );
}
