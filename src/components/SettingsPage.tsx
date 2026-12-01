import React from 'react';
import { UserAccount } from '../types';

interface SettingsPageProps {
  currentUser: UserAccount;
  onUpdated: (user: UserAccount) => void;
}

/**
 * Lets a signed-in user update their profile, login, and password.
 */
export const SettingsPage: React.FC<SettingsPageProps> = ({ currentUser, onUpdated }) => {
  const [firstName, setFirstName] = React.useState(currentUser.first_name);
  const [lastName, setLastName] = React.useState(currentUser.last_name);
  const [email, setEmail] = React.useState(currentUser.email);
  const [login, setLogin] = React.useState(currentUser.login);
  const [currentPassword, setCurrentPassword] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [isSaving, setIsSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');

  /**
   * Saves profile changes and optionally verifies and updates the password.
   */
  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setMessage('');

    if (confirmPassword && !newPassword) {
      setError('Enter a new password to confirm it.');
      return;
    }
    if (newPassword.length > 0 && newPassword.length < 8) {
      setError('The new password must be at least 8 characters.');
      return;
    }
    if (newPassword && newPassword !== confirmPassword) {
      setError('The new passwords do not match.');
      return;
    }

    setIsSaving(true);
    try {
      const payload: {
        first_name: string;
        last_name: string;
        email: string;
        login: string;
        current_password?: string;
        new_password?: string;
      } = {
        first_name: firstName,
        last_name: lastName,
        email,
        login,
      };
      if (newPassword) {
        payload.current_password = currentPassword;
        payload.new_password = newPassword;
      }

      const response = await fetch('/api/account', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json() as { user?: UserAccount; error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not save account settings.');
      if (!data.user) throw new Error('The server did not return the updated account.');

      onUpdated(data.user);
      setFirstName(data.user.first_name);
      setLastName(data.user.last_name);
      setEmail(data.user.email);
      setLogin(data.user.login);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setMessage('Settings saved.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save account settings.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section className="max-w-3xl mx-auto py-10 px-4 space-y-8">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Settings</h2>
        <p className="text-slate-500 mt-1">Update your account details and choose a unique login.</p>
      </div>

      {error && <p className="text-sm text-rose-600" role="alert">{error}</p>}
      {message && <p className="text-sm text-emerald-700" role="status">{message}</p>}

      <form onSubmit={handleSubmit} className="bg-white border border-slate-200 rounded-2xl p-6 space-y-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="space-y-2 text-sm font-semibold text-slate-700">
            <span>First name</span>
            <input
              required
              autoComplete="given-name"
              value={firstName}
              onChange={event => setFirstName(event.target.value)}
              className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
            />
          </label>
          <label className="space-y-2 text-sm font-semibold text-slate-700">
            <span>Last name</span>
            <input
              required
              autoComplete="family-name"
              value={lastName}
              onChange={event => setLastName(event.target.value)}
              className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
            />
          </label>
          <label className="space-y-2 text-sm font-semibold text-slate-700">
            <span>Email</span>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={event => setEmail(event.target.value)}
              className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
            />
          </label>
          <label className="space-y-2 text-sm font-semibold text-slate-700">
            <span>Login</span>
            <input
              required
              autoComplete="username"
              value={login}
              onChange={event => setLogin(event.target.value)}
              className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
            />
          </label>
        </div>

        <div className="border-t border-slate-100 pt-5 space-y-4">
          <h3 className="text-lg font-bold text-slate-900">Change password</h3>
          <p className="text-sm text-slate-500">Leave these fields blank to keep your current password.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="space-y-2 text-sm font-semibold text-slate-700">
              <span>Current password</span>
              <input
                type="password"
                autoComplete="current-password"
                required={Boolean(newPassword)}
                value={currentPassword}
                onChange={event => setCurrentPassword(event.target.value)}
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
              />
            </label>
            <label className="space-y-2 text-sm font-semibold text-slate-700">
              <span>New password</span>
              <input
                type="password"
                autoComplete="new-password"
                minLength={8}
                value={newPassword}
                onChange={event => setNewPassword(event.target.value)}
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
              />
            </label>
            <label className="space-y-2 text-sm font-semibold text-slate-700">
              <span>Confirm new password</span>
              <input
                type="password"
                autoComplete="new-password"
                required={Boolean(newPassword)}
                value={confirmPassword}
                onChange={event => setConfirmPassword(event.target.value)}
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
              />
            </label>
          </div>
        </div>

        <button
          type="submit"
          disabled={isSaving}
          className="px-5 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white font-bold rounded-xl"
        >
          {isSaving ? 'Saving...' : 'Save settings'}
        </button>
      </form>
    </section>
  );
};
