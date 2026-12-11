'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Jobs, validateClean } = require('./jobs');

const rooms = [{ id: 2, name: 'Sala' }];
const base = { online: true, stateCode: 8, inCleaning: 0, alerts: [], errorCode: 0 };
const payload = { requestId: 'request-test-1', vacuumRooms: [2], mopRooms: [], suction: 102, water: 15 };
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('cleaning retry is idempotent and returning to base cannot advance a phase before running', async () => {
  const commands = [];
  const waits = [];
  let status = base;
  const jobs = new Jobs({
    robot: { call: async (_, value) => { commands.push(value); return { accepted: true }; } },
    getStatus: () => status, getRooms: () => rooms,
    sleep: () => { const wait = deferred(); waits.push(wait); return wait.promise; }
  });
  const first = jobs.start({ ...payload, mopRooms: [2] });
  const repeated = jobs.start({ ...payload, mopRooms: [2] });
  assert.equal(first.jobId, repeated.jobId);
  await flush();
  assert.equal(commands.filter(command => command.command === 'app_segment_clean').length, 1);
  assert.equal(jobs.current.status, 'starting');
  assert.deepEqual(commands.find(command => command.command === 'app_segment_clean').params, [{ segments: [2], repeat: 1 }]);
  status = { ...base, stateCode: 18, inCleaning: 1 };
  waits.shift().resolve();
  await flush();
  assert.equal(jobs.current.status, 'running');
  status = base;
  waits.shift().resolve();
  await flush();
  assert.equal(commands.filter(command => command.command === 'app_segment_clean').length, 1, 'One dock sample cannot advance the whole-house phase');
  waits.shift().resolve();
  await flush();
  assert.equal(commands.filter(command => command.command === 'app_segment_clean').length, 2);
  jobs.close();
  for (const wait of waits) wait.resolve();
  await flush();
});

test('home during a pending pause15 cancels its future automatic resume', async () => {
  const pause = deferred();
  const sent = [];
  const jobs = new Jobs({
    robot: { call: async (_, value) => {
      sent.push(value.command);
      if (value.command === 'app_pause') await pause.promise;
      return { accepted: true };
    } },
    getStatus: () => base, getRooms: () => rooms
  });
  const pendingPause = jobs.control({ requestId: 'pause-1', action: 'pause15' });
  await jobs.control({ requestId: 'home-1', action: 'home' });
  pause.resolve();
  await pendingPause;
  assert.equal(jobs.timer, null);
  assert.equal(jobs.paused, false);
  assert.deepEqual(sent, ['app_pause', 'app_charge']);
  jobs.close();
});

test('the tank warning does not invent a prohibition on user-requested mopping', () => {
  const jobs = new Jobs({ robot: { call: async () => ({}) }, getStatus: () => ({ ...base, alerts: [{ id: 'clean-water-empty' }] }), getRooms: () => rooms, sleep: () => new Promise(() => {}) });
  assert.equal(jobs.start({ ...payload, vacuumRooms: [], mopRooms: [2] }).ok, true);
  jobs.close();
});

test('persisted active work becomes interrupted and retry cannot restart it', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eddy-job-test-'));
  const stateFile = path.join(directory, 'jobs.json');
  const clean = validateClean(payload, rooms);
  fs.writeFileSync(stateFile, JSON.stringify({ current: { id: 'job-original', status: 'running', resumeAt: 123 }, receipts: [[payload.requestId, { signature: JSON.stringify(clean), result: { ok: true, jobId: 'job-original', status: 'accepted' } }]] }));
  let commands = 0;
  const jobs = new Jobs({ robot: { call: () => { commands++; } }, getStatus: () => base, getRooms: () => rooms, stateFile });
  assert.equal(jobs.current.status, 'interrupted');
  assert.equal(jobs.current.resumeAt, null);
  assert.equal(jobs.start(payload).status, 'interrupted');
  assert.equal(commands, 0);
  jobs.close();
  assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(directory, { recursive: true });
});

