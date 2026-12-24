/**
 * The look's adjustable values, for the tuning panel. Each one is a CSS variable set in `:root`
 * in app/globals.css, which stays the single place the real defaults live: the panel reads them
 * from the page, so this list can never drift from them. Add a control here in the same change
 * that adds a taste value there.
 */
export interface Control {
  /** The CSS variable. */
  id: `--${string}`;
  label: string;
  group: 'Colour' | 'Type' | 'Spacing' | 'Shape' | 'Density';
  /** A colour, or a number with a unit ('' for a bare number such as a font weight). */
  kind: 'color' | 'number';
  unit?: 'rem' | 'px' | '';
  min?: number;
  max?: number;
  step?: number;
}

const colour = (id: Control['id'], label: string): Control => ({ id, label, group: 'Colour', kind: 'color' });
const size = (group: Control['group'], id: Control['id'], label: string, unit: 'rem' | 'px' | '', min: number, max: number, step: number): Control => ({ id, label, group, kind: 'number', unit, min, max, step });

export const CONTROLS: Control[] = [
  colour('--ground', 'Page background'),
  colour('--surface', 'Cards'),
  colour('--inset', 'Inputs and wells'),
  colour('--text', 'Text'),
  colour('--text-muted', 'Quiet text'),
  colour('--border', 'Lines'),
  colour('--border-control', 'Control edges'),
  colour('--buy', 'Buy'),
  colour('--buy-wash', 'Buy wash'),
  colour('--sell', 'Sell'),
  colour('--sell-wash', 'Sell wash'),
  colour('--warning', 'Warning'),
  colour('--warning-wash', 'Warning wash'),
  colour('--deadline-ground', 'Deadline band'),
  colour('--deadline-fill', 'Deadline time left'),
  colour('--deadline-fill-urgent', 'Deadline, final day'),
  size('Type', '--text-small', 'Small text', 'rem', 0.75, 1, 0.0625),
  size('Type', '--text-body', 'Body text', 'rem', 0.875, 1.25, 0.0625),
  // The owner's rule is no bold: nothing heavier than 500.
  size('Type', '--weight-strong', 'Strong weight', '', 400, 500, 25),
  size('Spacing', '--gap-tight', 'Tightest gap', 'rem', 0, 0.5, 0.0625),
  size('Spacing', '--gap-row', 'Gap between rows', 'rem', 0.25, 1, 0.0625),
  size('Spacing', '--gap-stack', 'Gap inside a card', 'rem', 0.5, 1.5, 0.0625),
  size('Spacing', '--gap-section', 'Gap between cards', 'rem', 0.5, 2, 0.125),
  size('Spacing', '--pad-inset', 'Padding in boxes', 'rem', 0.5, 1.25, 0.0625),
  size('Shape', '--radius-panel', 'Card corners', 'px', 0, 32, 1),
  size('Shape', '--radius-control', 'Input corners', 'px', 0, 20, 1),
  size('Density', '--book-row-pad', 'Order book row height', 'rem', 0, 0.5, 0.03125),
  size('Density', '--page-width', 'Page width', 'px', 800, 1280, 20),
];

export const GROUPS = ['Colour', 'Type', 'Spacing', 'Shape', 'Density'] as const;

/** The panel exists in development, or where a deployment turns it on by name. Never by default. */
export const TUNE_ALLOWED = process.env.NODE_ENV !== 'production' || process.env.NEXT_PUBLIC_TUNE === 'true';

export type Values = Record<string, string>;

/** The number inside a value such as "0.875rem", or null when it is not that shape. */
export function numberOf(control: Control, value: string): number | null {
  const m = /^(-?\d*\.?\d+)([a-z%]*)$/.exec(value.trim());
  return m && m[2] === (control.unit ?? '') ? Number(m[1]) : null;
}

/** Whether a value is one this control could have produced. */
export function isValid(control: Control, value: string): boolean {
  if (control.kind === 'color') return /^#[0-9a-f]{6}$/i.test(value.trim());
  const n = numberOf(control, value);
  return n !== null && n >= control.min! && n <= control.max!;
}

/** A preset: only the values that differ from the defaults, in the controls' order. */
export function presetOf(values: Values, defaults: Values): Values {
  const out: Values = {};
  for (const c of CONTROLS) {
    const v = values[c.id];
    if (v !== undefined && v.trim().toLowerCase() !== (defaults[c.id] ?? '').trim().toLowerCase()) out[c.id] = v;
  }
  return out;
}

/** What may be applied from a preset someone pasted or a file on disk: known controls, valid values, nothing else. */
export function cleanPreset(input: unknown): Values {
  const out: Values = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const c of CONTROLS) {
    const v = (input as Record<string, unknown>)[c.id];
    if (typeof v === 'string' && isValid(c, v)) out[c.id] = v.trim();
  }
  return out;
}
