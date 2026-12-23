import { it, expect } from 'vitest';
import { geminiSessionArgs, parseGeminiLine } from './gemini';
import { resolveRevealTarget } from './reveal';
import path from 'node:path';

it('resumes only native sessions and preserves explicit model selection', () => {
  const id = 'b34aff90-5764-4a20-b3ae-d9b02b951e94';
  const opts = {threadId:'web',providerSessionId:id, model:'flash'};
  expect(geminiSessionArgs(opts)).toEqual(['--approval-mode','default','--resume',id,'--model','flash']);
  expect(geminiSessionArgs({...opts,threadId:id})).not.toContain('--resume');
});
it('reads assistant deltas and native usage without echoing prompts or inventing context', () => {
  const read = (obj:object) => parseGeminiLine(JSON.stringify(obj));
  expect(read({type:'message',role:'user',content:'hi'})).toBeUndefined();
  expect(read({type:'message',role:'assistant',content:'a',delta:true})).toEqual({text:'a'});
  expect(read({type:'result',status:'success',stats:{total_tokens:22,input_tokens:18,output_tokens:4,cached:5}})).toEqual({done:true,usage:{inputTokens:18,outputTokens:4,totalTokens:22,cachedInputTokens:5}});
  expect(read({type:'result',status:'error',error:{message:'bad model'}})?.error).toBe('bad model');
});
it('resolves files and directories but rejects shares, missing targets and traversal', async () => {
  expect(await resolveRevealTarget(process.cwd(),'package.json')).toEqual({directory:false,path:path.join(process.cwd(),'package.json')});
  expect((await resolveRevealTarget(process.cwd(),process.cwd())).directory).toBe(true);
  for (const input of ['//server/share','../package.json','not-a-real-file','https://example.org']) {
    await expect(resolveRevealTarget(process.cwd(),input)).rejects.toThrow();
  }
});
