/** Comptes Google et espaces par foyer (server/src/php/acces.php), vitrine uniquement. */

export interface Account {
  name: string;
  email: string;
  admin: boolean;
  /** Propriétaire de son espace : accepte les membres et confirme le Wi-Fi. */
  owner: boolean;
  /** Voit toute la bibliothèque, donc aussi la synchronisation. */
  sync: boolean;
  canAdd: boolean;
  /** L'espace n'a pas encore de Wi-Fi principal. */
  askNetwork: boolean;
  /** Demandes en attente d'accord. */
  requests: number;
}

export interface Space {
  id: string;
  name: string;
  mine: boolean;
  members: Array<{ id: string; email: string; owner: boolean; me: boolean; profiles: string[] }>;
  /** Profils sans compte : gardés avec leur liste et leurs reprises, à rattacher. */
  freeProfiles: Array<{ id: string; name: string }>;
  requests: Array<{ id: string; name: string; email: string }>;
  network: boolean;
  networkHere: boolean;
  full?: boolean;
  items?: string[];
}

export interface AccessOverview {
  admin: boolean;
  spaces: Space[];
  invites: Array<{ id: string; expiresAt: number; profile: string | null; email: string | null; member: boolean }>;
  /** Lien tout juste créé : affiché une seule fois. */
  url?: string;
}

export type AccessAction =
  | { action: 'invite' | 'invite-member' | 'network' | 'forget-network' }
  /** Avec une adresse : profil réservé à ce compte Google, sans lien à envoyer. */
  | { action: 'claim'; id: string; email?: string }
  | { action: 'keep' | 'revoke' | 'accept' | 'refuse' | 'remove' | 'delete-profile'; id: string }
  | { action: 'catalog'; id: string; full: boolean; items: string[] };

/** Ferme la session de ce compte sur tous ses appareils, celui-ci compris. */
export async function logoutEverywhere(): Promise<void> {
  const response = await fetch('/__api/deconnexion', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (!response.ok) throw new Error('Déconnexion impossible, réessayez.');
}

async function call(init: RequestInit = {}): Promise<AccessOverview> {
  const response = await fetch('/__api/access', { cache: 'no-store', credentials: 'include', ...init });
  const body = (await response.json().catch(() => ({}))) as AccessOverview & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Erreur ${response.status}`);
  return body;
}

export const loadAccess = (): Promise<AccessOverview> => call();

export const runAccess = (action: AccessAction): Promise<AccessOverview> =>
  call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action) });
