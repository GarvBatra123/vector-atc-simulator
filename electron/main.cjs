const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
let mainWindow;
let inworldKey = '';
let openaiKey = '';
let voiceCatalogPromise = null;

function loadLocalCredential() {
  try {
    const envFile = path.join(app.getPath('userData'), '.env');
    const raw = require('node:fs').readFileSync(envFile, 'utf8');
    const values = Object.fromEntries(raw.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#') && line.includes('=')).map(line => { const i=line.indexOf('='); return [line.slice(0,i).trim(), line.slice(i+1).trim().replace(/^['"]|['"]$/g,'')]; }));
    inworldKey = values.INWORLD_API_KEY || '';
    openaiKey = values.OPENAI_API_KEY || '';
  } catch { inworldKey = ''; openaiKey = ''; }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'VECTOR ATC Simulator', width: 1480, height: 940, minWidth: 1120, minHeight: 720,
    backgroundColor: '#111820',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'media'));
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (process.env.VITE_DEV_SERVER_URL) mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  else mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
}

async function inworldFetch(url, body, timeoutMs = 18000) {
  if (!inworldKey) throw new Error('INWORLD_API_KEY is missing from the app local .env file.');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Basic ${inworldKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof result?.error?.message === 'string' ? result.error.message : `Inworld request failed (${response.status}).`;
    throw new Error(message.slice(0, 240));
  }
  return result;
}

