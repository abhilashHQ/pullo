import { describe, expect, it } from 'vitest';
import { testCounts } from '../src/test-summary.ts';

describe('testCounts', () => {
  it('reads vitest', () => {
    const out =
      ' Test Files  1 failed | 3 passed (4)\n      Tests  \x1b[31m2 failed\x1b[39m | 40 passed | 1 skipped (43)\n';
    expect(testCounts(out)).toEqual({ passed: 40, failed: 2, skipped: 1 });
  });

  it('reads jest', () => {
    const out =
      'Test Suites: 1 failed, 2 passed, 3 total\nTests:       1 failed, 12 passed, 13 total\n';
    expect(testCounts(out)).toEqual({ passed: 12, failed: 1, skipped: 0 });
  });

  it('reads node --test in tap and spec form', () => {
    expect(testCounts('# tests 13\n# pass 13\n# fail 0\n# skipped 0\n# todo 0\n')).toEqual({
      passed: 13,
      failed: 0,
      skipped: 0,
    });
    expect(testCounts('ℹ tests 13\nℹ pass 12\nℹ fail 1\nℹ skipped 0\n')).toEqual({
      passed: 12,
      failed: 1,
      skipped: 0,
    });
  });

  it('adds up several node --test summaries', () => {
    const out = '# pass 3\n# fail 0\n# skipped 0\n...\n# pass 2\n# fail 1\n# skipped 1\n';
    expect(testCounts(out)).toEqual({ passed: 5, failed: 1, skipped: 1 });
  });

  it('reads pytest, counting errors as failures', () => {
    const out = '==== 1 failed, 20 passed, 2 skipped, 1 error in 0.84s ====\n';
    expect(testCounts(out)).toEqual({ passed: 20, failed: 2, skipped: 2 });
  });

  it('reads mocha', () => {
    expect(testCounts('  9 passing (20ms)\n  1 pending\n  2 failing\n')).toEqual({
      passed: 9,
      failed: 2,
      skipped: 1,
    });
  });

  it('gives up on unknown output', () => {
    expect(testCounts('ok\nall good\n')).toBeUndefined();
  });
});
