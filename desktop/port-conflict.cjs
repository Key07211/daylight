// Works out what holds Daylight's port when the desktop app cannot listen on it.
// The usual cause is the source web service (Start-Daylight.cmd / npm start), for
// example one an AI assistant started when the app was closed. That service keeps
// its own data file, so the desktop app offers to stop it rather than share the port.

async function getJson(origin, pathname, fetchImpl) {
  try {
    const response = await fetchImpl(`${origin}${pathname}`, { headers: { Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(2000) });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

// Resolves to { kind: 'source', pid, dataPath } for a source web service that names its
// process, { kind: 'daylight' } for another Daylight service that does not (older
// versions), { kind: 'desktop' } for a desktop app's own service, or { kind: 'other' }.
async function identifyPortOwner(port, { fetchImpl = fetch, ownPid = process.pid } = {}) {
  const origin = `http://127.0.0.1:${port}`;
  const identity = await getJson(origin, '/api/identity', fetchImpl);
  if (identity?.app === 'daylight') {
    if (identity.runtime === 'desktop') return { kind: 'desktop' };
    const pid = identity.pid;
    if (identity.runtime === 'source' && Number.isSafeInteger(pid) && pid > 0 && pid !== ownPid) {
      return { kind: 'source', pid, dataPath: typeof identity.dataPath === 'string' ? identity.dataPath : '' };
    }
    return { kind: 'daylight' };
  }
  const state = await getJson(origin, '/api/bootstrap', fetchImpl);
  if (Array.isArray(state?.tasks) && Array.isArray(state?.projects) && state.csrfToken) return { kind: 'daylight' };
  return { kind: 'other' };
}

async function waitForPortRelease(port, { fetchImpl = fetch, timeoutMs = 5000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await identifyPortOwner(port, { fetchImpl })).kind === 'other') return true;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return false;
}

function portConflictMessage(port, owner) {
  const separateData = '它把任务保存在自己的数据文件里，那里的任务不会出现在桌面版中。';
  if (owner.kind === 'source') {
    return `本地端口 ${port} 正被 Daylight 源码网页服务占用（进程 ${owner.pid}）。`
      + `它通常由 Start-Daylight.cmd 或 npm start 启动，也可能是 AI 助手在 Daylight 未打开时启动的。`
      + `${separateData}${owner.dataPath ? `\n\n其数据文件：${owner.dataPath}` : ''}`;
  }
  if (owner.kind === 'daylight') {
    return `本地端口 ${port} 正被另一个 Daylight 网页服务占用，多半是从源码目录用 Start-Daylight.cmd 或 npm start 启动的，`
      + `也可能是 AI 助手在 Daylight 未打开时启动的。${separateData}\n\n`
      + '请在源码目录运行 Stop-Daylight.cmd（或在任务管理器中结束对应的 node.exe），然后重新打开 Daylight。';
  }
  return `本地端口 ${port} 已被占用。请先退出已运行的 Daylight 网页服务或其他占用该端口的程序，然后重新打开。`;
}

module.exports = { identifyPortOwner, waitForPortRelease, portConflictMessage };
