import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import sync from 'node:fs';
import { createStore, emptyData } from '../server/store.mjs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createApp } from '../server/app.mjs';
import { nextRunAt } from '../server/scheduler.mjs';

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-test-'));
  const state = { current: new Date('2026-10-02T17:00:00.000Z'), children: [], notifications: [] };
  const spawn = (command, args, config) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.input = ''; child.stdin.on('data', data => { child.input += data.toString(); });
    child.command = command; child.args = args; child.config = config;
    child.finish = (code = 0) => child.emit('close', code, null);
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', null, 'SIGTERM')); return true; };
    state.children.push(child);
    return child;
  };
  const config = { dataDir: directory, startScheduler: false, now: () => new Date(state.current),
    codexInfo: { available: true, version: 'codex-test' }, spawn, notify: item => state.notifications.push(item), ...options };
  const app = await createApp(config);
  const url = await app.listen(0);
  const initial = await (await fetch(url + '/api/bootstrap')).json();
  const request = async (method, route, input = {}, headers = {}) => {
    const response = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', 'X-Daylight-Token': initial.csrfToken, ...headers },
      ...(method === 'GET' ? {} : { body: JSON.stringify(input) }) });
    const data = await response.json();
    return { status: response.status, data };
  };
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  return { app, url, request, initial, directory, state, config,
    task: async (overrides = {}) => {
      const result = await request('POST', '/api/tasks', { title: 'Review the plan', ...overrides });
      assert.equal(result.status, 201, JSON.stringify(result.data));
      return result.data;
    },
    automation: (overrides = {}) => ({ enabled: false, prompt: 'Review README; do not change files.', workspace: directory,
      runAt: null, repeat: 'none', sandbox: 'read-only', ...overrides }),
  };
}

test('CRUD, projects, settings and exports persist across restart', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.initial.tasks, []);
  assert.deepEqual(f.initial.settings, { desktopNotifications: false });
  const project = await f.request('POST', '/api/projects', { name: 'Personal', color: '#81916B' });
  assert.equal(project.status, 201);
  const task = await f.task({ projectId: project.data.id, notes: 'Local only', priority: 'high', dueAt: '2026-10-03T10:00:00-07:00' });
  assert.equal(task.dueAt, '2026-10-03T17:00:00.000Z');
  const changed = await f.request('PATCH', `/api/tasks/${task.id}`, { title: 'Review completed', completed: true });
  assert.equal(changed.data.title, 'Review completed');
  assert.equal(changed.data.notes, 'Local only');
  const deleted = await f.request('DELETE', `/api/projects/${project.data.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(f.app.store.data.tasks[0].projectId, null);
  await f.request('PATCH', '/api/settings', { desktopNotifications: true });
  const backup = await f.request('GET', '/api/export');
  assert.equal(backup.data.tasks[0].completed, true);
  assert.equal(backup.data.version, 1);
  assert.equal(backup.data.csrfToken, undefined);
  await f.app.close();
  const restarted = await createApp(f.config);
  t.after(() => restarted.close());
  const restartUrl = await restarted.listen(0);
  const bootstrap = await (await fetch(restartUrl + '/api/bootstrap')).json();
  assert.notEqual(bootstrap.csrfToken, f.initial.csrfToken);
  assert.equal(bootstrap.tasks[0].title, 'Review completed');
  assert.equal(bootstrap.settings.desktopNotifications, true);
  const response = await fetch(restartUrl + `/api/tasks/${task.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-Daylight-Token': bootstrap.csrfToken }, body: '{}' });
  assert.equal(response.status, 200);
  assert.equal(restarted.store.data.tasks.length, 0);
});

