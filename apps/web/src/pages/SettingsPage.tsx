import { useState, type FormEvent } from 'react';
import { authApi, extractApiErrorMessage } from '../api/client.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { useTheme } from '../context/ThemeContext.tsx';
import { useToast } from '../context/ToastContext.tsx';

export function SettingsPage() {
  const { user, refreshProfile, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { pushToast } = useToast();

  const [name, setName] = useState(user?.name ?? '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPw, setSavingPw] = useState(false);

  const handleProfileSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    try {
      await authApi.updateProfile(name);
      await refreshProfile();
      pushToast({ title: 'Profile updated', variant: 'success' });
    } catch (err) {
      pushToast({ title: 'Update failed', description: extractApiErrorMessage(err), variant: 'error' });
    } finally {
      setSavingProfile(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSavingPw(true);
    try {
      await authApi.changePassword({ currentPassword, newPassword });
      pushToast({
        title: 'Password changed',
        description: 'All active sessions were revoked. Please sign in again.',
        variant: 'info',
      });
      await logout();
    } catch (err) {
      pushToast({ title: 'Password change failed', description: extractApiErrorMessage(err), variant: 'error' });
    } finally {
      setSavingPw(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
          Account &amp; Console Settings
        </h1>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Manage your profile, security credentials, and display theme.
        </p>
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Appearance</h2>
          <p className="text-xs text-slate-500">Current theme: {theme}</p>
        </div>
        <button
          type="button"
          onClick={toggleTheme}
          className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-medium"
        >
          Switch to {theme === 'dark' ? 'Light' : 'Dark'} Mode
        </button>
      </div>

      <form
        onSubmit={handleProfileSubmit}
        className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 space-y-4"
      >
        <h2 className="text-sm font-semibold">Profile</h2>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Email (Immutable)</label>
          <input
            type="text"
            disabled
            value={user?.email ?? ''}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 px-3 py-2 text-sm opacity-70"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Display Name</label>
          <input
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={savingProfile}
          className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400"
        >
          {savingProfile ? 'Saving...' : 'Save Profile'}
        </button>
      </form>

      <form
        onSubmit={handlePasswordSubmit}
        className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 space-y-4"
      >
        <h2 className="text-sm font-semibold">Change Password</h2>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">Current Password</label>
          <input
            type="password"
            required
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-500 mb-1">New Password</label>
          <input
            type="password"
            required
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={savingPw}
          className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-400 hover:bg-rose-500/20"
        >
          {savingPw ? 'Updating...' : 'Update Password & Revoke Sessions'}
        </button>
      </form>
    </div>
  );
}
