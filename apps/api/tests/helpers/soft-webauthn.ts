/**
 * A software passkey for tests: a P-256 key pair that answers WebAuthn registration ("none"
 * attestation) and authentication ceremonies the way a browser would, so tests drive the real
 * `@simplewebauthn/server` verification instead of mocking it (rule 77).
 */

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

// --- Minimal CBOR encoder: unsigned/negative ints, byte and text strings, maps ---------------

type CborValue = number | string | Uint8Array | Map<CborValue, CborValue>;

function cborHead(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 0x100) return Uint8Array.of((major << 5) | 24, length);
  return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
}

function cbor(value: CborValue): Uint8Array {
  if (typeof value === 'number') {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return concat(cborHead(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concat(cborHead(2, value.length), value);
  const entries = [...value.entries()].flatMap(([k, v]) => [cbor(k), cbor(v)]);
  return concat(cborHead(5, value.size), ...entries);
}

/** WebCrypto signs P-256 as raw r||s; WebAuthn carries ASN.1 DER. */
function rawEcdsaToDer(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    let trimmed = bytes.slice(start);
    if ((trimmed[0] ?? 0) & 0x80) trimmed = concat(Uint8Array.of(0), trimmed);
    return concat(Uint8Array.of(0x02, trimmed.length), trimmed);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

function challengeOf(options: { challenge: string }): string {
  return options.challenge;
}

export interface SoftPasskey {
  credentialId: string;
  register(options: { challenge: string }): Promise<Record<string, unknown>>;
  authenticate(options: { challenge: string }): Promise<Record<string, unknown>>;
}

export async function createSoftPasskey(input: {
  rpId: string;
  origin: string;
  /** false: report a signature counter of 0 every time, as many synced passkeys do. */
  countsSignatures?: boolean;
}): Promise<SoftPasskey> {
  const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const b64 = (value: string | undefined) =>
    Uint8Array.from(atob((value ?? '').replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0)
    );
  const credentialIdBytes = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = bytesToBase64Url(credentialIdBytes);
  const rpIdHash = await sha256(input.rpId);
  let signCount = 0;

  function clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string): Uint8Array {
    return new TextEncoder().encode(
      JSON.stringify({ type, challenge, origin: input.origin, crossOrigin: false })
    );
  }

  return {
    credentialId,
    async register(options) {
      const coseKey = new Map<CborValue, CborValue>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, b64(jwk.x)],
        [-3, b64(jwk.y)],
      ]);
      const authData = concat(
        rpIdHash,
        Uint8Array.of(0x45), // UP | UV | AT
        Uint8Array.of(0, 0, 0, 0),
        new Uint8Array(16), // AAGUID
        Uint8Array.of(0, credentialIdBytes.length),
        credentialIdBytes,
        cbor(coseKey)
      );
      const attestationObject = cbor(
        new Map<CborValue, CborValue>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ])
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: bytesToBase64Url(clientData('webauthn.create', challengeOf(options))),
          attestationObject: bytesToBase64Url(attestationObject),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },
    async authenticate(options) {
      if (input.countsSignatures !== false) signCount += 1;
      const authData = concat(
        rpIdHash,
        Uint8Array.of(0x05), // UP | UV
        Uint8Array.of(
          (signCount >>> 24) & 0xff,
          (signCount >>> 16) & 0xff,
          (signCount >>> 8) & 0xff,
          signCount & 0xff
        )
      );
      const clientDataJSON = clientData('webauthn.get', challengeOf(options));
      const signed = concat(authData, await sha256(clientDataJSON));
      const raw = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, signed)
      );
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: bytesToBase64Url(clientDataJSON),
          authenticatorData: bytesToBase64Url(authData),
          signature: bytesToBase64Url(rawEcdsaToDer(raw)),
        },
        clientExtensionResults: {},
      };
    },
  };
}
