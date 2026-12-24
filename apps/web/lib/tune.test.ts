import { describe, expect, it } from 'vitest';
import { cleanPreset, CONTROLS, isValid, numberOf, presetOf } from './tune';

const body = CONTROLS.find((c) => c.id === '--text-body')!;
const weight = CONTROLS.find((c) => c.id === '--weight-strong')!;
const buy = CONTROLS.find((c) => c.id === '--buy')!;

describe('controls', () => {
  it('names each variable once and gives every number a range', () => {
    expect(new Set(CONTROLS.map((c) => c.id)).size).toBe(CONTROLS.length);
    for (const c of CONTROLS.filter((c) => c.kind === 'number')) expect(c.min! < c.max! && c.step! > 0).toBe(true);
  });
  it('never offers a weight heavier than 500', () => {
    expect(weight.max).toBe(500);
  });
});

describe('values', () => {
  it('reads the number out of a value in the control’s own unit', () => {
    expect(numberOf(body, '1.125rem')).toBe(1.125);
    expect(numberOf(weight, '450')).toBe(450);
    expect(numberOf(body, '18px')).toBeNull();
    expect(numberOf(body, 'calc(1rem + 2px)')).toBeNull();
  });
  it('accepts only what the control could produce', () => {
    expect(isValid(buy, '#0C7062')).toBe(true);
    for (const bad of ['red', '#fff', 'url(x)', '#0c7062; background: url(x)']) expect(isValid(buy, bad)).toBe(false);
    expect(isValid(body, '1rem')).toBe(true);
    expect(isValid(body, '9rem')).toBe(false);
    expect(isValid(weight, '700')).toBe(false);
  });
});

describe('presets', () => {
  const defaults = { '--buy': '#0c7062', '--text-body': '1rem', '--weight-strong': '500' };
  it('keeps only what differs from the defaults', () => {
    expect(presetOf({ '--buy': '#0C7062', '--text-body': '1.125rem', '--weight-strong': '500' }, defaults)).toEqual({ '--text-body': '1.125rem' });
    expect(presetOf(defaults, defaults)).toEqual({});
  });
  it('applies only known controls with valid values', () => {
    expect(cleanPreset({ '--buy': '#112233', '--text-body': '99rem', '--made-up': '1px', '--weight-strong': 450, color: 'red' })).toEqual({ '--buy': '#112233' });
    for (const junk of [null, 'x', 5, [], ['--buy']]) expect(cleanPreset(junk)).toEqual({});
  });
});
