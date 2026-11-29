import type { CaptionWord } from '../shared/contracts';

export interface Recording {
  startedAt: number;
  stop(): Promise<{ audioBase64: string; mimeType: string; transcript?: string }>;
  cancel(): void;
}



function toBase64(bytes: ArrayBuffer): string {
  const chunkSize = 0x8000;
  let binary = '';
  const data = new Uint8Array(bytes);
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    binary += String.fromCharCode(...data.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/** Starts one push-to-talk capture. Caller invokes stop on key release. */
export async function beginRecording(deviceId?: string, onState?: (state: 'recording') => void, onTranscript?: (transcript: string) => void): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('Microphone recording is unavailable. Use the text command box.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  const startedAt = performance.now();
  const recorder = new MediaRecorder(stream);
  const chunks: BlobPart[] = [];
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });
  recorder.start();
  onState?.('recording');

  const close = () => stream.getTracks().forEach((track) => track.stop());
  let audioContext: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let liveSocket: WebSocket | null = null;
  let liveTranscript = '';
  let finalTranscriptResolve: ((value: string) => void) | undefined;
  let finalTranscriptReject: ((reason?: unknown) => void) | undefined;
  const liveFinalTranscript = new Promise<string>((resolve, reject) => { finalTranscriptResolve = resolve; finalTranscriptReject = reject; });
  void liveFinalTranscript.catch(() => undefined);
  let liveFailed = false;
  let liveReady = false;
  const pendingPcm: string[] = [];
  try {
    audioContext = new AudioContext({ sampleRate: 24000 });
    const source = audioContext.createMediaStreamSource(stream);
    processor = audioContext.createScriptProcessor(4096, 1, 1);
    const mute = audioContext.createGain(); mute.gain.value = 0;
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      const ratio = audioContext!.sampleRate / 24000;
      const count = Math.floor(input.length / ratio);
      const pcm = new Int16Array(count);
      for (let i = 0; i < count; i += 1) {
        const sample = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
        pcm[i] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
      }
      const chunk = toBase64(pcm.buffer);
      if (liveSocket?.readyState === WebSocket.OPEN && liveReady) liveSocket.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: chunk }));
      else if (!liveFailed && pendingPcm.length < 200) pendingPcm.push(chunk);
    };
    source.connect(processor).connect(mute).connect(audioContext.destination);
    if (!window.vectorBridge?.createTranscriptionSecret) throw new Error('Live transcription bridge unavailable');
    const { clientSecret } = await window.vectorBridge.createTranscriptionSecret();
    liveSocket = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', ['realtime', `openai-insecure-api-key.${clientSecret}`]);
    const socket = liveSocket;
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('Realtime connection timed out')), 8000);
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: 'session.update', session: { type: 'transcription', audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe', delay: 'low', prompt: 'ATC radio command with callsigns NVA218, SKY604, PAC732, MER411. Preserve the exact callsign letters and digits. Aviation number words may include tree, fower, fife, and niner.' }, turn_detection: null } } } }));
      };
      socket.onmessage = (event) => {
        let payload: { type?: string; delta?: string; transcript?: string; error?: { message?: string } };
        try { payload = JSON.parse(String(event.data)); } catch { return; }
        if (payload.type === 'session.updated') { window.clearTimeout(timeout); resolve(); }
        if (payload.type === 'conversation.item.input_audio_transcription.delta' && payload.delta) {
          liveTranscript += payload.delta;
          onTranscript?.(liveTranscript);
        }
        if (payload.type === 'conversation.item.input_audio_transcription.completed') {
          liveTranscript = payload.transcript ?? liveTranscript;
          onTranscript?.(liveTranscript);
          finalTranscriptResolve?.(liveTranscript);
        }
        if (payload.type === 'conversation.item.input_audio_transcription.failed' || payload.type === 'error') {
          liveFailed = true;
          finalTranscriptReject?.(new Error(payload.error?.message || 'Realtime transcription failed'));
          window.clearTimeout(timeout);
          reject(new Error(payload.error?.message || 'Realtime transcription session failed'));
        }
      };
      socket.onerror = () => { liveFailed = true; window.clearTimeout(timeout); reject(new Error('Realtime transcription connection failed')); };
      socket.onclose = () => { if (!liveTranscript) { liveFailed = true; finalTranscriptReject?.(new Error('Realtime transcription connection closed')); } };
    });
    liveReady = true;
    for (const audio of pendingPcm.splice(0)) liveSocket.send(JSON.stringify({ type: 'input_audio_buffer.append', audio }));
  } catch {
    liveFailed = true;
    liveReady = false;
    pendingPcm.length = 0;
    liveSocket?.close(); liveSocket = null;
    processor?.disconnect(); processor = null;
    if (audioContext && audioContext.state !== 'closed') await audioContext.close().catch(() => undefined);
    audioContext = null;
  }
  return {
    startedAt,
    stop: async () => {
      if (recorder.state === 'inactive') {
        close();
        throw new Error('Recording already ended.');
      }
      const recordedAudio = new Promise<{ audioBase64: string; mimeType: string }>((resolve, reject) => {
        recorder.addEventListener('stop', async () => {
          try {
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            const bytes = await blob.arrayBuffer();
            if (!bytes.byteLength) throw new Error('No audio was captured.');
            resolve({ audioBase64: toBase64(bytes), mimeType: blob.type || 'audio/webm' });
          } catch (error) { reject(error); }
        }, { once: true });
        recorder.stop();
      });
      processor?.disconnect(); processor = null;
      if (audioContext && audioContext.state !== 'closed') await audioContext.close().catch(() => undefined);
      audioContext = null;
      close();
      let transcript: string | undefined;
      if (liveSocket && !liveFailed && liveSocket.readyState === WebSocket.OPEN) {
        try {
          liveSocket.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          transcript = await Promise.race([liveFinalTranscript, new Promise<string>((_, reject) => window.setTimeout(() => reject(new Error('Realtime transcription timed out')), 8000))]);
        } catch { /* batch transcription remains available as a fallback */ }
      }
      liveSocket?.close(); liveSocket = null;
      return { ...(await recordedAudio), ...(transcript?.trim() ? { transcript: transcript.trim() } : {}) };
    },
    cancel: () => {
      if (recorder.state !== 'inactive') recorder.stop();
      processor?.disconnect(); processor = null;
      if (liveSocket && liveSocket.readyState === WebSocket.OPEN) liveSocket.send(JSON.stringify({ type: 'session.close' }));
      liveSocket?.close(); liveSocket = null;
      if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => undefined);
      close();
    },
  };
}

