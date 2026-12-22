import { useSyncExternalStore } from 'react';
import { setAudioTrackUrl } from './api';
import type { SoundReply, SoundTask } from './sound.worker';

/**
 * Son des nouveaux films sans PC : l'hébergeur extrait la piste Dolby ou DTS (server/src/php/son.php), cet appareil la
 * convertit en AAC puis la renvoie. Une seule fois par film, pour tous les appareils.
 */
const AAC_FRAME = 1024;
const PRIMING_FRAMES = 1; // retard propre au codeur AAC, retiré pour rester calé sur l'image
const UPLOAD_BYTES = 4_000_000;

/** Résumé donné par l'hébergeur (as_summary dans son.php). */
export interface SoundSummary {
  queue: string[];
  added: string[];
  failed: string[];
}

interface SoundStore {
  summary: SoundSummary | null;
  toStore: number;
  pending: number;
  title: string | null;
  step: string | null;
  error: string | null;
}

interface Progress {
  progress: number;
  ready: boolean;
  skipped?: boolean;
  format: string;
  /** Trames AAC par segment. */
  segmentFrames: number;
  delayFrames: number;
  /** Élan de chaque segment, en échantillons. */
  skips: number[];
}

let store: SoundStore = { summary: null, toStore: 0, pending: 0, title: null, step: null, error: null };
const listeners = new Set<() => void>();
/** Identifiant de l'appareil, conservé : une page rechargée reprend sa propre conversion. */
const who = ((): string => {
  const key = 'alexflix:sound-device';
  const fresh = Array.from(crypto.getRandomValues(new Uint8Array(8)), (value) => value.toString(16).padStart(2, '0')).join('');
  try {
    const saved = localStorage.getItem(key);
    if (saved && /^[a-f0-9]{16}$/.test(saved)) return saved;
    localStorage.setItem(key, fresh);
  } catch {
    // stockage bloqué : identifiant valable pour cette page
  }
  return fresh;
})();
let running = false;
let playing = 0;

function update(patch: Partial<SoundStore>): void {
  store = { ...store, ...patch };
  listeners.forEach((listener) => listener());
}

export function useSoundSync(): SoundStore {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => store
  );
}

/** Lecteur ouvert : la conversion se met en pause pour ne pas gêner la vidéo. */
export function holdSound(): () => void {
  playing++;
  return () => {
    playing--;
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function whileFree(): Promise<void> {
  while (playing > 0) await wait(2000);
}

async function call(url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`/__api/son${url}`, { cache: 'no-store', credentials: 'include', ...init });
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  throw new Error(body?.error ?? `Erreur ${response.status}`);
}

/** Une coupure réseau passagère ne doit pas faire perdre un film entier. */
async function retry<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= 3) throw error;
      await wait(1500 * attempt);
    }
  }
}

