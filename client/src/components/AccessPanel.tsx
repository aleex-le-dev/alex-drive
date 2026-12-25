import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { Check, Copy, LoaderCircle, Wifi, X } from 'lucide-react';
import type { MediaItem } from '../types';
import { loadAccess, runAccess, type AccessAction, type AccessOverview, type Space } from '../lib/access';
import { lockScroll } from '../lib/scrollLock';

interface Props {
  /** Bibliothèque complète, pour choisir les titres visibles par un espace (admin). */
  items: MediaItem[];
  onClose: () => void;
}

type Run = (action: AccessAction) => Promise<boolean>;

const BUTTON = 'shrink-0 rounded-md bg-white/10 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-white/20 disabled:opacity-50';
const PRIMARY = 'shrink-0 rounded-md bg-white px-3 py-1.5 text-sm font-semibold text-black transition hover:bg-white/85 disabled:opacity-50';

const Line = ({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) => (
  <li className="flex flex-wrap items-center gap-2 border-t border-white/10 py-3">
    <div className="min-w-0 flex-1 basis-40">
      <p className="truncate text-white">{title}</p>
      {detail && <p className="truncate text-sm text-neutral-400">{detail}</p>}
    </div>
    {children}
  </li>
);

const Choice = ({ title, detail, children }: { title: string; detail: string; children: ReactNode }) => (
  <li className="flex items-center gap-3 border-t border-white/10 py-3">
    <div className="min-w-0 flex-1">
      <p className="text-white">{title}</p>
      <p className="text-sm text-neutral-400">{detail}</p>
    </div>
    {children}
  </li>
);

/** Page « Accès » : invitations, membres, demandes, Wi-Fi et titres visibles. */
export function AccessPanel({ items, onClose }: Props) {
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
        className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-[#181818] p-6 shadow-2xl ring-1 ring-white/10 md:p-8"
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
                <p className="text-sm text-neutral-300">Lien à envoyer (valable une fois, 7 jours). Il ne sera plus affiché ensuite.</p>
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
          <section className="mt-5">
            <h3 className="font-semibold text-white">Inviter un ami</h3>
            <ul className="mt-2">
              <Choice title="Dans mon espace" detail="Son propre profil et toute la bibliothèque. Il ne voit pas votre profil.">
                <button type="button" disabled={busy} onClick={() => void run({ action: 'invite-member' })} className={PRIMARY}>
                  Créer un lien
                </button>
              </Choice>
              <Choice title="Dans un espace séparé" detail="Seulement les titres que vous choisissez.">
                <button type="button" disabled={busy} onClick={() => void run({ action: 'invite' })} className={BUTTON}>
                  Créer un lien
                </button>
              </Choice>
            </ul>
            {data.invites.length > 0 && (
              <ul className="mt-3">
                {data.invites.map((invite) => (
                  <Line
                    key={invite.id}
                    title={invite.email ? `${invite.profile} réservé à ${invite.email}` : invite.profile ? `Lien pour le profil ${invite.profile}` : invite.member ? 'Invitation dans mon espace' : 'Invitation, espace séparé'}
                    detail={`Expire le ${new Date(invite.expiresAt * 1000).toLocaleDateString('fr-FR')}`}
                  >
                    <button type="button" disabled={busy} onClick={() => void run({ action: 'revoke', id: invite.id })} className={BUTTON}>
                      Annuler
                    </button>
                  </Line>
                ))}
              </ul>
            )}
          </section>
        )}

        {data?.spaces.map((space) => (
          <SpaceCard key={space.id} space={space} admin={data.admin} items={items} busy={busy} run={run} />
        ))}
      </motion.div>
    </motion.div>
  );
}

