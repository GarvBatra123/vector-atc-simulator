import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretCommand, requestIntentContext } from '../src/agents/commandInterpreter.ts';

const aircraftId = 'ac-218';
import { toAviationReadout } from '../src/audio/phraseology.ts';
const snapshot = {
  aircraft: [
    { id: aircraftId, callsign: 'NVA218', pendingRequest: 'weather:120' },
    { id: 'ac-732', callsign: 'PAC732' },
  ],
};
const heading = { type: 'set-heading', aircraftId, headingDeg: 90 };
const altitude = { type: 'set-altitude', aircraftId, altitudeFt: 6000 };
const speed = { type: 'set-speed', aircraftId, speedKt: 190 };
const clauses = [
  ['turn right heading 090', heading],
  ['climb and maintain 6,000 feet', altitude],
  ['maintain 190 knots', speed],
];

function expectActions(input, expected) {
  const candidate = interpretCommand(input, snapshot);
  assert.equal(candidate.status, 'accepted', candidate.message);
  assert.deepEqual(candidate.actions ?? [candidate.action], expected);
}

for (const first of clauses) {
  for (const second of clauses.filter(clause => clause !== first)) {
    const third = clauses.find(clause => clause !== first && clause !== second);
    const order = [first, second, third];
    const input = 'NVA218, ' + order.map(([text]) => text).join(', ');
    test(input, () => expectActions(input, order.map(([, action]) => action)));
  }
}

for (const [input, expected] of [
  ['NVA two one eight climb to six thousand feet', [altitude]],
  ['November Victor Alpha two one eight, speed one niner zero knots', [speed]],
  ['fly heading zero niner zero, NVA218', [heading]],
  ['NVA218 descend to six thousand feet and reduce speed to one niner zero knots', [altitude, speed]],
  ['November Victor Alpha two one eight, weather deviation approved.', [{ type: 'approve-request', aircraftId }]],
  ['approved as requested, NVA two one eight.', [{ type: 'approve-request', aircraftId }]],
  ['NVA218, unable to approve the deviation, maintain six thousand feet.', [{ type: 'deny-request', aircraftId }, altitude]],
  ['NVA218, request denied.', [{ type: 'deny-request', aircraftId }]],
  ['NVA218, unable.', [{ type: 'deny-request', aircraftId }]],
]) {
  test(input, () => expectActions(input, expected));
}

for (const input of [
  'NVA218 heading 090 and speed 999 knots',
  'NVA218 speed 190 knots and climb to',
  'NVA218 heading 090, PAC732 descend to 6000 feet',
  'NVA218, descent approved',
  'NVA218 approved then denied',
  'NVA218 approved unless weather improves',
  'weather deviation approved',
]) {
  test('withhold the entire clearance: ' + input, () => {
    const candidate = interpretCommand(input, snapshot);
    assert.notEqual(candidate.status, 'accepted');
    assert.equal(candidate.action, undefined);
    assert.equal(candidate.actions?.length ?? 0, 0);
  });
}

test('AI request decisions require a named aircraft, a pending request and compatible values', () => {
  const state = { aircraft: [
    { callsign: 'SKY604', pendingRequest: 'weather:245', targetHeadingDeg: 225, targetAltitudeFt: 4000 },
    { callsign: 'PAC732', pendingRequest: null },
  ] };
  const phrase = "Sierra Kilo Yankee six zero four, can't give you that turn, stay on two two five";
  assert.equal(interpretCommand(phrase, state).status, 'clarification-needed');
  assert.equal(requestIntentContext(phrase, state).callsign, 'SKY604');
  for (const transcript of ['Cannot give you that turn', 'PAC732, cannot give you that turn',
    'SKY604, PAC732, cannot give you that turn', 'SKY604, stay on 200 instead']) {
    assert.equal(requestIntentContext(transcript, state), undefined);
  }
});

test('runway clearances work in written and spoken form', () => {
  for (const [text, runwayId] of [
    ['NVA218, runway 09, cleared to land', '09'],
    ['November Victor Alpha two one eight, cleared to land on runway two seven', '27'],
    ['NVA218 cleared to land, runway zero niner', '09'],
  ]) {
    assert.deepEqual(interpretCommand(text, snapshot).action, { type: 'clear-to-land', aircraftId, runwayId });
  }
  assert.equal(toAviationReadout('cleared to land runway 09, NVA218.'),
    'cleared to land runway zero niner, November Victor Alpha two one eight.');
  for (const text of ['NVA218 runway 09', 'NVA218 cleared to land', 'NVA218 cleared to land runway 19',
    'NVA218 runway 09 left cleared to land', 'NVA218 cancel landing clearance']) {
    assert.equal(interpretCommand(text, snapshot).action, undefined);
    assert.equal(requestIntentContext(text, snapshot), undefined);
  }
  assert.deepEqual(interpretCommand('NVA218 descend to zero feet', snapshot).action,
    { type: 'set-altitude', aircraftId, altitudeFt: 0 });
});

test('a runway clearance resolves only against the active sector', () => {
  const alternate = { ...snapshot, airspace: { runways: [{ id: '18' }] } };
  assert.equal(interpretCommand('NVA218 runway 18 cleared to land', alternate).action?.runwayId, '18');
  assert.equal(interpretCommand('NVA218 runway 09 cleared to land', alternate).status, 'rejected');
});
