import Stripe from "https://esm.sh/stripe@18.5.0";

export type VerifyResult =
  | { ok: true; event: Stripe.Event }
  | { ok: false; reason: "invalid_signature" | "verification_unavailable"; detail: string };

const cryptoProvider = Stripe.createSubtleCryptoProvider();

const SECRET_PATTERNS: readonly RegExp[] = [
  /whsec_[A-Za-z0-9]+/g,
  /(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g,
  /Bearer\s+[A-Za-z0-9._-]+/gi,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\bv1=[0-9a-fA-F]{16,}\b/g,
];

export function redactSensitiveText(
  input: string,
  extraSensitiveValues: readonly string[] = [],
  maxLength = 500,
): string {
  let sanitized = input;
  for (const sensitive of extraSensitiveValues) {
    if (sensitive) {
      sanitized = sanitized.replaceAll(sensitive, "[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  return sanitized.slice(0, maxLength);
}

export function sanitizeVerifyError(error: unknown, sensitiveValues: readonly string[]): string {
  const className = error instanceof Error && error.name ? error.name : "UnknownError";
  const rawMessage = error instanceof Error ? error.message : String(error);
  const redacted = redactSensitiveText(rawMessage, sensitiveValues, 200);
  return `${className}: ${redacted}`;
}

export async function verifyStripeEvent(
  stripe: Stripe,
  body: string,
  signature: string,
  secret: string,
): Promise<VerifyResult> {
  try {
    const event = await stripe.webhooks.constructEventAsync(
      body,
      signature,
      secret,
      undefined,
      cryptoProvider,
    );
    return { ok: true, event };
  } catch (error) {
    const isSignatureError = error instanceof Stripe.errors.StripeSignatureVerificationError;
    return {
      ok: false,
      reason: isSignatureError ? "invalid_signature" : "verification_unavailable",
      detail: isSignatureError
        ? "StripeSignatureVerificationError"
        : sanitizeVerifyError(error, [secret, signature]),
    };
  }
}
