import { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  BarChart3,
  Cpu,
  Layers,
  LayoutDashboard,
  ListTodo,
  LogOut,
  Menu,
  Moon,
  PlusCircle,
  Radio,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { useTheme } from '../context/ThemeContext.tsx';
import { useRealtimeUpdates } from '../hooks/useRealtimeUpdates.ts';
import { CloudPulseLogo } from './CloudPulseLogo.tsx';

export function AppShell() {
  const { user, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const realtime = useRealtimeUpdates();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const navItems = [
    { to: '/dashboard', label: 'Overview', icon: LayoutDashboard },
    { to: '/jobs/new', label: 'Submit Job', icon: PlusCircle },
    { to: '/jobs', label: 'All Jobs', icon: ListTodo },
    { to: '/queues', label: 'Queues', icon: Layers },
    { to: '/workers', label: 'Workers', icon: Cpu },
    { to: '/analytics', label: 'Analytics', icon: BarChart3 },
    { to: '/dlq', label: 'Dead-Letter Queue', icon: ShieldAlert },
    { to: '/settings', label: 'Settings', icon: Settings },
    ...(user?.role === 'ADMIN' ? [{ to: '/admin', label: 'Admin', icon: ShieldCheck }] : []),
  ];

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const SidebarContent = (
    <div className="flex h-full flex-col justify-between bg-[#081428] text-slate-100 border-r border-[#162844]">
      <div>
        <div className="px-5 py-4 border-b border-[#162844]">
          <CloudPulseLogo size="md" subtitle="Distributed Queue" />
        </div>

        <nav className="p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/jobs'}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                      : 'text-slate-300 hover:bg-[#102240] hover:text-white'
                  }`
                }
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </NavLink>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-slate-800 p-4 space-y-3">
        <div className="flex items-center justify-between text-xs">
          <div className="truncate">
            <p className="font-medium text-white truncate">{user?.name}</p>
            <p className="text-slate-400 truncate">{user?.email}</p>
          </div>
          <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-sky-400">
            {user?.role}
          </span>
        </div>
        <button
          type="button"
          onClick={handleLogout}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign out
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Desktop sidebar */}
      <aside className="hidden lg:block w-64 shrink-0">{SidebarContent}</aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="w-64 h-full">{SidebarContent}</div>
          <div
            className="flex-1 bg-black/60"
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-14 border-b border-slate-200 dark:border-slate-800 bg-white/80 dark:bg-slate-900/60 backdrop-blur px-4 lg:px-6 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen((v) => !v)}
              aria-label="Toggle menu"
              className="lg:hidden rounded-md p-1.5 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800"
            >
              {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Cloud Job Processing &amp; Queue Control Plane
            </span>
          </div>

          <div className="flex items-center gap-3">
            <span
              title={`Realtime updates via ${realtime.provider.toUpperCase()}`}
              className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300"
            >
              <Radio
                className={`h-3 w-3 ${
                  realtime.status === 'connected'
                    ? 'text-cyan-400 animate-pulse'
                    : realtime.status === 'connecting'
                      ? 'text-amber-400'
                      : 'text-slate-400'
                }`}
              />
              {realtime.status === 'connected'
                ? `Live (${realtime.provider === 'signalr' ? 'SignalR' : 'Stream'})`
                : realtime.status === 'connecting'
                  ? 'Connecting...'
                  : 'Offline'}
            </span>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label="Toggle color theme"
              className="rounded-lg border border-slate-200 dark:border-slate-700 p-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 max-w-7xl w-full mx-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
