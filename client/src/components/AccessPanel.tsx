import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { Check, ChevronDown, Copy, LoaderCircle, X } from 'lucide-react';
import { loadAccess, runAccess, type AccessAction, type AccessOverview } from '../lib/access';
import { lockScroll } from '../lib/scrollLock';

interface Props {
  onClose: () => void;
}

type Run = (action: AccessAction) => Promise<boolean>;

const BUTTON = 'shrink-0 rounded-md bg-white/10 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-white/20 disabled:opacity-50';
const PRIMARY = 'shrink-0 rounded-md bg-white px-3 py-1.5 text-sm font-semibold text-black transition hover:bg-white/85 disabled:opacity-50';

/** Une ligne courte ; le détail et les actions n'apparaissent qu'au clic. */
function Fold({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-t border-white/10">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex w-full items-center gap-3 py-3 text-left">
        <span className="min-w-0 flex-1 truncate text-white">{title}</span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-neutral-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="pb-4">{children}</div>}
    </li>
  );
}

const Detail = ({ children }: { children: ReactNode }) => <p className="mb-3 break-words text-sm text-neutral-400">{children}</p>;
const Actions = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap gap-2">{children}</div>;

/** Page « Accès » : inviter dans son espace, et voir qui y est. */
export function AccessPanel({ onClose }: Props) {
  const [data, setData] = useState<AccessOverview | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => lockScroll(), []);

  useEffect(() => {
    loadAccess()
      .then(setData)
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Chargement impossible'));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const run: Run = async (action) => {
    setBusy(true);
    setError(null);
    try {
      const next = await runAccess(action);
      setData(next);
      setLink(next.url ?? null);
      setCopied(false);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Action impossible');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const copy = async (): Promise<void> => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError('Copie impossible : sélectionnez le lien à la main.');
    }
  };

  const space = data?.spaces.find((entry) => entry.mine);
  const others = space?.members.filter((member) => !member.me) ?? [];
  const waiting = data?.invites.filter((invite) => invite.member) ?? [];

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
      className="fixed inset-0 z-[90] grid place-items-center bg-black/70 p-4 backdrop-blur-sm"
    >
      <motion.div
        initial={{ opacity: 0, y: 16, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 16, scale: 0.98 }}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Accès"
        className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl bg-[#181818] p-6 shadow-2xl ring-1 ring-white/10 md:p-8"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-semibold text-white">Accès</h2>
          <button type="button" onClick={onClose} aria-label="Fermer" className="grid h-9 w-9 place-items-center rounded-full bg-white/10 hover:bg-white/20">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Toujours visible en haut, même après une action tout en bas de la liste. */}
        {(error || link) && (
          <div className="sticky top-0 z-10 mt-4 rounded-xl bg-[#262626] p-4 ring-1 ring-white/20" aria-live="polite">
            {error && <p className="text-sm text-amber-400">{error}</p>}
            {link && (
              <>
                <p className="text-sm text-neutral-300">Lien à envoyer, valable une fois pendant 7 jours</p>
                <div className="mt-2 flex gap-2">
                  <input readOnly value={link} aria-label="Lien à envoyer" onFocus={(event) => event.target.select()} className="min-w-0 flex-1 rounded-md bg-black/40 px-3 py-2 text-sm text-white" />
                  <button type="button" onClick={() => void copy()} className={`${PRIMARY} flex items-center gap-1.5`}>
                    {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />} {copied ? 'Copié' : 'Copier'}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {!data && !error && <LoaderCircle className="mx-auto my-10 h-7 w-7 animate-spin text-neutral-300" />}

        {data?.admin && (
          <button type="button" disabled={busy} onClick={() => void run({ action: 'invite-member' })} className={`mt-5 ${PRIMARY}`}>
            Inviter dans mon espace
          </button>
        )}

        {space && others.length + space.freeProfiles.length + space.requests.length + waiting.length > 0 && (
          <ul className="mt-5 border-b border-white/10">
            {/* Une demande attend une réponse : l'adresse reste visible pour savoir qui l'on accepte. */}
            {space.requests.map((request) => (
              <li key={request.id} className="border-t border-white/10 py-3">
                <p className="text-white">{request.name} demande à rejoindre</p>
                <Detail>{request.email}</Detail>
                <Actions>
                  <button type="button" disabled={busy} onClick={() => void run({ action: 'accept', id: request.id })} className={PRIMARY}>
                    Accepter
                  </button>
                  <button type="button" disabled={busy} onClick={() => void run({ action: 'refuse', id: request.id })} className={BUTTON}>
                    Refuser
                  </button>
                </Actions>
              </li>
            ))}
            {others.map((member) => (
              <Fold key={member.id} title={member.profiles.join(', ') || member.email}>
                <Detail>{member.email}</Detail>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Couper l’accès de ${member.email} ? Son profil et sa liste sont conservés.`)) void run({ action: 'remove', id: member.id });
                  }}
                  className={BUTTON}
                >
                  Couper l’accès
                </button>
              </Fold>
            ))}
            {space.freeProfiles.map((profile) => (
              <Fold key={profile.id} title={profile.name}>
                <Actions>
                  {data?.admin && (
                    <button type="button" disabled={busy} onClick={() => void run({ action: 'claim', id: profile.id })} className={PRIMARY}>
                      Inviter
                    </button>
                  )}
                  {data?.admin && (
                    <button type="button" disabled={busy} onClick={() => void run({ action: 'keep', id: profile.id }).then((ok) => ok && window.location.reload())} className={BUTTON}>
                      Mettre dans mon compte
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`Supprimer définitivement le profil « ${profile.name} », sa liste et ses reprises ?`)) void run({ action: 'delete-profile', id: profile.id });
                    }}
                    className={BUTTON}
                  >
                    Supprimer
                  </button>
                </Actions>
              </Fold>
            ))}
            {/* Un lien pas encore utilisé garde une place parmi les 5 profils. */}
            {waiting.map((invite) => (
              <Fold key={invite.id} title="Invitation en attente">
                <button type="button" disabled={busy} onClick={() => void run({ action: 'revoke', id: invite.id })} className={BUTTON}>
                  Annuler le lien
                </button>
              </Fold>
            ))}
          </ul>
        )}
      </motion.div>
    </motion.div>
  );
}
