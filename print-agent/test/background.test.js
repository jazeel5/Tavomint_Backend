import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  cp,
  symlink,
  writeFile,
  readFile,
  rm,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { Journal } from '../src/journal.js';
import {
  readRuntime,
  runtimeIsActive,
  requestRuntimeStop,
  createFileLogger,
} from '../src/runtime.js';
import { stateDirectory } from '../src/config.js';

const execNative = promisify(execFile);
const exec = (file, args, options = {}) =>
  execNative(file, args, { timeout: 20000, ...options });
const root = fileURLToPath(new URL('../', import.meta.url));
async function until(predicate, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for test agent.');
}
async function fixture(t, handler, profile = '') {
  const directory = await mkdtemp(path.join(tmpdir(), 'Tavomint & print-'));
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const state = path.join(directory, 'private state');
  const env = {
    ...process.env,
    PRINT_AGENT_API_URL: `http://127.0.0.1:${server.address().port}/api/print-agent`,
    ALLOW_INSECURE_LOCAL_API: 'true',
    PRINT_AGENT_TOKEN: 'test-only-not-a-service-key-'.repeat(2),
    PRINT_AGENT_STATE_DIR: state,
    PRINT_AGENT_PROFILE: profile,
    KOT_PRINTER_HOST: '192.168.1.50',
    KOT_PRINTER_PORT: '9100',
    BILL_PRINTER_HOST: '192.168.1.51',
    BILL_PRINTER_PORT: '9100',
    KITCHEN_PRINTERS: '',
  };
  // Isolated copy: never read an installed agent's .env or journal, even on a
  // restaurant PC. The fake cloud returns no jobs, so no printer is contacted.
  await cp(path.join(root, 'src'), path.join(directory, 'src'), {
    recursive: true,
  });
  for (const name of [
    'package.json',
    'Start.ps1',
    'Status.ps1',
    'Stop.ps1',
    'Install-Startup.ps1',
    'Remove-Startup.ps1',
  ])
    await cp(path.join(root, name), path.join(directory, name));
  await writeFile(
    path.join(directory, '.env'),
    '# isolated test: configuration supplied by test process\n'
  );
  await symlink(
    path.join(root, 'node_modules'),
    path.join(directory, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  let child;
  let pid;
  const control = (...args) =>
    exec(process.execPath, ['src/control.js', ...args], {
      cwd: directory,
      env,
    });
  t.after(async () => {
    const value = readRuntime(state);
    if (runtimeIsActive(value)) requestRuntimeStop(state, value);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (pid) {
      try {
        await until(() => !runtimeIsActive(readRuntime(state)), 4000);
      } catch {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already exited */
        }
      }
    }
    if (child && child.exitCode === null) child.kill();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    state,
    env,
    control,
    async start() {
      if (process.platform === 'win32') {
        // Exercises the real no-window .NET launcher on Windows, including
        // paths with spaces, parent exit, and a second Start.ps1 invocation.
        const result = await exec(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'RemoteSigned',
            '-File',
            path.join(directory, 'Start.ps1'),
          ],
          { cwd: directory, env }
        );
        assert.match(result.stdout, /started in the background/);
        pid = readRuntime(state).pid;
        const window = await exec('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid}).MainWindowHandle`,
        ]);
        assert.equal(window.stdout.trim(), '0');
      } else {
        child = spawn(process.execPath, ['src/index.js', '--background'], {
          cwd: directory,
          env,
          stdio: 'ignore',
        });
        pid = child.pid;
        const result = await control('wait', String(pid));
        assert.match(result.stdout, /started in the background/);
      }
      return pid;
    },
  };
}