test('local API rejects invalid origins, hosts, token and content types', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('POST', '/api/tasks', { title: 'blocked' }, { 'X-Daylight-Token': '' })).status, 403);
  assert.equal((await f.request('POST', '/api/tasks', { title: 'blocked' }, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await fetch(f.url + '/api/bootstrap', { headers: { Origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await f.request('POST', '/api/tasks', { title: 'blocked' }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await f.request('POST', '/api/tasks', { title: 'allowed' }, { Origin: 'http://localhost:5173' })).status, 201);
  const status = await new Promise((resolve, reject) => {
    const request = http.get(f.url + '/api/bootstrap', { headers: { Host: 'attacker.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
  });
  assert.equal(status, 403);
  const malformed = await fetch(f.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Daylight-Token': f.initial.csrfToken }, body: '{' });
  assert.equal(malformed.status, 400);
});

test('task validation rejects malformed dates, unsafe automation, and nonexistent projects', async t => {
  const f = await fixture(t);
  for (const input of [
    { title: '' }, { title: 'x', dueAt: 'tomorrow' }, { title: 'x', dueAt: '2026-10-02T10:00:00' },
    { title: 'x', priority: 'urgent' }, { title: 'x', projectId: 'missing' }, { title: 'x', completed: 'true' },
    { title: 'x', automation: { enabled: true } }, { title: 'x', automation: { sandbox: 'danger-full-access' } },
    { title: 'x', automation: f.automation({ enabled: true, runAt: f.state.current.toISOString(), workspace: 'relative/path' }) },
    { title: 'x', unexpected: true },
  ]) assert.equal((await f.request('POST', '/api/tasks', input)).status, 400, JSON.stringify(input));
  assert.equal((await f.request('PATCH', '/api/settings', { launchAtLogin: true })).status, 400);
  const task = await f.task();
  assert.equal((await f.request('POST', `/api/tasks/${task.id}/run`)).status, 400);
  assert.equal((await f.request('DELETE', '/api/tasks/missing')).status, 404);
  assert.equal(f.app.store.data.tasks.length, 1);
});

test('reminders are durable, deduplicated, editable, and suppressed for completed tasks', async t => {
  const f = await fixture(t);
  await f.request('PATCH', '/api/settings', { desktopNotifications: true });
  const reminder = '2026-10-02T16:59:00.000Z';
  const task = await f.task({ reminderAt: reminder, notes: 'Bring notes' });
  await f.task({ title: 'Already done', reminderAt: reminder, completed: true });
  f.app.scheduler.tick(); f.app.scheduler.tick();
  assert.equal(f.app.store.data.notifications.length, 1);
  assert.equal(f.state.notifications.length, 1);
  const item = f.app.store.data.notifications[0];
  assert.equal(item.type, 'reminder'); assert.equal(item.body, 'Bring notes');
  assert.equal((await f.request('PATCH', `/api/notifications/${item.id}`, { read: true })).data.read, true);
  await f.request('PATCH', `/api/tasks/${task.id}`, { reminderAt: '2026-10-02T16:58:00.000Z' });
  f.app.scheduler.tick();
  assert.equal(f.app.store.data.notifications.length, 2);
  await f.request('POST', '/api/notifications/read-all');
  assert.ok(f.app.store.data.notifications.every(item => item.read));
  await f.app.close();
  const restarted = await createApp(f.config);
  restarted.scheduler.tick();
  assert.equal(restarted.store.data.notifications.length, 2);
  await restarted.close();
});

test('ordinary task edits survive a removed workspace while enabling and execution still validate it', async t => {
  const f = await fixture(t);
  const workspace = path.join(f.directory, 'removed-workspace');
  await fs.mkdir(workspace);
  const task = await f.task({ automation: f.automation({ enabled: true, workspace, runAt: '2026-10-03T17:00:00.000Z' }) });
  await fs.rmdir(workspace);
  const edited = await f.request('PATCH', `/api/tasks/${task.id}`, { title: 'Keep the task editable', notes: 'The folder moved.' });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.notes, 'The folder moved.');
  assert.equal((await f.request('PATCH', `/api/tasks/${task.id}`, { completed: true })).status, 200);
  assert.equal((await f.request('PATCH', `/api/tasks/${task.id}`, { completed: false })).status, 200);
  assert.equal((await f.request('PATCH', `/api/tasks/${task.id}`, { automation: { prompt: 'Check the status.', runAt: '2026-10-04T17:00:00.000Z' } })).status, 200);
  assert.equal((await f.request('PATCH', `/api/tasks/${task.id}`, { automation: { enabled: true } })).status, 400);
  assert.equal((await f.request('PATCH', `/api/tasks/${task.id}`, { automation: { workspace } })).status, 400);
  assert.equal((await f.request('POST', `/api/tasks/${task.id}/run`)).status, 400);
  assert.equal(f.state.children.length, 0);
  assert.equal((await f.request('PATCH', `/api/tasks/${task.id}`, { automation: { enabled: false } })).status, 200);
});

test('scheduler runs enabled tasks once, advances recurrence and serializes execution', async t => {
  const f = await fixture(t);
  await f.task({ title: 'Disabled', automation: f.automation({ runAt: '2026-10-01T12:00:00.000Z' }) });
  await f.task({ title: 'Completed', completed: true, automation: f.automation({ enabled: true, runAt: '2026-10-01T12:00:00.000Z' }) });
  const first = await f.task({ title: 'Recurring', automation: f.automation({ enabled: true, repeat: 'daily', runAt: '2026-09-30T18:00:00.000Z' }) });
  const second = await f.task({ title: 'Once', automation: f.automation({ enabled: true, runAt: '2026-10-01T18:00:00.000Z' }) });
  f.app.scheduler.tick(); f.app.scheduler.tick();
  assert.equal(f.state.children.length, 1);
  assert.equal(f.app.store.data.runs[0].taskId, first.id);
  assert.equal(f.app.store.data.runs[0].trigger, 'schedule');
  const recurring = f.app.store.data.tasks.find(task => task.id === first.id);
  assert.equal(recurring.automation.runAt, '2026-10-02T18:00:00.000Z');
  assert.equal((await f.request('POST', `/api/tasks/${second.id}/run`)).status, 409);
  f.state.children[0].finish();
  f.app.scheduler.tick();
  assert.equal(f.state.children.length, 2);
  assert.equal(f.app.store.data.runs[0].taskId, second.id);
  assert.equal(f.app.store.data.tasks.find(task => task.id === second.id).automation.enabled, false);
  f.state.children[1].finish();
  f.app.scheduler.tick();
  assert.equal(f.state.children.length, 2);
  assert.ok(f.app.store.data.runs.every(run => run.status === 'succeeded'));
});

test('manual runs pass prompts through stdin, constrain sandbox and bound output', async t => {
  const f = await fixture(t);
  const prompt = 'Print literal text: $(touch never) & "quoted"';
  const task = await f.task({ automation: f.automation({ prompt }) });
  const response = await f.request('POST', `/api/tasks/${task.id}/run`);
  assert.equal(response.status, 202);
  const child = f.state.children[0];
  assert.equal(child.input, prompt);
  assert.equal(child.config.shell, false);
  assert.deepEqual(child.args, ['exec', '--skip-git-repo-check', '--color', 'never', '-s', 'read-only', '-C', f.directory, '-']);
  child.stdout.emit('data', 'x'.repeat(200000));
  child.stderr.emit('data', '\nfinal detail');
  child.finish(1);
  const run = (await f.request('GET', `/api/runs/${response.data.id}`)).data;
  assert.equal(run.status, 'failed');
  assert.match(run.error, /code 1/);
  assert.ok(run.output.length < 132000);
  assert.match(run.output, /final detail$/);
  assert.ok(run.finishedAt);
  assert.equal(f.app.store.data.tasks[0].completed, false);
});

test('cancellation and timeout terminate a launched process', async t => {
  const f = await fixture(t, { timeoutMs: 50 });
  const task = await f.task({ automation: f.automation() });
  let response = await f.request('POST', `/api/tasks/${task.id}/run`);
  const cancelled = await f.request('POST', `/api/runs/${response.data.id}/cancel`);
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal(f.state.children[0].killed, true);
  response = await f.request('POST', `/api/tasks/${task.id}/run`);
  await new Promise(resolve => setTimeout(resolve, 90));
  const run = f.app.store.data.runs.find(item => item.id === response.data.id);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /run limit/);
  assert.equal(f.state.children[1].killed, true);
});

test('Codex unavailable creates one scheduled failure while reminders continue', async t => {
  const f = await fixture(t, { codexInfo: { available: false, version: null } });
  const task = await f.task({ reminderAt: '2026-10-01T10:00:00.000Z', automation: f.automation({ enabled: true, runAt: '2026-10-01T10:00:00.000Z' }) });
  assert.equal((await f.request('POST', `/api/tasks/${task.id}/run`)).status, 503);
  f.app.scheduler.tick(); f.app.scheduler.tick();
  assert.equal(f.app.store.data.runs.length, 1);
  assert.equal(f.app.store.data.runs[0].status, 'failed');
  assert.equal(f.app.store.data.notifications.length, 2);
  assert.equal(f.state.children.length, 0);
});

test('startup records an interrupted run as failed without replaying it', async t => {
  const f = await fixture(t);
  f.app.store.commit(data => data.runs.push({ id: 'interrupted', taskId: 'old-task', taskTitle: 'Interrupted', status: 'running', startedAt: '2026-10-01T10:00:00.000Z', trigger: 'manual' }));
  await f.app.close();
  const restarted = await createApp(f.config);
  assert.equal(restarted.store.data.runs[0].status, 'failed');
  assert.match(restarted.store.data.runs[0].error, /restarted/);
  restarted.scheduler.tick();
  assert.equal(f.state.children.length, 0);
  await restarted.close();
});

test('recurrence preserves local time and skips weekends and missed periods', () => {
  const friday = new Date(2026, 9, 2, 10, 30);
  const monday = new Date(nextRunAt(friday.toISOString(), 'weekdays', friday));
  assert.equal(monday.getDay(), 1); assert.equal(monday.getDate(), 5); assert.equal(monday.getHours(), 10); assert.equal(monday.getMinutes(), 30);
  const nextWeek = new Date(nextRunAt(friday.toISOString(), 'weekly', new Date(2026, 9, 12, 9)));
  assert.equal(nextWeek.getDate(), 16); assert.equal(nextWeek.getHours(), 10);
  assert.equal(nextRunAt(friday.toISOString(), 'none', friday), null);
});

test('malformed persistence is reported without overwriting user data', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-invalid-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'store.json');
  await fs.writeFile(filename, '{broken');
  await assert.rejects(createApp({ dataDir: directory, codexInfo: { available: false, version: null } }));
  assert.equal(await fs.readFile(filename, 'utf8'), '{broken');
  const malformed = JSON.stringify({ version: 1, tasks: [{ id: 'broken' }], projects: [], runs: [], notifications: [] });
  await fs.writeFile(filename, malformed);
  await assert.rejects(createApp({ dataDir: directory, codexInfo: { available: false, version: null } }), /malformed/);
  assert.equal(await fs.readFile(filename, 'utf8'), malformed);
});

test('closing the local service does not wait on a busy client connection', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-close-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const app = await createApp({ dataDir: directory, startScheduler: false, codexInfo: { available: false, version: null } });
  const { port } = new URL(await app.listen(0));
  // A request whose headers never finish keeps its connection busy until headersTimeout (15 s).
  const net = await import('node:net');
  const socket = net.connect(Number(port), '127.0.0.1');
  t.after(() => socket.destroy());
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write('GET /api/bootstrap HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await new Promise(resolve => setTimeout(resolve, 50));
  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 5000, `close took ${Date.now() - started} ms`);
});

// Fail only the intended synchronous persistence boundary, never test cleanup.
function failSave(t, filename, method = 'renameSync', times = 1) {
  const original = sync[method];
  const mock = t.mock.method(sync, method, (...args) => {
    if (times > 0 && (method === 'writeFileSync' || args[1] === filename)) {
      times--;
      throw new Error('injected storage failure');
    }
    return original(...args);
  });
  t.mock.method(console, 'error', () => {});
  return () => mock.mock.restore();
}

for (const method of ['writeFileSync', 'renameSync']) {
  test('failed ' + method + ' never leaks a task into reads or later commits', async t => {
    const f = await fixture(t);
    const { store } = f.app;
    const before = structuredClone(store.data);
    failSave(t, store.filename, method);
    assert.equal((await f.request('POST', '/api/tasks', { title: 'A' })).status, 500);
    assert.deepEqual(store.data, before);
    assert.deepEqual((await f.request('GET', '/api/export')).data, before);
    assert.deepEqual(await fs.readdir(f.directory), ['store.json']);
    await f.task({ title: 'B' });
    assert.deepEqual((await f.request('GET', '/api/tasks')).data.map(task => task.title), ['B']);
    await f.app.close();
    assert.deepEqual(createStore(f.directory).data.tasks.map(task => task.title), ['B']);
  });
}

test('project deletion rolls back linked task edits as one unit', async t => {
  const f = await fixture(t);
  const project = (await f.request('POST', '/api/projects', { name: 'Test' })).data;
  await f.task({ projectId: project.id });
  const before = structuredClone(f.app.store.data);
  failSave(t, f.app.store.filename);
  assert.equal((await f.request('DELETE', '/api/projects/' + project.id)).status, 500);
  assert.deepEqual(f.app.store.data, before);
  assert.deepEqual(JSON.parse(await fs.readFile(f.app.store.filename)), before);
});

for (const [repeat, day] of [['none', null], ['daily', 2], ['weekdays', 4], ['weekly', 8]]) {
  test('failed scheduled launch consumes exactly one occurrence for ' + repeat, async t => {
    const f = await fixture(t);
    const friday = new Date(2027, 0, 1, 10);
    f.state.current = friday;
    await f.task({ automation: f.automation({ enabled: true, repeat, runAt: friday.toISOString() }) });
    failSave(t, f.app.store.filename);
    f.app.scheduler.tick();
    f.app.scheduler.tick();
    assert.equal(f.state.children.length, 0);
    const { tasks, runs, notifications } = f.app.store.data;
    assert.deepEqual(runs.map(run => run.status), ['failed']);
    assert.equal(notifications.length, 1);
    assert.equal(tasks[0].automation.enabled, !!day);
    assert.equal(tasks[0].automation.runAt, day && new Date(2027, 0, day, 10).toISOString());
    assert.deepEqual(JSON.parse(await fs.readFile(f.app.store.filename)), f.app.store.data);
  });
}

test('persistent storage failure leaves a due schedule retryable', async t => {
  const f = await fixture(t);
  await f.task({ automation: f.automation({ enabled: true, runAt: f.state.current.toISOString() }) });
  const before = structuredClone(f.app.store.data);
  const restore = failSave(t, f.app.store.filename, 'renameSync', Infinity);
  f.app.scheduler.tick();
  assert.deepEqual(f.app.store.data, before);
  assert.equal(f.state.children.length, 0);
  restore();
  f.app.scheduler.tick();
  assert.equal(f.state.children.length, 1);
  f.state.children[0].finish();
});

for (const count of [10, 100]) {
  test(count + ' due reminders commit once, notify only after success and survive restart', async t => {
    const f = await fixture(t);
    await f.task({ reminderAt: f.state.current.toISOString() });
    const { store, scheduler } = f.app;
    store.commit(data => {
      data.settings.desktopNotifications = true;
      data.tasks = Array.from({ length: count }, (_, id) => ({ ...data.tasks[0], id: String(id) }));
    });
    failSave(t, store.filename);
    scheduler.tick();
    assert.equal(f.state.notifications.length, 0);
    assert.equal(store.data.notifications.length, 0);
    const commit = t.mock.method(store, 'commit');
    scheduler.tick();
    scheduler.tick();
    assert.equal(commit.mock.callCount(), 1);
    assert.equal(f.state.notifications.length, count);
    await f.app.close();
    const reopened = await createApp(f.config);
    reopened.scheduler.tick();
    assert.equal(reopened.store.data.notifications.length, count);
    assert.equal(f.state.notifications.length, count);
    await reopened.close();
  });
}

for (const event of ['close', 'cancel', 'timeout', 'error', 'stop']) {
  test('cleanup and retry on failed final save during ' + event, async t => {
    const f = await fixture(t, { timeoutMs: event === 'timeout' ? 30 : 5000 });
    const task = await f.task({ automation: f.automation() });
    const { scheduler, store } = f.app;
    const run = scheduler.startRun(task);
    const child = f.state.children[0];
    child.stdout.emit('data', 'kept');
    const restore = failSave(t, store.filename, 'renameSync', Infinity);
    if (event === 'close') child.finish();
    if (event === 'cancel') assert.throws(() => scheduler.cancelRun(run.id), /saving/);
    if (event === 'error') child.emit('error', new Error('spawn'));
    if (event === 'stop') scheduler.stop();
    if (event === 'timeout') await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(scheduler.activeRun, null);
    if (event !== 'close') assert.equal(child.killed, true);
    assert.equal(store.data.runs[0].status, 'running');
    assert.equal(store.data.notifications.length, 0);
    assert.deepEqual(JSON.parse(await fs.readFile(store.filename)), store.data);
    assert.deepEqual(await fs.readdir(path.join(f.directory, 'run-logs')), []);
    child.stdout.emit('data', 'late');
    child.finish();
    restore();
    if (event === 'stop') scheduler.stop();
    else scheduler.tick();
    const saved = store.detail(store.data.runs[0]);
    assert.equal(saved.output, 'kept');
    assert.equal(saved.status, ({ close: 'succeeded', cancel: 'cancelled', stop: 'cancelled' })[event] || 'failed');
    assert.equal(store.data.notifications.length, 1);
    assert.equal(f.state.children.length, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(store.filename)), store.data);
  });
}

test('polling stays constant with 100 large logs, detail and exported backups preserve output', async t => {
  const f = await fixture(t);
  const { store } = f.app;
  store.commit(data => {
    data.runs = Array.from({ length: 100 }, (_, id) => ({ id: String(id), status: 'succeeded' }));
  });
  const size = async () => (await (await fetch(f.url + '/api/bootstrap')).arrayBuffer()).byteLength;
  const before = await size();
  const output = 'x'.repeat(128 * 1024);
  store.commit(data => { for (const run of data.runs) run.output = output; });
  assert.equal(await size(), before);
  assert.ok((await fs.stat(store.filename)).size < 20000);
  assert.equal((await f.request('GET', '/api/runs/5')).data.output, output);
  const list = (await f.request('GET', '/api/runs')).data;
  assert.deepEqual(list[5], { id: '5', status: 'succeeded' });
  const backup = (await f.request('GET', '/api/export')).data;
  assert.equal(backup.runs[5].output, output);
  assert.ok(!('logId' in backup.runs[5]));
  const dir = path.join(f.directory, 'restore');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'store.json'), JSON.stringify(backup));
  const restored = createStore(dir);
  assert.equal(restored.detail(restored.data.runs[5]).output, output);
  const task = await f.task({ automation: f.automation() });
  f.app.scheduler.startRun(task);
  f.state.children[0].finish();
  assert.equal((await fs.readdir(path.join(f.directory, 'run-logs'))).length, 99);
});