test('invalid/stale selections and duplicate identifiers with changed payload are rejected', () => {
  assert.throws(() => validateClean({ ...payload, vacuumRooms: [99] }, rooms), /mapa atual/);
  assert.throws(() => validateClean({ ...payload, vacuumRooms: [], zones: [[3, 4, 1, 2, 1]], zoneMode: 'vacuum' }, rooms), /limites/);
  const jobs = new Jobs({ robot: { call: async () => ({}) }, getStatus: () => base, getRooms: () => rooms, sleep: () => new Promise(() => {}) });
  jobs.start(payload);
  assert.throws(() => jobs.start({ ...payload, suction: 104 }), /pedido diferente/);
  jobs.close();
});

test('an official-app start between the cached state and execution prevents reconfiguration', async () => {
  let sent = 0;
  const jobs = new Jobs({ robot: { call: async () => { sent++; } }, getStatus: fresh => fresh ? { ...base, stateCode: 18, inCleaning: 1 } : base, getRooms: () => rooms });
  jobs.start(payload);
  await flush();
  assert.equal(sent, 0);
  assert.equal(jobs.current.status, 'failed');
  assert.match(jobs.current.error, /ocupado entretanto/);
  jobs.close();
});

test('a timed pause never restarts a robot that has returned to base', async () => {
  const sent = [];
  const jobs = new Jobs({ robot: { call: async (_, value) => sent.push(value.command) }, getStatus: () => base, getRooms: () => rooms });
  await jobs.control({ requestId: 'pause-test', action: 'pause15' });
  await jobs.resumeAfterPause(jobs.timerVersion);
  assert.deepEqual(sent, ['app_pause']);
  assert.equal(jobs.current.status, 'interrupted');
  assert.equal(jobs.current.resumeAt, null);
  jobs.close();
});

test('pausing preparation resumes only the requested rooms, without a generic app_start', async () => {
  const commands = [];
  const waits = [];
  const jobs = new Jobs({
    robot: { call: async (_, value) => { commands.push(value); return {}; } },
    getStatus: () => base, getRooms: () => rooms,
    sleep: () => { const wait = deferred(); waits.push(wait); return wait.promise; }
  });
  jobs.start(payload);
  await jobs.control({ requestId: 'prepare-pause', action: 'pause' });
  await flush();
  assert.equal(commands.length, 0);
  await jobs.control({ requestId: 'prepare-resume', action: 'resume' });
  waits.shift().resolve();
  await flush();
  assert.equal(commands.filter(value => value.command === 'app_start').length, 0);
  assert.deepEqual(commands.find(value => value.command === 'app_segment_clean').params, [{ segments: [2], repeat: 1 }]);
  jobs.close();
  for (const wait of waits) wait.resolve();
  await flush();
});

test('a rejected preparation RPC records its identity and never starts the robot', async () => {
  const commands = [];
  const jobs = new Jobs({ robot: { call: async (_, value) => { commands.push(value.command); throw new Error('The method called is not recognized by the device.'); } }, getStatus: () => base, getRooms: () => rooms });
  jobs.start(payload);
  await flush();
  assert.equal(jobs.current.status, 'failed');
  assert.equal(jobs.current.failedCommand, commands[0]);
  assert.equal(jobs.current.lastCommand, commands[0]);
  assert.equal(jobs.current.startCommandSent, false);
  assert.ok(!commands.includes('app_segment_clean'));
  jobs.close();
});

test('Saros preparation writes exact dry/mop motors and clears persisted native sequences before starting', async () => {
  for (const [mode, water, suction] of [['vacuum', 15, 104], ['mop', 1, 102], ['mop', 15, 102], ['mop', 30, 101]]) {
    const commands = [];
    const jobs = new Jobs({ commandProfile: 'saros-10r', autoMopDetachConfirmed: true, robot: { call: async (method, value) => { if (method === 'cleaning_capabilities') return { cleanThenMop: true, autoMopDetach: true }; commands.push(value); return { accepted: true }; } }, getStatus: () => base, getRooms: () => rooms, sleep: () => new Promise(() => {}) });
    jobs.start({ ...payload, vacuumRooms: mode === 'vacuum' ? [2] : [], mopRooms: mode === 'mop' ? [2] : [], suction, water });
    await flush();
    assert.deepEqual(commands, [
      { command: 'set_clean_motor_mode', params: [{ fan_power: mode === 'vacuum' ? suction : 105, water_box_mode: mode === 'vacuum' ? 200 : 220 + water, mop_mode: 300 }] },
      { command: 'app_set_clean_sequence_type', params: { type: 0, fan_power: mode === 'vacuum' ? suction : 105, water_box_mode: mode === 'vacuum' ? 200 : 220 + water, mop_mode: 300 } },
      { command: 'app_segment_clean', params: [{ segments: [2], repeat: 1 }] }
    ], `${mode}, slider ${water}`);
    assert.equal(jobs.current.status, 'starting');
    jobs.close();
  }
});

