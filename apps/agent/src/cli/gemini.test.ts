import { expect, it } from 'vitest';
import { cliEngineSchema, clientCommandSchema } from '@anytimevibe/protocol';
import { headlessPermissionArgs, handoffPermissionArgs } from './permission-args';
import { buildEngineInstallSteps } from './engine-install';

it('accepts Gemini as an independent engine and installs its npm package', () => {
  expect(cliEngineSchema.safeParse('gemini').success).toBe(true);
  expect(buildEngineInstallSteps({engine:'gemini', platform:'win32', npmCommand:'npm.cmd'})[0]?.args).toContain('@google/gemini-cli@latest');
});
it('only enables yolo for full access, including desktop handoff', () => {
  for (const fn of [headlessPermissionArgs, handoffPermissionArgs]) {
    expect(fn('gemini','read-only')).toEqual(['--approval-mode','plan']);
    expect(fn('gemini','ask-for-approval')).toEqual(['--approval-mode','default']);
    expect(fn('gemini','approve-for-me')).toEqual(['--approval-mode','auto_edit']);
    expect(fn('gemini','full-access')).toEqual(['--approval-mode','yolo']);
  }
});
it('accepts a task-scoped reveal request only', () => {
  const request = { type:'host.file.reveal', commandId:'b34aff90-5764-4a20-b3ae-d9b02b951e94', path:'a.txt' };
  expect(clientCommandSchema.safeParse(request).success).toBe(false);
  expect(clientCommandSchema.safeParse({...request,threadId:'test'}).success).toBe(true);
});
