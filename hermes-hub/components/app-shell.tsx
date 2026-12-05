"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname, useSearchParams } from "next/navigation";
import {
  Brain,
  BookOpenCheck,
  Briefcase,
  Building2,
  Cable,
  CircleUserRound,
  Globe2,
  Headphones,
  Inbox,
  KanbanSquare,
  Activity,
  Menu,
  MessageSquareText,
  MoonStar,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Repeat2,
  Settings2,
  Sun,
  X,
} from "lucide-react";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Toaster } from "sonner";
import { NavApprovalBadge } from "@/components/nav-approval-badge";
import { NavAttentionBadge } from "@/components/nav-attention-badge";
import { NavTasksBadge } from "@/components/nav-tasks-badge";
import { NotificationBell } from "@/components/notification-bell";
import { PreviewVariantSwitcher } from "@/components/preview-variant-switcher";
import type { PreviewVariant } from "@/lib/hermes/preview-variants";
import { AmbientBackground } from "@/components/ambient-background";
import { WorkspaceNavigationDialog, type WorkspaceDestination } from "@/components/workspace-navigation-dialog";

type ThemeName = "light" | "dark";
const THEME_STORAGE_KEY = "hermes-theme";
const SIDEBAR_STORAGE_KEY = "saad-sidebar-compact";

type NavigationItem = {
  href: string;
  label: string;
  icon: typeof MessageSquareText;
  matches?: string[];
  /**
   * Ask Stack and My Saad are the same route separated by `?workspace=`, and
   * `usePathname()` does not include the query — so without this both entries
   * would light up at once. When set, the item is active only while the current
   * `workspace` param equals it.
   */
  workspace?: "company" | "personal";
};

const onboardingNavigation: NavigationItem[] = [
  { href: "/home", label: "Ask Stack", icon: MessageSquareText },
  { href: "/my-saad", label: "Set up My Saad", icon: CircleUserRound },
];

const workspaceNavigation: NavigationItem[] = [
  // Three peer surfaces, layered: company chat → personal chat → the agent
  // directory. Company and personal are separate trust domains, so they stay
  // separate entries; `/my-saad` matches here because it redirects to this
  // exact URL once the personal runtime is ready.
  { href: "/home", label: "Ask Stack", icon: MessageSquareText, workspace: "company" },
  {
    href: "/home?workspace=personal",
    label: "My Saad",
    icon: CircleUserRound,
    matches: ["/my-saad"],
    workspace: "personal",
  },
  { href: "/memory", label: "Memory", icon: Brain, matches: ["/memory"] },
  { href: "/agents", label: "Agents", icon: Network },
  // `/office` used to redirect into the agent directory, so it was folded in as
  // a `matches` alias with nothing linking to it. It is now the embedded 3D
  // office (a real surface, not a query-shape variant of Agents), so it gets its
  // own entry — otherwise the only way in is typing the URL.
  //
  // One entry, company mode. The office also runs as `?workspace=personal`
  // (mirroring /home), but unlike Ask Stack / My Saad there is no distinct
  // personal-office identity to name a second entry after — the personal
  // office is reached from within My Saad (its Office link and "Open in
  // Office" buttons carry the workspace param).
  { href: "/office", label: "Office", icon: Building2 },
];

// The agent workflow: what agents are working on right now.
const workNavigation: NavigationItem[] = [
  { href: "/tasks", label: "Tasks", icon: KanbanSquare },
];

// Job Hunt is a personal-domain surface, but it belongs beside Tasks rather
// than under My Saad: it is a board of autonomous work in flight, which is
// exactly what that section is. It is invitation-only while it rolls out, so
// it is a separate list the shell appends when the viewer is on the allowlist
// — the page and its routes 404 for everyone else.
const jobHuntNavigation: NavigationItem[] = [
  { href: "/job-hunt", label: "Job Hunt", icon: Briefcase },
];

// Support surfaces customer PII and can run production analysis, so it is
// gated to admins server-side; the nav entry follows the same gate.
const supportNavigation: NavigationItem[] = [
  { href: "/support", label: "Support", icon: Headphones },
];

