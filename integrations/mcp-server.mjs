import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const dateTime = z.string().datetime({ offset: true }).nullable();
const taskId = z.string().min(1).max(200);
const automation = z.object({
  enabled: z.boolean().optional(),
  prompt: z.string().max(30000).optional(),
  workspace: z.string().max(4096).optional(),
  runAt: dateTime.optional(),
  repeat: z.enum(['none', 'daily', 'weekdays', 'weekly']).optional(),
  sandbox: z.enum(['read-only', 'workspace-write']).optional(),
}).strict();

const taskFields = {
  title: z.string().trim().min(1).max(240).describe('Task title.'),
  notes: z.string().max(30000).optional(),
  projectId: z.string().nullable().optional().describe('Existing project ID, or null for inbox.'),
  priority: z.enum(['high', 'medium', 'low']).optional(),
  dueAt: dateTime.optional().describe('ISO timestamp with timezone; null clears the due date.'),
  reminderAt: dateTime.optional().describe('ISO timestamp with timezone; null clears the reminder.'),
  completed: z.boolean().optional(),
  automation: automation.optional().describe('Codex schedule. Set enabled only when the user requests automatic runs. Defaults to read-only sandbox.'),
};

// Shared by Codex, Claude Code and Claude Desktop; clients show this to the model.
export const INSTRUCTIONS = [
  'Daylight is the user\'s local Windows to-do list. Use these tools to read and manage its tasks, projects, reminders and notifications.',
  'Call daylight_list_tasks (or daylight_list_projects) first to find IDs; when several tasks share a title, ask the user which one before changing it.',
  'Dates must be ISO 8601 with a timezone offset. Interpret relative times like "tomorrow 8pm" in the user\'s local timezone; daylight_status returns the computer\'s current time and timezone.',
  'Writes take effect immediately without the in-app confirmation dialog, and deletion is permanent. Only delete or complete tasks the user asked about.',
  'Task automation runs the local Codex CLI. Only enable automation or call daylight_run_task when the user explicitly asks for a Codex run.',
  'If Daylight cannot be reached, ask the user to open the Daylight desktop app and wait. Never start a Daylight server yourself (Start-Daylight.cmd, npm start, node server/index.mjs): it takes the port the desktop app needs, so the app then fails to open, and it saves tasks in a separate data file the app never shows.',
].join('\n');

// Returned when Daylight is not running. An assistant that starts the source web service to
// get past this error leaves the desktop app unable to open, so the error says not to.
export const NOT_RUNNING = 'Daylight is not running. Ask the user to open the Daylight desktop app, then try again. '
  + 'Do not start a Daylight server yourself (Start-Daylight.cmd, npm start or node server/index.mjs): '
  + 'it would take the port the desktop app needs and keep tasks in a separate data file the app does not show.';

export function localBaseUrl(value = process.env.DAYLIGHT_URL || 'http://127.0.0.1:4317') {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('DAYLIGHT_URL must be a local HTTP origin, for example http://127.0.0.1:4317.');
  }
  return url.origin;
}

