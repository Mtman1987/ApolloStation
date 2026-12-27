import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { assertMigrationReceiptV1, migrationRollbackPlanV1 } from '../packages/contracts/dist/index.js';
import { SqliteNebulaGameRuntimeStore } from '../apps/nebula-arcade/dist/game-runtime-store.js';
import { activateHearMeOutPersistentMigration } from '../apps/hearmeout/dist/persistent-migration.js';
import { StreamWeaverProviderRuntime } from '../apps/streamweaver/dist/provider-runtime.js';
import { SupervisedDshLiveService } from '../apps/discord-stream-hub/dist/live-worker.js';

test('shared migration receipt validates and rollback plan reverses cutover', () => {
  const receipt = { schemaVersion:1, appId:'hearmeout', tenantId:'tenant-a', source:'/a.db', target:'/b.db', recoveryPoint:'/r.db', checksum:'a'.repeat(64), createdAt:'2026-12-26T12:00:00.000Z' };
  assert.equal(assertMigrationReceiptV1(receipt), receipt);
  assert.deepEqual(migrationRollbackPlanV1(receipt), ['stop:hearmeout','quarantine:/b.db','restore:/r.db->/a.db',`verify:${'a'.repeat(64)}`,'restart:hearmeout']);
  assert.throws(() => assertMigrationReceiptV1({ ...receipt, target:'/a.db' }), /must differ/);
  assert.throws(() => assertMigrationReceiptV1({ ...receipt, checksum:'nope' }), /sha256/);
});

test('Nebula runtime checkpoint restores after restart and refuses tamper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nebula-checkpoint-'));
  try {
    const path = join(dir, 'runtime.db');
    let store = new SqliteNebulaGameRuntimeStore(path);
    const state = store.get('tenant-a'); state.processedCommandIds = ['cmd-1'];
    store.put('tenant-a', state);
    const snap = store.checkpoint('tenant-a'); store.close();
    store = new SqliteNebulaGameRuntimeStore(path);
    assert.deepEqual(store.restoreCheckpoint(snap).processedCommandIds, ['cmd-1']);
    assert.throws(() => store.restoreCheckpoint({ ...snap, checksum:'b'.repeat(64) }), /checksum mismatch/);
    store.close();
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('HearMeOut cutover activates receipt-matched target and keeps rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hmo-cutover-'));
  try {
    const target = join(dir,'target.db'), active = join(dir,'active.db'), rollback = join(dir,'rollback.db');
    writeFileSync(active, 'old-authority');
    const db = new DatabaseSync(target);
    db.exec('CREATE TABLE hmo_migration_receipt(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO hmo_migration_receipt VALUES(1,?)').run(JSON.stringify({ tenantId:'tenant-a', sourceDatabaseSha256:'c'.repeat(64) }));
    db.close();
    assert.throws(() => activateHearMeOutPersistentMigration({ targetPath:target, activePath:active, rollbackPath:rollback, tenantId:'tenant-b', sourceDatabaseSha256:'c'.repeat(64) }), /another tenant/);
    const receipt = activateHearMeOutPersistentMigration({ targetPath:target, activePath:active, rollbackPath:rollback, tenantId:'tenant-a', sourceDatabaseSha256:'c'.repeat(64) });
    assert.equal(receipt.rollbackPath, rollback);
    assert.equal(existsSync(active), true); assert.equal(existsSync(rollback), true); assert.equal(existsSync(target), false);
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('StreamWeaver reconcile batch-runs lanes and returns all errors together', async () => {
  const runtime = Object.create(StreamWeaverProviderRuntime.prototype);
  Object.assign(runtime, {
    options:{ allowProviderWrites:false, simulation:true },
    botActionRepliesReady:Promise.resolve(),
    reconcileProviderEvents:async()=>{ throw new Error('provider lane down'); },
    presentation:{ runOnce:async()=>{} }, stellaLoungeHost:null,
    community:{ flush:async()=>{ throw new Error('community lane down'); } },
    pokemon:{ flush:async()=>{} }, socialReactionReady:Promise.resolve(),
    socialReactionReconciler:{ runOnce:async()=>({observed:1,waiting:0,published:1,failed:0}) },
    translationRuntime:{ reconcile:async()=>({observed:0,waiting:0,published:0,skipped:0,failed:0}) },
    replies:{ runOnce:async()=>({observed:2,waiting:0,sent:2,deferred:0,rejected:0}) },
    installedFlows:{ reconcile:async()=>({resumed:1}) },
    secureChoices:{ flushOutbox:async()=>({sent:1,pending:0}) },
    reconcilePendingRewards:async()=>({attempted:1,completed:1,rejected:0,stillPending:0,skippedRecent:0}),
  });
  const result = await runtime.reconcile(10);
  assert.equal(result.sent, 2); assert.equal(result.rewards.completed, 1);
  assert.deepEqual(result.errors.map(e=>e.lane), ['provider-events','community']);
});

test('DSH mounted worker isolates one tenant failure and continues cycle', async () => {
  const service = Object.create(SupervisedDshLiveService.prototype);
  Object.assign(service, {
    closed:false, activeCycle:undefined, scheduledPeriods:new Map(),
    options:{ config:{ tenants:[{tenantId:'bad'},{tenantId:'good'}] } },
    directory:{ getPollSettings:()=>({intervalSeconds:60, revision:1}) },
    now:()=>'2026-12-26T12:00:00.000Z',
    memberSync:{ sync:async(id)=>{ if(id==='bad') throw new Error('directory down'); return {}; } },
    poller:{ poll:async()=>({status:'completed', poll:{liveCount:1,memberCount:2}, result:{delivery:{delivered:1,failed:0}}}) },
    reportRuntime:async()=>{},
  });
  const result = await service.runOnce(false);
  assert.deepEqual(result.results.map(r=>[r.tenantId,r.status]), [['bad','unavailable'],['good','completed']]);
});
