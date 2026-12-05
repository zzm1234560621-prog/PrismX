import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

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
  confirmChildren = '确认?',
  className,
  title,
  disabled,
  onConfirm,
}: ConfirmButtonProps) {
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
      title={armed ? '再次点击确认' : title}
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
      {armed ? confirmChildren : children}
    </button>
  );
}

export default ConfirmButton;
