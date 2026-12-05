/**
 * Ephemeral runtime loopback TLS fixtures for the pinned-transport tests.
 *
 * Mints an ECDSA P-256 Root CA and two leaf certificates at test time via WebCrypto,
 * keeping zero static private keys or PEM bodies in git. Both leaves use `CA:FALSE`
 * (required by rustls) and validity `2020-01-01T00:00:00Z..2049-12-31T23:59:59Z`.
 */

export interface LoopbackTlsFixtures {
  caCert: string;
  goodCert: string;
  goodKey: string;
  wrongCert: string;
  wrongKey: string;
}

const ECDSA_WITH_SHA256_OID = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const COMMON_NAME_OID = [0x55, 0x04, 0x03];
const BASIC_CONSTRAINTS_OID = [0x55, 0x1d, 0x13];
const KEY_USAGE_OID = [0x55, 0x1d, 0x0f];
const EXT_KEY_USAGE_OID = [0x55, 0x1d, 0x25];
const SUBJECT_ALT_NAME_OID = [0x55, 0x1d, 0x11];
const SERVER_AUTH_OID = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01];

const textEncoder = new TextEncoder();

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return new Uint8Array([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, value: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([tag]), derLength(value.byteLength), value]);
}

function derSequence(items: Uint8Array[]): Uint8Array {
  return derTlv(0x30, concatBytes(items));
}

function derSet(items: Uint8Array[]): Uint8Array {
  return derTlv(0x31, concatBytes(items));
}

function derOid(bytes: number[]): Uint8Array {
  return derTlv(0x06, new Uint8Array(bytes));
}

function derBoolean(value: boolean): Uint8Array {
  return derTlv(0x01, new Uint8Array([value ? 0xff : 0x00]));
}

function derUnsignedIntBytes(raw: Uint8Array): Uint8Array {
  let start = 0;
  while (start < raw.byteLength - 1 && raw[start] === 0) {
    start++;
  }
  const trimmed = raw.subarray(start);
  const needsSignPad = (trimmed[0] & 0x80) !== 0;
  const value = needsSignPad ? concatBytes([new Uint8Array([0]), trimmed]) : trimmed;
  return derTlv(0x02, value);
}

function derSmallInt(value: number): Uint8Array {
  return derUnsignedIntBytes(new Uint8Array([value]));
}

function derBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array {
  return derTlv(0x03, concatBytes([new Uint8Array([unusedBits]), bytes]));
}

function derOctetString(bytes: Uint8Array): Uint8Array {
  return derTlv(0x04, bytes);
}

function derUtcTime(utcText: string): Uint8Array {
  return derTlv(0x17, textEncoder.encode(utcText));
}

function derCnName(commonName: string): Uint8Array {
  return derSequence([
    derSet([
      derSequence([
        derOid(COMMON_NAME_OID),
        derTlv(0x0c, textEncoder.encode(commonName)),
      ]),
    ]),
  ]);
}

function derExtension(oid: number[], critical: boolean, extValue: Uint8Array): Uint8Array {
  const parts = [derOid(oid)];
  if (critical) parts.push(derBoolean(true));
  parts.push(derOctetString(extValue));
  return derSequence(parts);
}

function rawEcdsaSignatureToDer(rawSig: Uint8Array): Uint8Array {
  const half = rawSig.byteLength / 2;
  return derSequence([
    derUnsignedIntBytes(rawSig.subarray(0, half)),
    derUnsignedIntBytes(rawSig.subarray(half)),
  ]);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 4096;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return btoa(binary);
}

function derToPem(label: "CERTIFICATE" | "PRIVATE KEY", der: Uint8Array): string {
  const wrapped = bytesToBase64(der).match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----\n`;
}

async function generateP256KeyPair(): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
}

async function buildSignedCertificate(options: {
  serial: number;
  issuerCn: string;
  subjectCn: string;
  subjectPublicKey: CryptoKey;
  signingKey: CryptoKey;
  extensions: Uint8Array[];
}): Promise<Uint8Array> {
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", options.subjectPublicKey));
  const sigAlg = derSequence([derOid(ECDSA_WITH_SHA256_OID)]);
  const tbs = derSequence([
    derTlv(0xa0, derSmallInt(2)), // v3
    derSmallInt(options.serial),
    sigAlg,
    derCnName(options.issuerCn),
    derSequence([derUtcTime("200101000000Z"), derUtcTime("491231235959Z")]),
    derCnName(options.subjectCn),
    spki,
    derTlv(0xa3, derSequence(options.extensions)),
  ]);
  const rawSig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      options.signingKey,
      tbs.slice().buffer as ArrayBuffer,
    ),
  );
  return derSequence([tbs, sigAlg, derBitString(rawEcdsaSignatureToDer(rawSig))]);
}

function buildSanExtension(dnsNames: string[], ipv4Addresses: number[][] = []): Uint8Array {
  const entries: Uint8Array[] = [
    ...dnsNames.map((dns) => derTlv(0x82, textEncoder.encode(dns))),
    ...ipv4Addresses.map((ip) => derTlv(0x87, new Uint8Array(ip))),
  ];
  return derExtension(SUBJECT_ALT_NAME_OID, false, derSequence(entries));
}

async function createLoopbackTlsFixtures(): Promise<LoopbackTlsFixtures> {
  const caCn = "Postora Loopback Test CA";
  const caKeys = await generateP256KeyPair();
  const goodKeys = await generateP256KeyPair();
  const wrongKeys = await generateP256KeyPair();

  const caDer = await buildSignedCertificate({
    serial: 1,
    issuerCn: caCn,
    subjectCn: caCn,
    subjectPublicKey: caKeys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      derExtension(BASIC_CONSTRAINTS_OID, true, derSequence([derBoolean(true)])),
      derExtension(KEY_USAGE_OID, true, derBitString(new Uint8Array([0x06]), 1)),
    ],
  });

  const leafBaseExtensions = [
    derExtension(BASIC_CONSTRAINTS_OID, true, derSequence([])),
    derExtension(KEY_USAGE_OID, true, derBitString(new Uint8Array([0x80]), 7)),
    derExtension(EXT_KEY_USAGE_OID, false, derSequence([derOid(SERVER_AUTH_OID)])),
  ];

  const goodDer = await buildSignedCertificate({
    serial: 2,
    issuerCn: caCn,
    subjectCn: "localhost",
    subjectPublicKey: goodKeys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      ...leafBaseExtensions,
      buildSanExtension(["localhost"], [[127, 0, 0, 1]]),
    ],
  });

  const wrongDer = await buildSignedCertificate({
    serial: 3,
    issuerCn: caCn,
    subjectCn: "wrong.example.test",
    subjectPublicKey: wrongKeys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      ...leafBaseExtensions,
      buildSanExtension(["wrong.example.test"]),
    ],
  });

  const goodPkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", goodKeys.privateKey));
  const wrongPkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", wrongKeys.privateKey));

  return {
    caCert: derToPem("CERTIFICATE", caDer),
    goodCert: derToPem("CERTIFICATE", goodDer),
    goodKey: derToPem("PRIVATE KEY", goodPkcs8),
    wrongCert: derToPem("CERTIFICATE", wrongDer),
    wrongKey: derToPem("PRIVATE KEY", wrongPkcs8),
  };
}

let cachedFixtures: Promise<LoopbackTlsFixtures> | null = null;

/** Generates and caches ephemeral loopback TLS test certificates once per test process. */
export function getLoopbackTlsFixtures(): Promise<LoopbackTlsFixtures> {
  if (!cachedFixtures) {
    cachedFixtures = createLoopbackTlsFixtures();
  }
  return cachedFixtures;
}
