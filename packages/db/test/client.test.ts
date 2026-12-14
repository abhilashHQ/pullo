import { expect, it, vi } from 'vitest';
import { createDb } from '../src/client.ts';

it('keeps pg connections alive and logs idle client errors', ({ onTestFinished }) => {
  const { pool } = createDb('postgres://localhost/test');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(async () => {
    log.mockRestore();
    await pool.end();
  });
  const error = new Error('Connection terminated unexpectedly');
  pool.emit('error', error);
  expect(log).toHaveBeenCalledWith(expect.any(String), error);
  expect(pool.options.keepAlive).toBe(true);
});
