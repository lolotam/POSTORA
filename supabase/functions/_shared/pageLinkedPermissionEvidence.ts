/**
 * The permission evidence of a page-linked account, read against the
 * credential that is bound now.
 *
 * WHY THIS EXISTS
 *
 * The credential binding replaces the credential of the account and advances
 * the credential generation. Permission evidence that was read before the
 * binding describes the credential that was replaced, so it no longer
 * describes the credential the account runs on, and the collection fence
 * refuses the account.
 *
 * The legacy Page link of `facebook-oauth` never read the permissions at
 * all: it recorded the unknown state and moved on. The account was connected
 * and bound, but it could never pass the collection fence, because a
 * Page-linked account needs a permission read of its own.
 *
 * The read here is made with the credential that is BOUND, not with a token
 * the caller happens to hold, and the evidence is written against the
 * generation the binding left behind.
 */

import { createFacebookUserCredentialStore } from "./facebookUserCredentialStore.ts";
import {
  refreshPermissionEvidenceAtGeneration,
  type InstagramEvidenceRefresh,
  type InstagramPermissionEvidence,
} from "./instagramCapabilityLifecycle.ts";
import { readPageLinkedPermissions } from "./pageLinkedInstagramPermissions.ts";
import type { ServiceRpcCaller } from "./facebookUserCredentialStore.ts";

/**
 * Reads the Meta permission list of the bound credential and writes it
 * against the generation the binding left behind.
 *
 * A read that fails is recorded as a failed read and never as an empty scope
 * list: "nothing was granted" and "we do not know" are different facts.
 */
export async function refreshBoundPermissionEvidence(input: {
  rpc: ServiceRpcCaller;
  userId: string;
  socialAccountId: string;
  /** The generation the credential binding left behind. */
  generation: number;
  fetcher?: typeof fetch;
  deadline?: number;
}): Promise<InstagramEvidenceRefresh> {
  const credential = await createFacebookUserCredentialStore(input.rpc).readAccountCredential({
    userId: input.userId,
    socialAccountId: input.socialAccountId,
  });
  if (
    !credential.found ||
    credential.platform !== "instagram" ||
    credential.credentialKind !== "facebook_user" ||
    !credential.token ||
    credential.capabilityGeneration !== input.generation
  ) {
    // The credential that is bound is not the one this call expects, so the
    // evidence of this call is not written.
    return { refreshed: false, refusal: { code: null, reason: "stale_generation" } };
  }

  let evidence: InstagramPermissionEvidence;
  try {
    const scopes = await readPageLinkedPermissions(credential.token, input.fetcher, {
      deadline: input.deadline,
    });
    evidence = { state: "ok", grantedScopes: scopes };
  } catch {
    evidence = { state: "failed", errorCode: "permission_read_failed" };
  }

  return await refreshPermissionEvidenceAtGeneration({
    rpc: input.rpc,
    userId: input.userId,
    socialAccountId: input.socialAccountId,
    generation: input.generation,
    evidence,
  });
}
