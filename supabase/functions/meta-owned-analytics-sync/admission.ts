import { CollectionProviderRefused } from "./collectionProvider.ts";
import { AnalyticsWorkerDeadline } from "./deadline.ts";
import { verifyAdmissionPermission, OWNED_ANALYTICS_REQUIRED_SCOPES, type AdmissionApp, type PermissionVerification } from "./permissionProvider.ts";
import { OwnedAnalyticsStore, type AdmissionCredential, type OwnedAnalyticsPlatform } from "./store.ts";
import { CollectionThrottle, platformBucketKey } from "./throttle.ts";

export type AdmissionResult = { status: "complete" } | { status: "refused"; reason: string };
type AdmissionInput = { platform: OwnedAnalyticsPlatform; accountId: string; store: OwnedAnalyticsStore;
  app: AdmissionApp; deadline: AnalyticsWorkerDeadline; fetch?: typeof fetch; ownerId?: string };

/** Null means an active throttle window refused the request before any provider call. */
async function verifyThroughThrottle(input: AdmissionInput, credential: AdmissionCredential, throttle: CollectionThrottle): Promise<PermissionVerification | null> {
  try {
    return await verifyAdmissionPermission({ platform: input.platform, credential, app: input.app,
      signal: input.deadline.signal, startedAt: input.deadline.startedAt, fetch: input.fetch,
      beforeRequest: async () => {
        await input.store.read(input.platform, credential.account_id, credential.authority, credential.user_id);
        await throttle.beforeRequest();
      },
      afterResponse: (status, headers) => throttle.afterResponse(status, headers) });
  } catch (error) {
    if (error instanceof CollectionProviderRefused) return null;
    throw error;
  }
}

/** Admission spends the same app budget as collection, so it reads and feeds the shared throttle bucket. */
export async function admitOwnedAnalyticsAccount(input: AdmissionInput): Promise<AdmissionResult> {
  const credential = await input.store.read(input.platform, input.accountId, null, input.ownerId);
  // Admission has its own 30s transport budget, so it needs no collection-visit time reserve.
  const throttle = new CollectionThrottle(input.store, await platformBucketKey(input.platform, input.app.id), input.deadline, 0);
  const verified = await verifyThroughThrottle(input, credential, throttle);
  if (verified === null) return { status: "refused", reason: "rate_limited" };
  if (!verified.ok) {
    if (verified.reason === "rate_limited") await throttle.refuse(null);
    return { status: "refused", reason: verified.reason };
  }
  await input.store.observe(input.platform, credential, verified.scopes, verified.observedAt);
  const required = OWNED_ANALYTICS_REQUIRED_SCOPES[input.platform];
  return required.every((scope) => verified.scopes.includes(scope)) ? { status: "complete" } : { status: "refused", reason: "permission_missing" };
}