import Stripe from "https://esm.sh/stripe@18.5.0";

export type VerifyResult =
  | { ok: true; event: Stripe.Event }
  | { ok: false; reason: "invalid_signature" | "verification_unavailable"; detail: string };

const cryptoProvider = Stripe.createSubtleCryptoProvider();

function sanitizeVerifyError(error: unknown, sensitiveValues: readonly string[]): string {
  const className = error instanceof Error && error.name ? error.name : "UnknownError";
  let message = error instanceof Error ? error.message : String(error);
  for (const sensitive of sensitiveValues) {
    if (sensitive) {
      message = message.replaceAll(sensitive, "[REDACTED]");
    }
  }
  return `${className}: ${message.slice(0, 200)}`;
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
      detail: sanitizeVerifyError(error, [secret, signature]),
    };
  }
}
