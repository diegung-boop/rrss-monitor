import crypto from 'node:crypto';

export function timingSafeEqualStrings(received: string | null, expected: string | undefined): boolean {
  if (!received || !expected) return false;
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  return receivedBuffer.length === expectedBuffer.length
    && crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
}

export function isValidBearerSecret(header: string | null, secret: string | undefined): boolean {
  return timingSafeEqualStrings(header, secret ? `Bearer ${secret}` : undefined);
}
