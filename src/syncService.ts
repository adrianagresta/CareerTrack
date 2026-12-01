import { getSyncMeta, setSyncMeta, applyServerChanges, initDB, getDirtyApplications, clearDirty, replaceAllData } from './db';
import { JobApplication, Interview, SyncRequest, SyncResponse } from './types';

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error' | 'success';

export interface SyncState {
  status: SyncStatus;
  lastSyncTime: number | null;
  failedAttempts: number;
}

const MAX_ATTEMPTS = 3;
let syncState: SyncState = {
  status: 'idle',
  lastSyncTime: null,
  failedAttempts: 0,
};

let statusListeners: ((state: SyncState) => void)[] = [];
let accessibleOwnerIds: number[] = [];
let syncEnabled = false;
let fullSyncRequired = true;

export function subscribeToSync(callback: (state: SyncState) => void) {
  statusListeners.push(callback);
  callback(syncState);
  return () => {
    statusListeners = statusListeners.filter(l => l !== callback);
  };
}

function notify() {
  statusListeners.forEach(l => l(syncState));
}

/**
 * Enables background synchronization and limits it to accessible app owners.
 */
export function setAccessibleOwnerIds(ownerIds: number[]) {
  const nextOwnerIds = [...new Set(ownerIds)];
  const changed = nextOwnerIds.length !== accessibleOwnerIds.length ||
    nextOwnerIds.some((ownerId, index) => ownerId !== accessibleOwnerIds[index]);
  accessibleOwnerIds = nextOwnerIds;
  syncEnabled = accessibleOwnerIds.length > 0;
  if (changed) {
    fullSyncRequired = true;
    syncState = { status: 'idle', lastSyncTime: null, failedAttempts: 0 };
    notify();
  }
}

/**
 * Sends locally changed applications, applies server changes, and logs how
 * many active applications were newly received from the server.
 */