test('Saros does not send a start or silently fall back when atomic configuration is rejected', async () => {
  const commands = [];
  const jobs = new Jobs({ commandProfile: 'saros-10r', autoMopDetachConfirmed: true, robot: { call: async (method, value) => { if (method === 'cleaning_capabilities') return { cleanThenMop: true, autoMopDetach: true }; commands.push(value); throw new Error('Param error'); } }, getStatus: () => base, getRooms: () => rooms });
  jobs.start(payload);
  await flush();
  assert.equal(jobs.current.status, 'failed');
  assert.equal(jobs.current.startCommandSent, false);
  assert.equal(jobs.current.failedCommand, 'set_clean_motor_mode');
  assert.equal(commands.length, 1);
  jobs.close();
});

test('Saros vacuum requires both confirmed automatic removal setting and refreshed device capabilities before any actuator', async () => {
  let calls = 0;
  const unconfirmed = new Jobs({ commandProfile: 'saros-10r', robot: { call: async () => { calls++; } }, getStatus: () => base, getRooms: () => rooms });
  assert.throws(() => unconfirmed.start(payload), /remoção automática/);
  assert.equal(calls, 0);
  unconfirmed.close();
  for (const capabilities of [{ cleanThenMop: false, autoMopDetach: true }, { cleanThenMop: true, autoMopDetach: false }, {}]) {
    const actuators = [];
    const jobs = new Jobs({ commandProfile: 'saros-10r', autoMopDetachConfirmed: true, robot: { call: async (method, value) => { if (method === 'cleaning_capabilities') return capabilities; actuators.push(value); } }, getStatus: () => base, getRooms: () => rooms });
    jobs.start(payload); await flush();
    assert.equal(jobs.current.status, 'failed');
    assert.equal(jobs.current.startCommandSent, false);
    assert.deepEqual(actuators, []);
    jobs.close();
  }
});

test('the entire selected area is vacuumed dry before any mopping, even with unequal room selections and dock-service transitions', async () => {
  const commands = [], waits = [];
  let status = base;
  const jobs = new Jobs({ commandProfile: 'saros-10r', autoMopDetachConfirmed: true,
    robot: { call: async (method, value) => { if (method === 'cleaning_capabilities') return { cleanThenMop: true, autoMopDetach: true }; commands.push(value); return { accepted: true }; } },
    getStatus: () => status, getRooms: () => [{ id: 1 }, { id: 2 }, { id: 3 }],
    sleep: () => { const wait = deferred(); waits.push(wait); return wait.promise; } });
  jobs.start({ ...payload, vacuumRooms: [1, 2, 3], mopRooms: [2, 3] }); await flush();
  const tick = async next => { status = next; waits.shift().resolve(); await flush(); };
  const starts = () => commands.filter(item => item.command === 'app_segment_clean');
  assert.deepEqual(starts().map(item => item.params), [[{ segments: [1, 2, 3], repeat: 1 }]]);
  await tick({ ...base, stateCode: 34, inCleaning: 1 });
  assert.equal(jobs.current.status, 'starting', 'Detaching pads is preparation, not confirmed floor cleaning');
  await tick({ ...base, stateCode: 18, inCleaning: 1, mopAttached: false, activeFanPower: 103, activeWaterBoxMode: 200 });
  assert.equal(jobs.current.mopDetachVerified, true);
  await tick({ ...base, stateCode: 26, inCleaning: 1, inReturning: 1 });
  await tick({ ...base, stateCode: 23, inCleaning: 1 });
  assert.equal(starts().length, 1, 'Returning to wash does not start the wet stage');
  await tick(base);
  assert.equal(starts().length, 1);
  await tick(base);
  assert.deepEqual(starts().map(item => item.params), [[{ segments: [1, 2, 3], repeat: 1 }], [{ segments: [2, 3], repeat: 1 }]]);
  assert.deepEqual(jobs.current.completedPhases, ['vacuum']);
  const motorCommands = commands.filter(item => item.command === 'set_clean_motor_mode');
  assert.deepEqual(motorCommands[0].params, [{ fan_power: 102, water_box_mode: 200, mop_mode: 300 }]);
  assert.deepEqual(motorCommands[1].params, [{ fan_power: 105, water_box_mode: 235, mop_mode: 300 }]);
  assert.ok(commands.filter(item => item.command === 'app_set_clean_sequence_type').every(item => item.params.type === 0));
  await tick({ ...base, stateCode: 6304, inCleaning: 1, activeFanPower: 105, activeWaterBoxMode: 235 });
  await tick(base); await tick(base);
  assert.equal(jobs.current.status, 'completed');
  assert.deepEqual(jobs.current.completedPhases, ['vacuum', 'mop']);
  jobs.close();
});