test('background agent keeps one worker, persists logs, and finishes an in-flight cloud call before stopping', async (t) => {
  let claim;
  let claims = 0;
  let holdClaim = false;
  const f = await fixture(t, (req, res) => {
    assert.equal(req.url, '/api/print-agent/claim');
    claims++;
    if (holdClaim) claim = res;
    else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"job":null}');
    }
  });
  const journal = await new Journal(f.state).initialize();
  const journalId = journal.instanceId;
  await journal.put({
    id: 'preserved',
    leaseToken: 'old-lease',
    phase: 'finished',
    status: 'sent',
    acknowledged: true,
  });
  await journal.close();
  const pid = await f.start();
  await until(() => claims > 0);
  assert.equal(runtimeIsActive(readRuntime(f.state)), true);
  const status = await f.control('status', '--logs');
  assert.match(status.stdout, /Print service running/);
  assert.match(status.stdout, /Configured printers/);
  assert.doesNotMatch(status.stdout, /test-only-not-a-service-key/);
  await assert.rejects(
    f.control('check'),
    (error) => error.code === 2 && /already owns/.test(error.stdout)
  );
  if (process.platform === 'win32') {
    const duplicate = await exec(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'RemoteSigned',
        '-File',
        path.join(f.directory, 'Start.ps1'),
      ],
      { cwd: f.directory, env: f.env }
    );
    assert.match(duplicate.stdout, /already owns/);
  }
  await assert.rejects(
    exec(process.execPath, ['src/index.js', '--background'], {
      cwd: f.directory,
      env: f.env,
    }),
    { code: 1 }
  );
  assert.equal(readRuntime(f.state).pid, pid);
  // A stale request from a past run must not affect the current instance.
  await writeFile(
    path.join(f.state, 'stop-00000000-0000-0000-0000-000000000000.json'),
    '{}'
  );
  await delay(1100);
  assert.equal(readRuntime(f.state).status, 'running');
  // Windows shell startup can take longer than the cloud's 15-second request
  // deadline. Hold only a fresh claim, after all launcher/status checks finish.
  holdClaim = true;
  await until(() => claim);
  const claimsAtStop = claims;
  const stopping = f.control('stop');
  await until(() => readRuntime(f.state).status === 'stopping');
  assert.equal(runtimeIsActive(readRuntime(f.state)), true);
  claim.writeHead(200, { 'Content-Type': 'application/json' });
  claim.end('{"job":null}');
  assert.match((await stopping).stdout, /Print service stopped/);
  assert.equal(readRuntime(f.state).status, 'stopped');
  assert.equal(claims, claimsAtStop);
  const saved = await new Journal(f.state).initialize();
  assert.equal(saved.instanceId, journalId);
  assert.equal((await saved.get('preserved')).status, 'sent');
  await saved.close();
  assert.equal((await f.control('check')).stdout, '');
});

