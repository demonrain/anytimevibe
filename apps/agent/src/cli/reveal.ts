import path from 'node:path';
import { promises as fs } from 'node:fs';

export async function resolveRevealTarget(cwd: string, input: string) {
  const invalid = () => new Error('仅支持任务主机上的本地文件和目录。');
  const unsafe = (value: string) => /^[\\/]{2}|[\x00-\x1f\x7f]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)
    || value.replace(/^[A-Za-z]:[\\/]/, '').includes(':');
  if (!input.trim() || unsafe(input) || unsafe(cwd) || !path.isAbsolute(cwd)) throw invalid();
  const target = path.resolve(cwd, input);
  if (unsafe(target)) throw invalid();
  // Reject links, including ancestor junctions, before resolving a possible network target.
  let current = path.parse(target).root;
  for (const part of target.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const entry = await fs.lstat(current);
    if (entry.isSymbolicLink()) throw invalid();
  }
  const resolved = await fs.realpath(target);
  if (unsafe(resolved)) throw invalid();
  const info = await fs.lstat(resolved);
  if (!info.isDirectory() && !info.isFile()) throw invalid();
  return {path:resolved, directory:info.isDirectory()};
}
