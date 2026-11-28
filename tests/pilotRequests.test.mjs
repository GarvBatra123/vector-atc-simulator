import test from 'node:test';
import assert from 'node:assert/strict';
import { SimulationEngine } from '../src/engine/SimulationEngine.ts';
import { interpretCommand } from '../src/agents/commandInterpreter.ts';
import { requestOptions } from '../src/agents/pilotAdapter.ts';
import { toAviationReadout } from '../src/audio/phraseology.ts';

function begin(seed, config = {}) {
  const engine = new SimulationEngine();
  engine.start(undefined, seed, 'standard', config);
  return engine;
}

function advance(engine, seconds) {
  for (let i = 0; i < seconds * 2; i++) engine.tick(0.5);
}

function firstRoutine(seed) {
  const engine = begin(seed, { aircraftCount: 1 });
  advance(engine, 13);
  const aircraft = engine.getSnapshot().aircraft[0];
  const event = engine.getEvents().find(e => e.type === 'pilot-request');
  assert.equal(event?.data.requestId, aircraft.pendingRequest);
  assert.ok(aircraft.pendingRequest);
  return { engine, aircraft };
}

for (const [seed, kind, reply, target] of [
  [2, 'lower', 'approved as requested', 'targetAltitudeFt'],
  [1, 'weather', 'weather deviation approved', 'targetHeadingDeg'],
]) {
  test(kind + ' request includes a usable target and accepts a spoken approval', () => {
    const { engine, aircraft } = firstRoutine(seed);
    const [requestKind, value] = aircraft.pendingRequest.split(':');
    assert.equal(requestKind, kind);
    for (const transmission of requestOptions(aircraft.callsign, aircraft.pendingRequest)) {
      assert.ok(transmission.includes(aircraft.callsign));
      assert.ok(transmission.includes(value));
    }
    const text = toAviationReadout(aircraft.callsign) + ', ' + reply;
    const command = interpretCommand(text, engine.getSnapshot());
    assert.equal(command.status, 'accepted', command.message);
    assert.equal(engine.applyCommand(command.action).status, 'accepted');
    const after = engine.getSnapshot().aircraft[0];
    assert.equal(after[target], Number(value));
    assert.equal(after.pendingRequest, null);
    assert.equal(engine.applyCommand(command.action).status, 'rejected');
    assert.equal(engine.finish().handledRequests, 1);
  });
}

test('spoken unable closes a routine request without moving the target', () => {
  const { engine, aircraft } = firstRoutine(1);
  const command = interpretCommand(toAviationReadout(aircraft.callsign) + ', unable', engine.getSnapshot());
  assert.equal(command.status, 'accepted', command.message);
  assert.equal(engine.applyCommand(command.action).status, 'accepted');
  const after = engine.getSnapshot().aircraft[0];
  assert.equal(after.pendingRequest, null);
  assert.equal(after.targetHeadingDeg, aircraft.targetHeadingDeg);
  assert.equal(engine.finish().handledRequests, 1);
});

test('later scheduled requests leave an outstanding request intact', () => {
  const { engine, aircraft } = firstRoutine(2);
  advance(engine, 65);
  assert.equal(engine.getSnapshot().aircraft[0].pendingRequest, aircraft.pendingRequest);
  assert.equal(engine.finish().totalRequests, 1);
});

test('emergency causes vary by seed and can be replayed', () => {
  function initialCall(seed) {
    const engine = begin(seed, { emergencyCount: 1 });
    const plane = engine.getSnapshot().aircraft[0];
    const [kind, reason] = plane.pendingRequest.split(':');
    assert.equal(kind, 'emergency');
    const text = requestOptions(plane.callsign, plane.pendingRequest)[0];
    assert.ok(text.includes(reason));
    return text;
  }
  assert.equal(initialCall(2), initialCall(2));
  assert.ok(new Set([1, 2, 3, 4].map(initialCall)).size > 1);
});
