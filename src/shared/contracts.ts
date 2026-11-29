import type { AirspaceSector } from '../scenarios/airspace';
export type AircraftStatus = 'arriving' | 'approach' | 'holding' | 'landed' | 'emergency';
export type SimulationDifficulty = 'beginner' | 'standard' | 'advanced';
export interface Aircraft { landingRunway?:string; id:string; callsign:string; xNm:number; yNm:number; headingDeg:number; altitudeFt:number; speedKt:number; targetHeadingDeg:number; targetAltitudeFt:number; targetSpeedKt:number; status:AircraftStatus; priority:number; pilotId:string; pendingRequest:string|null; }
export interface SimSnapshot { airspace:AirspaceSector; scenarioId:string; running:boolean; simTimeSec:number; aircraft:Aircraft[]; selectedAircraftId:string|null; workload:'low'|'medium'|'high'; score:number; }
export type CommandAction =
 | { type:'clear-to-land'; aircraftId:string; runwayId:string }
 | { type:'set-heading'; aircraftId:string; headingDeg:number }
 | { type:'set-altitude'; aircraftId:string; altitudeFt:number }
 | { type:'set-speed'; aircraftId:string; speedKt:number }
 | { type:'hold'; aircraftId:string; fixId:string }
 | { type:'acknowledge'|'request-clarification'|'approve-request'|'deny-request'; aircraftId:string };
export interface CommandResult { status:'accepted'|'rejected'|'clarification-needed'; action?:CommandAction; message:string; reason?:string; }
export interface SimEvent { id:string; simTimeSec:number; type:string; aircraftId?:string; source:'controller'|'pilot'|'scenario'|'system'; summary:string; data?:Record<string,string|number|boolean|null>; }
export interface RadioMessage { dialogueProvider?:PilotReply["provider"]; responseId?:string; fallbackReason?:string; id:string; simTimeSec:number; speaker:string; aircraftId?:string; direction:'inbound'|'outbound'; text:string; audioState:'none'|'queued'|'playing'|'done'|'failed'; }
export interface Debrief { score:number; durationSec:number; handledRequests:number; totalRequests:number; commandsAccepted:number; commandsRejected:number; events:SimEvent[]; summary:string; }
export interface PerformanceEvaluation { summary:string; strengths:string[]; improvements:string[]; phraseologyNotes:string[]; score:number; provider:'openai'|'local'; }
export interface PilotContext { acceptedReadback?:string; radioOptions?:string[]; aircraft:Aircraft; scenarioFacts:string[]; objective:string; lastControllerMessage:string; }
export interface PilotReply { responseId?:string; fallbackReason?:string; text:string; voice?:string; provider:'demo'|'inworld'; }
export interface CommandCandidate { status:'accepted'|'clarification-needed'|'rejected'; action?:CommandAction; message:string; }
export type VoiceState='idle'|'recording'|'processing'|'error';
export interface RequestIntentContext {
  transcript: string; callsign: string; pendingRequest: string; targetHeadingDeg: number; targetAltitudeFt: number;
}
export type RequestIntent = 'approve' | 'deny' | 'clarify';
export interface CaptionWord { word:string; startSeconds:number; }
export interface VectorBridge {
  interpretRequest(context: RequestIntentContext): Promise<RequestIntent>;
  pilotReply(context:PilotContext):Promise<PilotReply>;
  speak(text:string, voice?:string):Promise<{audioBase64:string;mimeType:string;captionWords?:CaptionWord[]}|null>;
  transcribe(audioBase64:string,mimeType:string):Promise<string>;
  createTranscriptionSecret():Promise<{sessionId:string;clientSecret:string}>;
  evaluatePerformance(debrief:Debrief, communications:RadioMessage[]):Promise<PerformanceEvaluation>;
  getProviderStatus():Promise<{inworldTts:boolean; inworldPilot:boolean; openaiTranscription:boolean; openaiEvaluation:boolean; mode:'demo'|'inworld'|'mixed'}>;
}
declare global { interface Window { vectorBridge?:VectorBridge } }
