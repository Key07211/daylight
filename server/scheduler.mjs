import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { HttpError, validateWorkspace } from './validation.mjs';

const MAX_LOG = 128 * 1024;
export async function detectCodex(command = process.env.CODEX_BIN || 'codex') {
  return new Promise(resolve => {
    execFile(command, ['--version'], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      resolve(error ? { available: false, version: null } : { available: true, version: stdout.trim().slice(0, 200) });
    });
  });
}

export function nativeNotification(notification) {
  if (process.platform !== 'win32') return;
  const script = fileURLToPath(new URL('./notify.ps1', import.meta.url));
  const child = nodeSpawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Title', notification.title.slice(0, 200), '-Body', notification.body.slice(0, 500)],
  { windowsHide: true, shell: false, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

// Advancing from the original date avoids a backlog of missed runs after sleep.
// setDate preserves the wall-clock time in the computer's local timezone.
export function nextRunAt(runAt, repeat, now) {
  if (repeat === 'none') return null;
  const next = new Date(runAt);
  do {
    next.setDate(next.getDate() + (repeat === 'weekly' ? 7 : 1));
    if (repeat === 'weekdays') while ([0, 6].includes(next.getDay())) next.setDate(next.getDate() + 1);
  } while (next <= now);
  return next.toISOString();
}

export function createScheduler({ store, codex, command = process.env.CODEX_BIN || 'codex', spawn = nodeSpawn,
  now = () => new Date(), notify = nativeNotification, timeoutMs = 30 * 60 * 1000, intervalMs = 5000 }) {
  let active = null;
  let interval = null;
  let stopped = false;
  let updatePending = false;
  const iso = () => now().toISOString();
  let pendingFinish = null;
  let terminating = null;
  const report = error => console.error('[Daylight scheduler]', error);

  if (store.data.runs.some(run => run.status === 'running')) {
    store.commit(data => {
      for (const run of data.runs) {
        if (run.status !== 'running') continue;
        run.status = 'failed';
        run.finishedAt = iso();
        run.error = 'Daylight restarted before this run finished. The task was not automatically repeated.';
      }
    });
  }

  function notification(data, task, type, title, body) {
    const item = { id: randomUUID(), taskId: task.id, title, body, type, createdAt: iso(), read: false };
    data.notifications.unshift(item);
    data.notifications.splice(500);
    return item;
  }
  function deliver(item) {
    if (store.data.settings.desktopNotifications) {
      try { notify(item); } catch { /* A desktop notification must never stop a schedule. */ }
    }
  }
  function record(data, task, trigger) {
    const run = { id: randomUUID(), taskId: task.id, taskTitle: task.title, status: 'running', startedAt: iso(),
      finishedAt: null, error: null, trigger };
    data.runs.unshift(run);
    data.runs.splice(100);
    if (trigger === 'schedule') {
      const scheduled = data.tasks.find(item => item.id === task.id);
      const automation = scheduled.automation;
      automation.runAt = nextRunAt(automation.runAt, automation.repeat, now());
      if (!automation.runAt) automation.enabled = false;
      scheduled.updatedAt = iso();
    }
    return run;
  }

  // Keep at most one unsaved result. Retry only the final commit, never
  // the external command or the schedule advance.
  function saveFinish() {
    if (!pendingFinish) return true;
    const { id, task, result } = pendingFinish;
    const titles = { succeeded: 'Codex 已完成', failed: 'Codex 执行失败', cancelled: 'Codex 已取消' };
    const bodies = {
      succeeded: 'Codex 任务已完成，打开执行记录查看输出。',
      failed: '执行未能完成，打开执行记录查看详细原因。',
      cancelled: '本次执行已取消，已产生的输出和文件会保留。',
    };
    try {
      const item = store.commit(data => {
        Object.assign(data.runs.find(run => run.id === id), result);
        return notification(data, task, result.status === 'succeeded' ? 'success' : 'error',
          `${titles[result.status]}：${task.title}`, bodies[result.status]);
      });
      pendingFinish = null;
      deliver(item);
      return true;
    } catch (error) { report(error); return false; }
  }

  function startRun(task, trigger = 'manual') {
    if (active || terminating) throw new HttpError(409, 'A Codex run is already in progress. Wait for it to finish or cancel it.');
    if (stopped) throw new HttpError(503, 'Daylight is shutting down.');
    if (updatePending) throw new HttpError(503, 'Daylight is installing an update. Try again after it restarts.');
    if (!saveFinish()) throw new HttpError(503, 'Unable to save the previous run. Check local storage.');
    if (task.completed) throw new HttpError(409, 'Reopen the task before running Codex.');
    if (!codex.available) throw new HttpError(503, 'Codex CLI was not found. Install or sign in to Codex, then restart Daylight.');
    const workspace = validateWorkspace(task.automation.workspace);
    if (!task.automation.prompt.trim()) throw new HttpError(400, 'Add a Codex prompt before running the task.');
    const { id } = store.commit(data => record(data, task, trigger));
    const currentRun = () => store.data.runs.find(run => run.id === id);
    const context = { id, child: null, timer: null, flushTimer: null, finished: false };
    active = context;
    let output = '';
    let dirty = false;
    const flush = () => {
      context.flushTimer = null;
      if (context.finished || !dirty) return;
      try {
        const { logId } = currentRun();
        // Link the first output atomically. Later flushes touch only this log.
        if (logId) store.writeLog(logId, output);
        else store.commit(data => { data.runs.find(run => run.id === id).output = output; });
        dirty = false;
      } catch (error) { report(error); }
    };
    const append = data => {
      if (context.finished) return;
      output += String(data).replace(/\u001b\[[0-9;]*m/g, '');
      if (output.length > MAX_LOG) output = '[Earlier output truncated]\n' + output.slice(-MAX_LOG);
      dirty = true;
      if (!context.flushTimer) { context.flushTimer = setTimeout(flush, 500); context.flushTimer.unref?.(); }
    };
    const finish = (status, error = null, terminate = false) => {
      if (context.finished) return;
      context.finished = true;
      try {
        const result = { status, error, finishedAt: iso() };
        if (dirty) result.output = output;
        pendingFinish = { id, task, result };
        saveFinish();
      } finally {
        clearTimeout(context.timer);
        clearTimeout(context.flushTimer);
        if (active === context) active = null;
        if (terminate) {
          try { kill(context); } catch (error) { report(error); }
        }
      }
    };
    context.finish = finish;
    try {
      const child = spawn(command, ['exec', '--skip-git-repo-check', '--color', 'never', '-s', task.automation.sandbox,
        '-C', workspace, '-'], { cwd: workspace, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      context.child = child;
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      child.stdin?.on('error', error => append('\nInput closed: ' + error.message + '\n'));
      child.on('error', error => finish('failed', 'Unable to start Codex: ' + error.message, true));
      child.on('close', (code, signal) => {
        finish(code === 0 ? 'succeeded' : 'failed', code === 0 ? null : `Codex exited ${signal ? `with signal ${signal}` : `with code ${code}`}.`);
      });
      context.timer = setTimeout(() => finish('failed', 'Codex exceeded the 30-minute run limit.', true), timeoutMs);
      context.timer.unref?.();
      child.stdin?.end(task.automation.prompt);
    } catch (error) {
      finish('failed', 'Unable to start Codex: ' + error.message, true);
    }
    return currentRun();
  }
  function kill(context) {
    if (!context.child) return;
    // Windows taskkill is asynchronous. Do not overlap the next job with
    // a process tree that is still exiting, even after releasing the timers.
    if (context.child.pid && context.child.exitCode == null && context.child.signalCode == null) {
      terminating = context.child;
      context.child.once('close', () => { if (terminating === context.child) terminating = null; });
    }
    if (process.platform === 'win32' && spawn === nodeSpawn && context.child.pid) {
      const fallback = () => {
        try { context.child.kill(); } catch (error) { report(error); }
      };
      try {
        const killer = nodeSpawn('taskkill.exe', ['/pid', String(context.child.pid), '/t', '/f'], { shell: false, windowsHide: true, stdio: 'ignore' });
        killer.once('error', fallback);
        killer.once('exit', code => { if (code) fallback(); });
      } catch { fallback(); }
    } else context.child.kill();
  }
  function cancelRun(id) {
    const run = store.data.runs.find(item => item.id === id);
    if (!run) throw new HttpError(404, 'Run not found.');
    if (run.status !== 'running') throw new HttpError(409, 'This run is no longer running.');
    if (active?.id !== id) throw new HttpError(409, 'The run process is no longer available.');
    active.finish('cancelled', 'Cancelled by you.', true);
    if (pendingFinish) throw new HttpError(503, 'Cancellation requested, but saving the result failed. Daylight will retry.');
    return store.data.runs.find(item => item.id === id);
  }
  function tick() {
    if (stopped) return;
    const current = now();
    const due = store.data.tasks.filter(task => !task.completed && task.reminderAt &&
      new Date(task.reminderAt) <= current && store.data.deliveredReminders[task.id] !== task.reminderAt);
    if (due.length) {
      try {
        const items = store.commit(data => due.map(task => {
          data.deliveredReminders[task.id] = task.reminderAt;
          return notification(data, task, 'reminder', task.title, task.notes.trim().slice(0, 500) || '这项任务的提醒时间到了。');
        }));
        items.forEach(deliver);
      } catch (error) { report(error); }
    }
    if (active || terminating || !saveFinish() || updatePending) return;
    const task = store.data.tasks.filter(item => !item.completed && item.automation.enabled && item.automation.runAt && new Date(item.automation.runAt) <= current)
      .sort((a, b) => a.automation.runAt.localeCompare(b.automation.runAt))[0];
    if (!task) return;
    try { startRun(task, 'schedule'); }
    catch (error) {
      // Launch was never committed. Record this occurrence once, from the
      // last durable schedule. If storage is still down, retry next tick.
      try {
        const item = store.commit(data => {
          const run = record(data, task, 'schedule');
          run.status = 'failed'; run.error = error.message; run.finishedAt = iso();
          return notification(data, task, 'error', 'Codex 无法启动：' + task.title, '未能启动 Codex，打开执行记录查看详细原因。');
        });
        deliver(item);
      } catch (failure) { report(failure); }
    }
  }
  return {
    tick, startRun, cancelRun, get activeRun() { return active ? store.data.runs.find(run => run.id === active.id) : null; },
    setUpdatePending(value) { updatePending = value === true; },
    start() { if (!interval) { stopped = false; tick(); interval = setInterval(tick, intervalMs); interval.unref?.(); } },
    stop() {
      stopped = true; clearInterval(interval); interval = null;
      active?.finish('cancelled', 'Daylight was shut down.', true);
      saveFinish();
    },
  };
}
