import { execFile } from 'child_process';
import path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..');

interface ChildResult {
  cleanExit: boolean;
  killed: boolean;
  elapsedMs: number;
  stdout: string;
  stderr: string;
}

function runChild(script: string, killAfterMs: number): Promise<ChildResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    const settle = (cleanExit: boolean, killed: boolean, stdout: string, stderr: string): void => {
      if (done) return;
      done = true;
      resolve({ cleanExit, killed, elapsedMs: Date.now() - start, stdout, stderr });
    };

    const child = execFile(
      process.execPath,
      ['-r', 'ts-node/register', '-e', script],
      { cwd: REPO_ROOT },
      (error, stdout, stderr) => {
        if (error && error.signal) {
          settle(false, true, stdout, stderr);
        } else {
          settle(!error, false, stdout, stderr);
        }
      }
    );

    // Safety net: never let a hung child block the suite
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, killAfterMs).unref?.();
  });
}

const CLIENT_SCRIPT = `
  const { ApiClient } = require('./src/index');
  const api = new ApiClient({ baseURL: 'http://127.0.0.1:1', logging: { enabled: false } });
  console.log('READY');
`;

const DEDUP_SCRIPT = `
  const { DeduplicationManager } = require('./src/deduplication/deduplication-manager');
  new DeduplicationManager({ enabled: true });
  console.log('READY');
`;

const AUTH_REFRESH_TIMER_SCRIPT = `
  const { AuthManager } = require('./src/auth/auth-manager');
  (async () => {
    const manager = new AuthManager({ autoRefresh: true, refreshThreshold: 60000 });
    await manager.setTokens({ accessToken: 'access', refreshToken: 'refresh', expiresIn: 3600 });
    console.log('READY');
  })();
`;

// Positive control: proves this harness detects a process that never exits.
const HANGING_CONTROL_SCRIPT = `
  setInterval(() => {}, 1000);
  console.log('READY');
`;

describe('Process lifecycle', () => {
  test('creating an ApiClient does not keep the process alive', async () => {
    const result = await runChild(CLIENT_SCRIPT, 10000);
    expect(result.stdout).toContain('READY');
    expect(result.cleanExit).toBe(true);
    expect(result.killed).toBe(false);
    expect(result.elapsedMs).toBeLessThan(10000);
  }, 40000);

  test('DeduplicationManager cleanup interval does not keep the process alive', async () => {
    const result = await runChild(DEDUP_SCRIPT, 10000);
    expect(result.stdout).toContain('READY');
    expect(result.cleanExit).toBe(true);
    expect(result.killed).toBe(false);
  }, 40000);

  test('scheduled proactive token refresh does not keep the process alive', async () => {
    const result = await runChild(AUTH_REFRESH_TIMER_SCRIPT, 10000);
    expect(result.stdout).toContain('READY');
    expect(result.cleanExit).toBe(true);
    expect(result.killed).toBe(false);
  }, 40000);

  test('control: a non-unref’d interval keeps the process alive (harness sanity)', async () => {
    const result = await runChild(HANGING_CONTROL_SCRIPT, 4000);
    expect(result.stdout).toContain('READY');
    expect(result.cleanExit).toBe(false);
    expect(result.killed).toBe(true);
  }, 15000);
});
