import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const emptyData = () => ({
  version: 1, tasks: [], projects: [], notifications: [], runs: [],
  settings: { desktopNotifications: false }, deliveredReminders: {},
});

function validData(data) {
  if (!data || data.version !== 1 || !['tasks', 'projects', 'notifications', 'runs'].every(key => Array.isArray(data[key]))) return false;
  const date = value => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
  return data.tasks.every(task => task && typeof task.id === 'string' && typeof task.title === 'string' && typeof task.notes === 'string'
    && typeof task.completed === 'boolean' && date(task.reminderAt) && date(task.dueAt)
    && task.automation && typeof task.automation.enabled === 'boolean' && typeof task.automation.prompt === 'string'
    && typeof task.automation.workspace === 'string' && date(task.automation.runAt)
    && ['none', 'daily', 'weekdays', 'weekly'].includes(task.automation.repeat)
    && ['read-only', 'workspace-write'].includes(task.automation.sandbox))
    && data.projects.every(item => item && typeof item.id === 'string' && typeof item.name === 'string')
    && data.notifications.every(item => item && typeof item.id === 'string' && typeof item.title === 'string' && typeof item.read === 'boolean')
    && data.runs.every(item => item && typeof item.id === 'string' && ['running', 'succeeded', 'failed', 'cancelled'].includes(item.status))
    && (!data.settings || typeof data.settings.desktopNotifications === 'boolean')
    && (!data.deliveredReminders || (typeof data.deliveredReminders === 'object' && !Array.isArray(data.deliveredReminders)));
}

const logKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function atomicWrite(filename, content) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, filename);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

export function createStore(directory) {
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, 'store.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!validData(data)) {
      throw new Error('Unsupported or malformed Daylight data file. Restore a valid backup before starting.');
    }
    data.settings = { ...emptyData().settings, ...data.settings };
    data.deliveredReminders ??= {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    data = emptyData();
  }
  const logs = path.join(directory, 'run-logs');
  function logPath(key) {
    if (typeof key !== 'string' || !logKey.test(key)) throw new Error('Invalid Daylight log reference.');
    return path.join(logs, key + '.json');
  }
  function writeLog(key, output) {
    fs.mkdirSync(logs, { recursive: true });
    atomicWrite(logPath(key), JSON.stringify(output));
  }
  function detail({ logId, ...run }) {
    const output = logId ? JSON.parse(fs.readFileSync(logPath(logId), 'utf8')) : '';
    return { ...run, output };
  }
  function discard(key) {
    try { fs.unlinkSync(logPath(key)); }
    catch (error) { if (error.code !== 'ENOENT') console.warn('[Daylight] Log cleanup failed', error.code); }
  }

  function persist(snapshot) {
    // Legacy stores and exported backups embed output. Stage fresh files so
    // a failed migration leaves both the original JSON and prior logs intact.
    const staged = [];
    try {
      for (const run of snapshot.runs) {
        if (run.logId !== undefined) logPath(run.logId);
        if (run.output !== undefined) {
          if (typeof run.output !== 'string') throw new Error('Malformed Daylight run output.');
          if (run.output) {
            run.logId = randomUUID();
            writeLog(run.logId, run.output);
            staged.push(run.logId);
          } else delete run.logId;
          delete run.output;
        }
      }
      atomicWrite(filename, JSON.stringify(snapshot, null, 2));
    } catch (error) {
      staged.forEach(discard);
      throw error;
    }
  }

  // Only publish a new snapshot after the atomic rename. Never hold draft
  // references across an await, a scheduler callback or another commit.
  function commit(edit) {
    const draft = structuredClone(data);
    const result = edit(draft);
    persist(draft);
    const previous = data;
    data = draft;
    if (previous.runs.length) {
      const retained = new Set(data.runs.map(run => run.logId));
      for (const { logId } of previous.runs) if (logId && !retained.has(logId)) discard(logId);
    }
    return result;
  }

  persist(data);
  return { get data() { return data; }, commit, detail, writeLog, filename };
}
