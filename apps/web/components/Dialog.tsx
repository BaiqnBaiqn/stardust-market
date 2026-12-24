'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

/**
 * A modal. It closes from its Close button or Escape, never from a tap outside it: these dialogs
 * hold a deposit amount or a wallet step in progress, and a stray tap must not throw that away.
 * `held` also blocks Escape and makes Close ask once more, for the moments when closing would
 * lose something; `heldWarning` says what.
 */
export function Dialog({
  title,
  onClose,
  held = false,
  heldWarning = 'This amount is not shown anywhere else.',
  children,
}: {
  title: string;
  onClose: () => void;
  held?: boolean;
  heldWarning?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);
  // Once there is nothing left to lose, Close goes back to closing at the first press.
  useEffect(() => {
    if (!held) setAsked(false);
  }, [held]);
  const confirming = held && asked;
  return (
    <dialog ref={ref} className="dialog" aria-labelledby={titleId} onClose={onClose} onCancel={(e) => held && e.preventDefault()}>
      <div className="dialog-body">
        <div className="dialog-head">
          <h2 id={titleId}>{title}</h2>
          <div className="dialog-close">
            {confirming && <p role="alert">{heldWarning}</p>}
            <button type="button" className="pill" onClick={() => (held && !asked ? setAsked(true) : onClose())}>
              {confirming ? 'Close anyway' : 'Close'}
            </button>
          </div>
        </div>
        {children}
      </div>
    </dialog>
  );
}

/** A value to copy out, with a button that says whether the copy worked. */
export function CopyField({ label, value, display }: { label: string; value: string; display?: string }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const copy = async () => {
    let next: 'copied' | 'failed';
    try {
      await navigator.clipboard.writeText(value);
      next = 'copied';
    } catch {
      next = 'failed';
    }
    setResult(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(null), next === 'copied' ? 1500 : 4000);
  };

  return (
    <div className="copy-field">
      <span className="copy-label">{label}</span>
      <output>{display ?? value}</output>
      <button type="button" aria-label={`Copy ${label}`} onClick={copy}>
        {result === 'copied' ? 'Copied' : result === 'failed' ? 'Copy failed' : 'Copy'}
      </button>
      <span className="visually-hidden" aria-live="polite">
        {result === 'copied' ? `${label} copied` : result === 'failed' ? `Could not copy ${label}. Select it and copy it by hand.` : ''}
      </span>
    </div>
  );
}
