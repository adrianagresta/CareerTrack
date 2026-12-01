import React, { useState, useEffect } from 'react';
import {
  Briefcase,
  Trash2,
  RefreshCw,
  Wifi,
  WifiOff,
  AlertCircle,
  LogOut
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { ApplicationOwner, JobApplication, NewApplication, NewInterview, Interview, SessionResponse, UserAccount } from './types';
import * as db from './db';
import * as sync from './syncService';

import { MainView } from './components/MainView';
import { TableView } from './components/TableView';
import { ApplicationForm } from './components/ApplicationForm';
import { InterviewForm } from './components/InterviewForm';
import { LoginPage } from './components/LoginPage';
import { AccessPage } from './components/AccessPage';
import { SettingsPage } from './components/SettingsPage';

export default function App() {
  const [view, setView] = useState<'main' | 'table' | 'form' | 'interview' | 'access' | 'settings'>('main');
  const [applications, setApplications] = useState<JobApplication[]>([]);
  const [currentUser, setCurrentUser] = useState<UserAccount | null>(null);
  const [ownerGroups, setOwnerGroups] = useState<ApplicationOwner[]>([]);
  const [selectedOwnerId, setSelectedOwnerId] = useState<number | null>(null);
  const selectedOwnerRef = React.useRef<number | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const [selectedApplicationIds, setSelectedApplicationIds] = useState<Set<string>>(new Set());
  const [bulkUpdateError, setBulkUpdateError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [editingApp, setEditingApp] = useState<JobApplication | null>(null);
  const [editingInterview, setEditingInterview] = useState<Interview | null>(null);

  const [activeFilter, setActiveFilter] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [deleteInterviewId, setDeleteInterviewId] = useState<string | null>(null);
  const [showPushAllConfirm, setShowPushAllConfirm] = useState(false);
  const [showPullAllConfirm, setShowPullAllConfirm] = useState(false);
  const [syncState, setSyncState] = useState<sync.SyncState>({
    status: 'idle',
    lastSyncTime: null,
    failedAttempts: 0,
  });

  const [formData, setFormData] = useState<NewApplication>({
    company: '',
    position: '',
    status: 'Applied',
    status_date: new Date().toISOString().split('T')[0],
    url: '',
    location: '',
    location_type: 'OnSite',
    salary: '',
    salary_min: undefined,
    salary_max: undefined,
    desired_salary_min: undefined,
    desired_salary_max: undefined,
    notes: '',
    pdf_data: ''
  });

  const [interviewData, setInterviewData] = useState<NewInterview>({
    application_id: '',
    date: new Date().toISOString().split('T')[0],
    time: '09:00',
    type: 'Phone Screen',
    duration: 30,
    notes: ''
  });

  /**
   * Loads local applications for the selected owner group.
   */
  const fetchApplications = async (ownerId = selectedOwnerRef.current ?? undefined) => {
    try {
      const data = await db.getApplications(ownerId);
      setApplications(data);
    } catch (error) {
      console.error('Failed to fetch applications:', error);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Fetches owner groups available to the signed-in user.
   */
  const fetchOwnerGroups = async (): Promise<ApplicationOwner[]> => {
    const response = await fetch('/api/access/owners');
    const data = await response.json() as ApplicationOwner[] & { error?: string };
    if (!response.ok) throw new Error(data.error || 'Could not load accessible application groups.');
    return data;
  };

  /**
   * Initializes local ownership, sync scope, and application view after login.
   */
  const initializeSession = async (session: SessionResponse) => {
    await db.assignMissingApplicationOwner(session.defaultOwnerId);
    const owners = await fetchOwnerGroups();
    const initialOwner = owners.find(owner => owner.id === session.user.id) ?? owners[0];
    if (!initialOwner) throw new Error('No accessible application groups were found.');

    setCurrentUser(session.user);
    setOwnerGroups(owners);
    setSelectedOwnerId(initialOwner.id);
    selectedOwnerRef.current = initialOwner.id;
    sync.setAccessibleOwnerIds(owners.map(owner => owner.id));
    setView('main');
    await sync.performSync();
    await fetchApplications(initialOwner.id);
  };

  /**
   * Refreshes application groups after access grants change, selecting the
   * signed-in user's group if the current selection was revoked.
   */
  const refreshOwnerGroups = async () => {
    const owners = await fetchOwnerGroups();
    const nextOwner = owners.find(owner => owner.id === selectedOwnerRef.current)
      ?? owners.find(owner => owner.id === currentUser?.id)
      ?? owners[0];
    if (!nextOwner) throw new Error('No accessible application groups were found.');

    setOwnerGroups(owners);
    sync.setAccessibleOwnerIds(owners.map(owner => owner.id));
    setSelectedOwnerId(nextOwner.id);
    selectedOwnerRef.current = nextOwner.id;
    await sync.performSync();
    await fetchApplications(nextOwner.id);
  };

  useEffect(() => {
    const unsubscribe = sync.subscribeToSync((state) => {
      setSyncState(state);
      if (state.status === 'success' && selectedOwnerRef.current !== null) {
        fetchApplications(selectedOwnerRef.current);
      }
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    let active = true;
    sync.setAccessibleOwnerIds([]);
    fetch('/api/auth/me')
      .then(async response => {
        if (response.status === 401) return null;
        const session = await response.json() as SessionResponse & { error?: string };
        if (!response.ok) throw new Error(session.error || 'Could not restore the login session.');
        return session;
      })
      .then(async session => {
        if (active && session) await initializeSession(session);
      })
      .catch(error => {
        if (active) setAuthError(error instanceof Error ? error.message : 'Could not restore the login session.');
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  /**
   * Ends the current server session and clears in-memory account context.
   */
  const handleLogout = async () => {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error('Could not sign out.');
      sync.setAccessibleOwnerIds([]);
      setCurrentUser(null);
      setOwnerGroups([]);
      setSelectedOwnerId(null);
      selectedOwnerRef.current = null;
      setApplications([]);
      setView('main');
    } catch (error) {
      console.error('Failed to sign out:', error);
    }
  };

  /**
   * Saves a new or updated application, logs its concise submission details,
   * and returns the user to the main view.
   */
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await db.saveApplication({
        ...formData,
        id: editingApp?.id,
        user_id: editingApp?.user_id ?? selectedOwnerId ?? undefined,
      });

      const submittedAt = new Date();
      console.info(`[Application] ${editingApp ? 'Updated' : 'Created'}`, {
        date: submittedAt.toLocaleDateString(),
        time: submittedAt.toLocaleTimeString(),
        companyName: formData.company,
        position: formData.position,
        status: formData.status,
        workLocationType: formData.location_type ?? 'OnSite',
      });

      await fetchApplications();
      setView('main');
      setEditingApp(null);
      resetForm();
      sync.performSync();
    } catch (error) {
      console.error('Failed to save application:', error);
    }
  };

  /**
   * Saves an interview and refreshes the associated application and status.
   */
  const handleInterviewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      // Check if this is the first interview for this application
      const isFirstInterview = !editingInterview && (!editingApp?.interviews || editingApp.interviews.length === 0);

      await db.saveInterview({
        ...interviewData,
        id: editingInterview?.id
      });

      // Auto-update status to Interviewing if it's the first interview
      if (isFirstInterview && editingApp) {
        await db.saveApplication({
          ...editingApp,
          status: 'Interviewing'
        });
        setFormData(prev => ({ ...prev, status: 'Interviewing' }));
      }

      await fetchApplications();

      // Update editingApp if we are editing
      if (editingApp) {
        const updated = await db.getApplications(editingApp.user_id);
        const freshApp = updated.find(a => a.id === editingApp.id);
        if (freshApp) setEditingApp(freshApp);
      }

      setView('form');
      setEditingInterview(null);
      sync.performSync();
    } catch (error) {
      console.error('Failed to save interview:', error);
    }
  };

  const resetForm = () => {
    setFormData({
      company: '',
      position: '',
      status: 'Applied',
      status_date: new Date().toISOString().split('T')[0],
      url: '',
      location: '',
      location_type: 'OnSite',
      salary: '',
      salary_min: undefined,
      salary_max: undefined,
      desired_salary_min: undefined,
      desired_salary_max: undefined,
      notes: '',
      pdf_data: ''
    });
  };

  const resetInterviewForm = (applicationId: string) => {
    setInterviewData({
      application_id: applicationId,
      date: new Date().toISOString().split('T')[0],
      time: '09:00',
      type: 'Phone Screen',
      duration: 30,
      notes: ''
    });
  };

  const handleDelete = async (id: string) => {
    try {
      await db.deleteApplication(id);
      fetchApplications();
      setDeleteConfirmId(null);
      sync.performSync();
    } catch (error) {
      console.error('Failed to delete application:', error);
    }
  };

  const handleWithdrawSelected = async () => {
    const selectedApplications = applications.filter(app => selectedApplicationIds.has(app.id));
    if (selectedApplications.length === 0) return;

    setBulkUpdateError(null);
    try {
      const statusDate = new Date().toISOString().split('T')[0];
      const results = await Promise.allSettled(selectedApplications.map(app =>
        db.saveApplication({ ...app, status: 'Withdrawn', status_date: statusDate })
      ));
      await fetchApplications();
      sync.performSync();
      const failures = results.filter(result => result.status === 'rejected');
      if (failures.length > 0) {
        console.error('Failed to withdraw selected applications:', failures);
        setBulkUpdateError('Could not update all selected applications. Refresh and try again.');
      } else {
        setSelectedApplicationIds(new Set());
      }
    } catch (error) {
      console.error('Failed to withdraw selected applications:', error);
      setBulkUpdateError('Could not update all selected applications. Refresh and try again.');
      await fetchApplications();
    }
  };

  /**
   * Deletes an interview and reloads the application it belonged to.
   */
  const handleDeleteInterview = async (id: string) => {
    try {
      await db.deleteInterview(id);
      await fetchApplications();

      if (editingApp) {
        const updated = await db.getApplications(editingApp.user_id);
        const freshApp = updated.find(a => a.id === editingApp.id);
        if (freshApp) setEditingApp(freshApp);
      }

      setDeleteInterviewId(null);
      sync.performSync();
    } catch (error) {
      console.error('Failed to delete interview:', error);
    }
  };

  const handleEdit = (app: JobApplication) => {
    setEditingApp(app);
    setFormData({
      company: app.company,
      position: app.position,
      status: app.status,
      status_date: app.status_date ?? '',
      url: app.url,
      location: app.location,
      location_type: app.location_type || 'OnSite',
      salary: app.salary,
      salary_min: app.salary_min,
      salary_max: app.salary_max,
      desired_salary_min: app.desired_salary_min,
      desired_salary_max: app.desired_salary_max,
      notes: app.notes,
      pdf_data: app.pdf_data
    });
    setView('form');
  };

  const handleAddInterview = (applicationId: string) => {
    resetInterviewForm(applicationId);
    setEditingInterview(null);
    setView('interview');
  };

  const handleEditInterview = (interview: Interview) => {
    setEditingInterview(interview);
    setInterviewData({
      application_id: interview.application_id,
      date: interview.date,
      time: interview.time,
      type: interview.type,
      duration: interview.duration,
      notes: interview.notes
    });
    setView('interview');
  };

  /**
   * Clears any session-restoration error and initializes the newly signed-in user.
   */
  const handleLogin = async (session: SessionResponse) => {
    setAuthError('');
    await initializeSession(session);
  };

  /**
   * Updates account state and refreshes the current user's owner label.
   */
  const handleAccountUpdated = (updatedUser: UserAccount) => {
    setCurrentUser(updatedUser);
    setOwnerGroups(owners => owners.map(owner => owner.id === updatedUser.id
      ? { ...owner, first_name: updatedUser.first_name, last_name: updatedUser.last_name }
      : owner));
  };

  /**
   * Changes the displayed application owner and refreshes that owner's data.
   */
  const handleOwnerChange = async (ownerId: number) => {
    setSelectedOwnerId(ownerId);
    selectedOwnerRef.current = ownerId;
    setSelectedApplicationIds(new Set());
    await sync.performSync();
    await fetchApplications(ownerId);
  };

  const filteredApps = applications.filter(app => {
    const matchesSearch =
      app.company.toLowerCase().includes(searchQuery.toLowerCase()) ||
      app.position.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (app.location && app.location.toLowerCase().includes(searchQuery.toLowerCase()));

    if (!activeFilter || activeFilter === 'Total') return matchesSearch;

    if (activeFilter === 'Closed') {
      return matchesSearch && (app.status === 'Rejected' || app.status === 'Withdrawn');
    }

    return matchesSearch && app.status === activeFilter;
  });

  const displayedApps = activeFilter !== null
    ? [...filteredApps].sort((a, b) => (b.status_date ?? '').localeCompare(a.status_date ?? ''))
    : filteredApps;

  const stats = {
    total: applications.length,
    wishlist: applications.filter(a => a.status === 'Wishlist').length,
    applied: applications.filter(a => a.status === 'Applied').length,
    interviewing: applications.filter(a => a.status === 'Interviewing').length,
    offers: applications.filter(a => a.status === 'Offer').length,
    closed: applications.filter(a => a.status === 'Rejected' || a.status === 'Withdrawn').length,
  };

  const viewPdf = (pdfData: string) => {
    const newWindow = window.open();
    if (newWindow) {
      newWindow.document.write(`<iframe src="${pdfData}" width="100%" height="100%" style="border:none;"></iframe>`);
    }
  };

  if (authLoading) {
    return <div className="min-h-screen flex items-center justify-center text-slate-500">Loading CareerTrack...</div>;
  }

  if (!currentUser) {
    return <LoginPage onLogin={handleLogin} initialError={authError} />;
  }

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-slate-900 font-sans flex flex-col">
      {/* Header */}
      <header className="bg-white/80 backdrop-blur-md border-b border-slate-200 sticky top-0 z-[40]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-20">
            <button
              onClick={() => setView('main')}
              className="flex items-center gap-3 transition-transform active:scale-95 group"
            >
              <div className="w-10 h-10 bg-indigo-600 rounded-xl flex items-center justify-center shadow-lg shadow-indigo-100 group-hover:rotate-3 transition-transform">
                <Briefcase className="text-white w-6 h-6" />
              </div>
              <div className="flex flex-col items-start">
                <h1 className="text-2xl font-bold tracking-tight text-slate-900">CareerTrack</h1>
                {view === 'main' && (
                  <span className="text-xs font-bold text-slate-500">
                    {stats.total - stats.closed} OPPORTUNITIES
                  </span>
                )}
              </div>
            </button>
            <div className="flex items-center gap-2 sm:gap-3">
              <label className="sr-only" htmlFor="application-owner">Application owner</label>
              <select
                id="application-owner"
                value={selectedOwnerId ?? ''}
                onChange={event => void handleOwnerChange(Number(event.target.value))}
                className="max-w-40 px-3 py-2.5 bg-white border border-slate-200 rounded-xl text-sm font-semibold text-slate-700 shadow-sm focus:outline-none focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500"
              >
                {ownerGroups.map(owner => (
                  <option key={owner.id} value={owner.id}>{owner.first_name} {owner.last_name}</option>
                ))}
              </select>
              <label className="sr-only" htmlFor="view-navigation">Navigate to view</label>
              <select
                id="view-navigation"
                value={view === 'table' ? 'table' : view === 'access' ? 'access' : view === 'settings' ? 'settings' : 'main'}
                onChange={event => setView(
                  event.target.value === 'table' ? 'table'
                    : event.target.value === 'access' ? 'access'
                      : event.target.value === 'settings' ? 'settings'
                        : 'main',
                )}
                className="px-3 sm:px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-sm font-semibold text-slate-700 shadow-sm focus:outline-none focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500"
              >
                <option value="main">Main View</option>
                <option value="table">Table View</option>
                <option value="access">Access</option>
                <option value="settings">Settings</option>
              </select>
              <button
                type="button"
                onClick={() => void handleLogout()}
                title="Sign out"
                aria-label="Sign out"
                className="p-2.5 bg-white border border-slate-200 rounded-xl text-slate-600 shadow-sm hover:text-rose-600 hover:border-rose-200"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="flex-1">
        <AnimatePresence mode="wait">
          {view === 'main' ? (
            <motion.div
              key="main"
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              transition={{ duration: 0.2 }}
            >
              <MainView
                stats={stats}
                activeFilter={activeFilter}
                setActiveFilter={setActiveFilter}
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                loading={loading}
                apps={displayedApps}
                onEdit={handleEdit}
                onDelete={setDeleteConfirmId}
                onAdd={() => { setEditingApp(null); resetForm(); setView('form'); }}
                viewPdf={viewPdf}
              />
            </motion.div>
          ) : view === 'table' ? (
            <motion.div
              key="table"
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              transition={{ duration: 0.2 }}
            >
              <TableView
                apps={applications}
                loading={loading}
                selectedIds={selectedApplicationIds}
                onSelectionChange={setSelectedApplicationIds}
                onWithdrawSelected={handleWithdrawSelected}
                updateError={bulkUpdateError}
              />
            </motion.div>
          ) : view === 'access' ? (
            <motion.div
              key="access"
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              transition={{ duration: 0.2 }}
            >
              <AccessPage currentUser={currentUser} onAccessChanged={refreshOwnerGroups} />
            </motion.div>
          ) : view === 'settings' ? (
            <motion.div
              key="settings"
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 20 }}
              transition={{ duration: 0.2 }}
            >
              <SettingsPage currentUser={currentUser} onUpdated={handleAccountUpdated} />
            </motion.div>
          ) : view === 'form' ? (
            <motion.div
              key="form"
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -20 }}
              transition={{ duration: 0.2 }}
              className="py-12 px-4"
            >
              <ApplicationForm
                formData={formData}
                setFormData={setFormData}
                onSubmit={handleSubmit}
                onCancel={() => { setView('main'); setEditingApp(null); }}
                editingApp={editingApp}
                onAddInterview={handleAddInterview}
                onEditInterview={handleEditInterview}
                onDeleteInterview={setDeleteInterviewId}
              />
            </motion.div>
          ) : (
            <motion.div
              key="interview"
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              transition={{ duration: 0.2 }}
              className="py-12 px-4"
            >
              <InterviewForm
                formData={interviewData}
                setFormData={setInterviewData}
                onSubmit={handleInterviewSubmit}
                onCancel={() => setView('form')}
                editingInterview={editingInterview}
                companyName={editingApp?.company || 'Unknown Company'}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Push All Confirmation Overlay */}
      <AnimatePresence>
        {showPushAllConfirm && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowPushAllConfirm(false)}
              className="absolute inset-0 bg-slate-900/60 backdrop-blur-md"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-white w-full max-w-md rounded-[2rem] shadow-2xl overflow-hidden p-10"
            >
              <div className="text-center">
                <div className="w-20 h-20 bg-blue-50 rounded-full flex items-center justify-center mx-auto mb-6">
                  <RefreshCw className="text-blue-600 w-10 h-10" />
                </div>
                <h3 className="text-2xl font-bold text-slate-900 mb-3">Push All Applications?</h3>
                <p className="text-slate-500 mb-10 text-lg">
                  Are you sure you wish to overwrite this owner's server data with their local application data?
                </p>
                <div className="flex flex-col sm:flex-row gap-3">
                  <button
                    onClick={() => setShowPushAllConfirm(false)}
                    className="flex-1 px-8 py-4 text-slate-600 font-bold hover:bg-slate-50 rounded-2xl transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => {
                      setShowPushAllConfirm(false);
                      if (selectedOwnerId !== null) void sync.pushAllApplications(selectedOwnerId);
                    }}
                    className="flex-1 px-8 py-4 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-2xl shadow-xl shadow-blue-200 transition-all active:scale-95"
                  >
                    Yes, Push All
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Pull All Confirmation Overlay */}
      <AnimatePresence>
        {showPullAllConfirm && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowPullAllConfirm(false)}
              className="absolute inset-0 bg-slate-900/60 backdrop-blur-md"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-white w-full max-w-md rounded-[2rem] shadow-2xl overflow-hidden p-10"
            >
              <div className="text-center">
                <div className="w-20 h-20 bg-indigo-50 rounded-full flex items-center justify-center mx-auto mb-6">
                  <RefreshCw className="text-indigo-600 w-10 h-10" />
                </div>
                <h3 className="text-2xl font-bold text-slate-900 mb-3">Pull All Applications?</h3>
                <p className="text-slate-500 mb-10 text-lg">
                  This will replace cached data for all accessible owners with their applications and interviews on the server. Unsynced local changes will be lost.
                </p>
                <div className="flex flex-col sm:flex-row gap-3">
                  <button
                    onClick={() => setShowPullAllConfirm(false)}
                    className="flex-1 px-8 py-4 text-slate-600 font-bold hover:bg-slate-50 rounded-2xl transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => {
                      setShowPullAllConfirm(false);
                      void sync.pullAllApplications(ownerGroups.map(owner => owner.id));
                    }}
                    className="flex-1 px-8 py-4 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-2xl shadow-xl shadow-indigo-200 transition-all active:scale-95"
                  >
                    Yes, Pull All
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Delete Confirmation Overlay */}
      <AnimatePresence>
        {(deleteConfirmId || deleteInterviewId) && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => { setDeleteConfirmId(null); setDeleteInterviewId(null); }}
              className="absolute inset-0 bg-slate-900/60 backdrop-blur-md"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative bg-white w-full max-w-md rounded-[2rem] shadow-2xl overflow-hidden p-10"
            >
              <div className="text-center">
                <div className="w-20 h-20 bg-rose-50 rounded-full flex items-center justify-center mx-auto mb-6">
                  <Trash2 className="text-rose-600 w-10 h-10" />
                </div>
                <h3 className="text-2xl font-bold text-slate-900 mb-3">
                  {deleteInterviewId ? 'Delete Interview?' : 'Remove Application?'}
                </h3>
                <p className="text-slate-500 mb-10 text-lg">
                  {deleteInterviewId
                    ? 'This will permanently remove this interview from your records.'
                    : 'This will permanently delete this opportunity from your tracker. This action cannot be reversed.'}
                </p>
                <div className="flex flex-col sm:flex-row gap-3">
                  <button
                    onClick={() => { setDeleteConfirmId(null); setDeleteInterviewId(null); }}
                    className="flex-1 px-8 py-4 text-slate-600 font-bold hover:bg-slate-50 rounded-2xl transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => deleteInterviewId ? handleDeleteInterview(deleteInterviewId) : handleDelete(deleteConfirmId!)}
                    className="flex-1 px-8 py-4 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-2xl shadow-xl shadow-rose-200 transition-all active:scale-95"
                  >
                    Yes, Delete
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Status Bar */}
      <footer className="bg-white border-t border-slate-200 h-12 shrink-0 flex items-center px-6 text-xs font-bold text-slate-400 uppercase tracking-widest z-[40] sticky bottom-0">
        <div className="max-w-7xl mx-auto w-full flex justify-between items-center">
          <div className="flex items-center gap-6">
            <button
              onClick={() => sync.manualSync()}
              disabled={syncState.status === 'syncing'}
              title="Send local changes to the server and apply server updates."
              aria-label="Sync Data: Send local changes to the server and apply server updates."
              className={`flex items-center gap-2 group ${syncState.status === 'syncing' ? 'text-indigo-600' : 'hover:text-indigo-600'
                } transition-colors`}
            >
              <RefreshCw className={`w-4 h-4 ${syncState.status === 'syncing' ? 'animate-spin' : 'group-hover:rotate-180 transition-transform duration-500'}`} />
              <span>{syncState.status === 'syncing' ? 'Syncing...' : 'Sync Data'}</span>
            </button>
            <button
              onClick={() => setShowPushAllConfirm(true)}
              disabled={syncState.status === 'syncing'}
              title="Push this owner's active local applications to the server."
              aria-label="Push All: Push this owner's active local applications to the server."
              className={`flex items-center gap-2 group ${syncState.status === 'syncing' ? 'text-slate-300' : 'hover:text-indigo-600'
                } transition-colors border-l border-slate-200 pl-6`}
            >
              <span>Push All</span>
            </button>
            <button
              onClick={() => setShowPullAllConfirm(true)}
              disabled={syncState.status === 'syncing'}
              title="Replace local applications and interviews with server data. Unsynced local changes will be lost."
              aria-label="Pull All: Replace local applications and interviews with server data. Unsynced local changes will be lost."
              className={`flex items-center gap-2 group ${syncState.status === 'syncing' ? 'text-slate-300' : 'hover:text-indigo-600'
                } transition-colors border-l border-slate-200 pl-6`}
            >
              <span>Pull All</span>
            </button>
            {syncState.lastSyncTime && (
              <span className="hidden sm:inline border-l border-slate-200 pl-6">
                Updated: {new Date(syncState.lastSyncTime).toLocaleTimeString()}
              </span>
            )}
          </div>

          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              {syncState.status === 'offline' ? (
                <div className="flex items-center gap-2 text-rose-500">
                  <WifiOff className="w-4 h-4" />
                  <span>Offline</span>
                </div>
              ) : syncState.status === 'error' ? (
                <div className="flex items-center gap-2 text-amber-500">
                  <AlertCircle className="w-4 h-4" />
                  <span>Sync Error</span>
                </div>
              ) : (
                <div className="flex items-center gap-2 text-emerald-500">
                  <Wifi className="w-4 h-4" />
                  <span>Connected</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
