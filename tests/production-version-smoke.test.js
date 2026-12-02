import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDeployedVersion } from '../scripts/deploy-and-verify-production.mjs';
import { matchesHealthVersion, runProductionSmoke } from '../scripts/production-security-smoke.mjs';
const id='274f73c8-ed4e-433d-9937-536207c235b1';
const other='74d8df29-7ecc-4357-b0ba-6cf23c6796f8';
test('release attestation accepts only one exact Wrangler version ID',()=>{
  assert.equal(extractDeployedVersion('Deployed Worker\nCurrent Version ID: '+id+'\n'),id);
  assert.throws(()=>extractDeployedVersion('Deployed Worker'));
  assert.throws(()=>extractDeployedVersion('Current Version ID: invalid'));
  assert.throws(()=>extractDeployedVersion('Current Version ID: '+id+'\nCurrent Version ID: '+other+'\n'));
});
test('valid health of a previous version is not a release pass',()=>{
  const health={ok:true,service:'document-assistant',ai_ocr:'experimental',worker_version:id};
  assert.equal(matchesHealthVersion(health,id),true);
  assert.equal(matchesHealthVersion(health,other),false);
  assert.equal(matchesHealthVersion({...health,worker_version:'x'.repeat(36)},''),false);
});
test('invalid expected version is rejected before any production request',async()=>{
  let requests=0;
  await assert.rejects(runProductionSmoke('invalid',()=>{requests++;}),/Invalid expected Worker version/);
  assert.equal(requests,0);
});
