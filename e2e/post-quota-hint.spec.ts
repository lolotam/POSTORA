import { test, expect } from "./fixtures/auth";
import type { Page } from "@playwright/test";

/**
 * The post quota, as the browser reads it (ARCHITECTURE section 33).
 *
 * The day of this quota is FULL: the server counted 30 posts of a limit of
 * 30. The browser is told about it through `post_quota_status`, and the
 * browser must show it as a NOTICE: the submit stays enabled, and the write
 * itself is the only thing that may refuse.
 */
const FULL_DAY_QUOTA = {
  allowed: false,
  mode: "reservation",
  scope: "daily",
  unlimited: false,
  plan_slug: "pro",
  plan_name: "Pro",
  limit_source: "plan",
  timezone: "Asia/Kuwait",
  timezone_source: "profile",
  requested: 1,
  daily: {
    limit: 30,
    used: 30,
    day: "2026-12-04",
    resets_at: "2026-12-04T21:00:00Z",
  },
  monthly: {
    limit: 900,
    used: 412,
    month: "2026-12",
    resets_at: "2026-12-31T21:00:00Z",
  },
  tiktok: [],
};

const ACCOUNT = {
  id: "11111111-1111-1111-1111-111111111111",
  user_id: "22222222-2222-2222-2222-222222222222",
  platform: "instagram",
  platform_username: "quota_fixture",
  platform_user_id: "quota_fixture",
  is_active: true,
  avatar_url: null,
};

/** The quota of a day that is full, answered by the server. */
async function stubFullDayQuota(page: Page) {
  await page.route("**/rest/v1/rpc/post_quota_status*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(FULL_DAY_QUOTA),
    }));
}

/** One connected account, so the composer can reach its last step. */
async function stubAccounts(page: Page) {
  await page.route("**/rest/v1/social_accounts*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([ACCOUNT]),
    }));
}

/** The write of a post, refused by the database with the quota of the day. */
async function stubRefusedInsert(page: Page) {
  await page.route("**/rest/v1/posts*", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        code: "23514",
        message: "POST_QUOTA_DAILY_EXCEEDED",
        details: JSON.stringify(FULL_DAY_QUOTA),
        hint: null,
      }),
    });
  });
}

/** Fills the composer and posts it. */
async function submitPost(page: Page) {
  await advanceToReview(page);
  await page.getByRole("button", { name: /post now/i }).first().click();
}

/**
 * Walks the composer to its LAST step, where the quota hint and the submit
 * control live.
 *
 * The hint is rendered by the step that publishes, so a test that stops at the
 * first step asserts against elements that are not on the page.
 */
async function advanceToReview(page: Page) {
  await page.getByPlaceholder(/enter title for your post/i).fill("A post of a full day");
  await page.getByRole("button", { name: /next: select platforms/i }).click();
  await page.getByText(ACCOUNT.platform_username).first().click();
  await page.getByRole("button", { name: /next: review & schedule/i }).click();
}

test.describe("The post quota in the browser", () => {
  test("a full day never disables the submit", async ({ authenticatedPage }) => {
    await stubFullDayQuota(authenticatedPage);
    await stubAccounts(authenticatedPage);

    await authenticatedPage.goto("/post");
    await authenticatedPage.waitForLoadState("networkidle");

    // The hint and the submit control are on the LAST step of the composer,
    // so the wizard is walked to it before either of them is asserted.
    await advanceToReview(authenticatedPage);

    // The day is full, and the browser says so as a NOTICE.
    await expect(authenticatedPage.getByTestId("post-quota-hint")).toBeVisible();

    // The submit control stays usable: the browser shows a NOTICE about the
    // day, and only the server may refuse the write.
    const postNow = authenticatedPage.getByRole("button", { name: /post now/i }).first();
    await expect(postNow).toBeVisible();
    await expect(postNow).toBeEnabled();

    // The browser refuses nothing on its own, so no refusal is on the page.
    await expect(authenticatedPage.getByText(/daily limit reached/i)).toHaveCount(0);
  });

  test("a refusal of the write is shown with the numbers of the server", async ({ authenticatedPage }) => {
    await stubFullDayQuota(authenticatedPage);
    await stubAccounts(authenticatedPage);
    await stubRefusedInsert(authenticatedPage);

    await authenticatedPage.goto("/post");
    await authenticatedPage.waitForLoadState("networkidle");
    await submitPost(authenticatedPage);

    // The refusal is the one of the database, and it names the limit that was
    // reached: the plan, the limit and the count the server sent.
    const refusal = authenticatedPage.getByText(/daily limit reached/i).first();
    await expect(refusal).toBeVisible();
    await expect(refusal).toContainText("30");
    await expect(refusal).toContainText("Pro");
    // The code of the contract is not a sentence for a customer.
    await expect(authenticatedPage.getByText(/POST_QUOTA_DAILY_EXCEEDED/)).toHaveCount(0);
  });
});
