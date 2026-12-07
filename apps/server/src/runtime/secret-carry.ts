import { z } from "zod";

// #1244 resolved issue 8: the cut carries the secrets the source's install
// generated and signs with, so what the source signed still verifies on the
// target. The copy runner sends a P-256 public key that lives for one run;
// the source seals the values to it (ECDH with a fresh key of its own,
// HKDF-SHA256, AES-256-GCM), so only that run can open them. Neither side
// logs, returns or throws a value; only names travel in the clear.
//
// Pure WebCrypto, no Worker imports: the copy runner's test seals with this
// module and opens with its own.

/** The secrets the cut carries; ACCESS_CLIENT_SECRET stays per Worker. */
export const CARRIED_SECRETS = [
  "SESSION_SECRET",
  "CONTENT_SIGNING_KEY",
  "DIRECTORY_TOKEN_KEY",
  "DIRECTORY_TOKEN_KEY_VERSION",
] as const;
export type CarriedSecret = (typeof CARRIED_SECRETS)[number];

/** HKDF info and AES-GCM additional data of the seal. */
export const SEAL_INFO = "oa:secret-carry:v1";

const B64URL = /^[A-Za-z0-9_-]+$/;
const Coord = z.string().regex(B64URL).length(43);

export const RecipientKeySchema = z.strictObject({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: Coord,
  y: Coord,
});
export type RecipientKey = z.infer<typeof RecipientKeySchema>;

export const SealedSecretsSchema = z.strictObject({
  v: z.literal(1),
  epk: RecipientKeySchema,
  iv: z.string().regex(B64URL),
  ct: z.string().regex(B64URL),
});
export type SealedSecrets = z.infer<typeof SealedSecretsSchema>;

const enc = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" } as const;

const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** The AES-GCM key both sides derive from one ECDH agreement. */
export async function sealKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256,
  );
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: enc.encode(SEAL_INFO),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export function importRecipient(key: RecipientKey): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: key.kty, crv: key.crv, x: key.x, y: key.y, ext: true },
    EC,
    true,
    [],
  );
}

/** The carried secrets `env` holds, as name to value; unset or empty names are left out. */
export function carriedValues(
  env: Partial<Record<CarriedSecret, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of CARRIED_SECRETS) {
    const value = env[name];
    if (typeof value === "string" && value !== "") out[name] = value;
  }
  return out;
}

/** Seals `values` to `recipient`: only the holder of its private key opens them. */
export async function sealSecrets(
  values: Record<string, string>,
  recipient: RecipientKey,
): Promise<SealedSecrets> {
  const pub = await importRecipient(recipient);
  const eph = (await crypto.subtle.generateKey(EC, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const key = await sealKey(eph.privateKey, pub);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(SEAL_INFO) },
    key,
    enc.encode(JSON.stringify(values)),
  );
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    eph.publicKey,
  )) as JsonWebKey;
  return {
    v: 1,
    epk: {
      kty: "EC",
      crv: "P-256",
      x: String(jwk.x),
      y: String(jwk.y),
    },
    iv: b64url(iv),
    ct: b64url(new Uint8Array(ct)),
  };
}
