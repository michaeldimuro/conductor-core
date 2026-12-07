// Copies non-TS runtime assets (SQL migrations, templates, bundled skills) into dist/.
// Each target is replaced, not merged: a file removed from src (a retired skill) must not linger in dist.
import { cpSync, existsSync, rmSync } from 'node:fs';

for (const [from, to] of [
  ['src/db/migrations', 'dist/db/migrations'],
  ['src/assets', 'dist/assets'],
]) {
  if (!existsSync(from)) continue;
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
}