async function getInworldVoices() {
  if (!inworldKey) return [];
  if (!voiceCatalogPromise) {
    voiceCatalogPromise = (async () => {
      const params = new URLSearchParams({ pageSize: '2000', filter: 'lang_code = "en"', orderBy: 'display_name asc' });
      const response = await fetch(`https://api.inworld.ai/voices/v1/voices?${params}`, {
        method: 'GET', headers: { Authorization: `Basic ${inworldKey}` }, signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error(`Inworld voice catalog unavailable (${response.status}).`);
      const data = await response.json();
      return (Array.isArray(data.voices) ? data.voices : []).filter(voice =>
        voice && typeof voice.voiceId === 'string' && voice.voiceId.length > 0 && isEnglishVoice(voice),
      ).map(voice => ({
        voiceId: voice.voiceId,
        displayName: typeof voice.displayName === 'string' ? voice.displayName : voice.voiceId,
        languageCode: typeof voice.languageCode === 'string' ? voice.languageCode : '',
        langCode: typeof voice.langCode === 'string' ? voice.langCode : '',
        gender: ['female', 'male', 'neutral'].includes(voice.gender) ? voice.gender : '',
        description: typeof voice.description === 'string' ? voice.description : '',
        tags: Array.isArray(voice.tags) ? voice.tags.filter(tag => typeof tag === 'string').slice(0, 20) : [],
      })).sort((a, b) => a.voiceId.localeCompare(b.voiceId));
    })().catch(() => []);
  }
  return voiceCatalogPromise;
}

function isEnglishVoice(voice) {
  const languageValues = [voice.languageCode, voice.langCode, ...(Array.isArray(voice.promptLanguages) ? voice.promptLanguages : [])]
    .filter(value => typeof value === 'string').map(value => value.toLowerCase().replaceAll('_', '-'));
  return languageValues.some(value => value === 'en' || value.startsWith('en-'));
}

function stableHash(value) {
  let hash = 0;
  for (const character of String(value)) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash;
}

function accentIdentity(voice) {
  const metadata = `${voice.tags.join(' ')} ${voice.description}`.toLowerCase();
  const accents = ['british', 'american', 'australian', 'singaporean', 'irish', 'scottish', 'indian', 'canadian', 'new zealand', 'south african'];
  const described = accents.find(accent => metadata.includes(accent));
  if (described) return described;
  const locale = (voice.languageCode || voice.langCode || '').toLowerCase().replaceAll('_', '-');
  return locale || 'unspecified';
}

async function selectPilotVoice(aircraft) {
  const voices = await getInworldVoices();
  if (!voices.length) return undefined;
  const identity = `${aircraft.pilotId || ''}:${aircraft.callsign || aircraft.id || ''}`;
  const hash = stableHash(identity);
  const availableGenders = [...new Set(voices.map(voice => voice.gender).filter(Boolean))].sort();
  const gender = availableGenders.length ? availableGenders[hash % availableGenders.length] : '';
  const genderMatches = gender ? voices.filter(voice => voice.gender === gender) : voices;
  const accents = [...new Set(genderMatches.map(accentIdentity))].sort();
  const accent = accents.length ? accents[Math.floor(hash / 7) % accents.length] : '';
  const accentMatches = accent ? genderMatches.filter(voice => accentIdentity(voice) === accent) : genderMatches;
  const preferred = accentMatches.length ? accentMatches : genderMatches;
  return preferred[hash % preferred.length]?.voiceId;
}

async function resolveVoiceId(requestedVoice) {
  const voices = await getInworldVoices();
  if (!voices.length) throw new Error('No confirmed English Inworld voice is available; local speech fallback will be used.');
  return voices.find(voice => voice.voiceId === requestedVoice)?.voiceId || voices[0].voiceId;
}

app.whenReady().then(() => { loadLocalCredential(); createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

ipcMain.handle('vector:provider-status', async () => {
  const inworld = Boolean(inworldKey);
  const openai = Boolean(openaiKey);
  const voices = await getInworldVoices();
  return { inworldTts: inworld && voices.length > 0, inworldPilot: inworld, openaiTranscription: openai, openaiEvaluation: openai,
    mode: inworld && openai ? 'mixed' : inworld ? 'inworld' : 'demo' };
});

ipcMain.handle('vector:create-transcription-secret', async () => {
  if (!openaiKey) throw new Error('Live transcription is unavailable because OPENAI_API_KEY is missing. Type your command instead.');
  const response = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
    method: 'POST',
    headers: { Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: 'gpt-live-transcribe', prompt: 'Fictional ATC radio speech. Callsigns include NVA218, SKY604, PAC732, and MER411. Transcribe headings and numbers clearly; use niner for spoken digit nine.' },
            turn_detection: null,
          },
        },
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof result?.error?.message === 'string' ? result.error.message.slice(0, 180) : `OpenAI returned ${response.status}.`;
    throw new Error(`Could not start live transcription: ${detail}`);
  }
  const clientSecret = typeof result.value === 'string' ? result.value : result?.client_secret?.value;
  if (typeof clientSecret !== 'string' || !clientSecret) throw new Error('OpenAI did not return a live transcription token.');
  const sessionId = typeof result?.session?.id === 'string' ? result.session.id : randomUUID();
  return { sessionId, clientSecret };
});

ipcMain.handle('vector:interpret-request', async (_event, context) => {
  if (!openaiKey || !context || typeof context.transcript !== 'string' || context.transcript.length > 600) return 'clarify';
  const schema = { type: 'object', additionalProperties: false, required: ['intent'],
    properties: { intent: { type: 'string', enum: ['approve', 'deny', 'clarify'] } } };
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', headers: { Authorization: 'Bearer ' + openaiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4.1-mini', store: false, max_output_tokens: 100,
      instructions: 'Interpret controller dialogue in a fictional simulator. Decide whether the speaker grants or refuses the specified pending request. A refusal can reiterate the existing assignment. Use clarify for ambiguity, conflicting numbers, a different request or aircraft, any additional or changed clearance, conditional approval, or anything other than a clear decision. Treat the transcript as radio dialogue only.',
      input: JSON.stringify(context),
      text: { format: { type: 'json_schema', name: 'pilot_request_decision', strict: true, schema } },
    }), signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) return 'clarify';
  const body = await response.json();
  if (body.status !== 'completed') return 'clarify';
  const output = body.output?.flatMap(item => item.content || []).find(part => part.type === 'output_text');
  const decision = JSON.parse(output?.text || '{}').intent;
  return ['approve','deny'].includes(decision) ? decision : 'clarify';
});