test('failed legacy migration preserves original backup and rejects unsafe log references', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daylight-migration-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  const legacy = { ...emptyData(), runs: [{ id: '../old', status: 'failed', output: 'legacy' }] };
  await fs.writeFile(file, JSON.stringify(legacy));
  failSave(t, file);
  assert.throws(() => createStore(dir), /injected/);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), legacy);
  assert.deepEqual(await fs.readdir(path.join(dir, 'run-logs')), []);
  legacy.runs[0].logId = '../outside';
  await fs.writeFile(file, JSON.stringify(legacy));
  assert.throws(() => createStore(dir), /Invalid Daylight log/);
});

test('log timers isolate failed writes, resume flushing and stop after close', async t => {
  const f = await fixture(t);
  const task = await f.task({ automation: f.automation() });
  const { scheduler, store } = f.app;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  scheduler.startRun(task);
  const child = f.state.children[0];
  const append = text => {
    child.stdout.emit('data', text);
    t.mock.timers.tick(500);
  };
  append('first');
  const metadata = sync.readFileSync(store.filename, 'utf8');
  const run = store.data.runs[0];
  assert.equal(store.detail(run).output, 'first');
  const log = path.join(f.directory, 'run-logs', run.logId + '.json');
  failSave(t, log);
  append(' second');
  assert.equal(store.detail(run).output, 'first');
  append(' third');
  assert.equal(store.detail(run).output, 'first second third');
  assert.equal(sync.readFileSync(store.filename, 'utf8'), metadata);
  const commit = t.mock.method(store, 'commit');
  child.stdout.emit('data', ' final');
  child.finish();
  child.stdout.emit('data', ' ignored');
  t.mock.timers.tick(31 * 60 * 1000);
  assert.equal(commit.mock.callCount(), 1);
  assert.equal(store.detail(store.data.runs[0]).output, 'first second third final');
  assert.equal(sync.existsSync(log), false);
  assert.equal(child.killed, undefined);
  assert.equal(scheduler.activeRun, null);
});

test('a cancelled process must close before another launch', async t => {
  const f = await fixture(t);
  const task = await f.task({ automation: f.automation() });
  const { scheduler } = f.app;
  const run = scheduler.startRun(task);
  const child = f.state.children[0];
  child.pid = 123;
  child.kill = () => true;
  scheduler.cancelRun(run.id);
  assert.equal(scheduler.activeRun, null);
  assert.throws(() => scheduler.startRun(task), /in progress/);
  child.finish();
  scheduler.startRun(task);
  f.state.children[1].finish();
});
