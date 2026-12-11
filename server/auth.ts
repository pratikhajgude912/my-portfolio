import crypto from 'node:crypto';
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return value.slice(0, end);
}

export function constantTimeHeaderMatch(headerVal: string | undefined, expectedEnv: string | undefined): boolean {
  if (!headerVal || !expectedEnv || !expectedEnv.trim()) return false;
  const a = crypto.createHash('sha256').update(headerVal.trim()).digest();
  const b = crypto.createHash('sha256').update(expectedEnv.trim()).digest();
  return crypto.timingSafeEqual(a, b);
}

interface GoogleJwk {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

let cachedJwks: { keys: GoogleJwk[]; fetchedAt: number } | null = null;

async function getGoogleJwks(): Promise<GoogleJwk[]> {
  if (cachedJwks && Date.now() - cachedJwks.fetchedAt < 60 * 60 * 1000) {
    return cachedJwks.keys;
  }
  const resp = await fetch('https://www.googleapis.com/oauth2/v3/certs', {
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) {
    throw new Error(`Failed to fetch Google OIDC certificates (${resp.status})`);
  }
  const data = (await resp.json()) as { keys?: GoogleJwk[] };
  const keys = Array.isArray(data.keys) ? data.keys : [];
  cachedJwks = { keys, fetchedAt: Date.now() };
  return keys;
}

export async function verifyCloudSchedulerOidcToken(
  token: string,
  expectedEmail: string,
  expectedAudience?: string,
): Promise<{ valid: boolean; email?: string; reason?: string }> {
  if (!token || !expectedEmail.trim()) {
    return { valid: false, reason: 'Missing OIDC token or expected service account email.' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'Malformed JWT format.' };
  }
  const [headerB64, payloadB64, sigB64] = parts;

  let header: { alg?: string; kid?: string };
  let payload: {
    iss?: string;
    aud?: string;
    exp?: number;
    email?: string;
    email_verified?: boolean;
  };
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { alg?: string; kid?: string };
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as typeof payload;
  } catch {
    return { valid: false, reason: 'Unreadable OIDC token payload.' };
  }

  if (header.alg !== 'RS256' || !header.kid) {
    return { valid: false, reason: 'Unsupported OIDC signing algorithm.' };
  }

  const keys = await getGoogleJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk || !jwk.n || !jwk.e) {
    return { valid: false, reason: 'Signing key not found in Google OIDC JWKS.' };
  }

  const publicKey = crypto.createPublicKey({ key: jwk as crypto.webcrypto.JsonWebKey, format: 'jwk' });
  const verified = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    publicKey,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!verified) {
    return { valid: false, reason: 'Invalid OIDC signature.' };
  }

  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') {
    return { valid: false, reason: 'Untrusted OIDC issuer.' };
  }
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) {
    return { valid: false, reason: 'OIDC token expired.' };
  }
  if (!payload.email_verified || !payload.email) {
    return { valid: false, reason: 'Service account email is not verified.' };
  }
  if (payload.email.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) {
    return { valid: false, reason: 'Service account email mismatch.' };
  }
  if (expectedAudience && expectedAudience.trim()) {
    const cleanExpected = stripTrailingSlashes(expectedAudience.trim());
    const cleanAud = stripTrailingSlashes(String(payload.aud || '').trim());
    if (cleanAud !== cleanExpected) {
      return { valid: false, reason: 'OIDC audience mismatch.' };
    }
  }

  return { valid: true, email: payload.email };
}
