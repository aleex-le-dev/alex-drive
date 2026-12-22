import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, CheckCircle2, CircleAlert, Clapperboard, FileSearch, LoaderCircle, RefreshCw, Tv } from 'lucide-react';

/** Avancement publié par l'agent du PC (server/src/sync-agent.ts) dans sync-status.json. */
interface CheckResult {
  checkedAt: string;
  state: 'running' | 'done' | 'failed';
  added: string[];
  removed: string[];
  error?: string;
}

interface SyncStatus {
  state: 'idle' | 'running' | 'done' | 'failed';
  check?: CheckResult;
  agentSeenAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  step: string;
  lines: string[];
  disk?: { state: 'ok' | 'absent' | 'unknown'; checkedAt: string };
}

/** Synchro directe par l'hébergeur (server/src/php/cloud.php), utilisée quand le PC est éteint. */
interface CloudStatus {
  enabled: boolean;
  state?: 'idle' | 'running' | 'done' | 'failed';
  total: number;
  done: number;
  addedNames: string[];
  removedCount: number;
  errors: string[];
  finishedAt: string | null;
}

async function cloudCall<T>(action?: 'check' | 'start' | 'step'): Promise<T> {
  const response = await fetch('/__api/cloud', {
    cache: 'no-store',
    credentials: 'include',
    ...(action ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) } : {})
  });
  const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `Erreur ${response.status}`);
  return body;
}

/** Le PC signale sa présence toutes les 5 min : au-delà de 7 min sans nouvelles, il est sans doute éteint. */
const OFFLINE_MS = 7 * 60 * 1000;

