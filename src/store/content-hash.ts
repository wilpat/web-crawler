import { createHash } from 'node:crypto';

/**
 * The fingerprint of one page body.
 * sha256, because a collision loses the links of one page and says nothing.
 */
export function contentHashOf(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}
