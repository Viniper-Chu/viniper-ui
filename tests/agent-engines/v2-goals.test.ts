import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
test('goals and scheduled tasks use the real run coordinator and persist lifecycle',()=>{
 const result=spawnSync(process.platform==='win32'?'py':'python3',[...(process.platform==='win32'?['-3']:[]),'-I','-B','tests/fixtures/v2-goal-check.py'],{encoding:'utf8',timeout:15000});
 assert.equal(result.status,0,result.stderr||result.stdout);assert.match(result.stdout,/V2_GOALS_SCHEDULER_PASS/);
});

test('a fresh desktop host reconciles goal and queue attachments against their durable catalogues after process interruption', () => {
  const args = [...(process.platform === 'win32' ? ['-3'] : []), '-I', '-B', 'tests/fixtures/desktop-attachment-recovery.py'];
  const result = spawnSync(process.platform === 'win32' ? 'py' : 'python3', args, { encoding: 'utf8', timeout: 90000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('scheduled work is enabled only after its desktop owner is durable and survives a lost registration receipt', () => {
  const args = [...(process.platform === 'win32' ? ['-3'] : []), '-I', '-B', 'tests/fixtures/desktop-schedule-admission.py'];
  const result = spawnSync(process.platform === 'win32' ? 'py' : 'python3', args, {encoding:'utf8', timeout:90000});
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
