import { useState } from 'react';
import { Wifi } from 'lucide-react';
import { runAccess } from '../lib/access';

const LATER_KEY = 'alexflix:wifi-plus-tard';

/** À la création de l'espace : confirme que la connexion actuelle est le Wi-Fi principal du foyer. */
export function NetworkPrompt() {
  const [open, setOpen] = useState(() => {
    try {
      return sessionStorage.getItem(LATER_KEY) === null;
    } catch {
      return true;
    }
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;

  const later = (): void => {
    try {
      sessionStorage.setItem(LATER_KEY, '1');
    } catch {
      // la question reviendra à la prochaine page
    }
    setOpen(false);
  };

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await runAccess({ action: 'network' });
      setOpen(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Confirmation impossible');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[95] grid place-items-center bg-black/80 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="wifi-titre" className="w-full max-w-md rounded-2xl bg-[#181818] p-6 ring-1 ring-white/10 md:p-8">
        <Wifi className="h-9 w-9 text-ap-red" />
        <h2 id="wifi-titre" className="mt-4 text-2xl font-semibold text-white">
          Êtes-vous sur le Wi-Fi principal de votre foyer ?
        </h2>
        <p className="mt-3 text-neutral-300">
          Les personnes connectées à ce Wi-Fi pourront demander à rejoindre votre espace. Vous devrez accepter chacune d’elles.
        </p>
        <p className="mt-2 text-sm text-neutral-400">En 4G/5G, à l’hôtel ou chez quelqu’un d’autre, choisissez « Plus tard ».</p>
        {error && <p className="mt-4 text-sm text-amber-400">{error}</p>}
        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => void confirm()}
            className="rounded-md bg-white px-5 py-2.5 font-semibold text-black hover:bg-white/85 disabled:opacity-60"
          >
            Oui, c’est chez moi
          </button>
          <button type="button" disabled={busy} onClick={later} className="rounded-md bg-white/10 px-5 py-2.5 font-semibold text-white hover:bg-white/20">
            Plus tard
          </button>
        </div>
      </div>
    </div>
  );
}
