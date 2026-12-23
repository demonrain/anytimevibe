import { expect, it, vi } from 'vitest';
import { runHeadlessTurn } from './headless-runner';
import type { BackendStreamEvent } from './types';

vi.mock('./detect', () => ({resolveEngineBinary: async () => process.execPath}));
vi.mock('../local-proxy', () => ({collectLocalProxyEnv: async () => ({}), cloudProxyChildEnv: async () => ({})}));
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {...real, spawn: (binary:string, args:string[], opts: import('node:child_process').SpawnOptions) => {
    const program = [
      "const input = require('node:fs').readFileSync(0,'utf8');",
      "const emit = obj => console.log(JSON.stringify(obj));",
      "if (process.argv.slice(1).join(' ') !== '--output-format stream-json --approval-mode plan') process.exit(3);",
      "emit({type:'init',session_id:'b34aff90-5764-4a20-b3ae-d9b02b951e94',model:'flash'});",
      "emit({type:'message',role:'user',content:input});",
      "emit({type:'message',role:'assistant',content:'one',delta:true});",
      "if (input === 'truncate') process.exit(0);",
      "emit({type:'message',role:'assistant',content:' two',delta:true});",
      "if (input === 'hello & world') emit({type:'result',status:'success',stats:{total_tokens:42}});"
    ].join('\n');
    return real.spawn(binary,['-e',program,'--',...args],opts);
  }};
});

it('delivers ordered Gemini deltas and rejects truncated responses even after text', async () => {
  const events: BackendStreamEvent[] = [];
  const run = (prompt:string) => runHeadlessTurn('gemini', {threadId:'web',turnId:'t',cwd:process.cwd(),prompt,permissionMode:'read-only'},event=>{events.push(event);});
  expect(await run('hello & world')).toMatchObject({status:'completed',text:'one two',model:'flash',providerSessionId:'b34aff90-5764-4a20-b3ae-d9b02b951e94',contextUsage:{totalTokens:42}});
  expect(events.filter(event=>event.type==='session')).toHaveLength(1);
  expect(events.at(-1)?.type).toBe('turn.completed');
  expect((await run('truncate')).status).toBe('failed');
});
