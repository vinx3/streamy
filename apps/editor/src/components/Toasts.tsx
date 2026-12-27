import { CircleAlert, Info, X } from 'lucide-react';
import { useEditor } from '../store/context.js';

export function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  const dismiss = useEditor((s) => s.dismissToast);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast ${t.kind}`}
          role={t.kind === 'error' ? 'alert' : 'status'}
        >
          {t.kind === 'error' ? <CircleAlert size={14} /> : <Info size={14} />}
          <span>{t.text}</span>
          <button className="icon-btn xs" onClick={() => dismiss(t.id)} aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