function ago(iso: string | null): string {
  if (!iso) return 'jamais';
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `il y a ${seconds} s`;
  if (seconds < 3600) return `il y a ${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `il y a ${Math.round(seconds / 3600)} h`;
  return `il y a ${Math.round(seconds / 86400)} j`;
}

/** « Ici.tout.commence.S07E65.FRENCH.1080p….mkv » → { title: 'Ici tout commence', episode: 'S07E65' }. */
function readName(fileName: string): { title: string; episode: string | null; year: string | null } {
  const base = (fileName.split('/').pop() ?? fileName).replace(/\.[a-z0-9]{2,4}$/i, '');
  const episode = /\bS(\d{1,2})[ .]?E(\d{1,3})\b/i.exec(base);
  const year = /(?:^|[ .(_-])((?:19|20)\d{2})(?=$|[ .)_-])/.exec(base);
  const cut = Math.min(
    ...[episode?.index, year?.index, /\b(?:2160p|1080p|720p|4k|multi|french|vff|vostfr|web|bluray|x26[45]|h26[45])\b/i.exec(base)?.index].filter(
      (index): index is number => typeof index === 'number' && index > 0
    ),
    base.length
  );
  const title = base.slice(0, cut).replace(/[._]+/g, ' ').replace(/^\d+\s+/, '').replace(/[\s(-]+$/, '').trim() || base;
  return {
    title,
    episode: episode ? `S${episode[1].padStart(2, '0')}E${episode[2].padStart(2, '0')}` : null,
    year: year?.[1] ?? null
  };
}

interface ChangeGroup {
  key: string;
  kind: 'added' | 'removed';
  title: string;
  episodes: string[];
  year: string | null;
}

/** Regroupe les épisodes d'une même série (« 3 épisodes : S07E65 → E67 »). */
function groupChanges(added: string[], removed: string[]): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup>();
  for (const [kind, names] of [['added', added], ['removed', removed]] as const) {
    for (const name of names) {
      const parsed = readName(name);
      const key = `${kind}:${parsed.title.toLowerCase()}${parsed.episode ? '' : `:${name}`}`;
      const group = groups.get(key) ?? { key, kind, title: parsed.title, episodes: [], year: parsed.year };
      if (parsed.episode) group.episodes.push(parsed.episode);
      groups.set(key, group);
    }
  }
  return [...groups.values()].map((group) => ({ ...group, episodes: group.episodes.sort() }));
}

function episodeSummary(episodes: string[]): string {
  if (episodes.length === 1) return `Épisode ${episodes[0]}`;
  return `${episodes.length} épisodes · ${episodes[0]} → ${episodes[episodes.length - 1].replace(/^S\d+/, '')}`;
}

/**
 * Paramètres › Synchronisation : un bouton dépose une demande sur le site ; l'agent du PC (allumé)
 * la récupère sous 30 s et lance scan + liens + pistes son + publication.
 */
export function SyncSection() {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [pending, setPending] = useState<'sync' | 'check' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cloud, setCloud] = useState<CloudStatus | null>(null);
  const [cloudCheck, setCloudCheck] = useState<CheckResult | null>(null);
  const [cloudBusy, setCloudBusy] = useState<'sync' | 'check' | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [statusResponse, requestResponse] = await Promise.all([
        fetch(`/sync-status.json?t=${Date.now()}`, { cache: 'no-store', credentials: 'include' }),
        fetch('/__api/sync', { cache: 'no-store', credentials: 'include' })
      ]);
      if (statusResponse.ok) setStatus((await statusResponse.json()) as SyncStatus);
      if (requestResponse.ok) {
        const request = (await requestResponse.json()) as { requestedAt?: string | null; kind?: string; auto?: boolean };
        // « auto » : complément (son, images HD) laissé au PC par la synchro directe, rien à attendre ici.
        setPending(request.requestedAt && !request.auto ? (request.kind === 'check' ? 'check' : 'sync') : null);
      }
    } catch {
      // réessayé au prochain passage
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    cloudCall<CloudStatus>().then(setCloud).catch(() => undefined);
  }, []);

  /** PC éteint : l'hébergeur travaille par étapes courtes, la page les enchaîne jusqu'à la fin. */
  const runCloud = async (action: 'request' | 'check'): Promise<void> => {
    setError(null);
    setCloudBusy(action === 'check' ? 'check' : 'sync');
    try {
      if (action === 'check') {
        setCloudCheck(await cloudCall<CheckResult>('check'));
        return;
      }
      setCloudCheck(null);
      let next = await cloudCall<CloudStatus>('start');
      setCloud(next);
      while (next.state === 'running') {
        next = await cloudCall<CloudStatus>('step');
        setCloud(next);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Synchronisation impossible');
    } finally {
      setCloudBusy(null);
    }
  };

  const request = async (action: 'request' | 'check'): Promise<void> => {
    if (direct) return runCloud(action);
    setError(null);
    try {
      const response = await fetch('/__api/sync', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
      });
      if (!response.ok) throw new Error(`Erreur ${response.status}`);
      setPending(action === 'check' ? 'check' : 'sync');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Demande impossible');
    }
  };

  const online = Boolean(status && Date.now() - new Date(status.agentSeenAt).getTime() < OFFLINE_MS);
  const direct = !online && Boolean(cloud?.enabled);
  const running = (status?.state === 'running' && online) || cloudBusy === 'sync';
  const checking = (status?.check?.state === 'running' && online) || (pending === 'check' && !direct) || cloudBusy === 'check';
  const busy = running || (pending === 'sync' && !direct);
  const check = direct ? cloudCheck : status?.check;

  return (
    <section className="mt-4 rounded-xl bg-white/5 p-5 ring-1 ring-white/10">
      <div className="flex items-center gap-3">
        <RefreshCw className={`h-5 w-5 text-ap-red ${running ? 'animate-spin' : ''}`} />
        <h3 className="font-semibold text-white">Synchronisation de la bibliothèque</h3>
        <span
          className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
            online || direct ? 'bg-emerald-500/15 text-emerald-400' : 'bg-white/10 text-neutral-400'
          }`}
        >
          <span className={`h-2 w-2 rounded-full ${online || direct ? 'bg-emerald-400' : 'bg-neutral-400'}`} />
          {online ? 'PC allumé' : direct ? 'Synchro directe' : 'PC éteint'}
        </span>
      </div>
      <p className="mt-1 text-xs text-neutral-400">
        {direct
          ? 'PC éteint : le site interroge la Freebox lui-même et ajoute les nouveaux films. Le son Dolby sera converti au prochain allumage du PC.'
          : 'Nouveaux films sur la Freebox, fichiers renommés ou déplacés : le PC scanne le disque, crée les liens et le son, puis met le site à jour.'}
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void request('check')}
          disabled={busy || checking || (!online && !direct)}
          className="inline-flex items-center gap-2 rounded-md bg-white/10 px-4 py-2 text-sm font-semibold text-white ring-1 ring-white/15 transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {checking ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <FileSearch className="h-4 w-4" />}
          {checking ? 'Vérification…' : 'Vérifier les nouveautés'}
        </button>
        <button
          type="button"
          onClick={() => void request('request')}
          disabled={busy || checking || (!online && !direct)}
          className="inline-flex items-center gap-2 rounded-md bg-white px-4 py-2 text-sm font-semibold text-black transition hover:bg-white/85 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          {running ? 'Synchronisation en cours…' : pending === 'sync' ? 'Demande envoyée, le PC démarre…' : 'Synchroniser maintenant'}
        </button>
      </div>

      {check && check.state !== 'running' && !checking && (
        <div className="mt-4 rounded-xl bg-black/30 p-4 text-sm ring-1 ring-white/5">
          {check.state === 'failed' ? (
            <p className="text-amber-400">Vérification impossible : {check.error}</p>
          ) : check.added.length === 0 && check.removed.length === 0 ? (
            <p className="inline-flex items-center gap-1.5 text-emerald-400">
              <CheckCircle2 className="h-4 w-4" /> Le site est à jour ({ago(check.checkedAt)}).
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {check.added.length > 0 && (
                  <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-400">
                    +{check.added.length} nouveauté{check.added.length > 1 ? 's' : ''}
                  </span>
                )}
                {check.removed.length > 0 && (
                  <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-semibold text-neutral-300">
                    −{check.removed.length} retiré{check.removed.length > 1 ? 's' : ''}
                  </span>
                )}
                <span className="ml-auto text-xs text-neutral-500">Vérifié {ago(check.checkedAt)}</span>
              </div>
              <ul className="mt-3 max-h-64 space-y-2 overflow-y-auto">
                {groupChanges(check.added, check.removed).map((group) => {
                  const added = group.kind === 'added';
                  const Icon = group.episodes.length > 0 ? Tv : Clapperboard;
                  return (
                    <li key={group.key} className={`flex items-center gap-3 rounded-lg bg-white/[0.04] p-2.5 ring-1 ring-white/5 ${added ? '' : 'opacity-60'}`}>
                      <span
                        className={`grid h-10 w-10 shrink-0 place-items-center rounded-md ${added ? 'bg-emerald-500/15 text-emerald-400' : 'bg-white/10 text-neutral-400'}`}
                      >
                        <Icon className="h-5 w-5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className={`block truncate font-semibold ${added ? 'text-white' : 'text-neutral-300 line-through decoration-neutral-500'}`}>{group.title}</span>
                        <span className="block truncate text-xs text-neutral-400">
                          {group.episodes.length > 0 ? episodeSummary(group.episodes) : group.year ? `Film · ${group.year}` : 'Film'}
                        </span>
                      </span>
                      <span
                        className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide ${
                          added ? 'bg-emerald-500 text-black' : 'bg-white/10 text-neutral-400'
                        }`}
                      >
                        {added ? 'Nouveau' : 'Retiré'}
                      </span>
                    </li>
                  );
                })}
              </ul>
              <p className="mt-3 inline-flex items-center gap-1.5 text-xs text-neutral-400">
                <ArrowUp className="h-3.5 w-3.5" /> Pas encore sur le site : lancez « Synchroniser maintenant ».
              </p>
            </>
          )}
        </div>
      )}
      {online && status?.disk?.state === 'absent' && (
        <p className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-400 ring-1 ring-amber-500/20">
          <CircleAlert className="h-4 w-4 shrink-0" /> Disque de la Freebox introuvable : rebranchez-le (lecture impossible en attendant).
        </p>
      )}
      {direct && cloudBusy === 'sync' && (
        <p className="mt-3 text-sm text-neutral-300">
          {cloud && cloud.state === 'running' && cloud.total > 0 ? `${cloud.done} / ${cloud.total} vidéo(s) ajoutée(s)…` : 'Lecture du disque de la Freebox…'} Gardez cette page ouverte.
        </p>
      )}
      {direct && !cloudBusy && cloud?.state === 'done' && (
        <div className="mt-3 space-y-2 text-sm">
          <p className="inline-flex items-center gap-1.5 text-emerald-400">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {cloud.addedNames.length > 0 || cloud.removedCount > 0
              ? `${cloud.addedNames.length} ajout(s), ${cloud.removedCount} retrait(s) ${ago(cloud.finishedAt)}`
              : `Rien de nouveau sur la Freebox (${ago(cloud.finishedAt)})`}
          </p>
          {cloud.errors.map((line) => (
            <p key={line} className="text-xs text-amber-400">
              {line}
            </p>
          ))}
          {(cloud.addedNames.length > 0 || cloud.removedCount > 0) && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-md bg-white/10 px-4 py-2 text-sm font-semibold text-white ring-1 ring-white/15 transition hover:bg-white/20"
            >
              Recharger le catalogue
            </button>
          )}
        </div>
      )}
      {!online && !direct && <p className="mt-2 text-xs text-amber-400">Allumez le PC (l'agent démarre avec Windows) pour lancer une synchronisation.</p>}
      {error && <p className="mt-2 text-xs text-amber-400">{error}</p>}

      {status && !direct && (
        <div className="mt-4 space-y-1.5 text-sm">
          {running && (
            <p className="text-neutral-300">
              Étape : <span className="font-semibold text-white">{status.step}</span> · démarrée {ago(status.startedAt)}
            </p>
          )}
          {!running && status.state === 'done' && (
            <p className="inline-flex items-center gap-1.5 text-emerald-400">
              <CheckCircle2 className="h-4 w-4" /> Dernière synchronisation réussie {ago(status.finishedAt)}
            </p>
          )}
          {!running && status.state === 'failed' && (
            <p className="inline-flex items-center gap-1.5 text-amber-400">
              <CircleAlert className="h-4 w-4" /> Dernière synchronisation en échec {ago(status.finishedAt)}
            </p>
          )}
          {status.lines.length > 0 && (status.state !== 'idle' || running) && (
            <ul className="mt-2 space-y-0.5 rounded-lg bg-black/30 p-3 font-mono text-[11px] leading-relaxed text-neutral-300">
              {status.lines.map((line, index) => (
                <li key={`${index}-${line}`} className="truncate">
                  {line}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
