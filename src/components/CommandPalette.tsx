import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Search, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';

export interface CommandPaletteAction {
  id: string;
  labelEn: string;
  labelAr: string;
  groupEn: string;
  groupAr: string;
  keywords?: string;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  actions: CommandPaletteAction[];
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, onClose, actions }) => {
  const { locale } = useI18n();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.labelEn.toLowerCase().includes(q) ||
        a.labelAr.toLowerCase().includes(q) ||
        a.groupEn.toLowerCase().includes(q) ||
        (a.keywords || '').toLowerCase().includes(q),
    );
  }, [actions, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/70 px-4 pt-20 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="glass-panel w-full max-w-lg overflow-hidden rounded-2xl border border-slate-700/80 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
          <Search className="h-4 w-4 text-slate-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'Enter' && filtered[0]) {
                filtered[0].onSelect();
                onClose();
              }
            }}
            placeholder={
              locale === 'ar'
                ? 'انتقل إلى أداة أو نموذج أو إعدادات...'
                : 'Jump to an authorized tool, form, or setting...'
            }
            className="flex-1 bg-transparent text-sm text-white placeholder-slate-500 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-72 overflow-y-auto p-2">
          {filtered.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-slate-400">
              {locale === 'ar' ? 'لا توجد أوامر مطابقة لنطاق صلاحياتك.' : 'No matching authorized actions.'}
            </p>
          ) : (
            filtered.map((action) => (
              <button
                key={action.id}
                type="button"
                onClick={() => {
                  action.onSelect();
                  onClose();
                }}
                className="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-start text-xs text-slate-200 transition hover:bg-slate-800/80"
              >
                <div>
                  <div className="font-medium text-white">
                    {locale === 'ar' ? action.labelAr : action.labelEn}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {locale === 'ar' ? action.groupAr : action.groupEn}
                  </div>
                </div>
                <CornerDownLeft className="h-3.5 w-3.5 text-slate-500" />
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
