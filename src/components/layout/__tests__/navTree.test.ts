import { createElement } from "react";
import { readFileSync } from "node:fs";
import ts from "typescript";
import i18next from "i18next";
import "@/i18n";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DEFAULT_FLAGS, type FeatureFlags } from "@/hooks/useFeatureFlags";
import { PlatformIcon, type ExtendedPlatform } from "@/components/PlatformIcon";
import arNav from "@/i18n/locales/ar/nav.json";
import arAccounts from "@/i18n/locales/ar/accounts.json";
import {
  RAIL_PLATFORMS,
  activePlatformOverviewWorkspaceId,
  buildAccountMenuSections,
  buildNavTree,
  resolveActiveNav,
  resolveAgentSetupPath,
  visibleNav,
  type NavContext,
  type NavIcon,
  type NavTranslator,
  type NavWorkspace,
} from "@/components/layout/navTree";
import { allFlagsEnabled } from "@/components/layout/__tests__/featureFlagFixtures";
import {
  whatsappLegacyTabTarget,
  whatsappSectionRoute,
  whatsappSectionSlugs,
} from "@/components/whatsapp/waNav";

const nonAdmin: NavContext = { isAdmin: false, flagsLoading: false };
const admin: NavContext = { isAdmin: true, flagsLoading: false };

const english: NavTranslator = (_key, fallback) => fallback;
const keyEcho: NavTranslator = (key) => key;
const navTree = buildNavTree(english);
const accountSections = buildAccountMenuSections(english);

