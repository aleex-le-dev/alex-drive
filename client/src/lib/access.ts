/** Droits de cet appareil, donnés par la passerelle (gate.php, /__api/state). Serveur maison : tout est permis. */
export interface Access {
  /** Espace créé depuis l'extérieur : un seul profil, le sien. */
  member: boolean;
  /** Peut modifier les profils (à la maison, il faut d'abord entrer le code). */
  manage: boolean;
  /** Peut lire les vidéos ; sinon téléchargement seulement. */
  play: boolean;
}

let access: Access = { member: false, manage: true, play: true };

export const getAccess = (): Access => access;

export const setAccess = (next: Access | undefined): void => {
  if (next) access = next;
};