test('attached pads or a measured wet mode pause a dry stage and never advance to mopping or auto-resume', async () => {
  for (const measured of [{ mopAttached: true }, { activeWaterBoxMode: 235 }, { activeFanPower: 105 }, { phase: 'vacuum_mop' }]) {
    const commands = [], waits = [];
    let status = base;
    const jobs = new Jobs({ commandProfile: 'saros-10r', autoMopDetachConfirmed: true,
      robot: { call: async (method, value) => { if (method === 'cleaning_capabilities') return { cleanThenMop: true, autoMopDetach: true }; commands.push(value); return {}; } },
      getStatus: () => status, getRooms: () => rooms, sleep: () => { const wait = deferred(); waits.push(wait); return wait.promise; } });
    jobs.start({ ...payload, mopRooms: [2] }); await flush();
    status = { ...base, stateCode: 18, inCleaning: 1, ...measured }; waits.shift().resolve(); await flush();
    assert.equal(jobs.current.status, 'failed'); assert.equal(jobs.current.safetyStop, true);
    assert.equal(commands.at(-1).command, 'app_pause');
    assert.equal(commands.filter(item => item.command === 'app_segment_clean').length, 1);
    await assert.rejects(jobs.control({ requestId: 'unsafe-resume', action: 'resume' }), /remoção das mopas/);
    await assert.rejects(jobs.control({ requestId: 'unsafe-auto-resume', action: 'pause15' }), /remoção das mopas/);
    assert.equal(jobs.timer, null); jobs.close();
  }
});

test('legacy preparation never sends the nonexistent clean-mode method or edits room preferences', async () => {
  const commands = [];
  const jobs = new Jobs({ robot: { call: async (_, value) => { commands.push(value.command); return {}; } }, getStatus: () => base, getRooms: () => rooms, sleep: () => new Promise(() => {}) });
  jobs.start(payload);
  await flush();
  assert.deepEqual(commands, ['set_mop_mode', 'set_water_box_custom_mode', 'set_custom_mode', 'app_segment_clean']);
  jobs.close();
  assert.throws(() => new Jobs({ commandProfile: 'unknown', robot: {}, getStatus: () => base, getRooms: () => rooms }), /perfil/);
});

test('Saros pauses a wash if active telemetry reports the vacuum motor on', async () => {
  const commands = [], waits = [];
  let status = base;
  const jobs = new Jobs({
    commandProfile: 'saros-10r', autoMopDetachConfirmed: true,
    robot: { call: async (method, value) => {
      if (method === 'cleaning_capabilities') return { cleanThenMop: true, autoMopDetach: true };
      commands.push(value);
      return { accepted: true };
    } },
    getStatus: () => status, getRooms: () => rooms,
    sleep: () => { const wait = deferred(); waits.push(wait); return wait.promise; }
  });
  jobs.start({ ...payload, vacuumRooms: [], mopRooms: [2] });
  await flush();
  status = { ...base, stateCode: 18, inCleaning: 1, activeFanPower: 102, activeWaterBoxMode: 235 };
  waits.shift().resolve();
  await flush();
  assert.equal(jobs.current.status, 'failed');
  assert.equal(jobs.current.safetyStop, true);
  assert.equal(commands.at(-1).command, 'app_pause');
  assert.match(jobs.current.error, /aspiração durante a lavagem/);
  jobs.close();
});
