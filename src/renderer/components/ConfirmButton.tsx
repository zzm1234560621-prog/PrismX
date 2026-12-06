import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { useI18n } from '../lib/i18n';

export interface ConfirmButtonProps {
  children: ReactNode;
  /** Label shown once the button is armed for the second click. */
  confirmChildren?: ReactNode;
  className?: string;
  title?: string;
  disabled?: boolean;
  onConfirm: () => void | Promise<void>;
}

/**
 * Two-step destructive button: the first click arms it, the second one runs
 * `onConfirm`. Disarms itself after four seconds so a stray click can't linger.
 */
export function ConfirmButton({
  children,
  confirmChildren,
  className,
  title,
  disabled,
  onConfirm,
}: ConfirmButtonProps) {
  const { t } = useI18n();
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [armed]);

  return (
    <button
      type="button"
      className={`${className ?? 'btn btn-sm'}${armed ? ' is-armed' : ''}`}
      title={armed ? t('再次点击确认', 'Click again to confirm') : title}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        void onConfirm();
      }}
    >
      {armed ? (confirmChildren ?? t('确认?', 'Confirm?')) : children}
    </button>
  );
}

export default ConfirmButton;