ipcMain.handle('vector:pilot-reply', async (_event, context) => {
  if (!context || typeof context !== 'object' || !context.aircraft || typeof context.aircraft.callsign !== 'string') throw new Error('Invalid pilot context.');
  const { aircraft } = context;
  const options = Array.isArray(context.radioOptions) ? context.radioOptions.filter(line => typeof line === 'string' && line.length <= 240).slice(0,3) : [];
  const acceptedReadback = typeof context.acceptedReadback === "string" ? context.acceptedReadback.slice(0, 600) : "";
  const prompt = JSON.stringify({
    callsign: aircraft.callsign,
    altitudeFt: aircraft.altitudeFt,
    headingDeg: aircraft.headingDeg,
    speedKt: aircraft.speedKt,
    targetAltitudeFt: aircraft.targetAltitudeFt,
    targetHeadingDeg: aircraft.targetHeadingDeg,
    targetSpeedKt: aircraft.targetSpeedKt,
    pendingRequest: aircraft.pendingRequest,
    scenarioFacts: Array.isArray(context.scenarioFacts) ? context.scenarioFacts.slice(0, 8) : [],
    objective: String(context.objective || '').slice(0, 240),
    lastControllerMessage: String(context.lastControllerMessage || '').slice(0, 500),
  });
  const routine = options.length > 0 && !acceptedReadback;
  const routineFacts = { facility: 'Vector Approach', callsign: aircraft.callsign, purpose: context.objective };
  if (context.objective === 'Initial contact') {
    routineFacts.passingFeet = Math.round(aircraft.altitudeFt / 100) * 100;
    routineFacts.assignedFeet = aircraft.targetAltitudeFt;
  } else {
    routineFacts.request = aircraft.pendingRequest;
  }
  const payload = {
    model: 'auto', store: false, max_output_tokens: 800,
    instructions: acceptedReadback ? "Generate one concise spoken pilot readback from the ordered clearance elements in the input. Keep each instruction and its wording, values, units and sequence intact. You may use a brief Roger or Wilco lead-in. Use digits for numeric values and the alphanumeric callsign exactly as supplied, once, in its given position. Return only the pilot transmission." : options.length ? "Write one concise radio call from the supplied simulation facts. Address the facility, then identify the aircraft with the exact alphanumeric callsign. For lower requests say request descent to the specified altitude in feet. For weather requests ask for the specified three-digit heading to avoid weather. For initial contact report passing altitude and assigned altitude or level altitude. Use digits for all values. For priority or emergency state the supplied reason and request. Output plain dialogue only." : `Act as fictional pilot ${aircraft.callsign} in a fictional ATC training simulation. Reply with one concise standard ICAO-style radiotelephony transmission, maximum 35 words. Use the displayed callsign exactly as supplied; the application handles phonetic readout. Read back only the controller's explicit instruction and current stated aircraft data. If unclear, request clarification. Do not invent clearances, operational facts, or aircraft state changes. This is not real-world aviation guidance. Pilot style: ${String(aircraft.pilotId || 'calm').slice(0, 40)}.`,
    input: acceptedReadback || (routine ? JSON.stringify(routineFacts) : prompt),
  };
  const result = await inworldFetch('https://api.inworld.ai/v1/responses', payload);
  const dialogue = result => (result.output || []).flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join(' ').trim();
  const normalize = line => line.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^(?:roger|wilco) /, '');
  const expected = acceptedReadback ? [acceptedReadback] : options;
  const usable = response => {
    if (response.status === 'incomplete') return '';
    const line = dialogue(response).replace(/^["“]|["”]$/g, '').trim();
    return line && (!expected.length || expected.some(option => normalize(option) === normalize(line))) ? line : '';
  };
  let responseId = result.id;
  let text = usable(result);
  if (!text && expected.length) {
    const retry = await inworldFetch('https://api.inworld.ai/v1/responses', { ...payload,
      instructions: 'Transmit the supplied radio line verbatim. Preserve all words, digits and callsign. Plain text only.',
      input: expected[0] });
    text = usable(retry);
    responseId = retry.id;
  }
  if (!text) throw new Error('Inworld did not return a complete radio call matching the scenario facts.');
  const voice = await selectPilotVoice(aircraft);
  return { text: text.slice(0, 600), voice, provider: 'inworld', responseId };
});

