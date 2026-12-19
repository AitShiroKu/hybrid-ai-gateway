import { useEffect, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  CreditCard,
  KeyRound,
  Layers,
  LogOut,
  Menu,
  Moon,
  Network,
  ScrollText,
  Server,
  ShieldCheck,
  Sun,
  TerminalSquare,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { useAuth } from "../lib/auth";
import { useTheme } from "../lib/theme";
import { api, subscribeApiOffline } from "../lib/api";
import { cn } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Banner } from "./ui/toast";

interface NavItem {
  to: string;
  label: string;
  icon: typeof Activity;
  end?: boolean;
}

const WORKSPACE_NAV: NavItem[] = [
  { to: "/", label: "Overview", icon: Activity, end: true },
  { to: "/keys", label: "API Keys", icon: KeyRound },
  { to: "/setup", label: "Agent Setup", icon: TerminalSquare },
  { to: "/billing", label: "Billing & Top-Up", icon: CreditCard },
  { to: "/logs", label: "Logs & Usage", icon: ScrollText },
];

const ADMIN_NAV: NavItem[] = [
  { to: "/admin/pools", label: "Smart Pools", icon: Layers },
  { to: "/admin/accounts", label: "Upstream Accounts", icon: Server },
  { to: "/admin/proxies", label: "Proxies", icon: Network },
  { to: "/admin/turn-guard", label: "Turn-Guard", icon: ShieldCheck },
];

function roleBadgeVariant(role: string): "accent" | "info" | "default" | "secondary" {
  switch (role) {
    case "owner":
      return "accent";
    case "admin":
      return "info";
    case "member":
      return "default";
    default:
      return "secondary";
  }
}

export function Layout({ children }: { children: ReactNode }) {
  const { user, activeTeam, isAdmin, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [offlineMsg, setOfflineMsg] = useState<string | null>(null);
  const [healthStatus, setHealthStatus] = useState<"ok" | "degraded" | "offline" | "checking">(
    "checking",
  );

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    return subscribeApiOffline((offline, msg) => {
      if (offline) {
        setOfflineMsg(msg ?? "Control Plane unreachable.");
        setHealthStatus("offline");
      } else {
        setOfflineMsg(null);
        setHealthStatus("ok");
      }
    });
  }, []);

  useEffect(() => {
    let active = true;
    const probe = async () => {
      try {
        const res = await api.health();
        if (!active) return;
        setHealthStatus(res.status === "ok" ? "ok" : "degraded");
        setOfflineMsg(null);
      } catch {
        if (!active) return;
        setHealthStatus("offline");
      }
    };
    void probe();
    return () => {
      active = false;
    };
  }, []);

  const handleLogout = () => {
    logout();
    navigate("/login");
  };

  const renderSidebarBody = () => (
    <div className="flex h-full flex-col">
      {/* Brand header */}
      <div className="flex h-14 items-center justify-between border-b border-border px-4">
        <NavLink to="/" className="flex items-center gap-2.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 border border-accent/35 text-accent">
            <Zap className="h-4 w-4" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight text-foreground">
              Hybrid AI Gateway
            </div>
            <div className="text-[10px] font-mono uppercase tracking-widest text-subtle">
              Control Console
            </div>
          </div>
        </NavLink>
        <button
          type="button"
          onClick={() => setMobileOpen(false)}
          className="rounded-md p-1 text-subtle hover:bg-surface-muted hover:text-foreground lg:hidden cursor-pointer"
          aria-label="Close navigation"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Team pill */}
      {activeTeam ? (
        <div className="mx-3 mt-3 rounded-lg border border-border bg-surface-muted/60 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-foreground">
              {activeTeam.name}
            </span>
            <Badge variant={roleBadgeVariant(activeTeam.role)} className="uppercase text-[10px]">
              {activeTeam.role}
            </Badge>
          </div>
          <div className="mt-0.5 truncate font-mono text-[10px] text-subtle">
            {activeTeam.slug}
          </div>
        </div>
      ) : null}

      {/* Navigation */}
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        <div className="space-y-1">
          <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-widest text-subtle">
            Workspace
          </div>
          {WORKSPACE_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cn(
                    "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors",
                    isActive
                      ? "bg-accent-soft text-accent border border-accent/25"
                      : "text-muted hover:bg-surface-muted hover:text-foreground border border-transparent",
                  )
                }
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between px-2 pb-1">
            <span className="text-[10px] font-semibold uppercase tracking-widest text-subtle">
              Admin
            </span>
            {!isAdmin ? (
              <span className="text-[10px] text-subtle font-mono">restricted</span>
            ) : null}
          </div>
          {ADMIN_NAV.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  cn(
                    "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors",
                    isActive
                      ? "bg-accent-soft text-accent border border-accent/25"
                      : isAdmin
                        ? "text-muted hover:bg-surface-muted hover:text-foreground border border-transparent"
                        : "text-subtle hover:bg-surface-muted/50 hover:text-muted border border-transparent",
                  )
                }
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </div>
      </nav>

      {/* Footer status & user */}
      <div className="border-t border-border p-3 space-y-2.5">
        <div className="flex items-center justify-between rounded-md bg-surface-muted/50 px-2.5 py-1.5 text-[11px]">
          <span className="flex items-center gap-1.5 text-muted">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                healthStatus === "ok" && "bg-success",
                healthStatus === "degraded" && "bg-warning",
                healthStatus === "offline" && "bg-danger",
                healthStatus === "checking" && "bg-subtle animate-pulse",
              )}
            />
            Control Plane
          </span>
          <span className="font-mono text-[10px] uppercase text-subtle">
            {healthStatus}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 px-1">
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-foreground">
              {user?.name ?? "Operator"}
            </div>
            <div className="truncate text-[11px] text-subtle">{user?.email}</div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            >
              {theme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={handleLogout}
              aria-label="Sign out"
              title="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {/* Desktop sidebar */}
      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:flex lg:w-60 lg:flex-col border-r border-border bg-surface">
        {renderSidebarBody()}
      </aside>

      {/* Mobile drawer */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-[1px]"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative z-10 flex w-64 max-w-[82vw] flex-col border-r border-border bg-surface shadow-console-md">
            {renderSidebarBody()}
          </aside>
        </div>
      ) : null}

      {/* Main area */}
      <div className="flex min-w-0 flex-1 flex-col lg:pl-60">
        {/* Mobile topbar */}
        <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border bg-surface/90 px-4 backdrop-blur lg:hidden">
          <div className="flex items-center gap-2.5">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
            >
              <Menu className="h-5 w-5" />
            </Button>
            <div className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-accent" />
              <span className="text-sm font-semibold">Hybrid AI Gateway</span>
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            aria-label="Toggle theme"
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </Button>
        </header>

        <main className="mx-auto flex w-full max-w-[1400px] flex-1 flex-col gap-5 p-4 sm:p-6 lg:p-8">
          {offlineMsg ? (
            <Banner
              variant="warning"
              title="Backend API offline or unreachable"
              description={offlineMsg}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void api.health().catch(() => {});
                  }}
                >
                  <WifiOff className="h-3.5 w-3.5" />
                  Retry
                </Button>
              }
            />
          ) : null}
          {children}
        </main>
      </div>
    </div>
  );
}
