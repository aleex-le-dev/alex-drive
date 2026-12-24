import type { CatalogResponse, MediaFileDTO, MediaItem, MediaType, ScanStatus } from '../types';
import { setBaseline } from './format';
import { setMovedFiles } from './storage';

export const UNAUTHORIZED_EVENT = 'alexflix:unauthorized';
export const VITRINE = __VITRINE__;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const downloadUrls = new Map<string, string>();
const audioUrls = new Map<string, string>();

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(url, { credentials: 'include', ...init, headers });
  if (response.status === 401 && !url.endsWith('/auth/login')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  if (!response.ok) {
    let message = `Erreur ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string; message?: string };
      message = body.error ?? body.message ?? message;
    } catch {
      message = response.statusText || message;
    }
    throw new ApiError(response.status, message);
  }
  return (await response.json()) as T;
}

const unavailable = <T>(): Promise<T> => Promise.reject(new ApiError(400, 'Fonction disponible uniquement sur le serveur Alex Drive de la maison.'));

async function loadCatalog(): Promise<CatalogResponse> {
  const data = await request<CatalogResponse>(VITRINE ? '/catalog.json' : '/api/catalog', VITRINE ? { cache: 'no-cache' } : {});
  setBaseline(data.baselineAt);
  setMovedFiles(data.moved ?? {});
  if (!VITRINE) return data;
  downloadUrls.clear();
  audioUrls.clear();
  for (const item of data.items) {
    for (const file of item.files) {
      if (file.downloadUrl) downloadUrls.set(file.id, file.downloadUrl);
      if (file.audioUrl) audioUrls.set(file.id, file.audioUrl);
    }
  }
  return data;
}

export const api = {
  login: (password: string) =>
    VITRINE
      ? unavailable<{ token: string; expiresIn: number }>()
      : request<{ token: string; expiresIn: number }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: (): Promise<{ ok: boolean }> => {
    if (VITRINE) {
      window.location.assign('/__logout');
      return new Promise(() => undefined);
    }
    return request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },
  me: () =>
    VITRINE ? Promise.resolve({ authenticated: true, exp: 0 }) : request<{ authenticated: boolean; exp: number }>('/api/auth/me'),
  catalog: loadCatalog,
  scan: (full: boolean) =>
    VITRINE
      ? unavailable<{ started: boolean; status: ScanStatus }>()
      : request<{ started: boolean; status: ScanStatus }>('/api/scan', { method: 'POST', body: JSON.stringify({ full }) }),
  scanStatus: () => (VITRINE ? unavailable<ScanStatus>() : request<ScanStatus>('/api/scan/status')),
  match: (itemId: string, tmdbId: number, type: MediaType) =>
    VITRINE
      ? unavailable<MediaItem>()
      : request<MediaItem>(`/api/items/${encodeURIComponent(itemId)}/match`, {
          method: 'POST',
          body: JSON.stringify({ tmdbId, type })
        })
};

/**
 * Image optimisée (vitrine : WebP généré au deploy dans /img/) :
 * sm = affiche de rangée 342 px · md = taille normale · hd = fond 1920 px (bannière, fiche).
 * Serveur local : JPEG d'origine.
 */
export type ArtSize = 'sm' | 'md' | 'hd';
export const artUrl = (name: string | null | undefined, size: ArtSize = 'md'): string | null => {
  if (!name) return null;
  if (!VITRINE) return imageUrl(name);
  const base = name.replace(/\.jpg$/i, '');
  const suffix = size === 'sm' && base.endsWith('-poster') ? '.sm' : size === 'hd' && base.endsWith('-backdrop') ? '.hd' : '';
  return `/img/${encodeURIComponent(`${base}${suffix}`)}.webp`;
};

export const imageUrl = (name: string | null | undefined): string | null => {
  if (!name) return null;
  return VITRINE ? `/images/${encodeURIComponent(name)}` : `/api/images/${encodeURIComponent(name)}`;
};

export const streamUrl = (fileId: string): string =>
  VITRINE ? (downloadUrls.get(fileId) ?? '') : `/api/stream/${encodeURIComponent(fileId)}`;

/** Piste son AAC à jouer en parallèle de la vidéo (muette), si la vidéo est en Dolby. */
export const audioTrackUrl = (fileId: string): string | null => (VITRINE ? (audioUrls.get(fileId) ?? null) : null);

/** Son converti pendant la visite : utilisable sans recharger la page. */
export const setAudioTrackUrl = (fileId: string, url: string): void => void audioUrls.set(fileId, url);

export const downloadUrl = (file: MediaFileDTO): string | null =>
  VITRINE ? (file.downloadUrl ?? null) : `/api/stream/${encodeURIComponent(file.id)}?download=1`;

export function openDownload(file: MediaFileDTO): void {
  const url = downloadUrl(file);
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
}