export function createDaylightServer({ baseUrl = localBaseUrl() } = {}) {
  const origin = localBaseUrl(baseUrl);
  const server = new McpServer({ name: 'daylight', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  async function request(path, { method = 'GET', body, token } = {}) {
    let response;
    try {
      response = await fetch(`${origin}${path}`, {
        method,
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { 'X-Daylight-Token': token } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      throw new Error(`Cannot reach Daylight at ${origin}: ${error.message}. ${NOT_RUNNING}`);
    }
    let result;
    try { result = await response.json(); }
    catch { throw new Error(`Daylight returned a non-JSON response (HTTP ${response.status}).`); }
    if (!response.ok) {
      const error = new Error(result.error || result.message || 'Daylight request failed (HTTP ' + response.status + ').');
      error.invalidToken = response.status === 403 && result.code === 'INVALID_TOKEN';
      throw error;
    }
    return result;
  }

  let tokenRequest;
  function writeToken() {
    tokenRequest ??= request('/api/token').then(({ csrfToken }) => {
      if (!csrfToken) throw new Error('Daylight did not return a local write token. Check the running app version.');
      return csrfToken;
    }).catch(error => {
      tokenRequest = undefined;
      throw error;
    });
    return tokenRequest;
  }
  async function mutate(path, method, body = {}) {
    const cached = writeToken();
    const token = await cached;
    try { return await request(path, { method, body, token }); }
    catch (error) {
      // Only this rejection guarantees that the server never applied the write.
      if (!error.invalidToken) throw error;
      if (tokenRequest === cached) tokenRequest = undefined;
      return request(path, { method, body, token: await writeToken() });
    }
  }

  function tool(name, description, inputSchema, action, annotations = {}) {
    server.registerTool(name, {
      description,
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...annotations },
    }, async (input) => {
      try {
        const result = await action(input);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }

  const readOnly = { readOnlyHint: true, idempotentHint: true };
  tool('daylight_status', 'Read Daylight local service settings, the computer\'s current time and timezone, and Codex CLI readiness. Does not execute Codex.', {}, async () => {
    const { settings, codex, serverTime } = await request('/api/bootstrap');
    return { serviceUrl: origin, serverTime, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      utcOffsetMinutes: -new Date().getTimezoneOffset(), settings, codex };
  }, readOnly);

  tool('daylight_list_tasks', 'List local tasks; optionally filter by status, project, priority, text or due-date bounds. Date bounds are inclusive. Returns stable IDs for editing.', {
    completed: z.boolean().optional(),
    projectId: z.string().nullable().optional(),
    priority: z.enum(['high', 'medium', 'low']).optional(),
    query: z.string().optional(),
    dueAfter: dateTime.optional(),
    dueBefore: dateTime.optional(),
  }, async (input) => {
    const tasks = await request('/api/tasks');
    const query = input.query?.toLocaleLowerCase();
    return { tasks: tasks.filter((task) =>
      (input.completed === undefined || task.completed === input.completed)
      && (input.projectId === undefined || (task.projectId ?? null) === input.projectId)
      && (!input.priority || task.priority === input.priority)
      && (!query || `${task.title}\n${task.notes || ''}`.toLocaleLowerCase().includes(query))
      && (!input.dueAfter || (task.dueAt && Date.parse(task.dueAt) >= Date.parse(input.dueAfter)))
      && (!input.dueBefore || (task.dueAt && Date.parse(task.dueAt) <= Date.parse(input.dueBefore)))
    ) };
  }, readOnly);

  tool('daylight_add_task', 'Create a local task with an optional reminder or Codex schedule. Scheduling future Codex runs can consume the user’s Codex allowance. Date fields must include a timezone.', taskFields,
    (input) => mutate('/api/tasks', 'POST', input));

  tool('daylight_update_task', 'Update specified task fields by ID; omitted fields stay unchanged. Use completed to complete/reopen; null clears a date/project. Enabling automation schedules local Codex execution.', {
    id: taskId,
    ...taskFields,
    title: taskFields.title.optional(),
  }, ({ id, ...patch }) => {
    if (!Object.keys(patch).length) throw new Error('Provide at least one field to update.');
    return mutate(`/api/tasks/${encodeURIComponent(id)}`, 'PATCH', patch);
  }, { idempotentHint: true });

  tool('daylight_delete_task', 'Permanently delete a task by ID. Only delete tasks the user asked to remove.', { id: taskId },
    ({ id }) => mutate(`/api/tasks/${encodeURIComponent(id)}`, 'DELETE'), { destructiveHint: true, idempotentHint: true });

  tool('daylight_list_projects', 'List available projects and their IDs.', {}, async () => {
    const projects = await request('/api/projects');
    return { projects };
  }, readOnly);

  tool('daylight_add_project', 'Create a project to organize local tasks.', {
    name: z.string().trim().min(1).max(80),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('Optional six-digit CSS hex color.'),
  }, (input) => mutate('/api/projects', 'POST', input));

  tool('daylight_list_runs', 'List Codex run summaries. Pass a run ID to include its output without starting a job.',
    { id: taskId.optional() }, async ({ id }) => id ? [await request('/api/runs/' + encodeURIComponent(id))] : request('/api/runs'), readOnly);

  tool('daylight_run_task', 'Immediately execute a task’s configured Codex prompt locally. Requires user intent to run this task, a configured workspace, and an authenticated Codex CLI. May consume Codex allowance and edit the workspace when its sandbox is workspace-write.', { id: taskId },
    ({ id }) => mutate(`/api/tasks/${encodeURIComponent(id)}/run`, 'POST', {}), { openWorldHint: true });

  tool('daylight_cancel_run', 'Stop an active Codex run by its run ID. Already-produced files and output are kept.', { id: taskId },
    ({ id }) => mutate(`/api/runs/${encodeURIComponent(id)}/cancel`, 'POST', {}), { destructiveHint: true });

  tool('daylight_update_settings', 'Enable or disable local Windows desktop reminders. In-app notifications are retained in either case.', { desktopNotifications: z.boolean() },
    (input) => mutate('/api/settings', 'PATCH', input), { idempotentHint: true });

  tool('daylight_list_notifications', 'List reminder and run-result notifications.', {}, () => request('/api/notifications'), readOnly);

  tool('daylight_mark_notification', 'Mark an existing notification as read or unread.', { id: taskId, read: z.boolean() },
    ({ id, read }) => mutate(`/api/notifications/${encodeURIComponent(id)}`, 'PATCH', { read }), { idempotentHint: true });

  tool('daylight_export', 'Read the full local task export for a user-requested backup. Does not write a backup file.', {}, () => request('/api/export'), readOnly);
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createDaylightServer();
  await server.connect(new StdioServerTransport());
  // Release the installed executable/ASAR before an in-app update. Only this
  // bridge exits; the Codex client remains open and can reconnect after restart.
  const bridge = randomUUID();
  let checking = false;
  let closing = false;
  const checkUpdate = async () => {
    if (checking || closing) return;
    checking = true;
    try {
      const response = await fetch(`${localBaseUrl()}/api/update-state?bridge=${bridge}&pid=${process.pid}`, {
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (response.ok && (await response.json()).updating === true) {
        closing = true;
        clearInterval(updateTimer);
        await server.close();
        // Let Windows finish closing its pipe handles before the process exits.
        process.stdin.destroy();
        process.exitCode = 0;
      }
    } catch { /* An older or temporarily unavailable app does not stop MCP. */ }
    finally { checking = false; }
  };
  const updateTimer = setInterval(checkUpdate, 2000);
  updateTimer.unref();
  void checkUpdate();
}
