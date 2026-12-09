import assert from "node:assert/strict";
import { test } from "node:test";

import {
  resolvePublishTargets,
} from "./publishTargets.ts";

const TIKTOK_A = "11111111-1111-1111-1111-111111111111";
const TIKTOK_B = "22222222-2222-2222-2222-222222222222";
const INSTA_A = "33333333-3333-3333-3333-333333333333";
const FACE_A = "44444444-4444-4444-4444-444444444444";

const ACCOUNTS = [
  { id: TIKTOK_A, platform: "tiktok", is_active: true },
  { id: TIKTOK_B, platform: "tiktok", is_active: true },
  { id: INSTA_A, platform: "instagram", is_active: true },
  { id: FACE_A, platform: "facebook", is_active: true },
];

test("the platforms of the snapshot decide which accounts may be used", () => {
  const result = resolvePublishTargets(
    { platforms: ["instagram"], metadata: {} },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
});

test("the account selection narrows the targets", () => {
  const result = resolvePublishTargets(
    { platforms: ["instagram", "facebook"], metadata: { selected_account_ids: [FACE_A] } },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [FACE_A]);
});

test("a selection of an account of another platform is dropped", () => {
  const result = resolvePublishTargets(
    { platforms: ["instagram"], metadata: { selected_account_ids: [TIKTOK_A] } },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets, []);
});

test("an inactive account is never a target", () => {
  const result = resolvePublishTargets(
    { platforms: ["instagram"], metadata: {} },
    [{ id: INSTA_A, platform: "instagram", is_active: false }],
  );

  assert.deepEqual(result.targets, []);
});

test("without the cap the dispatch is today's", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok", "instagram"],
      metadata: {},
      tiktok_reserved_account_ids: [TIKTOK_A],
      tiktok_allowlist_enforced: false,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId).sort(), [INSTA_A, TIKTOK_A, TIKTOK_B].sort());
  assert.deepEqual(result.droppedTikTokTargets, []);
});

test("with the cap a TikTok account outside the allowlist is dropped", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok", "instagram"],
      metadata: {},
      tiktok_reserved_account_ids: [TIKTOK_A],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId).sort(), [INSTA_A, TIKTOK_A].sort());
  assert.deepEqual(result.droppedTikTokTargets.map((t) => t.accountId), [TIKTOK_B]);
});

test("an empty allowlist gives zero TikTok targets while the other platforms publish", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok", "instagram"],
      metadata: {},
      tiktok_reserved_account_ids: [],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
  assert.equal(result.tiktokAllowlistEmpty, true);
  assert.deepEqual(result.droppedTikTokTargets.map((t) => t.accountId).sort(), [TIKTOK_A, TIKTOK_B].sort());
});

test("an empty allowlist with no TikTok account is still an empty allowlist", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["instagram"],
      metadata: {},
      tiktok_reserved_account_ids: [],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
  assert.equal(result.tiktokAllowlistEmpty, false);
});

test("a row with no allowlist at all is not narrowed by the cap", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok"],
      metadata: {},
      tiktok_reserved_account_ids: null,
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId).sort(), [TIKTOK_A, TIKTOK_B].sort());
  assert.equal(result.tiktokAllowlistEmpty, false);
});

test("the allowlist survives a platform override that adds a TikTok account", () => {
  // The override names an account outside the allowlist: the allowlist wins,
  // because the admission reserved the allowlist and not the override.
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok", "instagram"],
      metadata: { selected_account_ids: [TIKTOK_B, INSTA_A] },
      tiktok_reserved_account_ids: [TIKTOK_A],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
  assert.deepEqual(result.droppedTikTokTargets.map((t) => t.accountId), [TIKTOK_B]);
});

test("a retry target outside the allowlist is dropped as well", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok"],
      metadata: { selected_account_ids: [TIKTOK_A, TIKTOK_B] },
      tiktok_reserved_account_ids: [TIKTOK_A, TIKTOK_B],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId).sort(), [TIKTOK_A, TIKTOK_B].sort());
});

test("a snapshot with no platforms has no target", () => {
  const result = resolvePublishTargets({ platforms: [], metadata: {} }, ACCOUNTS);

  assert.deepEqual(result.targets, []);
});

test("a malformed platforms list has no target", () => {
  const result = resolvePublishTargets({ platforms: "instagram", metadata: {} }, ACCOUNTS);

  assert.deepEqual(result.targets, []);
});

test("the same account is never a target twice", () => {
  const result = resolvePublishTargets(
    { platforms: ["tiktok"], metadata: {} },
    [
      { id: TIKTOK_A, platform: "tiktok", is_active: true },
      { id: TIKTOK_A, platform: "tiktok", is_active: true },
    ],
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [TIKTOK_A]);
});

test("a selection that is not a list of names narrows nothing", () => {
  // The metadata of the row is written by the owner, so it can carry
  // anything. A selection that is not a list of names names no account, and
  // a row that names no account publishes to the accounts of its platforms.
  const result = resolvePublishTargets(
    { platforms: ["instagram"], metadata: { selected_account_ids: "an-account" } },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
});

test("the selection of the caller wins over the selection of the metadata", () => {
  // A retry or a platform override names the accounts it admitted, and it
  // read its accounts with THAT selection. The metadata of the row still
  // carries the selection the owner made when the post was written, so
  // filtering against the metadata would drop the account the caller just
  // named.
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok"],
      metadata: { selected_account_ids: [TIKTOK_A] },
      selectedAccountIds: [TIKTOK_B],
      tiktok_reserved_account_ids: [TIKTOK_B],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [TIKTOK_B]);
  assert.deepEqual(result.droppedTikTokTargets, []);
});

test("the selection of the caller wins over the selection of the metadata on the other platforms too", () => {
  // The allowlist of the TikTok cap narrows TikTok only. A Facebook account
  // named by the caller is a target even when the metadata names another one.
  const result = resolvePublishTargets(
    {
      platforms: ["facebook", "tiktok"],
      metadata: { selected_account_ids: [TIKTOK_A] },
      selectedAccountIds: [FACE_A],
      tiktok_reserved_account_ids: [FACE_A],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [FACE_A]);
  assert.deepEqual(result.droppedTikTokTargets, []);
});

test("an account of the caller that the allowlist does not admit is reported as dropped", () => {
  // The caller's selection wins, so the account is a candidate. The allowlist
  // is the second rule: a TikTok account it does not name is dropped and
  // REPORTED, so the day's missing-account report can say which account was
  // skipped and why.
  const result = resolvePublishTargets(
    {
      platforms: ["tiktok", "instagram"],
      metadata: { selected_account_ids: [TIKTOK_A] },
      selectedAccountIds: [TIKTOK_B, INSTA_A],
      tiktok_reserved_account_ids: [TIKTOK_A],
      tiktok_allowlist_enforced: true,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
  assert.deepEqual(result.droppedTikTokTargets.map((t) => t.accountId), [TIKTOK_B]);
  assert.equal(result.tiktokAllowlistEmpty, false);
});

test("a caller without a selection of its own keeps the selection of the metadata", () => {
  const result = resolvePublishTargets(
    {
      platforms: ["instagram"],
      metadata: { selected_account_ids: [INSTA_A] },
      selectedAccountIds: null,
    },
    ACCOUNTS,
  );

  assert.deepEqual(result.targets.map((t) => t.accountId), [INSTA_A]);
});
