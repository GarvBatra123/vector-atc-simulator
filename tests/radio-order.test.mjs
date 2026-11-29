import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { speakRadio, setRadioSuppressed, cancelRadioPlayback } from '../src/audio/voice.ts';

function fakeRadio(t, delayFirst, captionWords) {
  const events = [];
  const players = [];
  let finishFirstSynthesis;
  let first = delayFirst;
  globalThis.window = {
    vectorBridge: {
      async speak(text) {
        if (text === 'MER411 check-in' && first) {
          first = false;
          await new Promise(resolve => { finishFirstSynthesis = resolve; });
        }
        return { mimeType: 'audio/mpeg', audioBase64: Buffer.from(text).toString('base64'), captionWords };
      },
    },
  };
  globalThis.Audio = class extends EventTarget {
    constructor(src) {
      super();
      this.currentTime = 0;
      this.text = Buffer.from(src.split(',')[1], 'base64').toString();
    }
    async play() {
      players.push(this);
      events.push('play ' + this.text);
      this.dispatchEvent(new Event('playing'));
    }
    pause() {}
    load() {}
    removeAttribute() {}
    end() {
      events.push('end ' + this.text);
      this.dispatchEvent(new Event('ended'));
    }
  };
  t.after(() => {
    cancelRadioPlayback();
    delete globalThis.window;
    delete globalThis.Audio;
  });
  const queue = (text, readback = false) => speakRadio(text, undefined, readback, () => events.push('log ' + text));

  return { queue, players, events, finishSynthesis: () => finishFirstSynthesis() };
}

test('PTT reserves the next audible and logged turn for the readback until playback ends', async t => {
  const { queue, players, events, finishSynthesis } = fakeRadio(t, true);
  const firstRoutine = queue('MER411 check-in');
  await nextTurn();
  setRadioSuppressed(true);
  const secondRoutine = queue('PAC732 check-in');
  finishSynthesis();
  await nextTurn();
  assert.deepEqual(events, []);
  events.push('controller approved');
  const reply = queue('SKY604 readback', true);
  setRadioSuppressed(false);
  await nextTurn();
  assert.equal(players.length, 1);
  assert.equal(players[0].text, 'SKY604 readback');
  assert.deepEqual(events.filter(e => e.startsWith('log ')), ['log SKY604 readback']);
  players[0].end();
  await nextTurn();
  assert.equal(players[1].text, 'MER411 check-in');
  assert.ok(events.indexOf('end SKY604 readback') < events.indexOf('log MER411 check-in'));
  players[1].end();
  await nextTurn();
  assert.equal(players[2].text, 'PAC732 check-in');
  assert.ok(events.indexOf('end MER411 check-in') < events.indexOf('log PAC732 check-in'));
  players[2].end();
  await Promise.all([reply, firstRoutine, secondRoutine]);
});

test('a routine call interrupted in playback resumes after the readback without a duplicate log', async t => {
  const { queue, players, events } = fakeRadio(t, false);
  const routine = queue('MER411 check-in');
  await nextTurn();
  assert.equal(players[0].text, 'MER411 check-in');
  setRadioSuppressed(true);
  const reply = queue('SKY604 readback', true);
  setRadioSuppressed(false);
  await nextTurn();
  assert.equal(players[1].text, 'SKY604 readback');
  players[1].end();
  await nextTurn();
  assert.equal(players[2].text, 'MER411 check-in');
  assert.deepEqual(events.filter(e => e.startsWith('log ')), ['log MER411 check-in', 'log SKY604 readback']);
  players[2].end();
  await Promise.all([routine, reply]);
});

test('a muted routine is still logged after the audible readback finishes', async t => {
  const { queue, players, events } = fakeRadio(t, false);
  setRadioSuppressed(true);
  const routine = speakRadio('PAC732 check-in', undefined, false, () => events.push('log PAC732 check-in'), true);
  const reply = queue('SKY604 readback', true);
  setRadioSuppressed(false);
  await nextTurn();
  assert.deepEqual(events.filter(e => e.startsWith('log ')), ['log SKY604 readback']);
  players[0].end();
  await Promise.all([routine, reply]);
  assert.equal(players.length, 1);
  assert.equal(events.at(-1), 'log PAC732 check-in');
});

test('pilot words follow the media clock and preserve Inworld spacing and punctuation', async t => {
  const { players } = fakeRadio(t, false, [
    { word: 'November', startSeconds: 0 },
    { word: ' ', startSeconds: 0.41 },
    { word: 'Victor', startSeconds: 0.41 },
    { word: '.', startSeconds: 0.77 },
  ]);
  let frame;
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = undefined; };
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; });
  const captions = [];
  const played = speakRadio('November Victor.', undefined, true, undefined, false,
    (text, complete) => captions.push([text, complete]));
  await nextTurn();
  assert.deepEqual(captions, [['November', false]]);
  players[0].currentTime = 0.40;
  frame();
  frame();
  assert.equal(captions.length, 1);
  players[0].currentTime = 0.41;
  frame();
  assert.deepEqual(captions.at(-1), ['November Victor', false]);
  players[0].currentTime = 0.77;
  frame();
  assert.deepEqual(captions.at(-1), ['November Victor.', false]);
  players[0].end();
  assert.equal(await played, true);
  assert.deepEqual(captions.at(-1), ['November Victor.', true]);
});
