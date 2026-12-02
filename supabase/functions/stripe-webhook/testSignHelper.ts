export function makeTestWebhookSecret(label: string): string {
  return `whsec_${label}_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function makeTestStripeKey(): string {
  return ["sk", "test", crypto.randomUUID().replaceAll("-", "")].join("_");
}

export async function signStripePayload(
  body: string,
  secret: string,
  timestampSeconds: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = `${timestampSeconds}.${body}`;
  const sigBytes = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedPayload),
  );
  const hex = Array.from(new Uint8Array(sigBytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestampSeconds},v1=${hex}`;
}