function SpaceCard({ space, admin, items, busy, run }: { space: Space; admin: boolean; items: MediaItem[]; busy: boolean; run: Run }) {
  const [choosing, setChoosing] = useState(false);
  return (
    <section className="mt-5 rounded-xl bg-white/5 p-5 ring-1 ring-white/10">
      <h3 className="font-semibold text-white">{space.mine ? 'Mon espace' : `Espace de ${space.name}`}</h3>
      <ul className="mt-3">
        {space.requests.map((request) => (
          <Line key={request.id} title={`${request.name} demande à rejoindre`} detail={request.email}>
            <button type="button" disabled={busy} onClick={() => void run({ action: 'accept', id: request.id })} className={PRIMARY}>
              Accepter
            </button>
            <button type="button" disabled={busy} onClick={() => void run({ action: 'refuse', id: request.id })} className={BUTTON}>
              Refuser
            </button>
          </Line>
        ))}
        {space.members.map((member) => (
          <Line key={member.id} title={member.profiles.join(', ') || member.email} detail={`${member.email}${member.owner ? ' · propriétaire' : ''}`}>
            {!member.me && (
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
            )}
          </Line>
        ))}
        {space.freeProfiles.map((profile) => (
          <Line key={profile.id} title={profile.name} detail="Sans compte Google · liste et reprises conservées">
            {admin && (
              <button type="button" disabled={busy} onClick={() => void run({ action: 'claim', id: profile.id })} className={PRIMARY}>
                Créer son lien
              </button>
            )}
            {admin && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const email = window.prompt(`Adresse Google de ${profile.name} : ce compte retrouvera le profil en se connectant.`)?.trim();
                  if (email) void run({ action: 'claim', id: profile.id, email });
                }}
                className={BUTTON}
              >
                Réserver à un e-mail
              </button>
            )}
            {admin && space.mine && (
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
          </Line>
        ))}
        {space.mine && !admin && (
          <Line title="Wi-Fi principal" detail={space.networkHere ? 'Vous êtes dessus' : space.network ? 'Confirmé, mais vous êtes sur un autre réseau' : 'Pas encore confirmé'}>
            {!space.networkHere && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('Êtes-vous bien sur le Wi-Fi de votre foyer (pas en 4G/5G) ?')) void run({ action: 'network' });
                }}
                className={`${PRIMARY} flex items-center gap-1.5`}
              >
                <Wifi className="h-4 w-4" /> Confirmer
              </button>
            )}
            {space.network && (
              <button type="button" disabled={busy} onClick={() => void run({ action: 'forget-network' })} className={BUTTON}>
                Oublier
              </button>
            )}
          </Line>
        )}
        {admin && !space.mine && (
          <Line title="Titres visibles" detail={space.full ? 'Toute la bibliothèque' : space.items?.length ? `${space.items.length} titre(s)` : 'Aucun pour le moment'}>
            <button type="button" onClick={() => setChoosing((value) => !value)} className={BUTTON}>
              {choosing ? 'Fermer' : 'Choisir'}
            </button>
          </Line>
        )}
      </ul>
      {choosing && <TitlePicker space={space} items={items} busy={busy} run={run} onDone={() => setChoosing(false)} />}
    </section>
  );
}

const fold = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

function TitlePicker({ space, items, busy, run, onDone }: { space: Space; items: MediaItem[]; busy: boolean; run: Run; onDone: () => void }) {
  const [full, setFull] = useState(Boolean(space.full));
  const [chosen, setChosen] = useState(() => new Set(space.items ?? []));
  const [query, setQuery] = useState('');
  const sorted = useMemo(() => [...items].sort((a, b) => a.title.localeCompare(b.title, 'fr')), [items]);
  const shown = useMemo(() => sorted.filter((item) => fold(item.title).includes(fold(query.trim()))), [sorted, query]);

  const toggle = (id: string): void =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <div className="border-t border-white/10 pt-4">
      <label className="flex items-center gap-3 text-white">
        <input type="checkbox" checked={full} onChange={(event) => setFull(event.target.checked)} className="h-5 w-5 accent-ap-red" />
        Toute la bibliothèque, nouveautés comprises
      </label>
      {!full && (
        <>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Chercher un titre"
            aria-label="Chercher un titre"
            className="mt-4 w-full rounded-md bg-black/40 px-3 py-2 text-white placeholder:text-neutral-400"
          />
          <ul className="mt-3 max-h-64 overflow-y-auto">
            {shown.map((item) => (
              <li key={item.id}>
                <label className="flex cursor-pointer items-center gap-3 rounded px-2 py-1.5 text-sm text-neutral-200 hover:bg-white/10">
                  <input type="checkbox" checked={chosen.has(item.id)} onChange={() => toggle(item.id)} className="h-4 w-4 shrink-0 accent-ap-red" />
                  <span className="truncate">
                    {item.title}
                    {item.year ? ` (${item.year})` : ''}
                  </span>
                </label>
              </li>
            ))}
            {shown.length === 0 && <li className="py-3 text-sm text-neutral-400">Aucun titre trouvé.</li>}
          </ul>
        </>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void run({ action: 'catalog', id: space.id, full, items: [...chosen] }).then((ok) => ok && onDone())}
        className={`mt-4 ${PRIMARY}`}
      >
        {full ? 'Enregistrer' : `Enregistrer (${chosen.size})`}
      </button>
    </div>
  );
}
