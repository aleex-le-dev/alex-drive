import { useEffect } from 'react';
import { motion } from 'framer-motion';
import { X } from 'lucide-react';
import { lockScroll } from '../lib/scrollLock';
import { SyncSection } from './SyncSection';

interface Props {
  onClose: () => void;
}

/** Page Synchronisation. */
export function SettingsPanel({ onClose }: Props) {
  useEffect(() => lockScroll(), []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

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
        aria-label="Synchronisation"
        className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl bg-[#181818] p-6 shadow-2xl ring-1 ring-white/10 md:p-8"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-semibold text-white">Synchronisation</h2>
          <button type="button" onClick={onClose} aria-label="Fermer" className="grid h-9 w-9 place-items-center rounded-full bg-white/10 hover:bg-white/20">
            <X className="h-5 w-5" />
          </button>
        </div>

        <SyncSection />
      </motion.div>
    </motion.div>
  );
}
