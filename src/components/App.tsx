import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, ArrowDown, AudioLines, Check, ChevronRight, CircleHelp, Clock3, Compass, Crosshair, Mic, Pause, Play, Radio, RotateCcw, Send, Shield, SlidersHorizontal, Volume2, X } from 'lucide-react';
import { SimulationEngine } from '../engine/SimulationEngine';
import { interpretCommand, requestIntentContext } from '../agents/commandInterpreter';
import { DemoPilotAdapter, requestLabel, requestOptions, checkInOptions } from '../agents/pilotAdapter';
import { beginRecording, cancelRadioPlayback, getVoiceProviderStatus, setRadioSuppressed, speakRadio, transcribeAudio, type Recording } from '../audio/voice';
import { toAviationReadout } from '../audio/phraseology';
import type { Aircraft, CommandAction, Debrief, PerformanceEvaluation, PilotContext, RadioMessage, SimEvent, SimSnapshot, SimulationDifficulty } from '../shared/contracts';
import { approachScenario } from '../scenarios/approach';
import { drawRunways } from './drawRunways';
import { AIRSPACE_CATALOG, DEFAULT_AIRSPACE } from '../scenarios/airspace';

const engine = new SimulationEngine();
const pilots = new DemoPilotAdapter();
const fmtTime = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const pad3 = (n: number) => String(Math.round(n) % 360).padStart(3, '0');
const withTimeout = <T,>(promise: Promise<T>, ms: number): Promise<T> => Promise.race([promise, new Promise<T>((_, reject) => window.setTimeout(() => reject(new Error('Provider response timed out')), ms))]);

