export type TestCounts = { passed: number; failed: number; skipped: number };

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

const num = (text: string, re: RegExp) => {
  const m = re.exec(text);
  return m ? Number(m[1]) : undefined;
};

/** Adds up every summary line, for commands that run several node --test suites in a row. */
const sum = (text: string, re: RegExp) => {
  const all = [...text.matchAll(re)];
  return all.length ? all.reduce((n, m) => n + Number(m[1]), 0) : undefined;
};

/**
 * Reads pass/fail counts from the last summary a known test runner printed: vitest, jest,
 * node --test, pytest, mocha. Undefined when nothing recognisable was printed.
 */
export function testCounts(output: string): TestCounts | undefined {
  const text = output.replace(ANSI, '');

  const vitest = [...text.matchAll(/^\s*Tests\s+(.+?)\s*\(\d+\)\s*$/gm)].at(-1);
  if (vitest) return pick(vitest[1]!, /(\d+) passed/, /(\d+) failed/, /(\d+) (?:skipped|todo)/);

  const jest = [...text.matchAll(/^Tests:\s+(.+?)\s+total\s*$/gm)].at(-1);
  if (jest) return pick(jest[1]!, /(\d+) passed/, /(\d+) failed/, /(\d+) (?:skipped|todo)/);

  const nodePass = sum(text, /^[#ℹ] pass (\d+)\s*$/gm);
  if (nodePass !== undefined) {
    return {
      passed: nodePass,
      failed: sum(text, /^[#ℹ] fail (\d+)\s*$/gm) ?? 0,
      skipped:
        (sum(text, /^[#ℹ] skipped (\d+)\s*$/gm) ?? 0) + (sum(text, /^[#ℹ] todo (\d+)\s*$/gm) ?? 0),
    };
  }

  const pytest = [
    ...text.matchAll(/^=+ (.*\b(?:passed|failed|error)\b.*) in [\d.]+s.*=+\s*$/gm),
  ].at(-1);
  if (pytest) {
    const c = pick(pytest[1]!, /(\d+) passed/, /(\d+) failed/, /(\d+) skipped/);
    c.failed += num(pytest[1]!, /(\d+) errors?/) ?? 0;
    return c;
  }

  const mochaPass = num(text, /^\s*(\d+) passing\b/m);
  if (mochaPass !== undefined) {
    return {
      passed: mochaPass,
      failed: num(text, /^\s*(\d+) failing\b/m) ?? 0,
      skipped: num(text, /^\s*(\d+) pending\b/m) ?? 0,
    };
  }
  return undefined;
}

function pick(line: string, passed: RegExp, failed: RegExp, skipped: RegExp): TestCounts {
  return {
    passed: num(line, passed) ?? 0,
    failed: num(line, failed) ?? 0,
    skipped: num(line, skipped) ?? 0,
  };
}
