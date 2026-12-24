import { describe, expect, it } from 'vitest';
import { every } from '../src/loop';

describe('every', () => {
  it('stopping waits for a run that is under way, and no run starts after it', async () => {
    let started = 0;
    let finished = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stop = every('t', 1, async () => {
      started++;
      await gate;
      finished++;
    }, () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(1);

    const stopped = stop();
    let done = false;
    void stopped.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);

    release();
    await stopped;
    expect(finished).toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(1);
  });

  it('stops at once when nothing is running', async () => {
    const stop = every('t', 10_000, async () => {}, () => {});
    await new Promise((r) => setTimeout(r, 5));
    await stop();
  });
});
