import React from 'react';
import { UserAccount } from '../types';

interface StoredResume {
  id: string;
  name: string;
  fileName: string;
  dataUrl: string;
  uploadedAt: string;
}

interface PendingResume {
  file: File;
  name: string;
}

interface SettingsPageProps {
  currentUser: UserAccount;
  onUpdated: (user: UserAccount) => void;
}

/**
 * Reads a selected resume as a data URL for persistence in localStorage.
 */
const readResumeFile = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === 'string') {
      resolve(reader.result);
    } else {
      reject(new Error(`Could not read ${file.name}.`));
    }
  };
  reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}.`));
  reader.readAsDataURL(file);
});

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
  const [resumes, setResumes] = React.useState<StoredResume[]>([]);
  const [pendingResumes, setPendingResumes] = React.useState<PendingResume[]>([]);
  const [resumeError, setResumeError] = React.useState('');
  const [isLoadingResumes, setIsLoadingResumes] = React.useState(true);
  const resumeStorageKey = `careertrack-resumes-${currentUser.id}`;

  React.useEffect(() => {
    try {
      const savedResumes = localStorage.getItem(resumeStorageKey);
      const parsed: unknown = savedResumes ? JSON.parse(savedResumes) : [];
      if (!Array.isArray(parsed) || !parsed.every((resume): resume is StoredResume => (
        typeof resume.id === 'string'
        && typeof resume.name === 'string'
        && typeof resume.fileName === 'string'
        && typeof resume.dataUrl === 'string'
        && typeof resume.uploadedAt === 'string'
      ))) {
        throw new Error('Saved resume data is invalid.');
      }
      setResumes(parsed);
    } catch {
      setResumeError('Could not load saved resumes from browser storage.');
    } finally {
      setIsLoadingResumes(false);
    }
  }, [resumeStorageKey]);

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

  /**
   * Converts selected files and persists their names and contents in localStorage.
   */
  const handleResumeUpload = async (event: React.FormEvent) => {
    event.preventDefault();
    setResumeError('');

    if (pendingResumes.some(resume => !resume.name.trim())) {
      setResumeError('Enter a name for each resume before saving.');
      return;
    }

    try {
      const addedResumes = await Promise.all(pendingResumes.map(async ({ file, name }) => ({
        id: crypto.randomUUID(),
        name: name.trim(),
        fileName: file.name,
        dataUrl: await readResumeFile(file),
        uploadedAt: new Date().toISOString(),
      })));
      const updatedResumes = [...resumes, ...addedResumes];
      localStorage.setItem(resumeStorageKey, JSON.stringify(updatedResumes));
      setResumes(updatedResumes);
      setPendingResumes([]);
    } catch (caught) {
      setResumeError(caught instanceof Error
        ? `Could not save resumes: ${caught.message}`
        : 'Could not save resumes to browser storage. The files may exceed its storage capacity.');
    }
  };

  /**
   * Removes a saved resume and persists the remaining list.
   */
  const handleResumeRemove = (resumeId: string) => {
    setResumeError('');
    const updatedResumes = resumes.filter(resume => resume.id !== resumeId);
    try {
      localStorage.setItem(resumeStorageKey, JSON.stringify(updatedResumes));
      setResumes(updatedResumes);
    } catch (caught) {
      setResumeError(caught instanceof Error
        ? `Could not update saved resumes: ${caught.message}`
        : 'Could not update saved resumes in browser storage.');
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

      <div className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
        <div>
          <h3 className="text-lg font-bold text-slate-900">Resumes</h3>
          <p className="text-sm text-slate-500 mt-1">Upload resumes and give each one a name. They are stored in this browser.</p>
        </div>

        {resumeError && <p className="text-sm text-rose-600" role="alert">{resumeError}</p>}

        <form onSubmit={handleResumeUpload} className="space-y-4">
          <label className="block space-y-2 text-sm font-semibold text-slate-700">
            <span>Add resumes</span>
            <input
              type="file"
              multiple
              accept=".pdf,.doc,.docx"
              onChange={event => {
                const files: File[] = event.currentTarget.files
                  ? Array.from(event.currentTarget.files)
                  : [];
                setPendingResumes(files.map(file => ({
                  file,
                  name: file.name.replace(/\.[^.]+$/, ''),
                })));
                setResumeError('');
              }}
              className="block w-full text-sm text-slate-600 file:mr-4 file:px-4 file:py-2 file:rounded-lg file:border-0 file:bg-indigo-50 file:text-indigo-700 file:font-semibold hover:file:bg-indigo-100"
            />
          </label>

          {pendingResumes.map((resume, index) => (
            <label key={`${resume.file.name}-${index}`} className="block space-y-1 text-sm font-medium text-slate-700">
              <span>Name for {resume.file.name}</span>
              <input
                required
                value={resume.name}
                onChange={event => setPendingResumes(current => current.map((item, itemIndex) => (
                  itemIndex === index ? { ...item, name: event.target.value } : item
                )))}
                className="w-full px-4 py-2 bg-slate-50 border border-slate-200 rounded-xl outline-none focus:border-indigo-500"
              />
            </label>
          ))}

          <button
            type="submit"
            disabled={pendingResumes.length === 0 || isLoadingResumes}
            className="px-5 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white font-bold rounded-xl"
          >
            Save resumes
          </button>
        </form>

        <div className="space-y-2">
          {isLoadingResumes ? (
            <p className="text-sm text-slate-500">Loading saved resumes...</p>
          ) : resumes.length === 0 ? (
            <p className="text-sm text-slate-500">No resumes saved yet.</p>
          ) : resumes.map(resume => (
            <div key={resume.id} className="flex items-center justify-between gap-4 border-t border-slate-100 pt-3">
              <div className="min-w-0">
                <p className="font-semibold text-slate-800 truncate">{resume.name}</p>
                <p className="text-sm text-slate-500 truncate">{resume.fileName}</p>
              </div>
              <button
                type="button"
                onClick={() => handleResumeRemove(resume.id)}
                className="shrink-0 text-sm font-semibold text-rose-600 hover:text-rose-700"
                aria-label={`Remove ${resume.name}`}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};