// Everything the workspace is configured with: connections and messaging
// surfaces, approved company knowledge, and account-level settings.
const manageNavigation: NavigationItem[] = [
  { href: "/connections", label: "Connections", icon: Cable },
  { href: "/browser", label: "Browser", icon: Globe2 },
  { href: "/knowledge", label: "Knowledge", icon: BookOpenCheck },
  { href: "/settings", label: "Settings", icon: Settings2 },
];

// The Learning review inbox — where operators approve, revise, or reject
// proposed company knowledge. Operator-capability only.
const operatorNavigation: NavigationItem[] = [
  { href: "/learning", label: "Review inbox", icon: Inbox },
];

// Operations is admin-only: the health board and the architecture reference
// are read-only operational surfaces, and the pages are gated the same way
// server-side (app/(hub)/system/* → 404 for non-admins).
const operationsNavigation: NavigationItem[] = [
  { href: "/system", label: "System", icon: Activity, matches: ["/system/architecture"] },
];


/* `usePathname()` carries no query string, and Ask Stack / My Saad are the same
 * route separated by `?workspace=`. Reading the query means useSearchParams,
 * which opts a page out of static prerendering unless it sits under a Suspense
 * boundary — and this shell wraps every page, including static ones like
 * /agents/new. Isolating the reader here keeps the rest of the tree
 * prerenderable; the fallback renders the same links with nothing highlighted,
 * so the sidebar never flashes empty. */
function ActiveNavigationLinks({
  items,
  onNavigate,
}: {
  items: NavigationItem[];
  onNavigate: () => void;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  return (
    <NavigationLinks
      items={items}
      onNavigate={onNavigate}
      isActive={(item) => (item.workspace
        // Absent `workspace` means company, matching the server default in
        // app/(hub)/home/page.tsx.
        ? (pathname === "/home" && (searchParams.get("workspace") ?? "company") === item.workspace)
          || Boolean(item.matches?.includes(pathname))
        : pathname === item.href || pathname.startsWith(`${item.href}/`) || Boolean(item.matches?.includes(pathname)))}
    />
  );
}

function NavigationLinks({
  items,
  onNavigate,
  isActive,
}: {
  items: NavigationItem[];
  onNavigate: () => void;
  isActive?: (item: NavigationItem) => boolean;
}) {
  return (
    <>
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <Link
            aria-label={item.label}
            title={item.label}
            aria-current={isActive?.(item) ? "page" : undefined}
            key={item.href}
            href={item.href}
            className="nav-link"
            data-active={isActive?.(item) ?? false}
            onClick={onNavigate}
          >
            <Icon aria-hidden="true" strokeWidth={1.7} />
            <span className="nav-label">{item.label}</span>
            {item.href === "/agents" ? <NavAttentionBadge /> : null}
            {item.href === "/tasks" ? <NavTasksBadge /> : null}
            {item.workspace === "personal" ? <NavApprovalBadge /> : null}
          </Link>
        );
      })}
    </>
  );
}

/** Maps the legacy "warm"/"sage" localStorage values to "light"/"dark". */
function migrateStoredTheme(stored: string | null): ThemeName | null {
  if (stored === "light" || stored === "dark") return stored;
  if (stored === "warm") return "light";
  if (stored === "sage") return "dark";
  return null;
}