const post = async <T>(body: object): Promise<T> =>
  (await call('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ who, ...body }) })).json() as Promise<T>;

function ask(worker: Worker, task: SoundTask): Promise<Blob> {
  return new Promise((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<SoundReply>) => ('out' in event.data ? resolve(event.data.out) : reject(new Error(event.data.error)));
    worker.onerror = (event) => reject(new Error(event.message || 'Conversion interrompue'));
    worker.postMessage(task);
  });
}

async function convert(id: string): Promise<void> {
  let state: Progress;
  for (;;) {
    await whileFree();
    state = await retry(() => post<Progress>({ action: 'step', id }));
    if (state.skipped) return;
    update({ step: `Lecture ${Math.floor(state.progress * 100)} %` });
    if (state.ready) break;
  }

  const { skips, segmentFrames, format, delayFrames } = state;
  const segments = skips.length;
  const parts: Blob[] = [];
  const queue = Array.from({ length: segments }, (_, index) => index);
  const size = Math.min(segments, 4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
  const workers = Array.from({ length: size }, () => new Worker(new URL('./sound.worker.ts', import.meta.url), { type: 'module' }));
  let done = 0;
  update({ step: `Conversion 0 / ${segments}` });
  try {
    await Promise.all(
      workers.map(async (worker) => {
        for (let index = queue.shift(); index !== undefined; index = queue.shift()) {
          await whileFree();
          const segment = index;
          const blob = await retry(async () => (await call(`?id=${id}&seg=${segment}`)).blob());
          const last = segment === segments - 1;
          parts[segment] = await ask(worker, {
            kind: 'encode',
            blob,
            format,
            delayFrames: segment === 0 ? delayFrames : 0,
            // Chaque segment commence une trame plus loin : le retard du codeur disparaît sur toute la piste.
            trimSamples: skips[segment] % AAC_FRAME,
            dropFrames: Math.floor(skips[segment] / AAC_FRAME) + PRIMING_FRAMES,
            keepFrames: last ? Infinity : segmentFrames + (segment === 0 ? delayFrames : 0)
          });
          update({ step: `Conversion ${++done} / ${segments}` });
        }
      })
    );
    const sound = await ask(workers[0], { kind: 'mux', blob: new Blob(parts) });
    for (let offset = 0; offset < sound.size; offset += UPLOAD_BYTES) {
      await whileFree();
      await retry(() =>
        call(`?id=${id}&who=${who}&offset=${offset}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: sound.slice(offset, offset + UPLOAD_BYTES) })
      );
      update({ step: `Envoi ${Math.floor((Math.min(sound.size, offset + UPLOAD_BYTES) / sound.size) * 100)} %` });
    }
    const { audioUrl } = await post<{ audioUrl: string }>({ action: 'finish', id, size: sound.size });
    setAudioTrackUrl(id, audioUrl);
  } catch (error) {
    void post({ action: 'fail', id }).catch(() => undefined);
    throw error;
  } finally {
    workers.forEach((worker) => worker.terminate());
  }
}

interface Pending extends SoundSummary {
  /** Connexion de la maison (Wi-Fi), reconnue par l'hébergeur. */
  home: boolean;
  /** Sons convertis pas encore rangés sur la Freebox. */
  toStore: number;
  pending: number;
  next: { id: string; title: string } | null;
}

export async function loadPendingSounds(): Promise<Pending | null> {
  const state = await call('')
    .then((response) => response.json() as Promise<Pending>)
    .catch(() => null);
  if (state) update({ toStore: state.toStore, pending: state.pending, summary: state.queue ? state : null });
  return state;
}

/** Range sur la Freebox les sons convertis. Un échec ne bloque rien : ils restent lisibles et repartent la fois suivante. */
async function storeSounds(count: number): Promise<void> {
  for (let left = count; left > 0; ) {
    await whileFree();
    update({ title: 'Rangement sur la Freebox', step: `${left} son${left > 1 ? 's' : ''}` });
    const { toStore, id, audioUrl } = await post<{ toStore: number; id?: string; audioUrl?: string }>({ action: 'store' });
    if (id && audioUrl) setAudioTrackUrl(id, audioUrl);
    left = toStore;
  }
}

/** Convertit les sons manquants, un film après l'autre, et les range avec les autres sur la Freebox. */
export async function runSoundSync(): Promise<void> {
  if (running) return;
  running = true;
  update({ error: null });
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  try {
    let storeError: unknown = null;
    for (let state = await loadPendingSounds(); state && (state.next || state.toStore > 0); state = await loadPendingSounds()) {
      if (state.toStore > 0 && !storeError) await storeSounds(state.toStore).catch((error: unknown) => (storeError = error));
      if (!state.next) break;
      update({ title: state.next.title, step: 'Préparation' });
      await convert(state.next.id);
    }
    if (storeError) throw storeError;
  } catch (failure) {
    update({ error: failure instanceof Error ? failure.message : 'Conversion impossible' });
  } finally {
    running = false;
    update({ step: null, title: null });
    void loadPendingSounds();
    void lock?.release();
  }
}

/** Après une synchro : tout démarre seul en Wi-Fi à la maison ; ailleurs (plusieurs centaines de Mo par film), simple rappel. */
export async function autoSound(): Promise<void> {
  const state = await loadPendingSounds();
  if (state?.home) await runSoundSync();
}
