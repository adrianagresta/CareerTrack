import React from 'react';
import { Briefcase } from 'lucide-react';
import { SessionResponse } from '../types';

interface LoginPageProps {
  onLogin: (session: SessionResponse) => Promise<void>;
  initialError?: string;
}

/**
 * Collects login credentials and establishes an authenticated application session.
 */
export const LoginPage: React.FC<LoginPageProps> = ({ onLogin, initialError = '' }) => {
  const [login, setLogin] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [error, setError] = React.useState(initialError);
  const [isSubmitting, setIsSubmitting] = React.useState(false);

  React.useEffect(() => {
    setError(initialError);
  }, [initialError]);

  /**
   * Sends credentials to the server and reports authentication failures in-place.
   */
  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setIsSubmitting(true);
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login, password }),
      });
      const data = await response.json() as SessionResponse & { error?: string };
      if (!response.ok) {
        throw new Error(data.error || 'Unable to sign in.');
      }
      await onLogin(data);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to sign in.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="min-h-screen bg-[#F8F9FA] flex items-center justify-center px-4">
      <form onSubmit={handleSubmit} className="w-full max-w-md bg-white border border-slate-200 rounded-3xl shadow-sm p-8 space-y-6">
        <div className="text-center">
          <div className="w-14 h-14 mx-auto mb-4 bg-indigo-600 rounded-2xl flex items-center justify-center">
            <Briefcase className="w-7 h-7 text-white" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900">Sign in to CareerTrack</h1>
          <p className="text-sm text-slate-500 mt-2">Use your account login and password.</p>
        </div>
        <div className="space-y-2">
          <label htmlFor="login-name" className="text-sm font-semibold text-slate-700">Login</label>
          <input
            id="login-name"
            autoComplete="username"
            required
            value={login}
            onChange={event => setLogin(event.target.value)}
            className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/10"
          />
        </div>
        <div className="space-y-2">
          <label htmlFor="login-password" className="text-sm font-semibold text-slate-700">Password</label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={event => setPassword(event.target.value)}
            className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/10"
          />
        </div>
        {error && <p className="text-sm text-rose-600" role="alert">{error}</p>}
        <button
          type="submit"
          disabled={isSubmitting}
          className="w-full px-5 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white font-bold rounded-xl transition-colors"
        >
          {isSubmitting ? 'Signing in...' : 'Sign in'}
        </button>
      </form>
    </main>
  );
};
