import { describe, expect, it } from "vitest";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import {
  buildNavTree,
  visibleNav,
  type NavContext,
  type NavTranslator,
  type NavWorkspace,
} from "@/components/layout/navTree";
import { allFlagsEnabled } from "@/components/layout/__tests__/featureFlagFixtures";

const nonAdmin: NavContext = { isAdmin: false, flagsLoading: false };
const admin: NavContext = { isAdmin: true, flagsLoading: false };

const english: NavTranslator = (_key, fallback) => fallback;
const keyEcho: NavTranslator = (key) => key;
const navTree = buildNavTree(english);

function workspace(tree: NavWorkspace[], id: string): NavWorkspace {
  const match = tree.find((entry) => entry.id === id);
  if (!match) throw new Error(`Missing workspace "${id}"`);
  return match;
}

function pathsOf(workspaces: NavWorkspace[]): string[] {
  return workspaces
    .flatMap((ws) => ws.sections)
    .flatMap((section) => section.entries)
    .map((entry) => entry.path);
}

function sectionIdsOf(ws: NavWorkspace): string[] {
  return ws.sections.map((section) => section.id);
}

describe("the navigation tree", () => {
  it("gives every entry in the tree a unique route and translates every label", () => {
    const keyedTree = buildNavTree(keyEcho);
    const paths = pathsOf(navTree);
    const repeated = paths.filter((path, index) => paths.indexOf(path) !== index);

    expect(repeated).toEqual([]);
    expect(paths.length).toBeGreaterThan(0);

    for (const ws of keyedTree) {
      for (const section of ws.sections) {
        if (section.kind === "group") {
          expect(section.label).toMatch(/^(sidebar|userMenu)\./);
        }
        for (const entry of section.entries) {
          expect(entry.label).toMatch(/^(sidebar|userMenu)\./);
        }
      }
    }
  });

  it("carries a non-empty labelKey on every entry and group matching its t() call", () => {
    const fallbacks = new Map<string, string>();
    const mapTranslator: NavTranslator = (key, fallback) => {
      fallbacks.set(key, fallback);
      return `${key} => ${fallback}`;
    };
    const mappedTree = buildNavTree(mapTranslator);

    for (const ws of mappedTree) {
      for (const section of ws.sections) {
        if (section.kind === "group") {
          expect(section.labelKey.trim().length).toBeGreaterThan(0);
          expect(section.label).toBe(mapTranslator(section.labelKey, fallbacks.get(section.labelKey)!));
        }
        for (const entry of section.entries) {
          expect(entry.labelKey.trim().length).toBeGreaterThan(0);
          expect(entry.label).toBe(mapTranslator(entry.labelKey, fallbacks.get(entry.labelKey)!));
        }
      }
    }
  });

  it("keeps the main sidebar sections in today's order", () => {
    const visible = visibleNav(navTree, DEFAULT_FLAGS, nonAdmin);

    expect(sectionIdsOf(workspace(visible, "main"))).toEqual([
      "dashboard",
      "publishing",
      "accounts",
      "automation",
      "resources",
    ]);
  });

  it("drops a group whose every entry is hidden", () => {
    const withoutOptionalGroups = workspace(visibleNav(navTree, DEFAULT_FLAGS, nonAdmin), "main");
    expect(sectionIdsOf(withoutOptionalGroups)).not.toContain("analytics");
    expect(sectionIdsOf(withoutOptionalGroups)).not.toContain("ad");

    const withAnalytics = workspace(
      visibleNav(navTree, { ...DEFAULT_FLAGS, analyticsFacebook: true }, nonAdmin),
      "main",
    );
    expect(sectionIdsOf(withAnalytics)).toContain("analytics");

    const withAdManager = workspace(
      visibleNav(navTree, { ...DEFAULT_FLAGS, adManager: true }, nonAdmin),
      "main",
    );
    expect(sectionIdsOf(withAdManager)).toContain("ad");
  });
});

