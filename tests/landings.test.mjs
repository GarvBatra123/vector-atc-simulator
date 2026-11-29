import test from 'node:test';
import assert from 'node:assert/strict';
import { SimulationEngine } from '../src/engine/SimulationEngine.ts';
import { approachScenario } from '../src/scenarios/approach.ts';

function practice() {
  const engine = new SimulationEngine();
  engine.start(undefined, 1, 'standard', { aircraftCount: 1, landingPractice: true });
  return engine;
}
function finishRun(engine) {
  while (engine.getSnapshot().running) engine.tick(0.5);
  return engine.getSnapshot();
}
const clear = { type: 'clear-to-land', aircraftId: 'ac-218', runwayId: '09' };

test('runway practice clears, flies the final and lands inside runway 09', () => {
  const engine = practice();
  assert.equal(engine.applyCommand(clear).status, 'accepted');
  const { aircraft: [arrival], simTimeSec } = finishRun(engine);
  assert.equal(arrival.status, 'landed');
  assert.ok(arrival.xNm > 15 && arrival.xNm < 16.5);
  assert.equal(arrival.yNm, 16);
  assert.ok(simTimeSec > 90 && simTimeSec < 180);
  assert.equal(engine.getEvents().filter(e => e.type === 'aircraft-landed').length, 1);
  assert.equal(engine.finish().summary, 'All aircraft landed.');
});
test('explicit descent on final can cause an undershoot and terminate the run', () => {
  const engine = practice();
  engine.applyCommand(clear);
  engine.applyCommand({ type: 'set-altitude', aircraftId: 'ac-218', altitudeFt: 0 });
  const { aircraft: [arrival], simTimeSec } = finishRun(engine);
  assert.ok(simTimeSec < 100);
  assert.ok(arrival.xNm < 15);
  assert.equal(arrival.altitudeFt, 0);
  assert.equal(engine.getEvents().find(e => e.type === 'ground-impact').data.reason, 'short of runway 09');
  assert.equal(engine.getEvents().some(e => e.type === 'aircraft-landed'), false);
});
test('the opposite-facing Northbank runway accepts an arrival while other traffic continues', () => {
  const engine = new SimulationEngine();
  engine.start();
  engine.applyCommand({type:'clear-to-land', aircraftId:'ac-411', runwayId:'27'});
  for (let i=0;i<300;i++) engine.tick(0.5);
  const snapshot = engine.getSnapshot();
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.aircraft.find(a => a.id === 'ac-411').status, 'landed');
  assert.equal(engine.applyCommand({type:'set-speed', aircraftId:'ac-411', speedKt:160}).status,'rejected');
});
test('touching down beside the runway or without clearance is a ground impact', () => {
  for (const [lat, withClearance] of [[16.1,true], [16,false]]) {
    const engine = new SimulationEngine({...approachScenario, aircraft:[{...approachScenario.aircraft[0],xNm:15.5,yNm:lat,headingDeg:90,targetHeadingDeg:90,altitudeFt:1,targetAltitudeFt:0,speedKt:145,targetSpeedKt:145}]});
    engine.start();
    if (withClearance) {
      engine.applyCommand(clear);
      engine.applyCommand({type:'set-altitude',aircraftId:'ac-218', altitudeFt:0});
    }
    engine.tick(0.5);
    assert.equal(engine.getEvents().some(e => e.type === 'ground-impact'), true);
  }
});
test('a scenario supplies its own approach direction, runway, fix names and touchdown position', () => {
  const airspace = { id:'fixture-north', title:'North exercise', practiceRunwayId:'36', runways:[
    { id:'36', airport:'Test field', threshold:{xNm:18,yNm:23}, end:{xNm:18,yNm:24.5}, headingDeg:0, widthNm:0.03 },
  ] };
  const engine = new SimulationEngine({ ...approachScenario, airspace });
  const snapshot = engine.start(undefined, 1, 'standard', {aircraftCount:1, landingPractice:true, airspaceId:airspace.id});
  assert.equal(snapshot.airspace.id, airspace.id);
  assert.deepEqual([snapshot.aircraft[0].xNm, snapshot.aircraft[0].yNm], [18,18.5]);
  assert.equal(engine.applyCommand({...clear,runwayId:'09'}).status,'rejected');
  assert.equal(engine.applyCommand({type:'hold',aircraftId:'ac-218',fixId:'ALFA'}).status,'rejected');
  assert.equal(engine.applyCommand({...clear,runwayId:'36'}).status,'accepted');
  const [arrival] = finishRun(engine).aircraft;
  assert.equal(arrival.status,'landed');
  assert.equal(arrival.xNm,18);
  assert.ok(arrival.yNm >= 23 && arrival.yNm < 24.5);
});