export async function performSync(isManual: boolean = false) {
  if (!syncEnabled) return;
  if (!isManual && syncState.status === 'offline' && syncState.failedAttempts >= MAX_ATTEMPTS) {
    // Don't auto-sync if hard-offline
    return;
  }

  syncState = { ...syncState, status: 'syncing' };
  notify();

  try {
    const storedSyncVersion = await getSyncMeta('last_sync_version');
    const lastSyncVersion = fullSyncRequired ? 0 : storedSyncVersion;

    // 1. Push dirty applications individually to keep each request bounded
    const dirtyApps = await getDirtyApplications(accessibleOwnerIds);
    for (const app of dirtyApps) {
      try {
        const response = await fetch(`/api/applications/${app.id}/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(app),
        });
        if (!response.ok) throw new Error('Push failed');
        await clearDirty(app.id, app.updated_at);
      } catch (error) {
        console.error(`Failed to push application ${app.id}:`, error);
        throw error;
      }
    }

    // 2. Get sync metadata from server
    const syncResponse = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        last_sync_version: lastSyncVersion,
        changes: [],
        interview_changes: []
      }),
    });

    if (!syncResponse.ok) throw new Error('Sync failed');
    const data: SyncResponse = await syncResponse.json();

    // 3. Apply changes from server and log new active applications received
    let newApplicationsFromServer = await applyServerChanges(data.changes, data.interview_changes);
    await setSyncMeta('last_sync_version', data.server_version);
    fullSyncRequired = false;

    // 4. Pull dirty applications from server, one at a time
    if (data.dirty_ids && data.dirty_ids.length > 0) {
      for (const appId of data.dirty_ids) {
        try {
          const getResponse = await fetch(`/api/applications/${appId}/get`);
          if (!getResponse.ok) throw new Error('Get application failed');
          const serverApp = await getResponse.json();

          // Merge with local data (server wins)
          const db = await initDB();
          const localApp = await db.get('applications', serverApp.id);
          await db.put('applications', serverApp);
          if (!localApp && !serverApp.is_deleted) {
            newApplicationsFromServer += 1;
          }
        } catch (error) {
          console.error(`Failed to pull application ${appId}:`, error);
        }
      }
    }
    console.info('[Sync] New applications added from server:', newApplicationsFromServer);

    syncState = {
      status: 'success',
      lastSyncTime: Date.now(),
      failedAttempts: 0,
    };

    // After a success, set back to idle after a delay
    setTimeout(() => {
      if (syncState.status === 'success') {
        syncState = { ...syncState, status: 'idle' };
        notify();
      }
    }, 3000);

  } catch (error) {
    const failedAttempts = syncState.failedAttempts + 1;
    const status = failedAttempts >= MAX_ATTEMPTS ? 'offline' : 'error';
    syncState = {
      ...syncState,
      failedAttempts,
      status,
    };
    console.error('Sync error:', error);
  } finally {
    notify();
  }
}

// Manual sync trigger
export async function manualSync() {
  await performSync(true);
}

// Push all applications to server
export async function pushAllApplications(ownerId: number) {
  if (!syncEnabled || !accessibleOwnerIds.includes(ownerId)) return;
  syncState = { ...syncState, status: 'syncing' };
  notify();

  try {
    const db = await initDB();
    const allApps = await db.getAll('applications');
    const activeApps = allApps.filter(app => !app.is_deleted && app.user_id === ownerId);

    // Push each application to server
    for (const app of activeApps) {
      try {
        const response = await fetch(`/api/applications/${app.id}/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(app),
        });
        if (!response.ok) throw new Error('Push failed');
        // Clear dirty bit after successful push
        await clearDirty(app.id);
      } catch (error) {
        console.error(`Failed to push application ${app.id}:`, error);
        throw error;
      }
    }

    syncState = {
      status: 'success',
      lastSyncTime: Date.now(),
      failedAttempts: 0,
    };

    // After a success, set back to idle after a delay
    setTimeout(() => {
      if (syncState.status === 'success') {
        syncState = { ...syncState, status: 'idle' };
        notify();
      }
    }, 3000);

  } catch (error) {
    const failedAttempts = syncState.failedAttempts + 1;
    const status = failedAttempts >= MAX_ATTEMPTS ? 'offline' : 'error';
    syncState = {
      ...syncState,
      failedAttempts,
      status,
    };
    console.error('Push All error:', error);
  } finally {
    notify();
  }
}

/**
 * Replaces local application data with a server snapshot and logs the number
 * of applications imported.
 */
export async function pullAllApplications(ownerIds: number[]) {
  if (!syncEnabled || ownerIds.some(ownerId => !accessibleOwnerIds.includes(ownerId))) return;
  syncState = { ...syncState, status: 'syncing' };
  notify();

  try {
    const response = await fetch('/api/applications/snapshot');
    if (!response.ok) throw new Error('Pull All failed');

    const snapshot: {
      server_version: number;
      applications: JobApplication[];
      interviews: Interview[];
    } = await response.json();
    if (!Number.isInteger(snapshot.server_version) ||
      !Array.isArray(snapshot.applications) ||
      !Array.isArray(snapshot.interviews)) {
      throw new Error('Invalid server snapshot');
    }

    const newApplicationsFromServer = await replaceAllData(
      snapshot.applications,
      snapshot.interviews,
      snapshot.server_version,
      ownerIds,
    );
    console.info('[Sync] New applications added from server snapshot:', newApplicationsFromServer);
    syncState = {
      status: 'success',
      lastSyncTime: Date.now(),
      failedAttempts: 0,
    };

    setTimeout(() => {
      if (syncState.status === 'success') {
        syncState = { ...syncState, status: 'idle' };
        notify();
      }
    }, 3000);
  } catch (error) {
    const failedAttempts = syncState.failedAttempts + 1;
    syncState = {
      ...syncState,
      failedAttempts,
      status: failedAttempts >= MAX_ATTEMPTS ? 'offline' : 'error',
    };
    console.error('Pull All error:', error);
  } finally {
    notify();
  }
}

// Background sync interval
setInterval(() => {
  if (syncEnabled && syncState.status !== 'offline') {
    performSync();
  }
}, 30000); // Every 30 seconds