export function AppShell({
  children,
  previewMode,
  previewVariant,
  viewer,
}: {
  children: React.ReactNode;
  previewMode: boolean;
  previewVariant: PreviewVariant | null;
  viewer: {
    displayName: string;
    email: string;
    personalSaadName: string;
    personalSaadReady: boolean;
    role?: "employee" | "admin" | "security_admin";
    isOperator?: boolean;
    jobHuntEnabled?: boolean;
  };
}) {
  const pathname = usePathname();
  // Chat routes render full-bleed — no topbar, no page padding, the transcript
  // owns the viewport. /home is My Saad / Ask Stack; an agent's detail page is
  // the same chat surface scoped to one agent, so it gets the same treatment.
  const pathSegments = pathname.split("/").filter(Boolean);
  const isAgentChatRoute =
    pathSegments[0] === "agents" && pathSegments.length === 2 && !["new", "rooms"].includes(pathSegments[1]);
  const isChatRoute = pathname === "/home" || isAgentChatRoute;
  const navigation = useMemo(() => {
    const items = viewer.personalSaadReady ? workspaceNavigation : onboardingNavigation;
    return items.map((item) =>
      item.href === "/home?workspace=personal"
        ? { ...item, label: viewer.personalSaadName || "My Saad" }
        : item,
    );
  }, [viewer.personalSaadName, viewer.personalSaadReady]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCompact, setSidebarCompact] = useState(false);
  const [theme, setTheme] = useState<ThemeName>("light");
  const sidebarRef = useRef<HTMLElement>(null);
  const closeSidebar = () => setSidebarOpen(false);
  const isAdmin = viewer.role === "admin" || viewer.role === "security_admin";
  const destinations: WorkspaceDestination[] = [
    ...navigation.map((item) => ({ ...item, group: "Workspace", description: item.workspace === "personal" ? "Your personal assistant and approvals" : item.href === "/home" ? "Ask your company assistant" : item.href === "/agents" ? "People, agents and their work" : item.href === "/memory" ? "What your assistant knows about you" : item.href === "/office" ? "See your agents at work" : "Set up your personal assistant" })),
    ...workNavigation.map((item) => ({ ...item, group: "Work", description: "Track progress, results and waiting work" })),
    { href: "/tasks?view=routines", label: "Routines", icon: Repeat2, group: "Work", description: "Repeated work and run history" },
    ...(viewer.jobHuntEnabled ? jobHuntNavigation.map((item) => ({ ...item, group: "Work", description: "Manage your job search" })) : []),
    ...(isAdmin ? supportNavigation.map((item) => ({ ...item, group: "Work", description: "Customer issues, diagnosis and reply drafts" })) : []),
    ...(isAdmin ? operationsNavigation.map((item) => ({ ...item, group: "Operations", description: "Service health and architecture" })) : []),
    ...manageNavigation.map((item) => ({ ...item, group: "Manage", description: item.href === "/connections" ? "Connected apps, models and channels" : item.href === "/browser" ? "Browser sessions and saved accounts" : item.href === "/knowledge" ? "Search approved company knowledge" : "Profile, preferences and workspace access" })),
    ...(viewer.isOperator ? operatorNavigation.map((item) => ({ ...item, group: "Manage", description: "Review proposed company knowledge" })) : []),
  ];
  const pageDestination = destinations.find((item) => item.href === pathname)
    ?? destinations.find((item) => !item.href.includes("?") && pathname.startsWith(`${item.href}/`));
  const pageContext = pageDestination?.label ?? ({ "/notifications": "Notifications", "/activity": "Activity", "/company-settings": "Company settings", "/projects": "Shared project" }[pathname] ?? "Workspace");

  useEffect(() => {
    let stored: string | null = null;
    try { stored = window.localStorage.getItem(THEME_STORAGE_KEY); } catch { /* Browser storage may be unavailable. */ }
    try {
      // Browser preference is read after hydration so server and first client render agree.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSidebarCompact(window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true");
    } catch { /* Expanded navigation remains available without storage. */ }
    const migrated = migrateStoredTheme(stored);
    const resolved: ThemeName =
      migrated ?? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    document.documentElement.dataset.theme = resolved;
    // The theme is browser-only (localStorage + matchMedia) and already applied
    // pre-paint by the inline script in app/layout.tsx; this one-time sync just
    // brings React state in line with the DOM so the toggle icon and the
    // <Toaster theme> prop reflect it. Rendering it directly during the initial
    // render (instead of an effect) would read localStorage during SSR-unsafe
    // render and risk a hydration mismatch on the toggle icon.
    setTheme(resolved);
    // Persist the migrated/resolved value so future loads (including the
    // before-paint inline script in app/layout.tsx) read a clean value.
    try { window.localStorage.setItem(THEME_STORAGE_KEY, resolved); } catch { /* Theme still applies for this visit. */ }

    const url = new URL(window.location.href);
    if (!url.searchParams.has("code")) return;

    url.searchParams.delete("code");
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, []);

  useEffect(() => {
    const breakpoint = window.matchMedia("(max-width: 940px)");
    // A mobile drawer must not keep the desktop document scroll-locked after resize.
    const closeOnBreakpointChange = () => setSidebarOpen(false);
    breakpoint.addEventListener("change", closeOnBreakpointChange);
    return () => breakpoint.removeEventListener("change", closeOnBreakpointChange);
  }, []);

  useEffect(() => {
    if (!sidebarOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const sidebar = sidebarRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    sidebar?.querySelector<HTMLElement>(".sidebar-close")?.focus();
    function handleKey(event: KeyboardEvent) {
      // The search dialog owns focus and Escape while it is above mobile navigation.
      if (document.querySelector(".workspace-search-dialog")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSidebarOpen(false);
        return;
      }
      if (event.key !== "Tab" || !sidebar) return;
      const controls = Array.from(sidebar.querySelectorAll<HTMLElement>('a[href], button:not([disabled])'))
        .filter((element) => element.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first?.focus();
      }
    }
    document.addEventListener("keydown", handleKey, true);
    return () => {
      document.removeEventListener("keydown", handleKey, true);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected && previousFocus.getClientRects().length > 0) previousFocus.focus();
      else document.getElementById("main-content")?.focus({ preventScroll: true });
    };
  }, [sidebarOpen]);

  function toggleTheme() {
    const nextTheme: ThemeName = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = nextTheme;
    try { window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme); } catch { /* Theme still applies for this visit. */ }
    setTheme(nextTheme);
  }

  function toggleSidebar() {
    const next = !sidebarCompact;
    setSidebarCompact(next);
    try { window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next)); } catch { /* This visit still uses the chosen layout. */ }
  }

  const initials = viewer.displayName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("") || "H";

  return (
    <>
      <a className="skip-link" href="#main-content">Skip to Content</a>
      <AmbientBackground />
      <Toaster richColors position="top-center" theme={theme} />
      {/* Fixed rather than inside .topbar: the chat routes hide the topbar
          entirely, and that is exactly where the switcher lands after use. */}
      {previewMode && previewVariant ? <PreviewVariantSwitcher variant={previewVariant} /> : null}
      <div className="app-layout" data-sidebar-compact={sidebarCompact}>
        <button
          aria-label="Dismiss navigation"
          className="sidebar-backdrop"
          data-open={sidebarOpen}
          onClick={() => setSidebarOpen(false)}
          type="button"
        />
        <aside ref={sidebarRef} aria-label="Workspace navigation" className="sidebar" data-open={sidebarOpen} id="workspace-sidebar">
          <div className="sidebar-head">
            <Link href="/home" className="brand" aria-label="Saad home" onClick={() => setSidebarOpen(false)}>
              <span className="brand-mark"><Image src="/images/saad/saad-welcome-kufi.png" alt="" width={54} height={54} priority /></span>
              <span className="brand-copy">
                <span className="brand-name">Saad</span>
                <span className="brand-label" style={{ display: "block" }}>Stack workspace</span>
              </span>
            </Link>
            <button aria-label="Close navigation" className="icon-button sidebar-close" onClick={() => setSidebarOpen(false)} type="button">
              <X aria-hidden="true" size={18} />
            </button>
            <button className="sidebar-collapse" aria-label={sidebarCompact ? "Expand sidebar" : "Collapse sidebar"} title={sidebarCompact ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!sidebarCompact} onClick={toggleSidebar} type="button">
              {sidebarCompact ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}
            </button>
          </div>

          <WorkspaceNavigationDialog destinations={destinations} onNavigate={closeSidebar} />

          <nav className="nav-list" aria-label="Main navigation">
            <span className="nav-section-label">Workspace</span>
            <Suspense fallback={<NavigationLinks items={navigation} onNavigate={closeSidebar} />}>
              <ActiveNavigationLinks items={navigation} onNavigate={closeSidebar} />
            </Suspense>
            {/* Work and Manage are company-relevant regardless of whether My Saad
                is provisioned — a company employee still reviews approvals, reads
                the board, and uses company knowledge. */}
            <span className="nav-section-label">Work</span>
            <Suspense fallback={<NavigationLinks items={workNavigation} onNavigate={closeSidebar} />}>
              <ActiveNavigationLinks items={workNavigation} onNavigate={closeSidebar} />
            </Suspense>
            {viewer.jobHuntEnabled ? (
              <Suspense fallback={<NavigationLinks items={jobHuntNavigation} onNavigate={closeSidebar} />}>
                <ActiveNavigationLinks items={jobHuntNavigation} onNavigate={closeSidebar} />
              </Suspense>
            ) : null}
            {viewer.role === "admin" || viewer.role === "security_admin" ? (
              <Suspense fallback={<NavigationLinks items={supportNavigation} onNavigate={closeSidebar} />}>
                <ActiveNavigationLinks items={supportNavigation} onNavigate={closeSidebar} />
              </Suspense>
            ) : null}
            {isAdmin ? (
              <>
                <span className="nav-section-label">Operations</span>
                <Suspense fallback={<NavigationLinks items={operationsNavigation} onNavigate={closeSidebar} />}>
                  <ActiveNavigationLinks items={operationsNavigation} onNavigate={closeSidebar} />
                </Suspense>
              </>
            ) : null}
            <span className="nav-section-label">Manage</span>
            <Suspense fallback={<NavigationLinks items={manageNavigation} onNavigate={closeSidebar} />}>
              <ActiveNavigationLinks items={manageNavigation} onNavigate={closeSidebar} />
            </Suspense>
          </nav>

          <div className="sidebar-footer">
            {viewer.isOperator ? (
              <nav aria-label="Review navigation">
                <Suspense fallback={<NavigationLinks items={operatorNavigation} onNavigate={closeSidebar} />}>
                  <ActiveNavigationLinks items={operatorNavigation} onNavigate={closeSidebar} />
                </Suspense>
              </nav>
            ) : null}
            <Link className="profile-card" href="/settings" aria-label={`Settings for ${viewer.displayName}`} onClick={() => setSidebarOpen(false)}>
              <div className="avatar">{initials}</div>
              <div className="profile-copy">
                <div className="profile-name">{viewer.displayName}</div>
                <div className="profile-meta">{viewer.email}</div>
              </div>
              <Settings2 aria-hidden="true" size={16} className="faint" />
            </Link>
          </div>
        </aside>

        <main className="main-shell" data-chat={isChatRoute} id="main-content" tabIndex={-1}>
          <header className="topbar">
            <div className="topbar-context">
              <button
                aria-controls="workspace-sidebar"
                aria-expanded={sidebarOpen}
                aria-label="Open navigation"
                className="icon-button sidebar-trigger"
                onClick={() => setSidebarOpen(true)}
                type="button"
              >
                <Menu aria-hidden="true" size={19} />
              </button>
              <Link className="mobile-brand" href="/home" onClick={() => setSidebarOpen(false)}>Saad</Link>
              {previewMode ? (
                <span className="preview-pill">UI preview · Supabase not connected</span>
              ) : (
                <nav className="page-breadcrumb" aria-label="Breadcrumb"><Link href="/home">Workspace</Link><span aria-hidden="true">/</span><span aria-current="page">{pageContext}</span></nav>
              )}
            </div>
            <div className="top-actions">
              {/* The rail's Hub surface: works with or without Slack connected. */}
              {viewer.personalSaadReady && !previewMode ? <NotificationBell /> : null}
              <Link className="icon-button" href="/settings" aria-label="Workspace settings" title="Settings">
                <Settings2 aria-hidden="true" size={17} />
              </Link>
              <button
                className="icon-button"
                onClick={toggleTheme}
                aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              >
                {theme === "dark" ? <Sun aria-hidden="true" size={17} /> : <MoonStar aria-hidden="true" size={17} />}
              </button>
            </div>
          </header>

          <div className="route-transition" data-chat={isChatRoute}>
            {children}
          </div>
        </main>
      </div>
    </>
  );
}