/** Transcription is optional; return a clear error so UI can preserve text fallback. */
export async function transcribeAudio(audioBase64: string, mimeType: string): Promise<string> {
  if (!window.vectorBridge) throw new Error('Live transcription is not configured. Type your command instead.');
  const text = (await window.vectorBridge.transcribe(audioBase64, mimeType)).trim();
  if (!text) throw new Error('empty transcript');
  return text;
}

function addSquelch(context: AudioContext, destination: AudioNode): void {
  const length = Math.max(1, Math.floor(context.sampleRate * 0.055));
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) {
    const envelope = 1 - i / length;
    channel[i] = (Math.random() * 2 - 1) * envelope;
  }
  const source = context.createBufferSource();
  const band = context.createBiquadFilter();
  const gain = context.createGain();
  source.buffer = buffer;
  band.type = 'bandpass';
  band.frequency.value = 1850;
  band.Q.value = 0.65;
  gain.gain.value = 0.012;
  source.connect(band).connect(gain).connect(destination);
  source.start();
}

type CaptionListener = (visibleText: string, complete: boolean) => void;
type Item = {
  onCaption?: CaptionListener;
  text: string; voice?: string; readback: boolean; silent: boolean; onStart?: () => void;
  audio?: ReturnType<NonNullable<Window['vectorBridge']>['speak']>;
  resolve: (played: boolean) => void;
};
const radioQueue: Item[] = [];
let active: { item: Item; controller: AbortController } | null = null;
let suppressed = false;

function publish(item: Item): void {
  const notify = item.onStart;
  item.onStart = undefined;
  notify?.();
}

async function playRadioAudio(player: HTMLAudioElement, item: Item, signal: AbortSignal, words?: CaptionWord[]): Promise<void> {
  const context = window.AudioContext ? new window.AudioContext() : null;
  try {
    if (context) {
      if (context.state === 'suspended') await context.resume();
      if (signal.aborted) return;
      if (context.state !== 'running') throw new Error('Audio context unavailable.');
      const source = context.createMediaElementSource(player);
      const highPass = context.createBiquadFilter();
      const lowPass = context.createBiquadFilter();
      const compressor = context.createDynamicsCompressor();
      highPass.type = 'highpass'; highPass.frequency.value = 280; highPass.Q.value = 0.7;
      lowPass.type = 'lowpass'; lowPass.frequency.value = 3400; lowPass.Q.value = 0.65;
      compressor.threshold.value = -22; compressor.knee.value = 12; compressor.ratio.value = 3;
      source.connect(highPass).connect(lowPass).connect(compressor).connect(context.destination);
      addSquelch(context, context.destination);
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve, reject) => {
      let frame = 0;
      let shown = 0;
      let caption = '';
      const updateCaption = () => {
        if (signal.aborted || !words?.length || !item.onCaption) return;
        const previous = shown;
        while (shown < words.length && words[shown].startSeconds <= player.currentTime) {
          const word = words[shown++].word;
          caption += word; // Inworld alignment includes spaces and punctuation.
        }
        if (shown !== previous) item.onCaption(caption, false);
        if (shown < words.length) frame = requestAnimationFrame(updateCaption);
      };
      const finish = (error?: Error) => {
        if (frame) cancelAnimationFrame(frame);
        player.removeEventListener('playing', started);
        player.removeEventListener('ended', ended);
        player.removeEventListener('error', failed);
        signal.removeEventListener('abort', interrupted);
        if (error) reject(error); else resolve();
      };
      const started = () => { if (!signal.aborted) { publish(item); updateCaption(); } };
      const ended = () => { if (context) addSquelch(context, context.destination); finish(); };
      const failed = () => finish(new Error('Audio playback failed'));
      const interrupted = () => { player.pause(); finish(); };
      player.addEventListener('playing', started, { once: true });
      player.addEventListener('ended', ended, { once: true });
      player.addEventListener('error', failed, { once: true });
      signal.addEventListener('abort', interrupted, { once: true });
      void player.play().catch(failed);
    });
  } finally {
    player.pause();
    if (context && context.state !== 'closed') await context.close().catch(() => undefined);
  }
}

