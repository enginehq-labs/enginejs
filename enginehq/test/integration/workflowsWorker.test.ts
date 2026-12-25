import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

/**
 * End to end for issue #10: `enginehq init`, then sync, then start the built workflow
 * worker as a separate process against a real PostgreSQL container. The test checks
 * that the worker loads the app config, fires an `interval` trigger through the
 * scheduler, runs the workflow, and stops cleanly on SIGTERM.
 *
 * This file compiles to dist-test/test/integration, so the package root is three levels up.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..', '..', '..');
const cliEntry = path.join(packageRoot, 'bin', 'enginehq.js');
const workerEntry = path.join(packageRoot, 'dist', 'runtime', 'workflowsWorker.js');

const PASSWORD = 'enginejs';
const DB_NAME = 'enginejs_workflows_worker';
const JWT_SECRET = 'workflows-worker-secret-'.padEnd(32, 'x');

function dockerAvailable(): boolean {
  try {
    execFileSync('docker', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isTruthy(v: unknown): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

function ensureDockerImage(image: string): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
    return true;
  } catch {}

  if (!isTruthy(process.env.ENGINEJS_DOCKER_PULL)) return false;

  const timeoutMs = Number(process.env.ENGINEJS_DOCKER_PULL_TIMEOUT_MS || 30_000);
  try {
    execFileSync('docker', ['pull', image], { stdio: 'pipe', timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

function startPostgresContainer(image: string, password: string, db: string): { id: string; port: number } {
  const timeoutMs = Number(process.env.ENGINEJS_DOCKER_RUN_TIMEOUT_MS || 10_000);
  const id = execFileSync(
    'docker',
    ['run', '-d', '--rm', '-e', `POSTGRES_PASSWORD=${password}`, '-e', `POSTGRES_DB=${db}`, '-p', '127.0.0.1::5432', image],
    { encoding: 'utf8', timeout: timeoutMs },
  ).trim();

  const portLine = execFileSync('docker', ['port', id, '5432/tcp'], { encoding: 'utf8' }).trim();
  const port = Number(portLine.split(':').pop());
  if (!Number.isFinite(port) || port <= 0) throw new Error(`Failed to parse docker port: ${portLine}`);
  return { id, port };
}

/** Node resolves `--import tsx` against the child cwd, and the temp app has no
 *  node_modules. Resolve it here and pass an absolute file:// URL instead. */
function tsxSpecifier(): string {
  const require = createRequire(import.meta.url);
  return pathToFileURL(require.resolve('tsx')).href;
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs: number, intervalMs = 1000): Promise<T> {
  const started = Date.now();
  let lastErr: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  throw lastErr ?? new Error('Timed out');
}

type Started = { child: ChildProcess; output: () => string };

function spawnRuntime(entry: string, cwd: string, env: NodeJS.ProcessEnv): Started {
  const child = spawn(process.execPath, ['--import', tsxSpecifier(), entry], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout?.on('data', (c) => (output += String(c)));
  child.stderr?.on('data', (c) => (output += String(c)));
  return { child, output: () => output };
}

/** Resolves when the text appears, or when the child exits first. */
function waitForOutput(started: Started, needle: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (started.output().includes(needle)) {
        clearInterval(timer);
        return resolve();
      }
      if (started.child.exitCode !== null) {
        clearInterval(timer);
        return reject(
          new Error(
            `runtime exited with code ${started.child.exitCode} before printing "${needle}".\n` +
              `output:\n${started.output() || '(no output)'}`,
          ),
        );
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        return reject(new Error(`timed out waiting for "${needle}".\noutput:\n${started.output()}`));
      }
    }, 100);
  });
}


function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => reject(new Error('worker did not exit after SIGTERM')), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function psql(containerId: string, sql: string): string {
  return execFileSync('docker', ['exec', containerId, 'psql', '-U', 'postgres', '-d', DB_NAME, '-At', '-c', sql], {
    encoding: 'utf8',
  }).trim();
}

test('docker postgres: enginehq workflows worker fires an interval trigger and stops on SIGTERM', async (t) => {
  if (!dockerAvailable()) return t.skip('Docker not available');

  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    return t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
  }

  assert.ok(fs.existsSync(workerEntry), `built worker missing at ${workerEntry}. Run: npm -w enginehq run build`);

  const { id: containerId, port: pgPort } = startPostgresContainer(image, PASSWORD, DB_NAME);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enginejs-workflows-worker-'));
  const appDir = path.join(root, 'app');
  let worker: Started | null = null;

  t.after(() => {
    worker?.child.kill('SIGKILL');
    try {
      execFileSync('docker', ['rm', '-f', containerId], { stdio: 'ignore' });
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Scaffold with the real CLI. The scaffold has the workflow_state field and the
  //    workflow_scheduler_kv model.
  execFileSync(process.execPath, [cliEntry, 'init', appDir], { stdio: 'pipe' });
  fs.writeFileSync(
    path.join(appDir, 'workflow', 'heartbeat.ts'),
    `export default {
  slug: 'heartbeat',
  name: 'Heartbeat',
  actorMode: 'system',
  triggers: [{ type: 'interval', unit: 'minutes', value: 5 }],
  steps: [{ op: 'log', message: 'heartbeat ran' }],
} as const;
`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    JWT_SECRET,
    DATABASE_URL: `postgres://postgres:${PASSWORD}@127.0.0.1:${pgPort}/${DB_NAME}`,
  };

  // 2. Sync the schema. Retry until PostgreSQL accepts connections.
  await waitFor(
    () => execFileSync(process.execPath, ['--import', tsxSpecifier(), cliEntry, 'sync'], { cwd: appDir, env, stdio: 'pipe' }),
    60_000,
  );

  // 3. Start the worker the way `enginehq workflows worker` does.
  worker = spawnRuntime(workerEntry, appDir, env);
  await waitForOutput(worker, 'workflow worker started', 30_000);

  // The first cycle runs the scheduler, which emits the interval event, then the runner.
  await waitForOutput(worker, 'heartbeat ran', 30_000);

  await waitFor(() => {
    const rows = psql(containerId, `SELECT action || ':' || status FROM workflow_events_outbox ORDER BY id`);
    assert.equal(rows, 'interval:done');
  }, 15_000, 500);

  const state = JSON.parse(psql(containerId, `SELECT workflow_state FROM workflow_events_outbox ORDER BY id LIMIT 1`));
  assert.equal(state.heartbeat.status, 'done');
  assert.equal(state.heartbeat.attempts, 1);

  // The scheduler state is durable, so a restart does not fire the interval early.
  const kv = psql(containerId, `SELECT key FROM workflow_scheduler_kv`);
  assert.equal(kv, 'interval:minutes:5');

  // 4. SIGTERM stops the worker, and it closes the database connection.
  worker.child.kill('SIGTERM');
  const code = await waitForExit(worker.child, 20_000);
  assert.equal(code, 0, `worker exit code. output:\n${worker.output()}`);
  assert.ok(worker.output().includes('workflow worker stopped'), 'the worker prints its stop line');
});