describe("visibleNav", () => {
  it("hides the unified inbox while every messaging flag is off", () => {
    const visible = visibleNav(navTree, DEFAULT_FLAGS, nonAdmin);
    expect(pathsOf(visible)).not.toContain("/messaging");
  });

  it.each<{ flag: keyof FeatureFlags }>([
    { flag: "msgWhatsapp" },
    { flag: "msgFacebook" },
    { flag: "msgInstagram" },
    { flag: "msgThreads" },
  ])("shows the unified inbox when $flag is on", ({ flag }) => {
    const flags: FeatureFlags = { ...DEFAULT_FLAGS, [flag]: true };
    expect(pathsOf(visibleNav(navTree, flags, nonAdmin))).toContain("/messaging");
  });

  it.each<{ flag: keyof FeatureFlags; path: string }>([
    { flag: "smartScheduling", path: "/smart-scheduling" },
    { flag: "youtubeManagement", path: "/youtube" },
    { flag: "youtubeBenchmark", path: "/youtube/benchmark" },
    { flag: "analyticsFacebook", path: "/analytics/facebook" },
    { flag: "analyticsInstagram", path: "/analytics/instagram" },
    { flag: "analyticsThreads", path: "/analytics/threads" },
    { flag: "analyticsTiktok", path: "/analytics/tiktok" },
    { flag: "analyticsYoutube", path: "/analytics/youtube" },
    { flag: "humanAgent", path: "/human-agent" },
    { flag: "commentManager", path: "/comments" },
    { flag: "audienceHub", path: "/automation/audience" },
    { flag: "commentWorkflow", path: "/automation/comment-workflow" },
    { flag: "adManager", path: "/ad-manager" },
    { flag: "adAnalytics", path: "/ad-analytics" },
    { flag: "leadsCrm", path: "/leads-crm" },
    { flag: "whatsappShop", path: "/whatsapp-shop" },
  ])("shows $path only when $flag is on", ({ flag, path }) => {
    const offFlags: FeatureFlags = { ...DEFAULT_FLAGS, [flag]: false };
    const onFlags: FeatureFlags = { ...DEFAULT_FLAGS, [flag]: true };

    expect(pathsOf(visibleNav(navTree, offFlags, nonAdmin))).not.toContain(path);
    expect(pathsOf(visibleNav(navTree, onFlags, nonAdmin))).toContain(path);
  });

  it("keeps VISIBILITY_FLAG_KEYS dark for admins when the effective flag is off", () => {
    const effectiveAdminFlags: FeatureFlags = {
      ...allFlagsEnabled(),
      commentWorkflow: false,
      analyticsYoutube: false,
      youtubeBenchmark: false,
    };

    const visiblePaths = pathsOf(visibleNav(navTree, effectiveAdminFlags, admin));

    expect(visiblePaths).not.toContain("/automation/comment-workflow");
    expect(visiblePaths).not.toContain("/analytics/youtube");
    expect(visiblePaths).not.toContain("/youtube/benchmark");
  });

  it("keeps AI Credits for non-admins, System Logs for admins, and Settings for both", () => {
    const nonAdminAccount = workspace(visibleNav(navTree, DEFAULT_FLAGS, nonAdmin), "account");
    const adminAccount = workspace(visibleNav(navTree, DEFAULT_FLAGS, admin), "account");

    expect(pathsOf([nonAdminAccount])).toContain("/credits");
    expect(pathsOf([nonAdminAccount])).not.toContain("/admin/logs");
    expect(pathsOf([nonAdminAccount])).toContain("/settings");

    expect(pathsOf([adminAccount])).not.toContain("/credits");
    expect(pathsOf([adminAccount])).toContain("/admin/logs");
    expect(pathsOf([adminAccount])).toContain("/settings");
  });

  it("keeps gated entries hidden when their flag key is missing from the flags object", () => {
    const partialAllOn = { ...allFlagsEnabled() } as Partial<FeatureFlags>;
    delete partialAllOn.smartScheduling;
    delete partialAllOn.msgWhatsapp;
    delete partialAllOn.msgFacebook;
    delete partialAllOn.msgInstagram;
    delete partialAllOn.msgThreads;

    const partialPaths = pathsOf(visibleNav(navTree, partialAllOn as FeatureFlags, nonAdmin));
    expect(partialPaths).not.toContain("/smart-scheduling");
    expect(partialPaths).not.toContain("/messaging");
    expect(partialPaths).toContain("/dashboard");
    expect(partialPaths).toContain("/youtube");

    const emptyFlagPaths = pathsOf(visibleNav(navTree, {} as FeatureFlags, nonAdmin));
    expect(emptyFlagPaths).not.toContain("/smart-scheduling");
    expect(emptyFlagPaths).not.toContain("/canvas");
    expect(emptyFlagPaths).not.toContain("/messaging");
    expect(emptyFlagPaths).not.toContain("/ad-manager");
    expect(emptyFlagPaths).toContain("/dashboard");
    expect(emptyFlagPaths).toContain("/settings");
  });

  it("keeps Canvas for admins, hides it while flags load for non-admins, and follows the flag once loaded", () => {
    const canvasOn: FeatureFlags = { ...DEFAULT_FLAGS, canvas: true };

    expect(pathsOf(visibleNav(navTree, DEFAULT_FLAGS, nonAdmin))).not.toContain("/canvas");
    expect(pathsOf(visibleNav(navTree, canvasOn, { isAdmin: false, flagsLoading: true }))).not.toContain("/canvas");
    expect(pathsOf(visibleNav(navTree, canvasOn, nonAdmin))).toContain("/canvas");
    expect(pathsOf(visibleNav(navTree, DEFAULT_FLAGS, admin))).toContain("/canvas");
  });
});
