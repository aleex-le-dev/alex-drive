import { Download } from 'lucide-react';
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
