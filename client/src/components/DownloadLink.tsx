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
      {label}
    </a>
  );
}

interface DownloadButtonProps {
  file: MediaFileDTO;
  /** `full` : texte dans le bouton · `caption` : texte dessous (aperçu mobile) · `icon` : sans texte (listes). */
  variant: 'full' | 'caption' | 'icon';
  className?: string;
}

/** Un seul bouton, deux moitiés : télécharger, ou copier l'adresse du fichier (qui l'ouvre télécharge, sans passer par le site). */
export function DownloadButton({ file, variant, className = '' }: DownloadButtonProps) {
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
  const full = variant === 'full';
  const half = `inline-flex items-center justify-center transition hover:bg-white/15 focus-visible:bg-white/25 active:bg-white/25 ${full ? 'h-9' : 'h-10 w-10'}`;
  const pill = (
    <span
      className={`inline-flex shrink-0 divide-x divide-white/25 overflow-hidden rounded-full text-white transition ${
        full ? 'border-2 border-white/50 bg-black/40 text-sm hover:border-white' : 'ring-1 ring-white/30'
      } ${variant === 'caption' ? '' : className}`}
    >
      <DownloadLink
        file={file}
        label={full ? `Télécharger · ${formatSize(file.size)}` : undefined}
        className={`${half} ${full ? 'gap-2 px-4' : ''}`}
      />
      <button
        type="button"
        onClick={() => void copy()}
        title="Copier le lien de téléchargement"
        aria-label={copied ? 'Lien copié' : 'Copier le lien de téléchargement'}
        className={`${half} ${full ? 'px-3' : ''}`}
      >
        {copied ? <Check className="h-5 w-5 text-emerald-400" /> : <Link className="h-5 w-5" />}
      </button>
    </span>
  );
  if (variant !== 'caption') return pill;
  return (
    <span className={`flex flex-col items-center gap-1 text-[11px] text-neutral-300 ${className}`}>
      {pill}
      {copied ? 'Lien copié' : `Télécharger · ${formatSize(file.size)}`}
    </span>
  );
}
