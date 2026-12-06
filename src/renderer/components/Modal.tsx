import { useEffect } from 'react';
import type { ReactNode } from 'react';

import { useI18n } from '../lib/i18n';
import { useUi } from '../lib/ui';
import { CloseIcon } from '../lib/Icons';

export interface ModalProps {
  /** Unique overlay id; the shell hides the native browser view while any overlay is open. */
  id: string;
  title: string;
  subtitle?: string;
  size?: 'md' | 'lg' | 'xl';
  dismissible?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function Modal({
  id,
  title,
  subtitle,
  size = 'md',
  dismissible = true,
  onClose,
  children,
  footer,
}: ModalProps) {
  const ui = useUi();
  const { t } = useI18n();

  useEffect(() => {
    ui.openOverlay(id);
    return () => ui.closeOverlay(id);
  }, [ui, id]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (!dismissible) return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissible, onClose]);

  const closeLabel = t('关闭', 'Close');

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (!dismissible) return;
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`modal modal-${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="modal-header">
          <div className="modal-heading">
            <h2>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            title={t('关闭 (Esc)', 'Close (Esc)')}
            aria-label={closeLabel}
          >
            <CloseIcon size={16} />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-footer">{footer}</footer> : null}
      </div>
    </div>
  );
}
