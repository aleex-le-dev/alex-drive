import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronRight, CircleAlert, LoaderCircle, RefreshCw } from 'lucide-react';
import { autoSound, loadPendingSounds, runSoundSync, useSoundSync } from '../lib/soundSync';
import { loadCloud, runCloudSync, useCloudSync } from '../lib/librarySync';

function ago(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return 'à l’instant';
  if (minutes < 60) return `il y a ${minutes} min`;
  if (minutes < 1440) return `il y a ${Math.round(minutes / 60)} h`;
  return `il y a ${Math.round(minutes / 1440)} j`;
}

const plural = (count: number, word: string): string => `${count} ${word}${count > 1 ? 's' : ''}`;

function Names({ label, count, names, open = false }: { label: string; count?: number; names: string[]; open?: boolean }) {
  if (names.length === 0) return null;
  const hidden = (count ?? names.length) - names.length;
  return (
    <details open={open} className="group border-t border-white/10 py-3 text-sm">
      <summary className="flex cursor-pointer list-none items-center gap-2 font-semibold text-white [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 text-neutral-400 transition-transform group-open:rotate-90" />
        <span className="flex-1">{label}</span>
        {count !== undefined && <span className="tabular-nums text-neutral-300">{count}</span>}
      </summary>
      <ul className="mt-2 space-y-1 pl-6 text-neutral-300">
        {names.map((name, index) => (
          <li key={`${index}-${name}`} className="truncate">
            {name}
          </li>
        ))}
        {hidden > 0 && <li className="text-neutral-400">et {hidden} de plus</li>}
      </ul>
    </details>
  );
}

/** Synchronisation › Bibliothèque : la synchro est automatique (librarySync.ts), la carte montre l'état et permet de la forcer. */
export function SyncSection() {
  const { cloud, busy, finishedHere, error } = useCloudSync();
  const sound = useSoundSync();
  const [loaded, setLoaded] = useState(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    void loadCloud().finally(() => setLoaded(true));
    void loadPendingSounds();
    const clock = window.setInterval(() => {
      setTick((value) => value + 1);
      void loadPendingSounds();
    }, 30000);
    return () => window.clearInterval(clock);
  }, []);

  const waiting = busy || (!loaded && !cloud);
  const problems = waiting
    ? []
    : [...(error ? [error] : []), ...(!cloud ? ['État indisponible.'] : !cloud.enabled ? ['Synchro désactivée (SYNC_HEBERGEUR).'] : error ? [] : cloud.errors)];

  let headline = cloud?.finishedAt ? `À jour · ${ago(cloud.finishedAt)}` : 'Prête';
  if (busy) headline = cloud?.state === 'running' && cloud.total > 0 ? `Ajout ${cloud.done} / ${cloud.total}` : 'Recherche de nouveautés…';
  else if (waiting) headline = 'Chargement…';
  else if (problems.length > 0) headline = 'À vérifier';

  const changes =
    !busy && finishedHere && cloud
      ? [cloud.addedNames.length > 0 && plural(cloud.addedNames.length, 'ajout'), cloud.removedCount > 0 && plural(cloud.removedCount, 'retrait')].filter(Boolean)
      : [];
  const Icon = waiting ? LoaderCircle : problems.length > 0 ? CircleAlert : CheckCircle2;
  const tone = waiting ? 'animate-spin text-neutral-300' : problems.length > 0 ? 'text-amber-400' : 'text-emerald-400';

  return (
    <section className="mt-4 rounded-xl bg-white/5 p-5 ring-1 ring-white/10">
      <div className="flex items-center gap-3">
        <Icon className={`h-6 w-6 shrink-0 ${tone}`} />
        <div className="min-w-0 flex-1" aria-live="polite">
          <h3 className="text-xs text-neutral-400">Bibliothèque</h3>
          <p className="truncate font-semibold tabular-nums text-white">{headline}</p>
        </div>
        <button
          type="button"
          onClick={() => void runCloudSync().then(autoSound)}
          disabled={waiting || !cloud?.enabled}
          aria-label="Synchroniser maintenant"
          title="Synchroniser maintenant"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RefreshCw className="h-4 w-4" />
        </button>
      </div>

      {problems.map((line) => (
        <p key={line} className="mt-3 text-sm text-amber-400">
          {line}
        </p>
      ))}

      {changes.length > 0 && (
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-4 w-full rounded-md bg-white px-4 py-2 text-sm font-semibold text-black transition hover:bg-white/85"
        >
          {changes.join(', ')} · Recharger
        </button>
      )}

      {(sound.step || sound.pending > 0) && (
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/10 pt-4 text-sm">
          <p className="min-w-0 truncate text-neutral-300">{sound.title ?? `${plural(sound.pending, 'film')} sans son`}</p>
          {sound.step ? (
            <span className="shrink-0 tabular-nums text-white">{sound.step}</span>
          ) : (
            <button type="button" onClick={() => void runSoundSync()} className="shrink-0 rounded-md bg-white/10 px-3 py-1.5 font-semibold text-white hover:bg-white/20">
              Convertir
            </button>
          )}
        </div>
      )}
      {sound.error && <p className="mt-2 text-sm text-amber-400">Son : {sound.error}</p>}

      {sound.summary && (
        <div className="mt-4">
          <Names label="En attente de son" count={sound.pending} names={sound.summary.queue} open />
          <Names label="Sons ajoutés par le site" count={sound.summary.soundCount} names={sound.summary.sounds} />
          <Names label="Derniers films et épisodes ajoutés" names={sound.summary.added} />
          <Names label="Son impossible à convertir" count={sound.summary.failed.length} names={sound.summary.failed} />
        </div>
      )}
    </section>
  );
}
