export interface Recording {
  startedAt: number;
  stop(): Promise<{ audioBase64: string; mimeType: string; transcript?: string }>;
  cancel(): void;
}

let activePlaybackCancel: (() => void) | null = null;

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
        socket.send(JSON.stringify({ type: 'session.update', session: { type: 'transcription', audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe', prompt: 'ATC radio command with callsigns NVA218, SKY604, PAC732, MER411. Preserve the exact callsign letters and digits. Aviation number words may include tree, fower, fife, and niner.' }, turn_detection: null } } } }));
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
    startedAt: performance.now(),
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
        liveSocket.close(); liveSocket = null;
      }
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

async function playRadioAudio(player: HTMLAudioElement): Promise<void> {
  activeRadioPlayer = player;
  radioAudioStarted = true;
  const Context = window.AudioContext;
  if (!Context) {
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        player.removeEventListener('ended', onEnded);
        player.removeEventListener('error', onError);
        activePlaybackCancel = null;
        if (error) reject(error); else resolve();
      };
      const onEnded = () => finish();
      const onError = () => finish(new Error('Audio playback failed'));
      activePlaybackCancel = () => {
        player.pause(); player.currentTime = 0; player.removeAttribute('src'); player.load();
        finish();
      };
      player.addEventListener('ended', onEnded, { once: true });
      player.addEventListener('error', onError, { once: true });
      void player.play().catch(onError);
    });
    return;
  }

  const context = new Context();
  try {
    if (context.state === 'suspended') await context.resume();
    if (context.state !== 'running') throw new Error('Audio context is not available.');
    const source = context.createMediaElementSource(player);
    const highPass = context.createBiquadFilter();
    const lowPass = context.createBiquadFilter();
    const compressor = context.createDynamicsCompressor();
    highPass.type = 'highpass'; highPass.frequency.value = 280; highPass.Q.value = 0.7;
    lowPass.type = 'lowpass'; lowPass.frequency.value = 3400; lowPass.Q.value = 0.65;
    compressor.threshold.value = -22; compressor.knee.value = 12; compressor.ratio.value = 3;
    source.connect(highPass).connect(lowPass).connect(compressor).connect(context.destination);
    addSquelch(context, context.destination);
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        player.removeEventListener('ended', onEnded);
        player.removeEventListener('error', onError);
        activePlaybackCancel = null;
        if (context.state !== 'closed') void context.close();
        if (error) reject(error); else resolve();
      };
      const onEnded = () => {
        addSquelch(context, context.destination);
        finish();
      };
      const onError = () => finish(new Error('Audio playback failed'));
      activePlaybackCancel = () => {
        player.pause(); player.currentTime = 0; player.removeAttribute('src'); player.load();
        finish();
      };
      player.addEventListener('ended', onEnded, { once: true });
      player.addEventListener('error', onError, { once: true });
      void player.play().catch(onError);
    });
  } catch (error) {
    if (context.state !== 'closed') await context.close().catch(() => undefined);
    throw error;
  }
}

type QueuedTransmission = { readback: boolean; text: string; voice?: string; resolve: (played: boolean) => void };
const radioQueue: QueuedTransmission[] = [];
let drainingRadio = false;
let radioSuppressed = false;
let activeRadioPlayer: HTMLAudioElement | null = null;
let radioAudioStarted = false;
let resumeSuppression: (() => void) | null = null;
let radioPlaybackGeneration = 0;

/** Cancel current playback and discard queued transmissions (used at PTT start). */
export function cancelRadioPlayback(): void {
  radioPlaybackGeneration += 1;
  activePlaybackCancel?.();
  activePlaybackCancel = null;
  activeRadioPlayer?.pause();
  activeRadioPlayer?.removeAttribute('src');
  activeRadioPlayer?.load();
  activeRadioPlayer = null;
  radioAudioStarted = false;
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  for (const item of radioQueue.splice(0)) item.resolve(false);
  resumeSuppression?.();
  resumeSuppression = null;
}

