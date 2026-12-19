import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ApiError, authApi, clearCsrfToken, registerUnauthorizedHandler, type User } from './api';

type AuthState = { user: User | null; loading: boolean; refresh: () => Promise<void>; login: (email: string, password: string) => Promise<void>; logout: () => Promise<void> };
const Context = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    try { setUser((await authApi.session()).user); }
    catch { setUser(null); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { registerUnauthorizedHandler(() => setUser(null)); void refresh(); return () => registerUnauthorizedHandler(undefined); }, [refresh]);
  const login = useCallback(async (email: string, password: string) => {
    const result = await authApi.login(email, password);
    clearCsrfToken();
    setUser(result.user);
  }, []);
  const logout = useCallback(async () => {
    try { await authApi.logout(); clearCsrfToken(); setUser(null); }
    catch (error) { if (error instanceof ApiError && error.status === 401) { clearCsrfToken(); setUser(null); } throw error; }
  }, []);
  const value = useMemo(() => ({ user, loading, refresh, login, logout }), [user, loading, refresh, login, logout]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useAuth() { const value = useContext(Context); if (!value) throw new Error('AuthProvider is required'); return value; }