function lookupTranslation(bundle: Record<string, unknown>, key: string): string | undefined {
  let current: unknown = bundle;
  for (const part of key.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

const arabic: NavTranslator = (key, fallback) => lookupTranslation(arNav, key) ?? fallback;

function renderIconMarkup(Icon: NavIcon): string {
  const { container, unmount } = render(createElement(Icon, { className: "h-4 w-4 shrink-0" }));
  const markup = container.querySelector("svg")?.innerHTML ?? "";
  unmount();
  return markup;
}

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

describe("the platform-first navigation tree", () => {
  it("gives every entry in the tree a unique route and translates every label", () => {
    const keyedTree = buildNavTree(keyEcho);
    const paths = pathsOf(navTree);
    const repeated = paths.filter((path, index) => paths.indexOf(path) !== index);

    expect(repeated).toEqual([]);
    expect(paths.length).toBeGreaterThan(0);

    for (const ws of keyedTree) {
      expect(ws.label).toMatch(/^(sidebar|userMenu)\./);
      for (const section of ws.sections) {
        expect(section.label).toMatch(/^(sidebar|userMenu)\./);
        for (const entry of section.entries) {
          expect(entry.label).toMatch(/^(sidebar|userMenu)\./);
        }
      }
    }
  });

  it("carries a non-empty labelKey on every workspace, section, and entry matching its t() call", () => {
    const fallbacks = new Map<string, string>();
    const mapTranslator: NavTranslator = (key, fallback) => {
      fallbacks.set(key, fallback);
      return `${key} => ${fallback}`;
    };
    const mappedTree = buildNavTree(mapTranslator);

    for (const ws of mappedTree) {
      expect(ws.labelKey.trim().length).toBeGreaterThan(0);
      expect(ws.label).toBe(mapTranslator(ws.labelKey, fallbacks.get(ws.labelKey)!));
      for (const section of ws.sections) {
        expect(section.labelKey.trim().length).toBeGreaterThan(0);
        expect(section.label).toBe(mapTranslator(section.labelKey, fallbacks.get(section.labelKey)!));
        for (const entry of section.entries) {
          expect(entry.labelKey.trim().length).toBeGreaterThan(0);
          expect(entry.label).toBe(mapTranslator(entry.labelKey, fallbacks.get(entry.labelKey)!));
        }
      }
    }
  });

  it("maps every workspace, section, and entry labelKey to a non-empty entry in ar nav.json", () => {
    const arabicTree = buildNavTree(arabic);
    const arabicAccount = buildAccountMenuSections(arabic);

    for (const ws of arabicTree) {
      const wsTranslation = lookupTranslation(arNav, ws.labelKey);
      expect(wsTranslation, `Missing ar/nav.json key: ${ws.labelKey}`).toBeTruthy();
      expect(ws.label).toBe(wsTranslation);

      for (const section of ws.sections) {
        const sectionTranslation = lookupTranslation(arNav, section.labelKey);
        expect(sectionTranslation, `Missing ar/nav.json key: ${section.labelKey}`).toBeTruthy();
        expect(section.label).toBe(sectionTranslation);

        for (const entry of section.entries) {
          const entryTranslation = lookupTranslation(arNav, entry.labelKey);
          expect(entryTranslation, `Missing ar/nav.json key: ${entry.labelKey}`).toBeTruthy();
          expect(entry.label).toBe(entryTranslation);
        }
      }
    }

    for (const section of arabicAccount) {
      expect(lookupTranslation(arNav, section.labelKey)).toBeTruthy();
      for (const entry of section.entries) {
        expect(lookupTranslation(arNav, entry.labelKey)).toBeTruthy();
      }
    }
  });

  it("uses one consistent name for Connected Accounts in English and Arabic", () => {
    const arabicTree = buildNavTree(arabic);
    const englishProfiles = navTree
      .flatMap((ws) => ws.sections)
      .flatMap((section) => section.entries)
      .find((entry) => entry.path === "/profiles");
    const arabicProfiles = arabicTree
      .flatMap((ws) => ws.sections)
      .flatMap((section) => section.entries)
      .find((entry) => entry.path === "/profiles");

    expect(englishProfiles).toBeDefined();
    expect(englishProfiles?.labelKey).toBe("sidebar.connectedAccounts");
    expect(englishProfiles?.label).toBe("Connected Accounts");

    expect(arabicProfiles).toBeDefined();
    expect(arabicProfiles?.label).toBe(arNav.sidebar.connectedAccounts);
    expect(arabicProfiles?.label).toBe(arAccounts.profiles.header.connectedAccounts);
  });

  it("gives every entry a distinct icon within every section and workspace panel", () => {
    const workspaceIconSet = new Set<NavIcon>();

    for (const ws of navTree) {
      expect(workspaceIconSet.has(ws.icon), `Duplicate workspace icon for "${ws.id}"`).toBe(false);
      workspaceIconSet.add(ws.icon);

      const workspaceIcons = new Set<NavIcon>([ws.icon]);
      const workspaceSvgMarkup = new Set<string>([renderIconMarkup(ws.icon)]);

      for (const section of ws.sections) {
        const sectionIcons = new Set<NavIcon>();
        const sectionSvgMarkup = new Set<string>();

        for (const entry of section.entries) {
          expect(sectionIcons.has(entry.icon), `Duplicate icon in section "${section.id}" for "${entry.path}"`).toBe(false);
          sectionIcons.add(entry.icon);

          expect(workspaceIcons.has(entry.icon), `Duplicate icon in workspace "${ws.id}" for "${entry.path}"`).toBe(false);
          workspaceIcons.add(entry.icon);

          const markup = renderIconMarkup(entry.icon);
          expect(markup.length).toBeGreaterThan(0);
          expect(sectionSvgMarkup.has(markup), `Duplicate SVG in section "${section.id}" for "${entry.path}"`).toBe(false);
          sectionSvgMarkup.add(markup);
          expect(workspaceSvgMarkup.has(markup), `Duplicate SVG in workspace "${ws.id}" for "${entry.path}"`).toBe(false);
          workspaceSvgMarkup.add(markup);
        }
      }
    }

    for (const section of accountSections) {
      const svgs = section.entries.map((entry) => renderIconMarkup(entry.icon));
      expect(new Set(svgs).size).toBe(svgs.length);
    }
  });

  it("uses monochrome decorative PlatformIcon logos for the six platform rail workspaces", () => {
    for (const platform of RAIL_PLATFORMS) {
      const ws = workspace(navTree, platform);
      const { container: expectedContainer, unmount: unmountExpected } = render(
        createElement(PlatformIcon, { platform: platform as ExtendedPlatform, size: "sm" }),
      );
      const expectedMarkup = expectedContainer.querySelector("svg")?.innerHTML;
      unmountExpected();

      const { container: navContainer, unmount: unmountNav } = render(
        createElement(ws.icon, { className: "h-5 w-5 shrink-0" }),
      );
      const navSvg = navContainer.querySelector("svg");
      expect(navSvg?.innerHTML).toBe(expectedMarkup);
      expect(navSvg).toHaveAttribute("aria-hidden", "true");
      expect(navSvg?.getAttribute("class")).toContain("text-current");
      expect(navSvg?.getAttribute("class")).not.toMatch(/text-\[|text-foreground/);
      unmountNav();
    }
  });

  it("maps every in-scope route in AnimatedRoutes.tsx to a nav entry, redirect, or alias", () => {
    const routesSource = readFileSync("src/components/AnimatedRoutes.tsx", "utf8");
    const shellBlockMatch = routesSource.match(
      /Shared navigation shell mounted once[\s\S]*?(<Route[\s\S]*?<\/Route>)\s*<Route path="\/doc"/,
    );
    expect(shellBlockMatch).not.toBeNull();

    const sourceFile = ts.createSourceFile(
      "AnimatedRoutes.shell.tsx",
      shellBlockMatch![1],
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );

    const declaredPaths: string[] = [];
    const unresolvedRoutePaths: string[] = [];
    let routeElementCount = 0;

    const getRoutePathAttr = (node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string | null => {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || attr.name.getText(sourceFile) !== "path") continue;
        const init = attr.initializer;
        if (init && ts.isStringLiteral(init)) {
          return init.text;
        }
        if (init && ts.isJsxExpression(init) && init.expression && ts.isStringLiteralLike(init.expression)) {
          return init.expression.text;
        }
        unresolvedRoutePaths.push(node.getText(sourceFile));
      }
      return null;
    };

    const visit = (node: ts.Node, parentPath = "") => {
      let nextParentPath = parentPath;
      if (ts.isJsxElement(node)) {
        const tagName = node.openingElement.tagName.getText(sourceFile);
        if (tagName === "Route") {
          routeElementCount += 1;
          const rawPath = getRoutePathAttr(node.openingElement);
          if (rawPath !== null) {
            const fullPath = rawPath.startsWith("/") || !parentPath ? rawPath : `${parentPath}/${rawPath}`;
            declaredPaths.push(fullPath);
            nextParentPath = fullPath;
          }
        }
        node.children.forEach((child) => visit(child, nextParentPath));
        return;
      }
      if (ts.isJsxSelfClosingElement(node)) {
        const tagName = node.tagName.getText(sourceFile);
        if (tagName === "Route") {
          routeElementCount += 1;
          const rawPath = getRoutePathAttr(node);
          if (rawPath !== null) {
            const fullPath = rawPath.startsWith("/") || !parentPath ? rawPath : `${parentPath}/${rawPath}`;
            declaredPaths.push(fullPath);
          }
        }
        return;
      }
      ts.forEachChild(node, (child) => visit(child, nextParentPath));
    };
    visit(sourceFile);

    expect(routeElementCount).toBeGreaterThan(20);
    expect(unresolvedRoutePaths).toEqual([]);

    // Check every route inside the shell layout wrapper (including child routes under /messaging/whatsapp).
    const knownTreePaths = new Set(pathsOf(navTree));
    const knownRedirectsOrAliases = new Set([
      "/profile",
      "/brand-intelligence",
      "/brand-intelligence/post/:postId",
      "/analytics/instagram/performance",
      "/threads",
      "/platforms/:platform",
      "/inbox",
      "/inboxes",
      "/messaging/threads",
      "/messaging/comments",
      "/automation",
      "/automation/messaging",
      "/automation/comments",
      "/automation-hub",
      "/leads",
      "/whats-new/:id",
      // Redirecting legacy child routes inside /messaging/whatsapp:
      "/messaging/whatsapp/auto-replies",
      "/messaging/whatsapp/ai-agent",
      "/messaging/whatsapp/ai-agent/:tab",
      "/messaging/whatsapp/automation",
      "/messaging/whatsapp/webhooks",
    ]);

    expect(declaredPaths.length).toBeGreaterThan(20);
    for (const path of declaredPaths) {
      const covered = knownTreePaths.has(path) || knownRedirectsOrAliases.has(path);
      expect(covered, `Route "${path}" inside the shared shell is neither a nav entry nor a known alias/redirect`).toBe(true);
    }
  });
});

describe("visibleNav and route resolution", () => {
  it("hides disconnected platform workspaces with no extra visible pages, and shows connected or active ones", () => {
    const base = visibleNav(navTree, DEFAULT_FLAGS, nonAdmin);
    expect(base.map((ws) => ws.id)).toEqual(["all", "setup"]);

    const withConnectedTikTok = visibleNav(navTree, DEFAULT_FLAGS, {
      ...nonAdmin,
      connectedPlatforms: new Set(["tiktok"]),
    });
    expect(withConnectedTikTok.map((ws) => ws.id)).toEqual(["all", "tiktok", "setup"]);

    const withBenchmarkFlag = visibleNav(navTree, { ...DEFAULT_FLAGS, youtubeBenchmark: true }, nonAdmin);
    expect(withBenchmarkFlag.map((ws) => ws.id)).toEqual(["all", "youtube", "setup"]);

    const onUnconnectedTikTokPage = visibleNav(navTree, DEFAULT_FLAGS, {
      ...nonAdmin,
      activeWorkspaceId: activePlatformOverviewWorkspaceId("/platforms/tiktok"),
    });
    expect(onUnconnectedTikTokPage.map((ws) => ws.id)).toEqual(["all", "tiktok", "setup"]);
  });

  it("resolves AI Agent Setup to the first enabled agent platform and hides it when none is enabled", () => {
    expect(resolveAgentSetupPath(DEFAULT_FLAGS)).toBeNull();
    expect(pathsOf(visibleNav(navTree, DEFAULT_FLAGS, nonAdmin))).not.toContain("/automation/agents");

    expect(resolveAgentSetupPath({ ...DEFAULT_FLAGS, youtubeComments: true })).toBe(
      "/automation/agents?platform=youtube",
    );
    expect(
      resolveAgentSetupPath({ ...DEFAULT_FLAGS, msgThreads: true, msgWhatsapp: true }),
    ).toBe("/automation/agents?platform=whatsapp");
    expect(
      resolveAgentSetupPath({ ...DEFAULT_FLAGS, msgInstagram: true, msgFacebook: true }),
    ).toBe("/automation/agents?platform=facebook");

    const withIgAgent = visibleNav(navTree, { ...DEFAULT_FLAGS, msgInstagram: true }, nonAdmin);
    expect(pathsOf(withIgAgent)).toContain("/automation/agents?platform=instagram");
  });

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

  it.each<{ flag: keyof FeatureFlags; path: string; connected?: string }>([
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
    { flag: "msgWhatsapp", path: "/messaging/whatsapp" },
    { flag: "msgWhatsapp", path: "/messaging/whatsapp/conversations", connected: "whatsapp" },
    { flag: "msgWhatsapp", path: "/platforms/whatsapp/agent", connected: "whatsapp" },
    { flag: "msgFacebook", path: "/messaging/facebook", connected: "facebook" },
    { flag: "msgFacebook", path: "/platforms/facebook/agent", connected: "facebook" },
    { flag: "msgInstagram", path: "/messaging/instagram", connected: "instagram" },
    { flag: "msgInstagram", path: "/platforms/instagram/agent", connected: "instagram" },
    { flag: "msgThreads", path: "/messaging/thread", connected: "threads" },
    { flag: "msgThreads", path: "/platforms/threads/agent", connected: "threads" },
    { flag: "commentManager", path: "/platforms/facebook/comments", connected: "facebook" },
    { flag: "commentManager", path: "/platforms/instagram/comments", connected: "instagram" },
    { flag: "youtubeComments", path: "/platforms/youtube/agent", connected: "youtube" },
  ])("shows $path only when $flag is on", ({ flag, path, connected }) => {
    const offFlags: FeatureFlags = { ...DEFAULT_FLAGS, [flag]: false };
    const onFlags: FeatureFlags = { ...DEFAULT_FLAGS, [flag]: true };
    const ctx: NavContext = connected
      ? { ...nonAdmin, connectedPlatforms: new Set([connected]) }
      : nonAdmin;

    expect(pathsOf(visibleNav(navTree, offFlags, ctx))).not.toContain(path);
    expect(pathsOf(visibleNav(navTree, onFlags, ctx))).toContain(path);
  });

  it("hides unconnected Engage-only platforms while keeping platforms with an onboarding/setup entry visible", () => {
    const engageOnlyFlags: FeatureFlags = {
      ...DEFAULT_FLAGS,
      commentManager: true,
      msgFacebook: true,
      msgInstagram: true,
      msgThreads: true,
      youtubeComments: true,
    };

    expect(visibleNav(navTree, engageOnlyFlags, nonAdmin).map((ws) => ws.id)).toEqual(["all", "setup"]);

    // Onboarding/setup entries (WhatsApp Business, YouTube Channel) keep their workspaces reachable before connecting an account.
    expect(
      visibleNav(navTree, { ...DEFAULT_FLAGS, msgWhatsapp: true, whatsappShop: false }, nonAdmin).map((ws) => ws.id),
    ).toEqual(["all", "whatsapp", "setup"]);
    expect(
      visibleNav(navTree, { ...DEFAULT_FLAGS, msgWhatsapp: false, whatsappShop: true }, nonAdmin).map((ws) => ws.id),
    ).toEqual(["all", "whatsapp", "setup"]);
    expect(
      visibleNav(navTree, { ...DEFAULT_FLAGS, youtubeManagement: true }, nonAdmin).map((ws) => ws.id),
    ).toEqual(["all", "youtube", "setup"]);

    const directVisit = visibleNav(navTree, engageOnlyFlags, {
      ...nonAdmin,
      activePathname: "/platforms/instagram/comments",
    });
    expect(directVisit.map((ws) => ws.id)).toEqual(["all", "instagram", "setup"]);
    expect(resolveActiveNav("/platforms/instagram/comments", "", directVisit)).toEqual({
      workspaceId: "instagram",
      activeEntryPath: "/platforms/instagram/comments",
    });

    const flagOffDirectVisit = visibleNav(
      navTree,
      { ...engageOnlyFlags, commentManager: false },
      { ...nonAdmin, activePathname: "/platforms/instagram/comments" },
    );
    expect(flagOffDirectVisit.map((ws) => ws.id)).toEqual(["all", "setup"]);
  });

  it("resolves Engage section and entry labels in both English and Arabic via i18next", () => {
    const enNav = buildNavTree((key, fallback) => i18next.getFixedT("en", "nav")(key, fallback));
    const arTranslatedNav = buildNavTree((key, fallback) => i18next.getFixedT("ar", "nav")(key, fallback));

    const fbEn = workspace(enNav, "facebook");
    const fbEnEngage = fbEn.sections.find((s) => s.id === "facebook-engage");
    expect(fbEnEngage?.label).toBe("Engage");
    expect(fbEnEngage?.entries.map((e) => e.label)).toEqual(["Inbox", "Comments", "Agent Setup"]);

    const fbAr = workspace(arTranslatedNav, "facebook");
    const fbArEngage = fbAr.sections.find((s) => s.id === "facebook-engage");
    expect(fbArEngage?.label).toBeTruthy();
    expect(fbArEngage?.label).not.toBe("sidebar.engage");
    for (const entry of fbArEngage?.entries ?? []) {
      expect(entry.label).toBeTruthy();
      expect(entry.label).not.toBe(entry.labelKey);
    }
  });

  it("shows YouTube Comments only when both commentManager and youtubeComments are on", () => {
    const withYoutubeConnected: NavContext = {
      ...nonAdmin,
      connectedPlatforms: new Set(["youtube"]),
    };
    expect(
      pathsOf(visibleNav(navTree, { ...DEFAULT_FLAGS, commentManager: true, youtubeComments: false }, withYoutubeConnected)),
    ).not.toContain("/platforms/youtube/comments");
    expect(
      pathsOf(visibleNav(navTree, { ...DEFAULT_FLAGS, commentManager: false, youtubeComments: true }, withYoutubeConnected)),
    ).not.toContain("/platforms/youtube/comments");
    expect(
      pathsOf(visibleNav(navTree, { ...DEFAULT_FLAGS, commentManager: true, youtubeComments: true }, withYoutubeConnected)),
    ).toContain("/platforms/youtube/comments");
  });

  it("gives each supported platform workspace its engagement entries while keeping TikTok to Overview and Insights", () => {
    const fullVisible = visibleNav(navTree, allFlagsEnabled(), nonAdmin);

    expect(pathsOf([workspace(fullVisible, "facebook")])).toEqual([
      "/platforms/facebook",
      "/messaging/facebook",
      "/platforms/facebook/comments",
      "/platforms/facebook/agent",
      "/analytics/facebook",
      "/ad-manager",
      "/ad-analytics",
      "/leads-crm",
    ]);
    expect(pathsOf([workspace(fullVisible, "instagram")])).toEqual([
      "/platforms/instagram",
      "/messaging/instagram",
      "/platforms/instagram/comments",
      "/platforms/instagram/agent",
      "/analytics/instagram",
    ]);
    expect(pathsOf([workspace(fullVisible, "threads")])).toEqual([
      "/platforms/threads",
      "/messaging/thread",
      "/platforms/threads/agent",
      "/analytics/threads",
    ]);
    expect(pathsOf([workspace(fullVisible, "tiktok")])).toEqual([
      "/platforms/tiktok",
      "/analytics/tiktok",
    ]);
    expect(pathsOf([workspace(fullVisible, "youtube")])).toEqual([
      "/platforms/youtube",
      "/youtube",
      "/platforms/youtube/comments",
      "/platforms/youtube/agent",
      "/analytics/youtube",
      "/youtube/benchmark",
    ]);
    expect(pathsOf([workspace(fullVisible, "whatsapp")])).toEqual([
      "/platforms/whatsapp",
      "/messaging/whatsapp/conversations",
      "/platforms/whatsapp/agent",
      "/messaging/whatsapp",
      "/messaging/whatsapp/pipelines",
      "/messaging/whatsapp/agents",
      "/messaging/whatsapp/analytics",
      "/messaging/whatsapp/response-stats",
      "/messaging/whatsapp/contacts",
      "/messaging/whatsapp/templates",
      "/messaging/whatsapp/quick-replies",
      "/messaging/whatsapp/broadcasts",
      "/messaging/whatsapp/scheduled",
      "/messaging/whatsapp/catalog",
      "/whatsapp-shop",
      "/messaging/whatsapp/setup",
      "/messaging/whatsapp/profile",
      "/messaging/whatsapp/docs",
    ]);

    // Shared Workspace overview pages stay in All
    const allPaths = pathsOf([workspace(fullVisible, "all")]);
    expect(allPaths).toContain("/messaging");
    expect(allPaths).toContain("/comments");
    expect(allPaths).toContain("/automation/agents?platform=facebook");
  });

  it("keeps VISIBILITY_FLAG_KEYS dark for admins when the effective flag is off", () => {
    const effectiveAdminFlags: FeatureFlags = {
      ...allFlagsEnabled(),
      commentWorkflow: false,
      analyticsYoutube: false,
      youtubeBenchmark: false,
      youtubeComments: false,
    };

    const visiblePaths = pathsOf(visibleNav(navTree, effectiveAdminFlags, admin));

    expect(visiblePaths).not.toContain("/automation/comment-workflow");
    expect(visiblePaths).not.toContain("/analytics/youtube");
    expect(visiblePaths).not.toContain("/youtube/benchmark");
    expect(visiblePaths).not.toContain("/platforms/youtube/comments");
    expect(visiblePaths).not.toContain("/platforms/youtube/agent");
  });

  it("keeps AI Credits for non-admins and Settings for both in Setup", () => {
    const nonAdminSetup = workspace(visibleNav(navTree, DEFAULT_FLAGS, nonAdmin), "setup");
    const adminSetup = workspace(visibleNav(navTree, DEFAULT_FLAGS, admin), "setup");

    expect(pathsOf([nonAdminSetup])).toContain("/credits");
    expect(pathsOf([nonAdminSetup])).toContain("/settings");

    expect(pathsOf([adminSetup])).not.toContain("/credits");
    expect(pathsOf([adminSetup])).toContain("/settings");
  });

  it("keeps Canvas for admins, hides it while flags load for non-admins, and follows the flag once loaded", () => {
    const canvasOn: FeatureFlags = { ...DEFAULT_FLAGS, canvas: true };

    expect(pathsOf(visibleNav(navTree, DEFAULT_FLAGS, nonAdmin))).not.toContain("/canvas");
    expect(pathsOf(visibleNav(navTree, canvasOn, { isAdmin: false, flagsLoading: true }))).not.toContain("/canvas");
    expect(pathsOf(visibleNav(navTree, canvasOn, nonAdmin))).toContain("/canvas");
    expect(pathsOf(visibleNav(navTree, DEFAULT_FLAGS, admin))).toContain("/canvas");
  });

  it("resolves active workspace and entry across aliases, child routes, and nav-only-gated off routes", () => {
    const fullVisible = visibleNav(navTree, allFlagsEnabled(), nonAdmin);

    expect(resolveActiveNav("/profile", "", fullVisible)).toEqual({
      workspaceId: "setup",
      activeEntryPath: "/settings",
    });
    expect(resolveActiveNav("/whats-new/post-42", "", fullVisible)).toEqual({
      workspaceId: "setup",
      activeEntryPath: "/whats-new",
    });
    expect(resolveActiveNav("/analytics/instagram/performance", "", fullVisible)).toEqual({
      workspaceId: "instagram",
      activeEntryPath: "/analytics/instagram",
    });
    expect(resolveActiveNav("/brand-intelligence/post/p99", "", fullVisible)).toEqual({
      workspaceId: "instagram",
      activeEntryPath: "/analytics/instagram",
    });
    expect(resolveActiveNav("/messaging/whatsapp/setup", "?tab=webhooks", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/messaging/whatsapp/setup",
    });
    expect(resolveActiveNav("/messaging/whatsapp", "?tab=webhooks", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/messaging/whatsapp/setup",
    });
    expect(resolveActiveNav("/messaging/whatsapp", "?tab=contacts", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/messaging/whatsapp/contacts",
    });
    expect(resolveActiveNav("/messaging/whatsapp/webhooks", "", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/messaging/whatsapp/setup",
    });
    expect(resolveActiveNav("/messaging/whatsapp/auto-replies", "", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/platforms/whatsapp/agent",
    });
    expect(resolveActiveNav("/messaging/whatsapp/automation", "", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/platforms/whatsapp/agent",
    });
    expect(resolveActiveNav("/messaging/whatsapp/ai-agent", "", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/platforms/whatsapp/agent",
    });
    expect(resolveActiveNav("/messaging/whatsapp/ai-agent/tools", "", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/platforms/whatsapp/agent",
    });
    for (const slug of whatsappSectionSlugs) {
      const innerPath = whatsappSectionRoute(slug);
      expect(resolveActiveNav(innerPath, "", fullVisible)).toEqual({
        workspaceId: "whatsapp",
        activeEntryPath: innerPath,
      });
    }
    expect(resolveActiveNav("/automation/agents", "?platform=whatsapp&surface=dms&tab=tools", fullVisible)).toEqual({
      workspaceId: "all",
      activeEntryPath: "/automation/agents?platform=facebook",
    });
    expect(resolveActiveNav("/Settings/", "", fullVisible)).toEqual({
      workspaceId: "setup",
      activeEntryPath: "/settings",
    });
    expect(resolveActiveNav("/messaging/facebook", "", fullVisible)).toEqual({
      workspaceId: "facebook",
      activeEntryPath: "/messaging/facebook",
    });
    expect(resolveActiveNav("/messaging/instagram", "", fullVisible)).toEqual({
      workspaceId: "instagram",
      activeEntryPath: "/messaging/instagram",
    });
    expect(resolveActiveNav("/platforms/facebook/comments", "", fullVisible)).toEqual({
      workspaceId: "facebook",
      activeEntryPath: "/platforms/facebook/comments",
    });
    expect(resolveActiveNav("/platforms/facebook/agent", "?tab=knowledge", fullVisible)).toEqual({
      workspaceId: "facebook",
      activeEntryPath: "/platforms/facebook/agent",
    });
    expect(resolveActiveNav("/platforms/instagram/comments", "", fullVisible)).toEqual({
      workspaceId: "instagram",
      activeEntryPath: "/platforms/instagram/comments",
    });
    expect(resolveActiveNav("/platforms/instagram/agent", "", fullVisible)).toEqual({
      workspaceId: "instagram",
      activeEntryPath: "/platforms/instagram/agent",
    });
    expect(resolveActiveNav("/platforms/threads/agent", "", fullVisible)).toEqual({
      workspaceId: "threads",
      activeEntryPath: "/platforms/threads/agent",
    });
    expect(resolveActiveNav("/platforms/youtube/comments", "", fullVisible)).toEqual({
      workspaceId: "youtube",
      activeEntryPath: "/platforms/youtube/comments",
    });
    expect(resolveActiveNav("/platforms/youtube/agent", "", fullVisible)).toEqual({
      workspaceId: "youtube",
      activeEntryPath: "/platforms/youtube/agent",
    });
    expect(resolveActiveNav("/platforms/whatsapp/agent", "", fullVisible)).toEqual({
      workspaceId: "whatsapp",
      activeEntryPath: "/platforms/whatsapp/agent",
    });
    expect(activePlatformOverviewWorkspaceId("/Platforms/TikTok/")).toBe("tiktok");

    // Nav-only-gated route with flag off falls back to "all" with no current entry (spec §9.2)
    const defaultVisible = visibleNav(navTree, DEFAULT_FLAGS, {
      ...nonAdmin,
      connectedPlatforms: new Set(["instagram"]),
    });
    expect(resolveActiveNav("/analytics/instagram", "", defaultVisible)).toEqual({
      workspaceId: "all",
      activeEntryPath: null,
    });
    expect(resolveActiveNav("/canvas", "", defaultVisible)).toEqual({
      workspaceId: "all",
      activeEntryPath: null,
    });
  });

  it("folds WhatsApp's inner entries under Chats, Contacts, Messaging, and Setup while keeping Overview and Engage", () => {
    const enNav = buildNavTree((key, fallback) => i18next.getFixedT("en", "nav")(key, fallback));
    const arTranslatedNav = buildNavTree((key, fallback) => i18next.getFixedT("ar", "nav")(key, fallback));

    const waEn = workspace(enNav, "whatsapp");
    expect(waEn.sections.map((section) => section.label)).toEqual([
      "Overview",
      "Engage",
      "Chats",
      "Contacts",
      "Messaging",
      "Setup",
    ]);
    const contactsSectionEn = waEn.sections.find((section) => section.id === "whatsapp-contacts");
    expect(contactsSectionEn?.entries.map((entry) => entry.path)).toEqual(["/messaging/whatsapp/contacts"]);
    expect(contactsSectionEn?.entries.map((entry) => entry.label)).toEqual(["Contact List"]);

    for (const section of waEn.sections) {
      if (section.entries.length === 1) {
        expect(section.entries[0].label).not.toBe(section.label);
      }
    }

    const waAr = workspace(arTranslatedNav, "whatsapp");
    expect(waAr.sections.map((section) => section.id)).toEqual([
      "whatsapp-overview",
      "whatsapp-engage",
      "whatsapp-chats",
      "whatsapp-contacts",
      "whatsapp-messaging",
      "whatsapp-setup",
    ]);
    for (const section of waAr.sections) {
      expect(section.label).toBeTruthy();
      expect(section.label).not.toBe(section.labelKey);
      if (section.entries.length === 1) {
        expect(section.entries[0].label).not.toBe(section.label);
      }
      for (const entry of section.entries) {
        expect(entry.label).toBeTruthy();
        expect(entry.label).not.toBe(entry.labelKey);
      }
    }

    // Every canonical waNav slug and ?tab= target maps to an entry in the WhatsApp workspace.
    const waPaths = pathsOf([waEn]);
    const waPathSet = new Set(waPaths);
    for (const slug of whatsappSectionSlugs) {
      const route = whatsappSectionRoute(slug);
      expect(waPathSet.has(route)).toBe(true);
      const legacyTarget = whatsappLegacyTabTarget(slug);
      if (legacyTarget) {
        expect(waPathSet.has(legacyTarget.split("?")[0])).toBe(true);
      }
    }

    // Inbox and Agent Setup stay in Engage without duplicating /messaging/whatsapp/conversations or /platforms/whatsapp/agent.
    expect(waPaths.filter((p) => p === "/messaging/whatsapp/conversations")).toHaveLength(1);
    expect(waPaths.filter((p) => p === "/platforms/whatsapp/agent")).toHaveLength(1);
  });

  it("keeps the WhatsApp workspace and Agent Setup entry current while flags load on legacy WhatsApp routes", () => {
    for (const legacyPath of [
      "/messaging/whatsapp/auto-replies",
      "/messaging/whatsapp/automation",
      "/messaging/whatsapp/ai-agent",
      "/messaging/whatsapp/ai-agent/tools",
    ]) {
      const loadingVisible = visibleNav(navTree, DEFAULT_FLAGS, {
        ...nonAdmin,
        flagsLoading: true,
        activePathname: legacyPath,
      });
      expect(loadingVisible.map((ws) => ws.id)).toContain("whatsapp");
      expect(resolveActiveNav(legacyPath, "", loadingVisible)).toEqual({
        workspaceId: "whatsapp",
        activeEntryPath: "/platforms/whatsapp/agent",
      });
    }
  });
});
