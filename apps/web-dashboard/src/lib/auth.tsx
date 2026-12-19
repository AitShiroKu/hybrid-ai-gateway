import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { ROLE_RANK, type TeamRole } from "@gateway/shared-types/constants";
import { api, ApiError, getStoredToken, setStoredToken, subscribeUnauthorized } from "./api";
import type {
  LoginRequest,
  RegisterRequest,
  TeamMembershipSummary,
  UserSummary,
} from "./types";

interface AuthContextValue {
  user: UserSummary | null;
  activeTeam: TeamMembershipSummary | null;
  teams: TeamMembershipSummary[];
  token: string | null;
  loading: boolean;
  isAuthenticated: boolean;
  isAdmin: boolean;
  canWrite: boolean;
  hasRole: (minRole: TeamRole) => boolean;
  login: (input: LoginRequest) => Promise<void>;
  register: (input: RegisterRequest) => Promise<void>;
  logout: () => void;
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => getStoredToken());
  const [user, setUser] = useState<UserSummary | null>(null);
  const [activeTeam, setActiveTeam] = useState<TeamMembershipSummary | null>(null);
  const [teams, setTeams] = useState<TeamMembershipSummary[]>([]);
  const [loading, setLoading] = useState<boolean>(() => Boolean(getStoredToken()));

  const clearSession = useCallback(() => {
    setStoredToken(null);
    setToken(null);
    setUser(null);
    setActiveTeam(null);
    setTeams([]);
  }, []);

  const refreshMe = useCallback(async () => {
    const currentToken = getStoredToken();
    if (!currentToken) {
      clearSession();
      setLoading(false);
      return;
    }
    try {
      const me = await api.auth.me();
      setUser(me.user);
      setActiveTeam(me.active_team);
      setTeams(me.teams);
      setToken(currentToken);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
      }
    } finally {
      setLoading(false);
    }
  }, [clearSession]);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  useEffect(() => {
    return subscribeUnauthorized(() => {
      clearSession();
    });
  }, [clearSession]);

  const login = useCallback(async (input: LoginRequest) => {
    const res = await api.auth.login(input);
    setStoredToken(res.token);
    setToken(res.token);
    setUser(res.user);
    setTeams(res.teams);
    setActiveTeam(res.teams[0] ?? null);
  }, []);

  const register = useCallback(async (input: RegisterRequest) => {
    const res = await api.auth.register(input);
    setStoredToken(res.token);
    setToken(res.token);
    setUser(res.user);
    setTeams([res.team]);
    setActiveTeam(res.team);
  }, []);

  const logout = useCallback(() => {
    clearSession();
  }, [clearSession]);

  const hasRole = useCallback(
    (minRole: TeamRole): boolean => {
      if (!activeTeam) return false;
      return ROLE_RANK[activeTeam.role] >= ROLE_RANK[minRole];
    },
    [activeTeam],
  );

  const isAdmin = hasRole("admin");
  const canWrite = hasRole("member");

  return (
    <AuthContext.Provider
      value={{
        user,
        activeTeam,
        teams,
        token,
        loading,
        isAuthenticated: Boolean(token && user),
        isAdmin,
        canWrite,
        hasRole,
        login,
        register,
        logout,
        refreshMe,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