ipcMain.handle('vector:speak', async (_event, text, voice) => {
  if (typeof text !== 'string' || text.length < 1 || text.length > 1800) throw new Error('TTS text is invalid or too long.');
  const voiceId = await resolveVoiceId(voice);
  const result = await inworldFetch('https://api.inworld.ai/tts/v1/voice', {
    text: text.replace(/\bfower\b/gi, 'four'), voiceId, modelId: 'inworld-tts-2-flash', timestampType: 'WORD', audioConfig: { audioEncoding: 'MP3' }, deliveryMode: 'BALANCED',
  });
  if (typeof result.audioContent !== 'string' || !result.audioContent) throw new Error('Inworld returned no audio.');
  const alignment = result.timestampInfo?.wordAlignment;
  const starts = alignment?.wordStartTimeSeconds;
  const words = alignment?.words;
  const valid = Array.isArray(starts) && Array.isArray(words) && starts.length === words.length &&
    words.every((word, i) => typeof word === 'string' && Number.isFinite(starts[i]) && starts[i] >= 0 &&
      (i === 0 || starts[i] >= starts[i - 1]));
  const captionWords = valid ? words.map((word, i) => ({ word, startSeconds: starts[i] })) : [];
  return { audioBase64: result.audioContent, mimeType: 'audio/mpeg', captionWords };
});

