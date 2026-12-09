import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BINARY } from './fixtures.mjs';

const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export default function globalSetup() {
  execFileSync('go', ['build', '-o', BINARY, '.'], { cwd: moduleRoot, stdio: 'inherit' });
}
