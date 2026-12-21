import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/build-clients.yml', 'utf8');
// Execute the workflow's actual Node validation, without involving GitHub or publishing.
const script = workflow.match(/node <<'NODE'\r?\n([\s\S]*?)^\s+NODE$/m)?.[1]
  ?? 'throw new Error("Workflow release validation missing")';

function validate(tag, version = '0.5.39') {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'client-release-'));
  const packagePath = path.join(cwd, 'apps/agent/package.json');
  try {
    mkdirSync(path.dirname(packagePath), { recursive: true });
    const original = JSON.stringify({ version });
    writeFileSync(packagePath, original);
    const result = spawnSync(process.execPath, ['-e', script], { cwd, env: { ...process.env, RELEASE_TAG: tag }, encoding: 'utf8' });
    expect(readFileSync(packagePath, 'utf8')).toBe(original);
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('client release version guard', () => {
  it('accepts a matching release tag without rewriting the package', () => {
    const result = validate('v0.5.39');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('v0.5.39');
  });

  it('rejects a different package version instead of relabeling its artifacts', () => {
    const result = validate('v0.5.38');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not match');
  });

  it.each(['main', 'v0.5.39/other', 'v0.5.39;echo wrong'])('rejects a non-release tag: %s', (tag) => {
    const result = validate(tag);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Invalid release tag');
  });

  it('allows a non-publishing development build without a release tag', () => {
    expect(validate('').status).toBe(0);
  });
});
