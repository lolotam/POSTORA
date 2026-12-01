import { describe, expect, it } from "vitest";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import {
  buildAccountMenuTree,
  buildSidebarTree,
  visibleNav,
  type NavTranslator,
  type NavWorkspace,
} from "@/components/layout/navTree";

const nonAdmin = { isAdmin: false };
const admin = { isAdmin: true };

/** The tree in English, the way the app shows it before any translation loads. */
const english: NavTranslator = (_key, fallback) => fallback;
const sidebarTree = buildSidebarTree(english);
const accountMenuTree = buildAccountMenuTree(english);

function pathsOf(workspace: NavWorkspace): string[] {
  return workspace.sections.flatMap((section) => section.entries).map((entry) => entry.path);
}

function sectionIdsOf(workspace: NavWorkspace): string[] {
  return workspace.sections.map((section) => section.id);
}

describe("the navigation tree", () => {
  it("gives every entry its own route", () => {
    const paths = [...pathsOf(sidebarTree), ...pathsOf(accountMenuTree)];
    const repeated = paths.filter((path, index) => paths.indexOf(path) !== index);

    expect(repeated).toEqual([]);
    expect(paths.length).toBeGreaterThan(0);
  });

  it("keeps the sidebar sections in today's order", () => {
    expect(sectionIdsOf(visibleNav(sidebarTree, DEFAULT_FLAGS, nonAdmin))).toEqual([
      "dashboard",
      "publishing",
      "accounts",
      "automation",
      "resources",
    ]);
  });

  it("drops a group whose every entry is hidden", () => {
    const withoutAnalytics = visibleNav(sidebarTree, DEFAULT_FLAGS, nonAdmin);
    expect(sectionIdsOf(withoutAnalytics)).not.toContain("analytics");

    const withAnalytics = visibleNav(sidebarTree, { ...DEFAULT_FLAGS, analyticsFacebook: true }, nonAdmin);
    expect(sectionIdsOf(withAnalytics)).toContain("analytics");
  });
});

describe("visibleNav", () => {
  it("hides the unified inbox while every messaging flag is off", () => {
    expect(pathsOf(visibleNav(sidebarTree, DEFAULT_FLAGS, nonAdmin))).not.toContain("/messaging");
  });

  it.each([
    { flag: "msgWhatsapp", overrides: { msgWhatsapp: true } },
    { flag: "msgFacebook", overrides: { msgFacebook: true } },
    { flag: "msgInstagram", overrides: { msgInstagram: true } },
    { flag: "msgThreads", overrides: { msgThreads: true } },
  ])("shows the unified inbox when $flag is on", ({ overrides }: { flag: string; overrides: Partial<FeatureFlags> }) => {
    const flags: FeatureFlags = { ...DEFAULT_FLAGS, ...overrides };

    expect(pathsOf(visibleNav(sidebarTree, flags, nonAdmin))).toContain("/messaging");
  });

  it("keeps AI Credits out of the admin account menu", () => {
    expect(pathsOf(visibleNav(accountMenuTree, DEFAULT_FLAGS, nonAdmin))).toContain("/credits");
    expect(pathsOf(visibleNav(accountMenuTree, DEFAULT_FLAGS, admin))).not.toContain("/credits");
  });

  it("shows System Logs to admins only", () => {
    expect(pathsOf(visibleNav(accountMenuTree, DEFAULT_FLAGS, nonAdmin))).not.toContain("/admin/logs");
    expect(pathsOf(visibleNav(accountMenuTree, DEFAULT_FLAGS, admin))).toContain("/admin/logs");
  });

  it("keeps Canvas for admins and follows the flag for everyone else", () => {
    const canvasOn: FeatureFlags = { ...DEFAULT_FLAGS, canvas: true };

    expect(pathsOf(visibleNav(sidebarTree, DEFAULT_FLAGS, nonAdmin))).not.toContain("/canvas");
    expect(pathsOf(visibleNav(sidebarTree, DEFAULT_FLAGS, admin))).toContain("/canvas");
    expect(pathsOf(visibleNav(sidebarTree, canvasOn, nonAdmin))).toContain("/canvas");
  });
});
