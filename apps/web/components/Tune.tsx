'use client';

import { useEffect, useRef, useState } from 'react';
import { cleanPreset, CONTROLS, GROUPS, numberOf, presetOf, TUNE_ALLOWED, type Control, type Values } from '@/lib/tune';

const root = () => document.documentElement;

/**
 * The tuning panel: every taste value as a control, applied live. Add `?tune=1` to any page.
 * `?preset=<name>` loads design/presets/look/<name>.json, with or without the panel. It is
 * only ever available in development, or where a deployment switches it on by name.
 */
export function Tune() {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(true);
  const [defaults, setDefaults] = useState<Values | null>(null);
  const [values, setValues] = useState<Values>({});
  const [comparing, setComparing] = useState(false);
  const [note, setNote] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (!TUNE_ALLOWED || started.current) return;
    started.current = true;
    const query = new URLSearchParams(window.location.search);
    const preset = query.get('preset');
    if (query.get('tune') !== '1' && !preset) return;
    // Read the real defaults off the page before anything is changed.
    const style = getComputedStyle(root());
    const read: Values = {};
    for (const c of CONTROLS) read[c.id] = style.getPropertyValue(c.id).trim();
    setDefaults(read);
    setValues(read);
    setOpen(query.get('tune') === '1');
    if (preset && /^[a-z0-9-]+$/.test(preset)) {
      fetch(`/tune/preset?name=${preset}`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error())))
        .then((json) => (setValues({ ...read, ...cleanPreset(json) }), setNote(`Loaded "${preset}".`)))
        .catch(() => setNote(`No preset called "${preset}".`));
    }
  }, []);

  // Apply the tuned values, or the defaults while comparing.
  useEffect(() => {
    if (!defaults) return;
    for (const c of CONTROLS) {
      const tuned = values[c.id];
      if (comparing || tuned === undefined || tuned === defaults[c.id]) root().style.removeProperty(c.id);
      else root().style.setProperty(c.id, tuned);
    }
  }, [values, defaults, comparing]);

  // Hold B to see the defaults; let go to see your changes again.
  useEffect(() => {
    if (!open) return;
    const typing = (e: KeyboardEvent) => e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) && (e.target as HTMLInputElement).type !== 'range';
    const down = (e: KeyboardEvent) => e.key.toLowerCase() === 'b' && !typing(e) && setComparing(true);
    const up = (e: KeyboardEvent) => e.key.toLowerCase() === 'b' && setComparing(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => (window.removeEventListener('keydown', down), window.removeEventListener('keyup', up));
  }, [open]);

  if (!open || !defaults) return null;
  const preset = presetOf(values, defaults);
  const changed = Object.keys(preset).length;
  const set = (c: Control, v: string) => setValues((old) => ({ ...old, [c.id]: v }));

  if (!shown) {
    return (
      <aside className="tune shut" aria-label="Tuning panel">
        <button type="button" onClick={() => setShown(true)}>
          Tune{changed ? ` (${changed})` : ''}
        </button>
      </aside>
    );
  }

  return (
    <aside className="tune" aria-label="Tuning panel">
      <div className="tune-actions">
        <button
          type="button"
          onClick={() =>
            navigator.clipboard.writeText(JSON.stringify(preset, null, 2)).then(
              () => setNote(changed ? `Copied ${changed} ${changed === 1 ? 'value' : 'values'}. Paste it to an agent, or save it in design/presets/look.` : 'Nothing has changed yet.'),
              () => setNote('Could not copy. Select the text below instead.'),
            )
          }
        >
          Copy preset
        </button>
        <button type="button" aria-pressed={comparing} onPointerDown={() => setComparing(true)} onPointerUp={() => setComparing(false)} onPointerLeave={() => setComparing(false)}>
          Hold to compare
        </button>
        <button type="button" disabled={!changed} onClick={() => (setValues(defaults), setNote('Back to the defaults.'))}>
          Reset
        </button>
        <button type="button" onClick={() => setShown(false)}>
          Hide
        </button>
      </div>
      <p role="status">{note || 'Changes apply as you move a control. Hold B, or the button, to see the defaults.'}</p>

      {GROUPS.map((group) => (
        <fieldset key={group}>
          <legend>{group}</legend>
          {CONTROLS.filter((c) => c.group === group).map((c) => {
            const value = values[c.id] ?? defaults[c.id] ?? '';
            const n = c.kind === 'number' ? numberOf(c, value) : null;
            return (
              <label key={c.id} className={value !== defaults[c.id] ? 'changed' : ''}>
                <span>{c.label}</span>
                {c.kind === 'color' ? (
                  <input type="color" value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#000000'} onChange={(e) => set(c, e.target.value)} />
                ) : (
                  <input type="range" min={c.min} max={c.max} step={c.step} value={n ?? c.min} onChange={(e) => set(c, `${e.target.value}${c.unit ?? ''}`)} />
                )}
                <output>{value}</output>
              </label>
            );
          })}
        </fieldset>
      ))}

      {changed > 0 && <pre>{JSON.stringify(preset, null, 2)}</pre>}
    </aside>
  );
}