async function playTransmission(item: Item, signal: AbortSignal): Promise<boolean> {
  if (item.silent) return false;
  if (window.vectorBridge) {
    try {
      item.audio ??= window.vectorBridge.speak(item.text, item.voice);
      const audio = await item.audio;
      if (signal.aborted) return false;
      if (audio) {
        await playRadioAudio(new Audio(`data:${audio.mimeType};base64,${audio.audioBase64}`), item, signal, audio.captionWords);
        return !signal.aborted;
      }
    } catch { /* Try the local voice if provider playback fails. */ }
  }
  if (signal.aborted || !('speechSynthesis' in window)) return false;
  return new Promise(resolve => {
    const utterance = new SpeechSynthesisUtterance(item.text);
    if (item.voice) {
      const voice = window.speechSynthesis.getVoices().find(v => v.name === item.voice || v.voiceURI === item.voice);
      if (voice) utterance.voice = voice;
    }
    utterance.rate = 0.92;
    const finish = (played: boolean) => {
      signal.removeEventListener('abort', interrupted);
      resolve(played);
    };
    const interrupted = () => { window.speechSynthesis.cancel(); finish(false); };
    utterance.onstart = () => { if (!signal.aborted) publish(item); };
    utterance.onboundary = event => {
      if (signal.aborted || event.name !== 'word') return;
      const length = event.charLength || item.text.slice(event.charIndex).match(/^\S+/)?.[0].length || 0;
      item.onCaption?.(item.text.slice(0, event.charIndex + length), false);
    };
    utterance.onend = () => finish(true);
    utterance.onerror = () => finish(false);
    signal.addEventListener('abort', interrupted, { once: true });
    window.speechSynthesis.speak(utterance);
  });
}

function drainRadioQueue(): void {
  if (active || suppressed || !radioQueue.length) return;
  const item = radioQueue.shift()!;
  const controller = new AbortController();
  active = { item, controller };
  void playTransmission(item, controller.signal).catch(() => false).then(played => {
    if (controller.signal.aborted) return;
    publish(item); // Deliver muted and unplayable calls in their reserved log slot.
    item.onCaption?.(item.text, true);
    item.resolve(played);
    active = null;
    drainRadioQueue();
  });
}

export function cancelRadioPlayback(): void {
  if (active) {
    active.controller.abort();
    active.item.resolve(false);
    active = null;
  }
  for (const item of radioQueue.splice(0)) item.resolve(false);
  suppressed = false;
}

export function setRadioSuppressed(hold: boolean): void {
  suppressed = hold;
  if (hold && active) {
    const { item, controller } = active;
    controller.abort();
    active = null;
    // Preserve this call and its cached audio. Readbacks retain first use of the channel.
    const firstRoutine = radioQueue.findIndex(next => !next.readback);
    if (item.readback) radioQueue.unshift(item);
    else radioQueue.splice(firstRoutine < 0 ? radioQueue.length : firstRoutine, 0, item);
  }
  if (!hold) drainRadioQueue();
}

export function speakRadio(text: string, voice?: string, readback = false, onStart?: () => void, silent = false, onCaption?: CaptionListener): Promise<boolean> {
  return new Promise(resolve => {
    const firstRoutine = readback ? radioQueue.findIndex(item => !item.readback) : -1;
    const item = { text, voice, readback, onStart, silent, onCaption, resolve };
    if (firstRoutine < 0) radioQueue.push(item);
    else radioQueue.splice(firstRoutine, 0, item);
    drainRadioQueue();
  });
}


export async function getVoiceProviderStatus() {
  if (window.vectorBridge) {
    try { return await window.vectorBridge.getProviderStatus(); } catch { /* fall through */ }
  }
  return { inworldTts: false, inworldPilot: false, openaiTranscription: false, openaiEvaluation: false, mode: 'demo' as const };
}





