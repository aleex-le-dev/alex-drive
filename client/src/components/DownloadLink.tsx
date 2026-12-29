import { useState } from 'react';
import { Check, Download, Link } from 'lucide-react';
import type { MediaFileDTO } from '../types';
import { downloadUrl } from '../lib/api';
import { formatSize } from '../lib/format';

/** Enregistre la vidéo sur l'appareil, pour la regarder sans réseau. */
export function DownloadLink({ file, label, className }: { file: MediaFileDTO; label?: string; className: string }) {
  const href = downloadUrl(file);
  if (!href) return null;
  return (
    <a
      href={href}
      download={file.name}
      target={__VITRINE__ ? '_blank' : undefined}
      rel="noopener noreferrer"
      title={`Télécharger ${file.name} (${formatSize(file.size)})`}
      aria-label={`Télécharger ${file.name}`}
      onClick={(event) => event.stopPropagation()}
      className={className}
    >
      <Download className="h-5 w-5" />
      {label && `${label} (${formatSize(file.size)})`}
    </a>
  );
}

/** Copie l'adresse du fichier : qui l'ouvre télécharge la vidéo, sans passer par le site. */
export function CopyLink({ file, label, className, iconClassName }: { file: MediaFileDTO; label?: string; className: string; iconClassName?: string }) {
  const [copied, setCopied] = useState(false);
  const href = downloadUrl(file);
  if (!href) return null;
  const url = new URL(href, window.location.href).href;
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copiez ce lien :', url);
    }
  };
  return (
    <button type="button" onClick={() => void copy()} title="Copier le lien de téléchargement" aria-label={copied ? 'Lien copié' : 'Copier le lien de téléchargement'} className={className}>
      <span className={iconClassName}>{copied ? <Check className="h-5 w-5" /> : <Link className="h-5 w-5" />}</span>
      {label && <span aria-live="polite">{copied ? 'Copié' : label}</span>}
    </button>
  );
}
