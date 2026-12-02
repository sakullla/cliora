import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('SSH ACP turn survives desktop disconnect and reattaches to the running agent', { skip: process.platform === 'win32' }, () => {
  execFileSync('python3', ['tests/launch/ssh_owner.py'], { timeout: 35000 });
});
