import React from 'react';
import { Check, UserPlus } from 'lucide-react';
import { UserAccount } from '../types';

interface AccessPageProps {
  currentUser: UserAccount;
  onAccessChanged: () => Promise<void>;
}

interface AccessData {
  users: UserAccount[];
  grantedUserIds: number[];
}

interface NewUserData {
  first_name: string;
  last_name: string;
  login: string;
  email: string;
  password: string;
  is_active: boolean;
  is_admin: boolean;
}

/**
 * Manages application-sharing grants and administrator-managed user accounts.
 */
export const AccessPage: React.FC<AccessPageProps> = ({ currentUser, onAccessChanged }) => {
  const [users, setUsers] = React.useState<UserAccount[]>([]);
  const [grantedUserIds, setGrantedUserIds] = React.useState<Set<number>>(new Set());
  const [adminUsers, setAdminUsers] = React.useState<UserAccount[]>([]);
  const [newUser, setNewUser] = React.useState<NewUserData>({
    first_name: '',
    last_name: '',
    login: '',
    email: '',
    password: '',
    is_active: true,
    is_admin: false,
  });
  const [isLoading, setIsLoading] = React.useState(true);
  const [isSaving, setIsSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');

  /**
   * Loads grant candidates and, for administrators, the account directory.
   */
  const loadAccessData = async () => {
    setIsLoading(true);
    setError('');
    try {
      const accessResponse = await fetch('/api/access');
      const accessData = await accessResponse.json() as AccessData & { error?: string };
      if (!accessResponse.ok) throw new Error(accessData.error || 'Could not load access settings.');
      setUsers(accessData.users);
      setGrantedUserIds(new Set(accessData.grantedUserIds));

      if (currentUser.is_admin) {
        const usersResponse = await fetch('/api/users');
        const accountData = await usersResponse.json() as UserAccount[] & { error?: string };
        if (!usersResponse.ok) throw new Error(accountData.error || 'Could not load user accounts.');
        setAdminUsers(accountData);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load access settings.');
    } finally {
      setIsLoading(false);
    }
  };

  React.useEffect(() => {
    void loadAccessData();
  }, [currentUser.id, currentUser.is_admin]);

  /**
   * Persists the users currently selected to access this owner's applications.
   */
  const saveAccess = async () => {
    setIsSaving(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/access', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userIds: [...grantedUserIds] }),
      });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not save access settings.');
      await onAccessChanged();
      setMessage('Access settings saved.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save access settings.');
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Creates a user account through the administrator-only endpoint.
   */
  const createUser = async (event: React.FormEvent) => {
    event.preventDefault();
    setIsSaving(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newUser),
      });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not create the user.');
      setNewUser({
        first_name: '',
        last_name: '',
        login: '',
        email: '',
        password: '',
        is_active: true,
        is_admin: false,
      });
      setMessage('User created.');
      await loadAccessData();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create the user.');
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Updates an account's active state or administrator role.
   */
  const updateUser = async (userId: number, change: Partial<Pick<UserAccount, 'is_active' | 'is_admin'>>) => {
    setError('');
    setMessage('');
    try {
      const response = await fetch(`/api/users/${userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change),
      });
      const data = await response.json() as { error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not update the user.');
      await loadAccessData();
      await onAccessChanged();
      setMessage('User updated.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update the user.');
    }
  };

  if (isLoading) {
    return <div className="max-w-3xl mx-auto p-8 text-slate-500">Loading access settings...</div>;
  }

  return (
    <section className="max-w-3xl mx-auto py-10 px-4 space-y-8">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Application Access</h2>
        <p className="text-slate-500 mt-1">
          Choose which active users can view and manage applications owned by {currentUser.first_name}.
        </p>
      </div>

      {error && <p className="text-sm text-rose-600" role="alert">{error}</p>}
      {message && <p className="text-sm text-emerald-700" role="status">{message}</p>}

      <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
        <h3 className="text-lg font-bold text-slate-900">Users with access</h3>
        {users.length === 0 ? (
          <p className="text-sm text-slate-500">There are no other active user accounts yet.</p>
        ) : (
          <div className="space-y-3">
            {users.map(user => (
              <label key={user.id} className="flex items-center gap-3 p-3 rounded-xl hover:bg-slate-50 cursor-pointer">
                <input
                  type="checkbox"
                  checked={grantedUserIds.has(user.id)}
                  onChange={event => setGrantedUserIds(current => {
                    const updated = new Set(current);
                    if (event.target.checked) updated.add(user.id);
                    else updated.delete(user.id);
                    return updated;
                  })}
                  className="w-4 h-4 accent-indigo-600"
                />
                <span className="font-medium text-slate-700">{user.first_name} {user.last_name}</span>
                <span className="text-sm text-slate-400">{user.login}</span>
              </label>
            ))}
          </div>
        )}
        <button
          type="button"
          onClick={saveAccess}
          disabled={isSaving}
          className="inline-flex items-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white font-bold rounded-xl"
        >
          <Check className="w-4 h-4" />
          Save access
        </button>
      </div>

      {currentUser.is_admin && (
        <>
          <form onSubmit={createUser} className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
            <div className="flex items-center gap-3">
              <UserPlus className="w-5 h-5 text-indigo-600" />
              <h3 className="text-lg font-bold text-slate-900">Add user</h3>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {([
                ['first_name', 'First name', 'text'],
                ['last_name', 'Last name', 'text'],
                ['login', 'Login', 'text'],
                ['email', 'Email', 'email'],
                ['password', 'Password (min. 8 characters)', 'password'],
              ] as const).map(([field, label, type]) => (
                <label key={field} className="space-y-2 text-sm font-semibold text-slate-700">
                  <span>{label}</span>
                  <input
                    type={type}
                    required
                    minLength={field === 'password' ? 8 : undefined}
                    value={newUser[field]}
                    autoComplete={field === 'password' ? 'new-password' : undefined}
                    onChange={event => setNewUser(current => ({ ...current, [field]: event.target.value }))}
                    className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
                  />
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-6">
              <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={newUser.is_active}
                  onChange={event => setNewUser(current => ({ ...current, is_active: event.target.checked }))}
                  className="accent-indigo-600"
                />
                Active
              </label>
              <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={newUser.is_admin}
                  onChange={event => setNewUser(current => ({ ...current, is_admin: event.target.checked }))}
                  className="accent-indigo-600"
                />
                Administrator
              </label>
            </div>
            <button type="submit" disabled={isSaving} className="px-5 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white font-bold rounded-xl">
              Create user
            </button>
          </form>

          <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
            <h3 className="text-lg font-bold text-slate-900">User accounts</h3>
            {adminUsers.map(user => (
              <div key={user.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                <div>
                  <p className="font-semibold text-slate-800">{user.first_name} {user.last_name}</p>
                  <p className="text-sm text-slate-500">{user.login} · {user.email}</p>
                </div>
                <div className="flex gap-4">
                  <label className="flex items-center gap-2 text-sm text-slate-600">
                    <input
                      type="checkbox"
                      checked={user.is_active}
                      disabled={user.id === currentUser.id && user.is_active}
                      onChange={event => void updateUser(user.id, { is_active: event.target.checked })}
                      className="accent-indigo-600"
                    />
                    Active
                  </label>
                  <label className="flex items-center gap-2 text-sm text-slate-600">
                    <input
                      type="checkbox"
                      checked={user.is_admin}
                      disabled={user.id === currentUser.id}
                      onChange={event => void updateUser(user.id, { is_admin: event.target.checked })}
                      className="accent-indigo-600"
                    />
                    Admin
                  </label>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
};