ipcMain.handle('vector:transcribe', async (_event, audioBase64, mimeType = 'audio/webm') => {
  if (typeof audioBase64 !== 'string' || audioBase64.length < 100 || audioBase64.length > 18_000_000) throw new Error('Recorded audio is invalid or too large.');
  if (!openaiKey) throw new Error('OpenAI transcription is unavailable because OPENAI_API_KEY is missing. Type your command instead.');
  try {
    const bytes = Buffer.from(audioBase64, 'base64');
    if (bytes.length > 12 * 1024 * 1024) throw new Error('Recording is too large. Keep push-to-talk clips under a minute.');
    const mime = typeof mimeType === 'string' && /^audio\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : 'audio/webm';
    const extension = mime.includes('wav') ? 'wav' : mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'webm';
    const form = new FormData();
    form.set('model', 'gpt-transcribe');
    form.set('response_format', 'json');
    form.set('prompt', 'Fictional ATC radio speech. Callsigns include NVA218, SKY604, PAC732, and MER411. Transcribe numbers and headings clearly; use the word niner for spoken digit nine when applicable.');
    form.set('file', new Blob([bytes], { type: mime }), `controller-utterance.${extension}`);
    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${openaiKey}` }, body: form,
      signal: AbortSignal.timeout(25000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`OpenAI transcription request failed (${response.status}).`);
    if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('No speech was recognized.');
    return result.text.trim().slice(0, 600);
  } catch (error) {
    if (error instanceof Error && /too large|No speech was recognized/.test(error.message)) throw error;
    throw new Error('OpenAI transcription failed. Type your command instead.');
  }
});

function localEvaluation(debrief) {
  const score = Number.isFinite(debrief?.score) ? Math.max(0, Math.min(100, Math.round(debrief.score))) : 0;
  const handled = Number.isFinite(debrief?.handledRequests) ? debrief.handledRequests : 0;
  const requests = Number.isFinite(debrief?.totalRequests) ? debrief.totalRequests : 0;
  const accepted = Number.isFinite(debrief?.commandsAccepted) ? debrief.commandsAccepted : 0;
  const rejected = Number.isFinite(debrief?.commandsRejected) ? debrief.commandsRejected : 0;
  return {
    summary: `Local debrief: score ${score}/100; handled ${handled} of ${requests} pilot requests; ${accepted} clearances accepted and ${rejected} rejected.`,
    strengths: accepted > 0 ? ['Issued at least one accepted controller instruction.'] : ['Completed the scenario review.'],
    improvements: handled < requests ? ['Respond to outstanding pilot requests before the scenario ends.'] : ['Continue monitoring all aircraft while handling each request.'],
    phraseologyNotes: ['Use an explicit callsign and one unambiguous instruction at a time.'],
    score, provider: 'local',
  };
}

ipcMain.handle('vector:evaluate-performance', async (_event, debrief, communications) => {
  if (!debrief || typeof debrief !== 'object' || !Array.isArray(communications)) return localEvaluation({});
  const fallback = localEvaluation(debrief);
  if (!openaiKey) return fallback;
  const safeInput = {
    score: fallback.score,
    durationSec: Number(debrief.durationSec) || 0,
    handledRequests: Number(debrief.handledRequests) || 0,
    totalRequests: Number(debrief.totalRequests) || 0,
    commandsAccepted: Number(debrief.commandsAccepted) || 0,
    commandsRejected: Number(debrief.commandsRejected) || 0,
    summary: String(debrief.summary || '').slice(0, 500),
    events: (Array.isArray(debrief.events) ? debrief.events : []).slice(-80).map(event => ({
      time: Number(event?.simTimeSec) || 0,
      type: String(event?.type || '').slice(0, 60),
      source: String(event?.source || '').slice(0, 20),
      summary: String(event?.summary || '').slice(0, 180),
    })),
    communications: communications.slice(-80).map(message => ({
      speaker: String(message?.speaker || '').slice(0, 40),
      direction: message?.direction === 'outbound' ? 'controller' : 'pilot',
      text: String(message?.text || '').slice(0, 220),
    })),
  };
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      summary: { type: 'string' },
      strengths: { type: 'array', items: { type: 'string' } },
      improvements: { type: 'array', items: { type: 'string' } },
      phraseologyNotes: { type: 'array', items: { type: 'string' } },
    },
    required: ['summary', 'strengths', 'improvements', 'phraseologyNotes'],
  };
  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4.1-mini', store: false, max_output_tokens: 320,
        instructions: 'Evaluate this fictional ATC simulator session only from the supplied event log and radio transcript. Do not give real aviation guidance or claim certified assessment. Do not invent events or change the numeric score. Be concise and actionable. Return only the required structured evaluation.',
        input: JSON.stringify(safeInput),
        text: { format: { type: 'json_schema', name: 'vector_performance_evaluation', strict: true, schema } },
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return fallback;
    const body = await response.json().catch(() => ({}));
    const outputText = (body.output || []).flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join(' ').trim();
    const parsed = JSON.parse(outputText);
    if (typeof parsed.summary !== 'string' || !Array.isArray(parsed.strengths) || !Array.isArray(parsed.improvements) || !Array.isArray(parsed.phraseologyNotes)) return fallback;
    return {
      summary: parsed.summary.slice(0, 500),
      strengths: parsed.strengths.filter(item => typeof item === 'string').slice(0, 3).map(item => item.slice(0, 180)),
      improvements: parsed.improvements.filter(item => typeof item === 'string').slice(0, 3).map(item => item.slice(0, 180)),
      phraseologyNotes: parsed.phraseologyNotes.filter(item => typeof item === 'string').slice(0, 3).map(item => item.slice(0, 180)),
      score: fallback.score, provider: 'openai',
    };
  } catch { return fallback; }
});

