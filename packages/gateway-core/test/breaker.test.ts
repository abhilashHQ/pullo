import { describe, expect, it } from 'vitest';
import { Breaker } from '../src/breaker.ts';
import { fakeClock } from './fake-clock.ts';

function setup() {
  const time = fakeClock();
  return { ...time, breaker: new Breaker({ clock: time.clock }) };
}

function openIt(breaker: Breaker) {
  for (let i = 0; i < 5; i++) breaker.onFailure();
}

describe('Breaker', () => {
  it('opens after 5 consecutive failures', () => {
    const { breaker } = setup();
    for (let i = 0; i < 4; i++) breaker.onFailure();
    expect(breaker.state).toBe('closed');
    breaker.onFailure();
    expect(breaker.state).toBe('open');
    expect(breaker.allow()).toBe(false);
  });

  it('resets the run of failures on a success', () => {
    const { breaker } = setup();
    for (let i = 0; i < 4; i++) breaker.onFailure();
    breaker.onSuccess();
    for (let i = 0; i < 4; i++) breaker.onFailure();
    expect(breaker.state).toBe('closed');
  });

  it('opens on more than half of the last 20 calls failing within 30 s', () => {
    const { breaker, advance } = setup();
    // 11 failures in 20, never 5 in a row
    const pattern = 'FFFFSFFFFSFFFSSSSSSS'.split('').reverse();
    for (const p of pattern.slice(0, 19)) {
      if (p === 'F') breaker.onFailure();
      else breaker.onSuccess();
      advance(1000);
    }
    expect(breaker.state).toBe('closed');
    breaker.onFailure();
    expect(breaker.state).toBe('open');
  });

  it('stays closed at exactly half', () => {
    const { breaker } = setup();
    for (let i = 0; i < 10; i++) {
      breaker.onFailure();
      breaker.onSuccess();
    }
    expect(breaker.state).toBe('closed');
  });

  it('ignores the ratio when the last 20 calls span more than 30 s', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 30; i++) {
      if (i % 3 === 2) breaker.onSuccess();
      else breaker.onFailure();
      advance(2000);
    }
    expect(breaker.state).toBe('closed');
  });

  it('cycles open, half-open, closed', () => {
    const { breaker, advance } = setup();
    openIt(breaker);
    advance(14_999);
    expect(breaker.state).toBe('open');
    expect(breaker.allow()).toBe(false);
    advance(1);
    expect(breaker.state).toBe('half_open');
    expect(breaker.allow()).toBe(true);
    expect(breaker.allow()).toBe(false);
    breaker.onSuccess();
    expect(breaker.state).toBe('closed');
    expect(breaker.allow()).toBe(true);
    for (let i = 0; i < 4; i++) breaker.onFailure();
    expect(breaker.state).toBe('closed');
  });

  it('reopens for another 15 s when the probe fails', () => {
    const { breaker, advance } = setup();
    openIt(breaker);
    advance(15_000);
    expect(breaker.allow()).toBe(true);
    advance(500);
    breaker.onFailure();
    expect(breaker.state).toBe('open');
    advance(14_999);
    expect(breaker.allow()).toBe(false);
    advance(1);
    expect(breaker.allow()).toBe(true);
  });

  it('hands out a new probe if the last one never reports', () => {
    const { breaker, advance } = setup();
    openIt(breaker);
    advance(15_000);
    expect(breaker.allow()).toBe(true);
    advance(14_999);
    expect(breaker.allow()).toBe(false);
    advance(1);
    expect(breaker.allow()).toBe(true);
  });

  it('ignores results that land while open', () => {
    const { breaker, advance } = setup();
    openIt(breaker);
    breaker.onSuccess();
    expect(breaker.state).toBe('open');
    advance(15_000);
    expect(breaker.state).toBe('half_open');
  });
});