/** Hold queued pilot audio while the controller is recording or transmitting. */
export function setRadioSuppressed(suppressed: boolean): void {
  radioSuppressed = suppressed;
  if (suppressed) {
    activeRadioPlayer?.pause();
    if ('speechSynthesis' in window) window.speechSynthesis.pause();
    return;
  }
  // If synthesis has not reached playback yet, the drain loop will start it
  // after the suppression gate opens. Avoid racing its own player.play() call.
  if (activeRadioPlayer && radioAudioStarted) activeRadioPlayer.play().catch(() => undefined);
  if ('speechSynthesis' in window) window.speechSynthesis.resume();
  resumeSuppression?.();
  resumeSuppression = null;
  void drainRadioQueue();
}

async function waitUntilRadioAvailable(generation: number): Promise<void> {
  while (radioSuppressed && generation === radioPlaybackGeneration) await new Promise<void>(resolve => { resumeSuppression = resolve; });
}

async function playTransmission(text: string, voice?: string): Promise<boolean> {
  const generation = radioPlaybackGeneration;
  if (window.vectorBridge) {
    try {
      const audio = await window.vectorBridge.speak(text, voice);
      if (generation !== radioPlaybackGeneration) return false;
      if (audio) {
        const player = new Audio(`data:${audio.mimeType};base64,${audio.audioBase64}`);
        activeRadioPlayer = player;
        await waitUntilRadioAvailable(generation);
        if (generation !== radioPlaybackGeneration) return false;
        await playRadioAudio(player);
        activeRadioPlayer = null;
        return true;
      }
    } catch {
      activeRadioPlayer = null;
      radioAudioStarted = false;
      // Keep transcript usable even if provider playback fails.
    }
  }
  if (!('speechSynthesis' in window)) return false;
  return new Promise((resolve) => {
    const utterance = new SpeechSynthesisUtterance(text);
    if (voice) {
      const matchedVoice = window.speechSynthesis.getVoices().find(item => item.name === voice || item.voiceURI === voice);
      if (matchedVoice) utterance.voice = matchedVoice;
    }
    utterance.rate = 0.92;
    utterance.pitch = 1;
    let done = false;
    const finish = (played: boolean) => {
      if (done) return;
      done = true;
      activePlaybackCancel = null;
      resolve(played);
    };
    utterance.onend = () => finish(true);
    utterance.onerror = () => finish(false);
    activePlaybackCancel = () => { window.speechSynthesis.cancel(); finish(false); };
    void waitUntilRadioAvailable(generation).then(() => {
      if (generation !== radioPlaybackGeneration) finish(false);
      else window.speechSynthesis.speak(utterance);
    });
  });
}

async function drainRadioQueue(): Promise<void> {
  if (drainingRadio) return;
  drainingRadio = true;
  try {
    while (radioQueue.length) {
      await waitUntilRadioAvailable(radioPlaybackGeneration);
      const item = radioQueue.shift()!;
      let played = false;
      try { played = await playTransmission(item.text, item.voice); }
      catch { played = false; }
      finally { activeRadioPlayer = null; radioAudioStarted = false; item.resolve(played); }
    }
  } finally {
    drainingRadio = false;
    if (radioQueue.length && !radioSuppressed) void drainRadioQueue();
  }
}

/** Enqueue and play one pilot transmission. Resolves only after it ends. */
export function speakRadio(text: string, voice?: string, readback = false): Promise<boolean> {
  return new Promise(resolve => {
    const nextRoutine = readback ? radioQueue.findIndex(item => !item.readback) : -1;
    const item = { text, voice, resolve, readback };
    if (nextRoutine < 0) radioQueue.push(item);
    else radioQueue.splice(nextRoutine, 0, item);
    void drainRadioQueue();
  });
}

export async function getVoiceProviderStatus() {
  if (window.vectorBridge) {
    try { return await window.vectorBridge.getProviderStatus(); } catch { /* fall through */ }
  }
  return { inworldTts: false, inworldPilot: false, openaiTranscription: false, openaiEvaluation: false, mode: 'demo' as const };
}