export default function App() {
  const [snapshot, setSnapshot] = useState<SimSnapshot>(() => engine.getSnapshot());
  const [events, setEvents] = useState<SimEvent[]>([]);
  const [radio, setRadio] = useState<RadioMessage[]>([]);
  const [difficulty, setDifficulty] = useState<SimulationDifficulty>('standard');
  const [selectedSectorId, setSelectedSectorId] = useState(DEFAULT_AIRSPACE.id);
  const selectedSector = AIRSPACE_CATALOG.find(sector => sector.id === selectedSectorId) ?? DEFAULT_AIRSPACE;
  const practiceRunway = selectedSector.runways.find(runway => runway.id === selectedSector.practiceRunwayId);
  const [landingPractice, setLandingPractice] = useState(false);
  const [aircraftCount, setAircraftCount] = useState(4);
  const [emergencyCount, setEmergencyCount] = useState(0);
  const [screen, setScreen] = useState<'briefing' | 'live' | 'debrief'>('briefing');
  const [debrief, setDebrief] = useState<Debrief | null>(null);
  const [evaluation, setEvaluation] = useState<PerformanceEvaluation | null>(null);
  const [evaluationStatus, setEvaluationStatus] = useState<'idle' | 'loading' | 'ready'>('idle');
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const radioFeed = useRef<HTMLDivElement>(null);
  const followRadio = useRef(true);
  const [controllerDraft, setControllerDraft] = useState('');
  useEffect(() => {
    if (radioFeed.current && followRadio.current) radioFeed.current.scrollTop = radioFeed.current.scrollHeight;
  }, [radio, controllerDraft]);
  const [command, setCommand] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'good' | 'bad' | 'info'; text: string } | null>(null);
  const [micState, setMicState] = useState<'idle' | 'recording' | 'processing' | 'unavailable'>('idle');
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedMicId, setSelectedMicId] = useState(() => localStorage.getItem('vector-mic-device') ?? '');
  const refreshAudioInputs = async (requestPermission = false) => {
    try {
      if (requestPermission) { const stream = await navigator.mediaDevices.getUserMedia({ audio: true }); stream.getTracks().forEach(track => track.stop()); }
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
      setAudioInputs(devices);
      if (selectedMicId && !devices.some(device => device.deviceId === selectedMicId)) { setSelectedMicId(''); localStorage.removeItem('vector-mic-device'); }
    } catch { setAudioInputs([]); }
  };
  const [providerStatus, setProviderStatus] = useState<Awaited<ReturnType<typeof getVoiceProviderStatus>>>({ inworldTts: false, inworldPilot: false, openaiTranscription: false, openaiEvaluation: false, mode: 'demo' });
  const [simMode, setSimMode] = useState<'live' | 'paused'>('live');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [scopeSpan, setScopeSpan] = useState(40);
  const recordingRef = useRef<Recording | null>(null);
  const radioHoldRef = useRef(false);
  const radioSession = useRef(0);
  const [controllerBusy, setControllerBusy] = useState(false);
  const micStarting = useRef(false);
  const releaseRequested = useRef(false);
  const resetRadio = () => {
    radioSession.current++;
    setSpeakingId(null);
    setControllerDraft('');
    setCommand('');
    followRadio.current = true;
    recordingRef.current?.cancel();
    recordingRef.current = null;
    micStarting.current = false;
    releaseRequested.current = false;
    setMicState('idle');
    cancelRadioPlayback();
    releaseController();
  };
  const reserveController = () => {
    setSpeakingId(null);
    radioHoldRef.current = true;
    setControllerBusy(true);
    setRadioSuppressed(true);
  };
  const releaseController = () => {
    radioHoldRef.current = false;
    setControllerBusy(false);
    setRadioSuppressed(false);
  };
  const communicationsRef = useRef<RadioMessage[]>([]);
  const seenEvents = useRef(new Set<string>());
  const trackHistory = useRef(new Map<string, { x: number; y: number }[]>());
  const evaluationStarted = useRef(false);
  const selected = snapshot.aircraft.find(a => a.id === snapshot.selectedAircraftId) ?? null;
  const elapsed = fmtTime(snapshot.simTimeSec);
  const callsigns = useMemo(() => snapshot.aircraft.map(a => a.callsign).join(', '), [snapshot.aircraft]);

  useEffect(() => { void getVoiceProviderStatus().then(setProviderStatus); void refreshAudioInputs(); const handler = () => void refreshAudioInputs(); navigator.mediaDevices?.addEventListener('devicechange', handler); return () => navigator.mediaDevices?.removeEventListener('devicechange', handler); }, []);

  const addRadio = (message: Omit<RadioMessage, 'id' | 'audioState'>, voice?: string, readback = false) => {
    const row: RadioMessage = { ...message, text: message.direction === 'inbound' ? toAviationReadout(message.text) : message.text, id: `radio-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`, audioState: 'none' };
    const session = radioSession.current;
    const log = () => {
      if (session !== radioSession.current) return;
      if (message.direction === 'inbound') setSpeakingId(row.id);
      if (message.speaker === 'CONTROLLER') setControllerDraft('');
      const entry = { ...row, simTimeSec: engine.getSnapshot().simTimeSec };
      communicationsRef.current = [...communicationsRef.current.slice(-30), entry];
      setRadio(previous => [...previous.slice(-30), message.direction === 'inbound' ? { ...entry, text: '' } : entry]);
    };
    if (message.direction === 'inbound') return speakRadio(row.text, voice, readback, log, !voiceEnabled, (text, complete) => {
      if (session !== radioSession.current) return;
      setSpeakingId(complete ? null : row.id);
      setRadio(previous => previous.map(entry => entry.id === row.id ? { ...entry, text } : entry));
    });
    log();
  };

  const requestPilotReply = async (context: PilotContext) => {
    const session = radioSession.current;
    let fallbackReason = 'Inworld pilot dialogue is unavailable.';
    if (window.vectorBridge) {
      try { return await window.vectorBridge.pilotReply(context); }
      catch (error) { fallbackReason = error instanceof Error ? error.message : 'Pilot dialogue request failed.'; }
    }
    if (context.radioOptions && session === radioSession.current) setFeedback({ kind: 'info', text: context.aircraft.callsign + ': using local pilot wording.' });
    return { ...await pilots.reply(context), fallbackReason };
  };

  const startScenario = () => {
    resetRadio();
    const previousSeed = Number(localStorage.getItem('vector-request-seed') ?? Math.floor(Math.random() * 65536));
    const seed = Number.isFinite(previousSeed) ? previousSeed + 1 : 1;
    localStorage.setItem('vector-request-seed', String(seed));
    const next = engine.start(approachScenario.id, seed, difficulty, { aircraftCount, emergencyCount, landingPractice, airspaceId: selectedSector.id });
    setSnapshot(next); setEvents(engine.getEvents()); setRadio([]); communicationsRef.current = []; seenEvents.current.clear();
    trackHistory.current.clear();
    setDebrief(null); setEvaluation(null); setEvaluationStatus('idle'); evaluationStarted.current = false; setFeedback(null); setSimMode('live'); setScreen('live');
    engine.selectAircraft(next.aircraft[0]?.id ?? null);
    setSnapshot(engine.getSnapshot());
    addRadio({ simTimeSec: 0, speaker: 'VECTOR', direction: 'outbound', text: `${next.airspace.title} is active. Radar services available. Practice session.` });
  };

  useEffect(() => {
    if (screen !== 'live' || simMode !== 'live') return;
    const session = radioSession.current;
    let last = performance.now();
    let frame = 0;
    const update = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.5); last = now;
      const next = engine.tick(dt); setSnapshot(next);
      const latest = engine.getEvents();
      const unseen = latest.filter(item => !seenEvents.current.has(item.id));
      if (unseen.length) {
        for (const event of unseen) {
          seenEvents.current.add(event.id);
          if (event.type === 'pilot-check-in' && event.aircraftId) {
            const aircraft = next.aircraft.find(a => a.id === event.aircraftId);
            if (aircraft) {
              const context: PilotContext = { aircraft, radioOptions: checkInOptions(aircraft), scenarioFacts: [], objective: 'Initial contact', lastControllerMessage: '' };
              void requestPilotReply(context).then(reply => { if (session === radioSession.current) void addRadio({ simTimeSec: engine.getSnapshot().simTimeSec, speaker: aircraft.callsign, aircraftId: aircraft.id, direction: 'inbound', dialogueProvider: reply.provider, responseId: reply.responseId, fallbackReason: reply.fallbackReason, text: reply.text }, reply.provider === 'inworld' ? reply.voice : undefined); });
            }
          }
          if (event.type === 'pilot-request' && event.aircraftId) {
            const aircraft = next.aircraft.find(a => a.id === event.aircraftId);
            if (aircraft) {
              const context: PilotContext = { aircraft, radioOptions: requestOptions(aircraft.callsign, String(event.data?.requestId)), scenarioFacts: [], objective: 'Pilot request', lastControllerMessage: '' };
              void requestPilotReply(context).then(reply => { if (session === radioSession.current) void addRadio({ simTimeSec: engine.getSnapshot().simTimeSec, speaker: aircraft.callsign, aircraftId: aircraft.id, direction: 'inbound', dialogueProvider: reply.provider, responseId: reply.responseId, fallbackReason: reply.fallbackReason, text: reply.text }, reply.provider === 'inworld' ? reply.voice : undefined); });
            }
          }
          if (event.type === 'scenario-finished') completeScenario();
        }
        setEvents(latest);
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => cancelAnimationFrame(frame);
  }, [screen, simMode, voiceEnabled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || screen !== 'live') return;
    const rect = canvas.getBoundingClientRect(); const ratio = window.devicePixelRatio || 1;
    canvas.width = rect.width * ratio; canvas.height = rect.height * ratio;
    const context = canvas.getContext('2d'); if (!context) return;
    context.scale(ratio, ratio);
    const w = rect.width; const h = rect.height; const cx = w / 2; const cy = h / 2;
    context.clearRect(0, 0, w, h);
    context.fillStyle = '#15201b'; context.fillRect(0, 0, w, h);
    const sweepAngle = (snapshot.simTimeSec * Math.PI / 3) % (Math.PI * 2);
    const pixelsPerNm = Math.max(1, (Math.min(w, h) - 48) / scopeSpan);
    const mapX = (x: number) => cx + (x - 20) * pixelsPerNm;
    const mapY = (y: number) => cy - (y - 20) * pixelsPerNm;
    const radius = Math.hypot(cx, cy);
    context.strokeStyle = 'rgba(120, 158, 132, .3)'; context.lineWidth = 1;
    const ringStepNm = scopeSpan / 8;
    for (let ring = pixelsPerNm * ringStepNm; ring < radius; ring += pixelsPerNm * ringStepNm) {
      context.beginPath(); context.arc(cx, cy, ring, 0, Math.PI * 2); context.stroke();
    }
    context.beginPath(); context.moveTo(cx, 0); context.lineTo(cx, h); context.moveTo(0, cy); context.lineTo(w, cy); context.stroke();
    context.fillStyle = 'rgba(120, 190, 145, .07)'; context.beginPath(); context.moveTo(cx, cy); context.arc(cx, cy, radius, sweepAngle - .16, sweepAngle); context.closePath(); context.fill();
    context.strokeStyle = 'rgba(175, 225, 180, .76)'; context.lineWidth = 1.2; context.beginPath(); context.moveTo(cx, cy); context.lineTo(cx + Math.cos(sweepAngle) * radius, cy + Math.sin(sweepAngle) * radius); context.stroke();
    drawRunways(context, mapX, mapY, snapshot.airspace.runways, selected?.landingRunway);
    Object.entries(snapshot.airspace.fixes ?? {}).forEach(([name, point]) => {
      const x = mapX(point.xNm); const y = mapY(point.yNm);
      context.strokeStyle = 'rgba(125, 164, 132, .75)'; context.beginPath(); context.arc(x, y, 6, 0, Math.PI * 2); context.stroke();
      context.fillStyle = '#9eb7a1'; context.font = '10px Consolas, monospace'; context.fillText(name, x + 10, y + 3);
    });
    snapshot.aircraft.forEach(aircraft => {
      if (aircraft.status === 'landed') return;
      const history = trackHistory.current.get(aircraft.id) ?? [];
      const last = history[history.length - 1];
      if (!last || Math.hypot(last.x - aircraft.xNm, last.y - aircraft.yNm) > 0.035) {
        history.push({ x: aircraft.xNm, y: aircraft.yNm });
        if (history.length > 16) history.shift();
        trackHistory.current.set(aircraft.id, history);
      }
      if (history.length > 1) {
        context.beginPath();
        history.forEach((point, index) => index ? context.lineTo(mapX(point.x), mapY(point.y)) : context.moveTo(mapX(point.x), mapY(point.y)));
        context.strokeStyle = aircraft.pendingRequest ? 'rgba(213,170,105,.62)' : aircraft.id === snapshot.selectedAircraftId ? 'rgba(139,184,146,.68)' : 'rgba(110,150,119,.46)';
        context.lineWidth = aircraft.id === snapshot.selectedAircraftId ? 1.8 : 1.2;
        context.stroke();
      }
    });
    snapshot.aircraft.forEach((aircraft: Aircraft) => {
      if (aircraft.status === 'landed') return;
      const x = mapX(aircraft.xNm); const y = mapY(aircraft.yNm); const isSelected = aircraft.id === snapshot.selectedAircraftId;
      if (x < 0 || x > w || y < 0 || y > h) return;
      if (isSelected) { context.strokeStyle = 'rgba(139,184,146,.45)'; context.lineWidth = 1; context.beginPath(); context.arc(x, y, 24, 0, Math.PI * 2); context.stroke(); }
      const heading = aircraft.headingDeg * Math.PI / 180;
      context.beginPath(); context.moveTo(x + Math.sin(heading) * 12, y - Math.cos(heading) * 12); context.lineTo(x + Math.sin(heading) * 36, y - Math.cos(heading) * 36);
      context.strokeStyle = aircraft.pendingRequest ? 'rgba(213,170,105,.8)' : isSelected ? 'rgba(167,211,171,.9)' : 'rgba(145,184,150,.78)'; context.lineWidth = 1; context.stroke();
      context.save(); context.translate(x, y); context.rotate(aircraft.headingDeg * Math.PI / 180);
      context.fillStyle = aircraft.pendingRequest ? '#d5aa69' : isSelected ? '#b3d2b4' : '#91b696';
      context.beginPath(); context.moveTo(0, -11); context.lineTo(6, 7); context.lineTo(0, 4); context.lineTo(-6, 7); context.closePath(); context.fill(); context.restore();
      // Compact live data block, derived from the current snapshot on every paint.
      const altitudeHundreds = Math.round(aircraft.altitudeFt / 100).toString().padStart(3, '0');
      const speed = Math.round(aircraft.speedKt).toString().padStart(3, '0');
      const trackHeading = Math.round(aircraft.headingDeg).toString().padStart(3, '0');
      const labelX = Math.min(Math.max(x + 15, 4), w - 112);
      const labelY = Math.min(Math.max(y - 23, 14), h - 53);
      context.fillStyle = '#e0e3e4'; context.font = '600 11px Consolas, monospace'; context.fillText(aircraft.callsign, labelX, labelY);
      context.fillStyle = '#c4cbcd'; context.font = '10px Consolas, monospace';
      context.fillText(`SPD ${speed}`, labelX, labelY + 12);
      context.fillText(`ALT ${altitudeHundreds}`, labelX, labelY + 24);
      context.fillText(`HDG ${trackHeading}`, labelX, labelY + 36);
    });
    context.fillStyle = 'rgba(153, 185, 157, .82)'; context.font = '9px Consolas, monospace';
    context.fillText('Rings ' + ringStepNm + ' NM', 25, 18);
  }, [snapshot, screen, scopeSpan]);

  const sendCommand = async (raw = command, fromMic = false) => {
    if (!raw.trim() || !engine.getSnapshot().running || (radioHoldRef.current && !fromMic)) return;
    const session = radioSession.current;
    reserveController();
    try {
      const current = engine.getSnapshot();
      let candidate = interpretCommand(raw, current);
      if (candidate.status === 'clarification-needed' && window.vectorBridge?.interpretRequest) {
        const context = requestIntentContext(raw, current);
        if (context) {
          const intent = await window.vectorBridge.interpretRequest(context).catch(() => 'clarify');
          const latest = engine.getSnapshot();
          if (session !== radioSession.current || !latest.running) return;
          const target = latest.aircraft.find(a => a.callsign === context.callsign);
          if (target?.pendingRequest === context.pendingRequest && target.targetHeadingDeg === context.targetHeadingDeg &&
              target.targetAltitudeFt === context.targetAltitudeFt && (intent === 'approve' || intent === 'deny')) {
            candidate = interpretCommand(context.callsign + (intent === 'deny' ? ' unable' : ' approved as requested'), latest);
          }
        }
      }
      setCommand('');
      if (candidate.status !== 'accepted' || !candidate.action) {
        setFeedback({ kind: candidate.status === 'rejected' ? 'bad' : 'info', text: candidate.message });
        addRadio({ simTimeSec: snapshot.simTimeSec, speaker: 'CONTROLLER', direction: 'outbound', text: raw.trim() });
        return;
      }
      const actions = candidate.actions ?? [candidate.action];
      const aircraftId = candidate.action.aircraftId;
      const originalRequest = current.aircraft.find(a => a.id === aircraftId)?.pendingRequest;
      const accepted: CommandAction[] = [];
      let failure;
      for (const action of actions) {
        const result = engine.applyCommand(action);
        if (result.status !== 'accepted') {
          failure = result;
          break;
        }
        accepted.push(action);
      }
      const after = engine.getSnapshot();
      setSnapshot(after);
      setEvents(engine.getEvents());
      addRadio({ simTimeSec: after.simTimeSec, speaker: 'CONTROLLER', aircraftId, direction: 'outbound', text: raw.trim() });
      if (failure) setFeedback({ kind: failure.status === 'rejected' ? 'bad' : 'info', text: failure.message });
      const aircraft = after.aircraft.find(a => a.id === aircraftId);
      if (aircraft && accepted.length) {
        const instructions = accepted.map(action => {
          switch (action.type) {
            case 'set-heading': return 'heading ' + String(action.headingDeg).padStart(3, '0');
            case 'set-altitude': {
              const verb = action.altitudeFt > aircraft.altitudeFt ? 'climb and maintain'
                : action.altitudeFt < aircraft.altitudeFt ? 'descend and maintain' : 'maintain';
              return verb + ' ' + action.altitudeFt + ' feet';
            }
            case 'set-speed': return 'maintain ' + action.speedKt + ' knots';
            case 'clear-to-land': return 'cleared to land runway ' + action.runwayId;
            case 'approve-request': {
              if (originalRequest?.startsWith('weather:')) return 'deviating for weather, heading ' + pad3(aircraft.targetHeadingDeg);
              if (originalRequest?.startsWith('lower:')) return 'descend and maintain ' + aircraft.targetAltitudeFt + ' feet';
              return 'priority approved';
            }
            case 'deny-request':
              if (originalRequest?.startsWith('weather:')) return 'request denied, maintaining heading ' + pad3(aircraft.targetHeadingDeg);
              if (originalRequest?.startsWith('lower:')) return 'request denied, maintaining ' + aircraft.targetAltitudeFt + ' feet';
              return 'request denied, roger';
            case 'request-clarification': return originalRequest ? requestOptions(aircraft.callsign, originalRequest)[0] : 'say again';
            case 'hold': return 'holding at ' + action.fixId;
            default: return 'roger';
          }
        }).join(', ');
        if (!failure) setFeedback({ kind: 'good', text: aircraft.callsign + ': ' + instructions + '.' });
        const acceptedReadback = accepted.length === 1 && accepted[0].type === 'request-clarification'
          ? instructions : instructions + ', ' + aircraft.callsign + '.';
        const reply = await requestPilotReply({ aircraft, acceptedReadback, scenarioFacts: [], objective: 'Read back the accepted clearance.', lastControllerMessage: raw.trim() });
        if (session !== radioSession.current) return;
        if (reply.provider !== 'inworld') setFeedback({ kind: 'info', text: 'Using local readback wording. ' + acceptedReadback });
        const playback = addRadio({ simTimeSec: engine.getSnapshot().simTimeSec, speaker: aircraft.callsign, aircraftId, direction: 'inbound', dialogueProvider: reply.provider, responseId: reply.responseId, fallbackReason: reply.fallbackReason, text: reply.provider === 'inworld' ? reply.text : acceptedReadback }, reply.voice, true);
        setRadioSuppressed(false);
        await playback;
      }
    } finally { if (session === radioSession.current) releaseController(); }
  };

  const togglePause = () => {
    if (simMode === 'live') { engine.pause(); setSimMode('paused'); setSnapshot(engine.getSnapshot()); setEvents(engine.getEvents()); }
    else { engine.resume(); setSimMode('live'); setSnapshot(engine.getSnapshot()); }
  };
  const localPerformanceEvaluation = (report: Debrief): PerformanceEvaluation => ({
    provider: 'local', score: report.score,
    summary: report.summary || 'Review the simulation event record and command outcomes below.',
    strengths: [
      `${report.commandsAccepted} controller command${report.commandsAccepted === 1 ? '' : 's'} accepted by the simulation.`,
      `${report.handledRequests} of ${report.totalRequests} pilot requests handled.`,
    ],
    improvements: [
      ...(report.commandsRejected ? [`Review ${report.commandsRejected} rejected command${report.commandsRejected === 1 ? '' : 's'} in the event record.`] : []),
      ...(report.totalRequests > report.handledRequests ? ['Acknowledge or clarify outstanding pilot requests before ending the scenario.'] : []),
      ...(!report.commandsRejected && report.totalRequests === report.handledRequests ? ['Continue using explicit callsigns and confirm each readback during higher workload.'] : []),
    ],
    phraseologyNotes: ['The local summary uses event counts only; it does not assess real aviation phraseology.'],
  });

  const evaluateDebrief = async (report: Debrief) => {
    setEvaluationStatus('loading');
    if (providerStatus.openaiEvaluation && window.vectorBridge) {
      try {
        const result = await withTimeout(window.vectorBridge.evaluatePerformance(report, communicationsRef.current), 10000);
        setEvaluation(result); setEvaluationStatus('ready'); return;
      } catch {
        // A local, event-grounded report is available when the provider is unavailable.
      }
    }
    setEvaluation(localPerformanceEvaluation(report)); setEvaluationStatus('ready');
  };

  const completeScenario = () => {
    resetRadio();
    const report = engine.finish();
    setDebrief(report); setSnapshot(engine.getSnapshot()); setEvents(engine.getEvents()); setScreen('debrief');
    if (!evaluationStarted.current) { evaluationStarted.current = true; void evaluateDebrief(report); }
  };
  const finish = () => completeScenario();
  const startMic = async () => {
    if (radioHoldRef.current || !engine.getSnapshot().running) return;
    if (!providerStatus.openaiTranscription || !window.vectorBridge) {
      setMicState('unavailable'); setFeedback({ kind: 'info', text: 'OpenAI speech recognition is not configured. Type your command instead.' }); return;
    }
    const session = radioSession.current;
    reserveController();
    micStarting.current = true;
    releaseRequested.current = false;
    try {
      const showPartial = (text: string) => {
        if (session !== radioSession.current) return;
        setControllerDraft(text);
        setCommand(text);
      };
      let recording: Recording;
      try { recording = await beginRecording(selectedMicId || undefined, setMicState, showPartial); }
      catch (error) {
        if (!selectedMicId || session !== radioSession.current) throw error;
        setSelectedMicId(''); localStorage.removeItem('vector-mic-device');
        recording = await beginRecording(undefined, setMicState, showPartial);
      }
      if (session !== radioSession.current) { recording.cancel(); return; }
      recordingRef.current = recording;
      micStarting.current = false;
      setMicState('recording');
      if (releaseRequested.current) void stopMic();
    } catch (error) {
      if (session !== radioSession.current) return;
      micStarting.current = false;
      releaseController();
      setMicState('unavailable'); setFeedback({ kind: 'info', text: error instanceof Error ? error.message : 'Microphone unavailable. Type your command instead.' });
    }
  };
  const stopMic = async () => {
    const recording = recordingRef.current;
    if (!recording) { if (micStarting.current) releaseRequested.current = true; return; }
    const session = radioSession.current;
    recordingRef.current = null;
    if (performance.now() - recording.startedAt < 700) {
      recording.cancel(); setControllerDraft(''); setMicState('idle');
      releaseController();
      setFeedback({ kind: 'info', text: 'Hold to talk for about one second, speak clearly, then release. You can also type the command.' }); return;
    }
    setMicState('processing');
    try {
      const audio = await recording.stop();
      const transcript = audio.transcript || await transcribeAudio(audio.audioBase64, audio.mimeType);
      if (session !== radioSession.current) return;
      setControllerDraft(transcript); setCommand(transcript); setMicState('idle'); setFeedback({ kind: 'info', text: 'Sending recognized command.' });
      await sendCommand(transcript, true);
    }
    catch (error) {
      if (session !== radioSession.current) return;
      const detail = error instanceof Error ? error.message : '';
      setControllerDraft('');
      const empty = /empty transcript|no speech was recognized/i.test(detail);
      setMicState('idle');
      setFeedback({ kind: 'info', text: empty ? 'No speech was recognized. Hold for about one second, speak clearly into the microphone, then release. Type the command if it happens again.' : 'Speech recognition failed. Check microphone permission and try again, or type the command.' });
    } finally { if (session === radioSession.current) releaseController(); }
  };

  useEffect(() => {
    if (screen !== 'live') return;
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.code !== 'Space' || event.repeat || target?.matches('input, textarea, button, select, [contenteditable="true"]')) return;
      event.preventDefault(); void startMic();
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' && (recordingRef.current || micStarting.current)) { event.preventDefault(); void stopMic(); }
    };
    window.addEventListener('keydown', keyDown); window.addEventListener('keyup', keyUp);
    return () => { window.removeEventListener('keydown', keyDown); window.removeEventListener('keyup', keyUp); };
  }, [screen, providerStatus, voiceEnabled, selectedMicId]);

  return <div className="vector-shell">
    <header className="topbar">
      <div className="brand-lockup"><div className="brand-mark"><Crosshair size={20}/></div><div><div className="brand-name">VECTOR<span> / ATC</span></div><div className="brand-sub">APPROACH WORKLOAD SIMULATOR</div></div></div>
      <div className="top-center"><span className="safety-pill">Practice simulator</span><span className="top-divider"/><span className={`status-dot ${snapshot.running && simMode === 'live' ? 'active' : ''}`}/><span className="top-status">{screen === 'briefing' ? 'Ready' : screen === 'debrief' ? 'Session complete' : simMode === 'paused' ? 'Paused' : 'Simulation active'}</span></div>
      <div className="top-actions"><span className="utc-clock">{screen === 'live' ? elapsed : selectedSector.title}</span><button className="icon-button settings-trigger" title="Settings" aria-label="Settings" onClick={() => setSettingsOpen(true)}><SlidersHorizontal size={16}/></button></div>
    </header>

    {screen === 'briefing' ? <main className="briefing-page">
      <div className="briefing-kicker"><span className="eyebrow-line"/> SIMULATION BRIEFING <span className="eyebrow-line"/></div>
      <div className="briefing-grid"><section className="briefing-copy"><h1>{selectedSector.title}</h1><p className="briefing-lede">Manage {aircraftCount} arrivals in a three-minute approach exercise.</p><div className="mission-card"><div className="mission-icon"><Radio size={18}/></div><div><span className="micro-label">YOUR OBJECTIVE</span><p>{landingPractice && practiceRunway ? `NVA218 starts on final for ${practiceRunway.airport} runway ${practiceRunway.id}. Issue its landing clearance and monitor it through touchdown.` : 'Coordinate clearances, acknowledge pilot requests, and keep every aircraft moving toward a safe approach.'}</p></div></div><label className="difficulty-control">Airspace<select value={selectedSector.id} onChange={event => setSelectedSectorId(event.target.value)}>{AIRSPACE_CATALOG.map(sector => <option key={sector.id} value={sector.id}>{sector.title}</option>)}</select></label><label className="difficulty-control">Exercise<select value={landingPractice ? "landing" : "sector"} onChange={event => setLandingPractice(event.target.value === "landing")}><option value="sector">Sector traffic</option><option value="landing">Runway practice</option></select></label><label className="difficulty-control">Difficulty<select value={difficulty} onChange={event => setDifficulty(event.target.value as SimulationDifficulty)}><option value="beginner">Beginner</option><option value="standard">Standard</option><option value="advanced">Advanced</option></select></label><div className="scenario-config"><label>Aircraft<select value={aircraftCount} onChange={event => { const count=Number(event.target.value); setAircraftCount(count); setEmergencyCount(current => Math.min(current,count)); }}><option value={2}>2 aircraft</option><option value={3}>3 aircraft</option><option value={4}>4 aircraft</option></select></label><label>Emergencies<select value={emergencyCount} onChange={event => setEmergencyCount(Number(event.target.value))}><option value={0}>None</option><option value={1}>1 emergency</option><option value={2} disabled={aircraftCount < 2}>2 emergencies</option></select></label></div><button className="primary-cta" onClick={startScenario}>ENTER SIMULATION <ChevronRight size={17}/></button><div className="control-hint"><span><kbd>TYPE</kbd> or <kbd>HOLD MIC</kbd></span><span>Voice is optional · text always works</span></div></section></div><div className="briefing-footer"><span><AlertTriangle size={14}/> Practice session · 03:00</span><span>SCENARIO DURATION <b>03:00</b></span></div>
    </main> : screen === 'live' ? <main className="sim-layout">
      <div className="sim-topline"><div><span className="eyebrow">Live exercise</span><h2>{snapshot.airspace.title}</h2></div><div className="session-stats"><div className="stat"><span className="stat-label">Traffic</span><b>{String(snapshot.aircraft.length).padStart(2,'0')}</b></div><div className="stat"><span className="stat-label">Pending</span><b className={snapshot.aircraft.some(a=>a.pendingRequest)?'warning-text':''}>{String(snapshot.aircraft.filter(a=>a.pendingRequest).length).padStart(2,'0')}</b></div><div className="stat"><span className="stat-label">Workload</span><b className={`workload-${snapshot.workload}`}>{snapshot.workload[0].toUpperCase()+snapshot.workload.slice(1)}</b></div></div><div className="sim-controls"><button className="subtle-button" onClick={togglePause}>{simMode === 'live' ? <Pause size={14}/> : <Play size={14}/>} {simMode === 'live' ? 'Pause' : 'Resume'}</button><button className="end-button" onClick={finish}>End session</button></div></div>
      <div className="sim-columns"><section className="radar-panel panel"><div className="panel-heading"><div><span className="panel-kicker">Sector display</span><h3><span className="live-led"/> Radar scope <span className="scope-mode">North up</span></h3></div><div className="scope-range"><label htmlFor="range-selector">Span</label> <select aria-label="Radar span" id="range-selector" value={scopeSpan} onChange={e => setScopeSpan(Number(e.target.value))}>{[10, 20, 40, 80].map(n => <option value={n} key={n}>{n} NM</option>)}</select></div></div><div className="radar-wrap"><canvas ref={canvasRef}/><div className="radar-side-tag">N ↑</div></div><div className="radar-footer"><span><i className="legend-track"/> Active track</span><span><i className="legend-request"/> Request pending</span><span className="radar-simtime"><Clock3 size={12}/> {elapsed}</span></div></section>
      <aside className="traffic-dock"><section className="traffic-panel panel"><div className="panel-heading"><div><span className="panel-kicker">Traffic</span><h3>Flight strips <span className="count-badge">{snapshot.aircraft.length}</span></h3></div></div><div className="strip-list">{snapshot.aircraft.map((aircraft, index) => <button key={aircraft.id} className={`flight-strip ${selected?.id===aircraft.id?'selected':''} ${aircraft.pendingRequest?'has-request':''}`} onClick={() => {engine.selectAircraft(aircraft.id); setSnapshot(engine.getSnapshot());}}><div className="strip-accent"/><div className="strip-main"><div className="strip-row"><b>{aircraft.callsign}</b><span className={`strip-status status-${aircraft.status}`}>{aircraft.status[0].toUpperCase()+aircraft.status.slice(1)}</span></div><div className="strip-data"><span>HDG <b>{pad3(aircraft.headingDeg)}</b></span><span>ALT <b>{Math.round(aircraft.altitudeFt/100).toString().padStart(3,'0')}</b></span><span>SPD <b>{Math.round(aircraft.speedKt)}</b></span></div><div className="strip-target"><span>Target</span><b>{pad3(aircraft.targetHeadingDeg)}° <i>·</i> {Math.round(aircraft.targetAltitudeFt/100)} <i>·</i> {Math.round(aircraft.targetSpeedKt)} kt</b></div>{aircraft.landingRunway && <div className="strip-target">Runway {aircraft.landingRunway} · {aircraft.status === "landed" ? "Landed" : "Cleared to land"}</div>}{aircraft.pendingRequest&&<div className="request-chip"><AlertTriangle size={11}/> {requestLabel(aircraft.pendingRequest)}</div>}</div><span className="strip-index">0{index+1}</span></button>)}</div><div className="selected-card"><span className="panel-kicker">Selected aircraft</span>{selected?<><div className="selected-callsign">{selected.callsign}<span> {selected.id.toUpperCase()}</span></div><div className="selected-detail"><span><Compass size={12}/> {pad3(selected.headingDeg)}°</span><span><ArrowDown size={12}/> {Math.round(selected.altitudeFt).toLocaleString()} ft</span><span><Activity size={12}/> {Math.round(selected.speedKt)} kt</span></div></>:<div className="empty-hint">Select a flight strip to inspect.</div>}</div></section>
      <details className="events-panel panel"><summary className="events-summary"><span><Activity size={14}/> Event timeline</span><span className="event-summary-preview">{events.length} events · {events.at(-1)?.summary ?? 'No events yet'}</span><ChevronRight size={13}/></summary><div className="event-list">{events.slice(-5).reverse().map(event=><div key={event.id} className="event-row"><span className={`event-mark event-${event.source}`}/><span className="event-time">{fmtTime(event.simTimeSec)}</span><span className="event-text">{event.summary}</span></div>)}</div></details></aside>
      <section className="radio-panel panel"><div className="panel-heading"><div><span className="panel-kicker">Radio frequency</span><h3><AudioLines size={17}/> Communications</h3></div><div className="connection-state">Inworld pilots {providerStatus.inworldPilot ? 'configured' : 'not configured'} · voice {providerStatus.inworldTts ? 'configured' : 'not configured'}</div></div><div className="radio-feed" ref={radioFeed} onScroll={e=>{const el=e.currentTarget; followRadio.current=el.scrollHeight-el.scrollTop-el.clientHeight<24;}}>{radio.length===0&&!controllerDraft?<div className="empty-radio"><Radio size={22}/><span>Radio traffic will appear here.</span></div>:radio.map(row=><div key={row.id} className={`radio-row ${row.direction}${speakingId === row.id ? " live-caption" : ""}`} data-dialogue-provider={row.dialogueProvider} data-response-id={row.responseId} title={row.dialogueProvider === "inworld" ? "Inworld Router dialogue" : row.fallbackReason}><div className="radio-timestamp">{fmtTime(row.simTimeSec)}</div><div className="radio-message"><div className="radio-speaker"><span>{row.direction==='inbound'?'IN':'OUT'}</span>{row.speaker}</div><p>{row.text}</p></div><div className="radio-kind">{row.direction==='inbound'?'PILOT':'YOU'}</div></div>)}{controllerDraft && <div className="radio-row outbound live-caption" data-live-controller="true"><div className="radio-timestamp">{elapsed}</div><div className="radio-message"><div className="radio-speaker">Controller · transmitting</div><p>{controllerDraft}</p></div><div className="radio-kind">YOU</div></div>}</div><div className="radio-composer"><div className="composer-hint"><span>PTT shows live text and sends on release · typed commands use Transmit</span><span>{providerStatus.openaiTranscription ? 'OpenAI speech configured' : 'Speech not configured · type instead'}</span></div><form className="command-form" onSubmit={e=>{e.preventDefault(); void sendCommand();}}><button type="button" disabled={!providerStatus.openaiTranscription || (controllerBusy && !micStarting.current && micState!=='recording')} className={`mic-button ${micState==='recording'?'recording':''}`} onMouseDown={startMic} onMouseUp={stopMic} onMouseLeave={stopMic} onTouchStart={startMic} onTouchEnd={stopMic} title={providerStatus.openaiTranscription ? 'OpenAI speech configured' : 'OpenAI speech is not configured'}><Mic size={17}/><span>{micState==='recording'?'Recording':micState==='processing'?'Processing':micState==='unavailable'?'Mic unavailable':providerStatus.openaiTranscription?'Push to talk':'Speech unavailable'}</span></button><input value={command} onChange={e=>setCommand(e.target.value)} placeholder="Type a clearance, e.g. NVA218 descend to 4,000 feet" aria-label="Radio command"/><button type="submit" className="send-button" disabled={controllerBusy} aria-label="Send command"><Send size={16}/><span>Transmit</span></button></form><div className="supported-commands">Quick clearance: <button onClick={()=>setCommand(`${selected?.callsign??'NVA218'} heading 180`)}>Heading</button><button onClick={()=>setCommand(`${selected?.callsign??'NVA218'} descend and maintain 4000 feet`)}>Altitude</button><button onClick={()=>setCommand(`${selected?.callsign??'SKY604'} acknowledge`)}>Acknowledge</button>{selected && selected.status !== "landed" && snapshot.airspace.runways.map(runway => <button key={runway.id} title={`Prepare landing clearance for ${runway.airport} runway ${runway.id}`} onClick={()=>setCommand(`${selected.callsign}, runway ${runway.id}, cleared to land`)}>Land {runway.id}</button>)}</div>{feedback&&<div className={`feedback feedback-${feedback.kind}`}><span>{feedback.kind==='good'?<Check size={13}/>:feedback.kind==='bad'?<X size={13}/>:<CircleHelp size={13}/>}</span>{feedback.text}<button onClick={()=>setFeedback(null)}><X size={12}/></button></div>}</div></section>
      </div>
      <div className="safety-ribbon"><Shield size={13}/> Practice exercise <span>Providers: {providerStatus.mode}</span></div>
    </main> : <main className="debrief-page" tabIndex={0} aria-label="Session debrief"><button type="button" className="subtle-button debrief-home" onClick={() => setScreen("briefing")}>← Back to home</button><div className="briefing-kicker"><span className="eyebrow-line"/> Session debrief <span className="eyebrow-line"/></div><div className="debrief-card"><div className="score-ring"><div><strong>{debrief?.score ?? snapshot.score}</strong><span>Score</span></div></div><span className="eyebrow">{snapshot.airspace.title} · complete</span><h1>Session review</h1><p>{debrief?.summary}</p><div className="debrief-metrics"><div><b>{debrief?.handledRequests ?? 0}<small> / {debrief?.totalRequests ?? 0}</small></b><span>Requests handled</span></div><div><b>{debrief?.commandsAccepted ?? 0}</b><span>Commands accepted</span></div><div><b>{debrief?.commandsRejected ?? 0}</b><span>Commands rejected</span></div><div><b>{fmtTime(debrief?.durationSec ?? 0)}</b><span>Simulation time</span></div></div><section className="evaluation-card"><header><b>Performance review</b><span>{evaluationStatus === 'loading' ? 'OpenAI review in progress' : evaluation?.provider === 'openai' ? 'OpenAI analysis' : evaluation ? 'Local event summary' : 'Preparing review'}</span></header>{evaluationStatus === 'loading' ? <p>Reviewing the event log and radio communications. The session is already complete.</p> : evaluation ? <><p>{evaluation.summary}</p><div className="evaluation-columns"><div><b>Observed strengths</b>{evaluation.strengths.map((item,index)=><p key={`s${index}`}>{item}</p>)}</div><div><b>Points to review</b>{evaluation.improvements.map((item,index)=><p key={`i${index}`}>{item}</p>)}</div></div>{evaluation.phraseologyNotes.length>0&&<div className="evaluation-phraseology"><b>Phraseology notes</b>{evaluation.phraseologyNotes.map((item,index)=><p key={`p${index}`}>{item}</p>)}</div>}</> : null}</section><div className="debrief-events"><span className="panel-kicker">Session record · {debrief?.events.length ?? 0} events</span>{(debrief?.events ?? []).slice(-5).reverse().map(event=><div key={event.id}><span>{fmtTime(event.simTimeSec)}</span>{event.summary}</div>)}</div><button className="primary-cta" onClick={startScenario}><RotateCcw size={16}/> Run again</button></div><div className="debrief-note"><Shield size={14}/> Training metrics are illustrative and are not a validated competency assessment.</div></main>}
    <footer className="app-footer"><span>VECTOR <i>v0.1</i></span><span>Approach workload simulator</span><span>Provider configuration: {providerStatus.mode}</span></footer>
    {settingsOpen && <div className="settings-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setSettingsOpen(false); }}><section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title"><header><div><span className="panel-kicker">Configuration</span><h2 id="settings-title">Settings</h2></div><button className="tiny-icon" onClick={() => setSettingsOpen(false)} aria-label="Close settings"><X size={16}/></button></header><div className="settings-row"><div><b>Inworld pilot dialogue</b><span>Character responses to controller instructions</span></div><strong className={providerStatus.inworldPilot ? 'settings-ok' : 'settings-missing'}>{providerStatus.inworldPilot ? 'Configured' : 'Not configured'}</strong></div><div className="settings-row"><div><b>Inworld speech</b><span>Spoken pilot transmissions</span></div><strong className={providerStatus.inworldTts ? 'settings-ok' : 'settings-missing'}>{providerStatus.inworldTts ? 'Configured' : 'Not configured'}</strong></div><div className="settings-row"><div><b>OpenAI speech recognition</b><span>Required for push-to-talk input</span></div><strong className={providerStatus.openaiTranscription ? 'settings-ok' : 'settings-missing'}>{providerStatus.openaiTranscription ? 'Configured' : 'Not configured'}</strong></div><div className="settings-row"><div><b>OpenAI performance review</b><span>AI review of event log and radio communications</span></div><strong className={providerStatus.openaiEvaluation ? 'settings-ok' : 'settings-missing'}>{providerStatus.openaiEvaluation ? 'Configured' : 'Not configured'}</strong></div><div className="settings-row"><div><b>Microphone</b><span>Choose an input device for push-to-talk</span></div><select value={selectedMicId} onFocus={() => void refreshAudioInputs(true)} onChange={event => { const id = event.target.value; setSelectedMicId(id); if (id) localStorage.setItem("vector-mic-device", id); else localStorage.removeItem("vector-mic-device"); }}><option value="">System default</option>{audioInputs.filter(device => device.deviceId).map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${index + 1}`}</option>)}</select></div><div className="settings-row"><div><b>Radio speech</b><span>Read pilot transmissions aloud</span></div><button className={'settings-toggle ' + (voiceEnabled ? 'on' : '')} onClick={() => setVoiceEnabled(value => !value)}>{voiceEnabled ? 'On' : 'Off'}</button></div><p className="settings-safety">Training simulator. Not certified for real-world aviation use.</p><button className="primary-cta" onClick={() => setSettingsOpen(false)}>Done</button></section></div>}
  </div>;
}


