test('company profiles run independently and a wrong state path cannot inspect or stop another company', async (t) => {
  const emptyCloud = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"job":null}');
  };
  const suffix = randomUUID().slice(0, 8);
  const food = await fixture(t, emptyCloud, `test-food-${suffix}`);
  const juice = await fixture(t, emptyCloud, `test-juice-${suffix}`);
  await food.start();
  await juice.start();
  assert.notEqual(readRuntime(food.state).pid, readRuntime(juice.state).pid);
  const foodIdentity = JSON.parse((await food.control('identity')).stdout);
  const juiceIdentity = JSON.parse((await juice.control('identity')).stdout);
  assert.notEqual(foodIdentity.startupEntry, juiceIdentity.startupEntry);
  assert.equal(foodIdentity.stateDir, food.state);
  for (const command of ['status', 'stop', 'check', 'identity'])
    await assert.rejects(
      exec(process.execPath, ['src/control.js', command], {
        cwd: juice.directory,
        env: { ...juice.env, PRINT_AGENT_STATE_DIR: food.state },
      }),
      (error) =>
        error.code === 1 && /different print-agent profile/.test(error.stderr)
    );
  assert.equal(readRuntime(food.state).status, 'running');
  assert.equal(readRuntime(juice.state).status, 'running');
  await food.control('stop');
  assert.equal(readRuntime(food.state).status, 'stopped');
  assert.equal(readRuntime(juice.state).status, 'running');
  assert.match(
    (await juice.control('status')).stdout,
    new RegExp(juice.env.PRINT_AGENT_PROFILE)
  );
  await food.start();
  assert.equal(readRuntime(food.state).status, 'running');
  await food.control('stop');
  await juice.control('stop');

  // Only on a disposable Windows CI runner: install two uniquely named startup
  // entries, verify ownership and remove them. Never touch an installed profile.
  if (process.platform === 'win32' && process.env.CI === 'true') {
    const runKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const ps = (command) =>
      exec('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        command,
      ]);
    const launchScript = (f, name, env = f.env) =>
      exec(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'RemoteSigned',
          '-File',
          path.join(f.directory, name),
        ],
        { cwd: f.directory, env }
      );
    const readEntry = (name) =>
      ps(
        `Get-ItemPropertyValue -Path '${runKey}' -Name '${name}' -ErrorAction Stop`
      );
    t.after(async () => {
      for (const name of [
        foodIdentity.startupEntry,
        juiceIdentity.startupEntry,
      ])
        await ps(
          `Remove-ItemProperty -Path '${runKey}' -Name '${name}' -ErrorAction SilentlyContinue`
        );
    });
    await launchScript(food, 'Install-Startup.ps1');
    await launchScript(juice, 'Install-Startup.ps1');
    assert.ok(
      (await readEntry(foodIdentity.startupEntry)).stdout.includes(
        food.directory
      )
    );
    const juiceCommand = (await readEntry(juiceIdentity.startupEntry)).stdout;
    assert.ok(juiceCommand.includes(juice.directory));
    await assert.rejects(
      launchScript(juice, 'Install-Startup.ps1', {
        ...juice.env,
        PRINT_AGENT_PROFILE: food.env.PRINT_AGENT_PROFILE,
        PRINT_AGENT_STATE_DIR: path.join(juice.directory, 'unused-state'),
      }),
      /already has startup installed/
    );
    await launchScript(food, 'Remove-Startup.ps1');
    await assert.rejects(readEntry(foodIdentity.startupEntry));
    assert.equal(
      (await readEntry(juiceIdentity.startupEntry)).stdout,
      juiceCommand
    );
    await launchScript(juice, 'Remove-Startup.ps1');
  }
});

test('a hidden fatal error is visible in status/logs and stops instead of restarting', async (t) => {
  let fail = false;
  const f = await fixture(t, (_req, res) => {
    res.writeHead(fail ? 401 : 200, { 'Content-Type': 'application/json' });
    res.end(fail ? '{}' : '{"job":null}');
  });
  await f.start();
  fail = true;
  await until(() => readRuntime(f.state).status === 'failed');
  const result = await f.control('status', '--logs');
  assert.match(result.stdout, /stopped with an error/);
  assert.match(result.stdout, /Printing paused/);
  assert.doesNotMatch(result.stdout, /test-only-not-a-service-key/);
});

test('runtime ignores stale live PIDs; custom state paths and bounded log rotation preserve journal files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tavomint-log-'));
  try {
    const log = createFileLogger(directory, 150);
    await writeFile(path.join(directory, 'job-protected.json'), 'keep this');
    for (let i = 0; i < 20; i++) log('Message %d', i);
    const current = await readFile(path.join(directory, 'agent.log'), 'utf8');
    const previous = await readFile(
      path.join(directory, 'agent.log.1'),
      'utf8'
    );
    assert.ok(Buffer.byteLength(current) <= 150);
    assert.ok(Buffer.byteLength(previous) <= 150);
    assert.match(current, /Message 19/);
    assert.equal(
      await readFile(path.join(directory, 'job-protected.json'), 'utf8'),
      'keep this'
    );
    assert.equal(
      stateDirectory({ PRINT_AGENT_STATE_DIR: directory }),
      directory
    );
    assert.equal(
      stateDirectory({ LOCALAPPDATA: directory }),
      path.join(directory, 'Tavomint', 'PrintAgent')
    );
    assert.equal(
      runtimeIsActive({
        pid: process.pid,
        status: 'running',
        heartbeatAt: new Date(Date.now() - 30000).toISOString(),
      }),
      false
    );
    assert.equal(
      runtimeIsActive({
        pid: process.pid,
        status: 'running',
        heartbeatAt: 'invalid',
      }),
      false
    );
    assert.equal(
      runtimeIsActive({
        pid: process.pid,
        status: 'stopped',
        heartbeatAt: new Date().toISOString(),
      }),
      false
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
