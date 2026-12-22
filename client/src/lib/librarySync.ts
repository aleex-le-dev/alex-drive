import { useSyncExternalStore } from 'react';

/** Synchro par l'hébergeur (server/src/php/cloud.php) : le site se met à jour sans le PC. */
export interface CloudStatus {
  enabled: boolean;
  state?: 'idle' | 'running' | 'done' | 'failed';
  total: number;
  done: number;
  addedNames: string[];
  removedCount: number;
  errors: string[];
  finishedAt: string | null;
}

interface CloudStore {
  cloud: CloudStatus | null;
  busy: boolean;
  /** Une synchro vient de se terminer sur cette page : le catalogue affiché peut être en retard. */
  finishedHere: boolean;
  error: string | null;
}

/** À l'ouverture du site, synchro automatique si la dernière date de plus d'une heure. */
const AUTO_EVERY_MS = 60 * 60 * 1000;

let store: CloudStore = { cloud: null, busy: false, finishedHere: false, error: null };
const listeners = new Set<() => void>();

function update(patch: Partial<CloudStore>): void {
  store = { ...store, ...patch };
  listeners.forEach((listener) => listener());
}

export function useCloudSync(): CloudStore {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => store
  );
}

async function cloudCall(action?: 'start' | 'step'): Promise<CloudStatus> {
  const response = await fetch('/__api/cloud', {
    cache: 'no-store',
    credentials: 'include',
    ...(action ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) } : {})
  });
  const body = (await response.json().catch(() => null)) as (CloudStatus & { error?: string | null }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `Erreur ${response.status}`);
  return body;
}

export async function loadCloud(): Promise<CloudStatus | null> {
  if (store.busy) return store.cloud;
  const cloud = await cloudCall().catch(() => null);
  if (cloud && !store.busy) update({ cloud });
  return cloud;
}

/** L'hébergeur travaille par étapes courtes, la page les enchaîne jusqu'à la fin. */
export async function runCloudSync(): Promise<void> {
  if (store.busy) return;
  update({ busy: true, finishedHere: false, error: null });
  try {
    let cloud = await cloudCall('start');
    update({ cloud });
    while (cloud.state === 'running') {
      cloud = await cloudCall('step');
      update({ cloud });
    }
    update({ finishedHere: true });
  } catch (failure) {
    update({ error: failure instanceof Error ? failure.message : 'Synchronisation impossible' });
  } finally {
    update({ busy: false });
  }
}

/** Appelée à l'ouverture du site. */
export async function autoSync(): Promise<void> {
  const cloud = await loadCloud();
  if (!cloud?.enabled) return;
  if (cloud.finishedAt && Date.now() - new Date(cloud.finishedAt).getTime() < AUTO_EVERY_MS) return;
  await runCloudSync();
}
