import { spawn as nativeSpawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Script } from 'node:vm';
import { createSourceFile, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { interruptHeadlessThread, isHeadlessThreadActive, runHeadlessTurn } from './headless-runner';
import { killProcessTree } from './exec-file-tree-kill';
import type { BackendStreamEvent, HeadlessRunResult } from './types';
import { EngineMaintenance } from './engine-maintenance';
import { isClientUpdateBusy } from '../client-update';

// Exercise the actual command reservation around a real (fixture) CLI process.
const main = createSourceFile('main.ts', readFileSync(path.resolve('apps/agent/src/main.ts'), 'utf8'), ScriptTarget.Latest, true);
const commandHandler = main.statements.find((node) => isFunctionDeclaration(node) && node.name?.text === 'handleCommandImpl')!;
const commandScript = new Script(transpileModule(commandHandler.getText(main), { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS } }).outputText + '\nhandleCommandImpl;');

const fixture = vi.hoisted(() => ({ children: [] as ChildProcess[], descendants: [] as number[] }));
vi.mock('./detect', () => ({ resolveEngineBinary: async () => process.execPath }));
vi.mock('../local-proxy', () => ({ collectLocalProxyEnv: async () => ({}), cloudProxyChildEnv: async () => ({}) }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, spawn: (binary: string, args: string[], options: import('node:child_process').SpawnOptions) => {
    if (binary !== process.execPath) return real.spawn(binary, args, options);
    const program = [
      "const input = require('node:fs').readFileSync(0, 'utf8');",
      "const emit = obj => console.log(JSON.stringify(obj));",
      "emit({type:'init',session_id:'b34aff90-5764-4a20-b3ae-d9b02b951e94',model:'fixture-model'});",
      "emit({type:'message',role:'assistant',content:'Finished answer',delta:true});",
      "if (input !== 'active') emit({type:'result',status:input === 'failed' ? 'error' : 'success',error:input === 'failed' ? {message:'provider failed'} : undefined,stats:{total_tokens:42}});",
      "if (input === 'nonzero') process.exit(7);",
      "if (input === 'late-error') emit({type:'error',message:'cleanup failed'});",
      "const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'inherit',windowsHide:true});",
      "emit({fixture_pid:worker.pid});",
      "setInterval(() => {}, 1000);"
    ].join('\n');
    const child = real.spawn(binary, ['-e', program], options);
    fixture.children.push(child);
    let buffer = '';
    child.stdout?.on('data', (data) => {
      buffer += data.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try { const pid = JSON.parse(line).fixture_pid; if (typeof pid === 'number') fixture.descendants.push(pid); } catch { /* CLI output */ }
      }
    });
    return child;
  } };
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function bounded<T>(work: Promise<T>, milliseconds = 4_000): Promise<T | 'timed-out'> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([work, new Promise<'timed-out'>((resolve) => { timer = setTimeout(() => resolve('timed-out'), milliseconds); })]); }
  finally { clearTimeout(timer!); }
}

afterEach(async () => {
  await Promise.all(fixture.children.splice(0).map((child) => killProcessTree(child)));
  // A deliberately exited parent cannot be traversed by taskkill /T anymore.
  // Clean up only the exact fixture descendants, never user processes.
  for (const pid of fixture.descendants.splice(0)) {
    if (!alive(pid)) continue;
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        const child = nativeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        child.once('close', () => resolve()); child.once('error', () => resolve());
      });
    } else { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
  }
});

function start(prompt: string, onEvent?: (event: BackendStreamEvent) => void) {
  const events: BackendStreamEvent[] = [];
  const maintenance = new EngineMaintenance({
    busyEngines: () => [], installedEngine: () => undefined, detect: async () => [],
    prepareUpdate: async () => {}, upgrade: async () => {}, install: async () => {}, uninstall: async () => {},
    installRuntime: async () => '', reload: async () => {}, syncModels: async () => {}, notify: async () => {}
  });
  let result: HeadlessRunResult;
  const context = {
    crypto, clientOperations: 0, clientUpdateController: null, commandEngine: () => 'gemini',
    getEngineMaintenance: () => maintenance, scheduleEngineBusyStatus: () => {}, publish: async () => {},
    handleCommandBody: async () => {
      result = await runHeadlessTurn('gemini', { threadId: 'gemini-lifecycle', turnId: 'turn', cwd: process.cwd(), prompt, permissionMode: 'read-only' }, (event) => { events.push(event); onEvent?.(event); });
    }
  };
  const execute = commandScript.runInNewContext(context) as (command: object) => Promise<void>;
  const work = execute({ type: 'turn.start', commandId: 'command', threadId: 'gemini-lifecycle', prompt }).then(() => result);
  return { work, events, context, maintenance, updateBusy: () => isClientUpdateBusy({ clientOperations: context.clientOperations, engineMaintenanceBusy: maintenance.busy, busyEngines: maintenance.busyEngines() }) };
}

describe('Gemini terminal-result cleanup', () => {
  it.each([['success', 'completed'], ['failed', 'failed'], ['late-error', 'failed']] as const)(
    'releases the active task after a %s result even when CLI teardown hangs', async (prompt, status) => {
      const run = start(prompt);
      const result = await bounded(run.work);
      expect(result).not.toBe('timed-out');
      expect(result).toMatchObject({ status, text: 'Finished answer' });
      expect(isHeadlessThreadActive('gemini-lifecycle')).toBe(false);
      expect(run.context.clientOperations).toBe(0);
      expect(run.maintenance.busyEngines()).toEqual([]);
      expect(run.updateBusy()).toBe(false);
      expect(run.events.filter((event) => event.type === 'turn.completed')).toEqual([expect.objectContaining({ status })]);
      expect(fixture.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true);
      expect(fixture.descendants.every((pid) => !alive(pid))).toBe(true);
    }, 10_000
  );

  it('preserves a nonzero exit after a successful result as failure', async () => {
    const run = start('nonzero');
    expect(await bounded(run.work)).toMatchObject({ status: 'failed' });
    expect(isHeadlessThreadActive('gemini-lifecycle')).toBe(false);
  });

  it('honors Stop during terminal-result cleanup and releases reservations only after cleanup', async () => {
    let busyDuringCleanup = false;
    const run = start('success', (event) => {
      if (event.type === 'delta' && event.itemId === 'stage:gemini-cleanup') {
        busyDuringCleanup = run.updateBusy();
        interruptHeadlessThread('gemini-lifecycle');
      }
    });
    expect(await bounded(run.work)).toMatchObject({ status: 'interrupted' });
    expect(busyDuringCleanup).toBe(true);
    expect(run.events.filter((event) => event.type === 'turn.completed')).toEqual([expect.objectContaining({ status: 'interrupted' })]);
    expect(fixture.descendants.every((pid) => !alive(pid))).toBe(true);
    expect(run.updateBusy()).toBe(false);
  }, 10_000);

  it('does not release a genuinely running task that has no terminal result', async () => {
    const run = start('active');
    expect(await bounded(run.work, 2_200)).toBe('timed-out');
    expect(isHeadlessThreadActive('gemini-lifecycle')).toBe(true);
    expect(run.context.clientOperations).toBe(1);
    expect(run.maintenance.busyEngines()).toEqual(['gemini']);
    expect(run.updateBusy()).toBe(true);
    expect(interruptHeadlessThread('gemini-lifecycle')).toBe(true);
    expect(await bounded(run.work)).toMatchObject({ status: 'interrupted' });
    expect(isHeadlessThreadActive('gemini-lifecycle')).toBe(false);
    expect(run.updateBusy()).toBe(false);
  }, 10_000);
});
