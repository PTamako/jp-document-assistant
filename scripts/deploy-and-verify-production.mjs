// Deploy an already reviewed commit, then attest the exact live Worker version.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isVersionId, runProductionSmoke } from './production-security-smoke.mjs';
export function extractDeployedVersion(output) {
  const clean = String(output).replace(/\x1b\[[0-9;]*m/g, '');
  const ids = [...clean.matchAll(/^\s*Current Version ID:\s*([a-f0-9-]+)\s*$/gim)].map(m=>m[1]);
  if (ids.length !== 1 || !isVersionId(ids[0])) throw Error('Wrangler did not report one valid deployed version');
  return ids[0];
}
export async function deployAndVerify() {
  const result = spawnSync('npx', ['--no-install', 'wrangler', 'deploy'], { encoding:'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error || result.status !== 0) throw Error('Wrangler deployment did not complete successfully');
  const version = extractDeployedVersion(result.stdout);
  await runProductionSmoke(version);
  console.log('Post-deployment version attested: ' + version);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await deployAndVerify();
