// Thumbnails are fetched whole and decrypted as chunk 0, so they must fit one chunk.

import { CHUNK_OVERHEAD, CHUNK_SIZE } from "./chunks.js";

export const MAX_THUMB_BYTES = CHUNK_SIZE;

// size is the plaintext size from the metadata, storedSize the bytes on the server
export function thumbEligible(type: string, size: number, storedSize: number): boolean {
  return type.startsWith("image/") && size <= MAX_THUMB_BYTES && storedSize <= MAX_THUMB_BYTES + CHUNK_OVERHEAD;
}
