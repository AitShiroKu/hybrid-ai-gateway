import type { ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { Loader2, Lock } from "lucide-react";
import { useAuth } from "./lib/auth";
import { Layout } from "./components/Layout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./components/ui/card";
import { LoginPage } from "./pages/LoginPage";
import { RegisterPage } from "./pages/RegisterPage";
import { OverviewPage } from "./pages/OverviewPage";
import { KeysPage } from "./pages/KeysPage";
import { ClientSyncPage } from "./pages/ClientSyncPage";
import { BillingPage } from "./pages/BillingPage";
import { LogsPage } from "./pages/LogsPage";
import { PoolsPage } from "./pages/admin/PoolsPage";
import { AccountsPage } from "./pages/admin/AccountsPage";
import { ProxiesPage } from "./pages/admin/ProxiesPage";
import { TurnGuardPage } from "./pages/admin/TurnGuardPage";

function LoadingScreen() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background text-muted">
      <div className="flex items-center gap-2.5 text-sm">
        <Loader2 className="h-4 w-4 animate-spin text-accent" />
        <span>Loading console…</span>
      </div>
    </div>
  );
}

function ProtectedRoute({ children }: { children: ReactNode }) {
  const { isAuthenticated, loading } = useAuth();
  if (loading) return <LoadingScreen />;
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  return <Layout>{children}</Layout>;
}

function AdminRoute({ children }: { children: ReactNode }) {
  const { isAdmin, activeTeam } = useAuth();
  if (!isAdmin) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <Card className="max-w-md text-center">
          <CardHeader className="items-center">
            <div className="mb-2 flex h-11 w-11 items-center justify-center rounded-full border border-warning/35 bg-warning-soft text-warning">
              <Lock className="h-5 w-5" />
            </div>
            <CardTitle>Administrator access required</CardTitle>
            <CardDescription>
              Your current role (<span className="font-mono">{activeTeam?.role ?? "unknown"}</span>) cannot modify upstream pools, accounts, proxies, or Turn-Guard policies.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-xs text-subtle">
            Contact a workspace <span className="font-mono">owner</span> or <span className="font-mono">admin</span> to request elevated access.
          </CardContent>
        </Card>
      </div>
    );
  }
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />

      <Route
        path="/"
        element={
          <ProtectedRoute>
            <OverviewPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/keys"
        element={
          <ProtectedRoute>
            <KeysPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/setup"
        element={
          <ProtectedRoute>
            <ClientSyncPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/billing"
        element={
          <ProtectedRoute>
            <BillingPage />
          </ProtectedRoute>
        }
      />
      <Route
        path="/logs"
        element={
          <ProtectedRoute>
            <LogsPage />
          </ProtectedRoute>
        }
      />

      <Route
        path="/admin/pools"
        element={
          <ProtectedRoute>
            <AdminRoute>
              <PoolsPage />
            </AdminRoute>
          </ProtectedRoute>
        }
      />
      <Route
        path="/admin/accounts"
        element={
          <ProtectedRoute>
            <AdminRoute>
              <AccountsPage />
            </AdminRoute>
          </ProtectedRoute>
        }
      />
      <Route
        path="/admin/proxies"
        element={
          <ProtectedRoute>
            <AdminRoute>
              <ProxiesPage />
            </AdminRoute>
          </ProtectedRoute>
        }
      />
      <Route
        path="/admin/turn-guard"
        element={
          <ProtectedRoute>
            <AdminRoute>
              <TurnGuardPage />
            </AdminRoute>
          </ProtectedRoute>
        }
      />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
