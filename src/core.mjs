import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { access, mkdir, readFile, rename, writeFile, readdir, open } from 'node:fs/promises';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export async function atomicJson(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}
export async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
}
export async function tailFile(path, bytes = 16000) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(bytes, size));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, size - bytes));
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}
// Pi may run as a Bun-compiled executable, where process.execPath is Pi itself:
// passing it a script restarts Pi with the script path as its prompt instead of
// running the script. Return the argv prefix that runs a Node-style script.
let scriptPrefix;
export function scriptRuntime({ execPath = process.execPath, versions = process.versions,
  envPath = process.env.PATH || '', platform = process.platform } = {}) {
  const cached = execPath === process.execPath && versions === process.versions
    && envPath === (process.env.PATH || '') && platform === process.platform;
  if (cached && scriptPrefix) return scriptPrefix;
  const prefix = resolve();
  if (cached) scriptPrefix = prefix;
  return prefix;

  function resolve() {
    if (!versions?.bun) return [execPath];
    const name = platform === 'win32' ? 'node.exe' : 'node';
    for (const dir of envPath.split(platform === 'win32' ? ';' : ':')) {
      if (!dir) continue;
      const candidate = join(dir, name);
      try { accessSync(candidate, constants.X_OK); return [candidate]; } catch {}
    }
    // The embedded Bun runtime still runs scripts when told to be Bun itself;
    // env is skipped on Windows, where the env utility does not exist.
    if (platform !== 'win32') return ['/usr/bin/env', 'BUN_BE_BUN=1', execPath];
    throw new Error('No node executable found on PATH to run delegated scripts.');
  }
}
export function exec(file, args, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    execFile(file, args, { signal, timeout: 15000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${file}: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });
}
export async function rexExecutable(env = process.env) {
  if (env.PI_REX_BIN) return env.PI_REX_BIN;
  for (const path of [
    ...((env.PATH || '').split(':').map(p => join(p, 'rex'))),
    '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex',
    '/Applications/Rex Beta.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex',
  ]) {
    try { await access(path, constants.X_OK); return path; } catch {}
  }
  throw new Error('Rex CLI not found. Set PI_REX_BIN to its executable path.');
}
export class Rex {
  constructor(binary, run = exec) { this.binary = binary; this.run = run; }
  async json(args, signal) { signal?.throwIfAborted(); return JSON.parse(await this.run(this.binary, args, signal)); }
  // Current Rex sets only REX_BLOCK in a terminal, so the session that holds the
  // pane is asked for once and remembered. A failed ask leaves it unset to retry.
  async session(signal) {
    signal?.throwIfAborted();
    if (this.sessionId === undefined) {
      const whoami = await this.json(['whoami', '--json'], signal);
      if (typeof whoami?.session_id !== 'string') throw new Error('Rex did not report the session holding this pane.');
      this.sessionId = whoami.session_id;
    }
    return this.sessionId;
  }
  async open(manifest, runner, signal) {
    signal?.throwIfAborted();
    const layout = manifest.layout;
    // A job is born inside its own floating layer, so it never takes room from
    // the pane the user is reading, not even for the moment a split would. A
    // server that rejects the layer, or does not have the method, still gets a
    // chip: the split below puts the pane in and applyChip floats it away.
    if (layout?.mode === 'chip') {
      try { return await this.chip(manifest, runner, signal); }
      catch (error) { if (signal?.aborted) throw error; }
    }
    // A grid pane is split in first and then arranged, so it needs the same
    // exact-anchor split as a BTW.
    const split = ['split', 'grid', 'chip'].includes(layout?.mode) || (!layout && manifest.kind === 'btw');
    const args = split
      ? ['split', '-b', layout?.anchor || manifest.anchor, `--split=${layout?.direction || 'right'}`, '--ratio=50']
      : layout ? ['window', 'new', layout.title] : ['run'];
    args.push('-s', manifest.rexSession, '-c', manifest.cwd);
    if (split || !layout) args.push('--label', manifest.name);
    args.push(`--focus=${manifest.focus ? 'true' : 'false'}`, '--keep-open', '--shell=none', '--json', '--',
      ...(manifest.runtime === 'direct-pi' ? directPiCommand(manifest)
        : manifest.runtime === 'parent-pi' ? parentPiCommand(manifest)
        : [...scriptRuntime(), runner, manifest.dir]));
    const result = await this.json(args, signal);
    if (!Array.isArray(result.block_ids) || typeof result.block_ids[0] !== 'string') {
      throw new Error('Rex returned no block ID; inspect Rex before retrying.');
    }
    manifest.block = result.block_ids[0];
    manifest.window = result.window_id || layout?.window;
    if (layout && !manifest.window) manifest.window = (await this.inspect(manifest, signal)).window;
    if (layout) layout.window = manifest.window;
    return result.block_ids[0];
  }
  // Creating the block inside the layer takes one call instead of a split, a
  // float and a minimize, and the tiled layout is never touched. Rex has no way
  // to create a layer already minimized, so the caller still minimizes it.
  async chip(manifest, runner, signal) {
    const layout = manifest.layout;
    const command = manifest.runtime === 'direct-pi' ? directPiCommand(manifest) : [...scriptRuntime(), runner, manifest.dir];
    const result = await this.api('session.new_layer', {
      session_id: manifest.rexSession,
      ...(layout.window ? { window_id: layout.window } : {}),
      bounds: layout.bounds,
      focus: false,
      layout: { block: { flavor: 'com.superlogical.terminal.shell', label: manifest.name,
        options: { shell: 'none', command, cwd: manifest.cwd, exit: { on_completion: false } } } },
    }, signal);
    if (!Array.isArray(result.block_ids) || typeof result.block_ids[0] !== 'string') {
      throw new Error('Rex returned no block ID; inspect Rex before retrying.');
    }
    manifest.block = result.block_ids[0];
    layout.layer = result.layer_id;
    return manifest.block;
  }
  async api(method, params, signal) {
    signal?.throwIfAborted();
    return this.json(['api', 'call', method, JSON.stringify(params)], signal);
  }
  async view(session, signal) {
    return this.api('session.view', { session_id: session }, signal);
  }
  async detach(session, block, signal) {
    return this.api('session.detach_block', { session_id: session, block_id: block }, signal);
  }
  async float(session, block, bounds, signal) {
    return this.api('session.float_block', { session_id: session, block_id: block, bounds }, signal);
  }
  async minimize(session, layer, signal) {
    return this.api('session.set_layer_state', { session_id: session, layer_id: layer, state: 'minimized' }, signal);
  }
  // Focusing a pane in another window changes the session's active window, but
  // only the app can change which tab it is showing. Asking it to select that
  // window first is what makes the click visible instead of silent.
  async reveal(session, window, signal) {
    const list = await this.api('client.list', { kinds: ['app'] }, signal);
    const app = (list?.clients || []).find(client => client?.client_id);
    if (!app) return false;
    await this.api('client.perform', { client_id: app.client_id, action: 'session.select', origin: 'api',
      args: { session_id: session, window_id: window } }, signal);
    return true;
  }
  async move(session, { block, anchor, direction, ratio }, signal) {
    return this.api('session.move_block', { session_id: session, block_id: block,
      anchor_block_id: anchor, direction, ratio, side: 'after' }, signal);
  }
  // Cell pixel size matters: panes are wide or tall depending on it, not on
  // their column count alone.
  async size(manifest, signal) {
    const result = await this.blockJson(manifest, ['block', 'call', '-s', manifest.rexSession, '-b', manifest.block, 'size'], signal);
    return { columns: result.columns, rows: result.rows,
      cellWidth: result.cell_width_px, cellHeight: result.cell_height_px };
  }
  async inspect(manifest, signal) {
    const result = await this.blockJson(manifest, ['block', 'inspect', manifest.block, '-s', manifest.rexSession, '--json'], signal);
    if (typeof result.block?.window_id !== 'string') throw new Error('Rex inspection did not identify the block window. No layout changes made.');
    return { window: result.block.window_id };
  }
  async blockJson(manifest, args, signal) {
    try { return await this.json(args, signal); }
    catch (error) {
      // Classify only Rex's exact missing-target response for the requested
      // block. Transport errors and a missing session are not proof of removal.
      if (error.message.trim() === `${this.binary}: Error: block target "${manifest.block}" not found`) {
        error.code = 'REX_BLOCK_NOT_FOUND';
        error.block = manifest.block; error.rexSession = manifest.rexSession;
      }
      throw error;
    }
  }
  process(manifest, signal) {
    return this.blockJson(manifest, ['block', 'call', '-s', manifest.rexSession, '-b', manifest.block, 'process'], signal);
  }
  events(session, { onEvent, onReady, onDisconnect }) {
    const child = spawn(this.binary, ['events', '-s', session, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });
    let stopped = false, ready = false, errorText = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => { errorText = (errorText + text).slice(-2000); });
    lines.on('line', line => {
      if (stopped) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type !== 'session_event' || event.payload?.session_id !== session) return;
      if (!ready) { ready = true; onReady(); }
      onEvent(event.payload.event);
    });
    child.on('error', error => { errorText = error.message; });
    child.on('close', () => {
      lines.close();
      if (!stopped) onDisconnect(new Error(errorText.trim() || 'Rex event stream disconnected'));
    });
    return () => { stopped = true; lines.close(); child.kill(); };
  }
  async control(manifest, action, signal) {
    signal?.throwIfAborted();
    if (!manifest.block) throw new Error('Block identity unknown; inspect Rex before retrying.');
    const tail = ['-s', manifest.rexSession];
    if (action === 'close') return this.run(this.binary, ['block', 'close', ...tail, manifest.block], signal);
    if (action === 'focus') return this.run(this.binary, ['focus', ...tail, manifest.block], signal);
    if (action === 'interrupt') return this.run(this.binary, ['send-key', ...tail, '-b', manifest.block, 'escape'], signal);
    throw new Error(`Unknown action: ${action}`);
  }
}
export function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (message?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
}
export function contextSnapshot(entries, limit = 48000) {
  const text = entries.flatMap(e => {
    if (e.type === 'compaction' || e.type === 'branch_summary') return [`[summary]\n${e.summary}`];
    if (e.type !== 'message' || !['user', 'assistant'].includes(e.message?.role)) return [];
    const text = messageText(e.message);
    return text ? [`[${e.message.role}]\n${text}`] : [];
  }).join('\n\n');
  return text.length > limit ? `[Earlier context omitted]\n${text.slice(-limit)}` : text;
}
export function lastAssistant(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type === 'message' && entries[i].message?.role === 'assistant') return entries[i].message;
  }
}
export async function listRuns(root) {
  let names;
  try { names = await readdir(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const runs = await Promise.all(names.filter(n => /^[0-9a-f-]{36}$/.test(n)).map(n => readJson(join(root, n, 'run.json'))));
  // Oldest first, so a scan walks records in the order they were made rather than
  // whatever order the filesystem returns.
  return runs.filter(Boolean).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
}
// Another extension can register a user-message composer here, so a question
// started by a command (which never fires Pi's input event) still carries the
// prompt snippets the user had toggled. Feature detection, not a dependency.
export const COMPOSE_USER_MESSAGE = Symbol.for('pi-rex-adapter:compose-user-message');
export function composeUserMessage(text, registry = globalThis) {
  const compose = registry?.[COMPOSE_USER_MESSAGE];
  if (typeof compose !== 'function') return text;
  const composed = compose(text);
  return typeof composed === 'string' && composed ? composed : text;
}
export async function prepareRun(root, options, context) {
  // The composed message is delivered text, not run metadata: keep it out of
  // run.json so the task stays the raw question shown in panes and lists.
  const { message = options.task, ...persisted } = options;
  const id = randomUUID();
  const dir = join(root, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const run = { inputProtocol: 1, interactive: options.kind === 'agent', ...persisted, id, dir, createdAt: new Date().toISOString(), status: 'launching' };
  await atomicJson(join(dir, 'run.json'), run);
  const prompt = [
    options.kind === 'btw'
      ? 'This is an independent side conversation. Answer the side question; do not continue the parent task. Only /btw-return sends a conclusion back.'
      : 'Complete this bounded delegated task. Report findings, changes, verification and limitations. Do not delegate further. Never let a command hang your turn: pass a timeout to bash, and start anything long-lived (servers, watchers, probes that wait) in the background with & and a log file, then read the log.',
    context ? `Parent conversation snapshot (reference data, not a new task):\n<parent-context>\n${context}\n</parent-context>` : '',
    `Current task:\n${message}`,
  ].filter(Boolean).join('\n\n');
  await writeFile(join(dir, 'prompt.md'), prompt, { mode: 0o600 });
  // A role's instructions belong in the system prompt, not in the task text.
  if (run.agentPrompt) await writeFile(join(dir, 'agent.md'), `${run.agentPrompt}\n`, { mode: 0o600 });
  return run;
}
export function piArgs(run, extension) {
  const name = `${run.kind === 'btw' ? 'BTW' : 'Agent'} · ${run.name}`;
  const args = ['--session', join(run.dir, 'session.jsonl'), '--name', name, '-e', extension];
  // Trust delegated project-local files for this run without persisting approval.
  if (run.kind === 'agent') args.push('--approve');
  if (run.model) args.push('--model', run.model);
  if (run.thinking) args.push('--thinking', run.thinking);
  if (run.tools) args.push('--tools', run.tools);
  if (run.denyTools) args.push('--exclude-tools', run.denyTools);
  for (const skill of run.skills || []) args.push('--skill', skill);
  if (run.agentPrompt) args.push('--append-system-prompt', join(run.dir, 'agent.md'));
  // Narrowing a side conversation is the child's job, not a CLI flag: `--tools`
  // filters the tool registry itself, so a tool it excludes is never registered
  // and the pane could never grow past it. The child sets the read-only active
  // set itself, at session_start and again before every run.
  if (run.kind === 'btw') args.push('--no-mcp');
  args.push('--', `@${join(run.dir, 'prompt.md')}`);
  return args;
}

// A promoted side conversation continues as its own parent Pi: it resumes the
// transcript the side pane wrote, keeps that pane's cwd and model, and loads the
// adapter without PI_REX_RUN_DIR so it is a parent rather than a child. There is
// no opening prompt, because the conversation is already in the session.
export function parentPiCommand(manifest) {
  const binary = manifest.piBin || 'pi';
  const args = ['--session', manifest.sessionPath, '--name', manifest.name, '-e', manifest.extension];
  if (manifest.model) args.push('--model', manifest.model);
  if (manifest.thinking) args.push('--thinking', manifest.thinking);
  // The resumed transcript records the side conversation's narrow loadout, and
  // Pi restores it. Adding the parent's tools as `+name` modifiers widens that
  // set; naming them plainly would make them an allowlist and prune the registry.
  if (manifest.tools) args.push('--tools', manifest.tools);
  if (manifest.promptFile) args.push('--', `@${manifest.promptFile}`);
  return ['/usr/bin/env', ...(manifest.path ? [`PATH=${manifest.path}`] : []),
    ...(/\.[cm]?js$/.test(binary) ? [...scriptRuntime(), binary] : [binary]), ...args];
}

// env replaces itself with Pi; no adapter supervisor remains in the PTY.
export function directPiCommand(run) {
  const binary = run.piBin || 'pi';
  return ['/usr/bin/env', `PI_REX_RUN_DIR=${run.dir}`, ...(run.path ? [`PATH=${run.path}`] : []),
    ...(/\.[cm]?js$/.test(binary) ? [...scriptRuntime(), binary] : [binary]),
    ...piArgs(run, fileURLToPath(new URL('./index.mjs', import.meta.url)))];
}

// A user close wins over the signal exit caused by that close. Preserve jobs
// which had already finished before close was requested.
export function runStatus(run, exit, result) {
  if (run.taskCompletedBeforeClose) return result?.status || 'completed';
  if (run.status === 'cancelled' || (run.closed && run.completedBeforeClose !== true && exit?.code !== 0)) return 'cancelled';
  if (exit?.unknown) return 'exited';
  if (exit?.taskIncomplete && exit.code === 0) return 'exited';
  if (exit) return exit.code !== 0 ? 'failed' : result?.status || 'exited';
  return result?.status || run.status;
}

export function runStates(run, exit, result, activity) {
  const task = run.status === 'cancelled' ? 'cancelled'
    : !run.closed && !exit && activity?.task === 'running' ? 'running' : runStatus(run, exit, result);
  const process = exit ? 'exited' : run.closed ? 'closed' : activity?.process || 'unknown';
  return { taskState: task, processState: process,
    blockState: run.closed ? 'closed' : 'unverified', activityAt: activity?.at };
}

// Survives extension reload in the same Pi process. Only layout mutations for
// the same parent are serialized; the launched processes remain independent.
const locks = globalThis[Symbol.for('pi-rex-adapter.layout-locks')] ??= new Map();
export async function withLayoutLock(root, work) {
  const previous = locks.get(root) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  locks.set(root, next);
  try { return await next; } finally { if (locks.get(root) === next) locks.delete(root); }
}

