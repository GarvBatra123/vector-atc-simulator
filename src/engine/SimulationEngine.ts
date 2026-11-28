import type { Aircraft, CommandAction, CommandResult, Debrief, SimEvent, SimSnapshot, SimulationDifficulty } from '../shared/contracts';
import { approachScenario, type ScenarioDefinition } from '../scenarios/approach.ts';

const FIXED_STEP = 0.1;
const MAX_FRAME_DELTA = 0.5;
const MAX_HEADING_RATE = 3.2; // degrees per second; intentionally simplified
const MAX_ALTITUDE_RATE = 900; // feet per minute; intentionally simplified
const MAX_SPEED_RATE = 2.5; // knots per second
// Deliberately simplified training-only separation trigger, not a real-world standard.
const COLLISION_DISTANCE_NM = 0.5;
const COLLISION_VERTICAL_SEPARATION_FT = 1000;
const PILOT_CHECK_INS = [
  { atSec: 6, aircraftId: 'ac-218' },
  { atSec: 24, aircraftId: 'ac-732' },
  { atSec: 36, aircraftId: 'ac-411' },
] as const;
const DIFFICULTY_PACING = {
  beginner: { firstRequest: 30, interval: 65, workloadAtSec: 60 },
  standard: { firstRequest: 12, interval: 47, workloadAtSec: 35 },
  advanced: { firstRequest: 8, interval: 33, workloadAtSec: 20 },
};
const EMERGENCIES = ['smoke in the cabin', 'an engine failure', 'a cargo fire warning', 'loss of cabin pressure'];
const PRIORITIES = ['a hydraulic system indication', 'a sick passenger', 'a flight control indication'];
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const wrapHeading = (v: number) => ((v % 360) + 360) % 360;

/** Deterministic local simulation. Not certified separation or flight logic. */
export class SimulationEngine {
  private readonly scenario: ScenarioDefinition;
  private aircraft: Aircraft[] = [];
  private events: SimEvent[] = [];
  private running = false;
  private simTimeSec = 0;
  private accumulator = 0;
  private selectedAircraftId: string | null = null;
  private handledRequests = 0;
  private totalRequests = 0;
  private accepted = 0;
  private rejected = 0;
  private nextRequestSec = 0;
  private requestIndex = 0;
  private runSeed = 0;
  private workloadRaised = false;
  private triggeredCheckIns = new Set<string>();
  private finished = false;
  private difficulty: SimulationDifficulty = 'standard';
  private endReason: 'completed' | 'collision' | 'ground-impact' | null = null;

  constructor(scenario: ScenarioDefinition = approachScenario) { this.scenario = scenario; }

  start(
    scenarioId = this.scenario.id,
    seed = 1,
    difficulty: SimulationDifficulty = 'standard',
    config: { aircraftCount?: number; emergencyCount?: number } = {},
  ): SimSnapshot {
    if (scenarioId !== this.scenario.id) throw new RangeError(`Unknown scenario: ${scenarioId}`);
    if (!Object.hasOwn(DIFFICULTY_PACING, difficulty)) throw new RangeError(`Unknown difficulty: ${difficulty}`);
    this.difficulty = difficulty;
    const aircraftCount = Math.max(1, Math.min(this.scenario.aircraft.length, Math.floor(config.aircraftCount ?? this.scenario.aircraft.length)));
    const emergencyCount = Math.max(0, Math.min(aircraftCount, Math.floor(config.emergencyCount ?? 0)));
    this.aircraft = this.scenario.aircraft.slice(0, aircraftCount).map((a, index) => ({
      ...a,
      ...(index < emergencyCount ? { status: 'emergency' as const } : {}),
    }));
    this.events = []; this.simTimeSec = 0; this.accumulator = 0;
    this.selectedAircraftId = null; this.handledRequests = 0; this.totalRequests = 0;
    this.accepted = 0; this.rejected = 0; this.runSeed = seed >>> 0;
    this.nextRequestSec = DIFFICULTY_PACING[difficulty].firstRequest; this.requestIndex = 0;
    this.workloadRaised = false; this.triggeredCheckIns.clear(); this.finished = false; this.running = true; this.endReason = null;
    this.emit('scenario-started', 'system', `Started ${this.scenario.title}.`);
    this.aircraft.slice(0, emergencyCount).forEach((aircraft, index) => {
      const reason = EMERGENCIES[(this.runSeed + index) % EMERGENCIES.length];
      this.issueRequest(aircraft, 'emergency:' + reason, 'reports ' + reason + ' and requests immediate landing.');
    });
    return this.getSnapshot();
  }

  getDifficulty(): SimulationDifficulty { return this.difficulty; }

  pause(): void { if (this.running) { this.running = false; this.emit('paused', 'system', 'Simulation paused.'); } }
  resume(): void { if (!this.running && !this.finished) { this.running = true; this.emit('resumed', 'system', 'Simulation resumed.'); } }

  tick(deltaSeconds: number): SimSnapshot {
    if (!this.running || !Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return this.getSnapshot();
    this.accumulator += Math.min(deltaSeconds, MAX_FRAME_DELTA);
    while (this.accumulator >= FIXED_STEP && this.running) {
      const remaining = this.scenario.durationSec - this.simTimeSec;
      if (remaining <= 0) { this.finish(); break; }
      const stepSeconds = Math.min(FIXED_STEP, remaining);
      this.step(stepSeconds);
      this.accumulator -= FIXED_STEP;
    }
    return this.getSnapshot();
  }

  selectAircraft(aircraftId: string | null): void {
    this.selectedAircraftId = aircraftId && this.aircraft.some(a => a.id === aircraftId) ? aircraftId : null;
  }

  applyCommand(action: CommandAction): CommandResult {
    if (!action || typeof action !== 'object' || typeof action.aircraftId !== 'string' || typeof action.type !== 'string') {
      this.rejected++;
      this.emit('command-rejected', 'controller', 'Invalid command format.');
      return { status: 'rejected', message: 'Invalid command format.', reason: 'Invalid command format.' };
    }
    const aircraft = this.aircraft.find(a => a.id === action.aircraftId);
    if (!aircraft) return this.reject(action, 'Unknown aircraft.');
    if (!this.running) return this.reject(action, 'Simulation is paused or finished.');
    if (action.type === 'set-heading') {
      if (!Number.isFinite(action.headingDeg) || action.headingDeg < 0 || action.headingDeg > 360) return this.reject(action, 'Heading must be between 0 and 360 degrees.');
      aircraft.targetHeadingDeg = wrapHeading(action.headingDeg); this.acceptedAction(action, aircraft, `Heading set to ${aircraft.targetHeadingDeg}.`);
    } else if (action.type === 'set-altitude') {
      if (!Number.isFinite(action.altitudeFt) || action.altitudeFt < 1000 || action.altitudeFt > 12000) return this.reject(action, 'Altitude must be between 1,000 and 12,000 feet.');
      aircraft.targetAltitudeFt = action.altitudeFt; this.acceptedAction(action, aircraft, `Altitude set to ${action.altitudeFt} feet.`);
    } else if (action.type === 'set-speed') {
      if (!Number.isFinite(action.speedKt) || action.speedKt < 120 || action.speedKt > 300) return this.reject(action, 'Speed must be between 120 and 300 knots.');
      aircraft.targetSpeedKt = action.speedKt; this.acceptedAction(action, aircraft, `Speed set to ${action.speedKt} knots.`);
    } else if (action.type === 'hold') {
      if (typeof action.fixId !== 'string' || action.fixId.length === 0) return this.reject(action, 'A fictional fix name is required.');
      const fix = this.scenario.fixes[action.fixId.toUpperCase()];
      if (!fix) return this.reject(action, 'That fictional fix is not in this scenario.');
      aircraft.status = 'holding'; aircraft.targetHeadingDeg = wrapHeading(Math.atan2(fix.xNm - aircraft.xNm, fix.yNm - aircraft.yNm) * 180 / Math.PI);
      this.acceptedAction(action, aircraft, `Hold at ${action.fixId.toUpperCase()}.`);
    } else if (action.type === 'approve-request' || action.type === 'deny-request') {
      if (!aircraft.pendingRequest) return this.reject(action, 'This aircraft has no pending request.');
      const [kind, value] = aircraft.pendingRequest.split(':');
      if (action.type === 'approve-request') {
        if (kind === 'lower') aircraft.targetAltitudeFt = Number(value);
        if (kind === 'weather') aircraft.targetHeadingDeg = Number(value);
      }
      this.resolveRequest(aircraft);
      this.acceptedAction(action, aircraft, action.type === 'approve-request' ? 'Request approved.' : 'Request denied.');
    } else if (action.type === 'acknowledge') {
      if (!aircraft.pendingRequest) return this.reject(action, 'This aircraft has no pending request.');
      if (/^(lower|weather):/.test(aircraft.pendingRequest)) return this.reject(action, 'Approve, deny, or issue the requested clearance.');
      this.resolveRequest(aircraft);
      this.acceptedAction(action, aircraft, 'Request acknowledged.');
    } else if (action.type === 'request-clarification') {
      if (!aircraft.pendingRequest) return this.reject(action, 'No pending request to clarify.');
      this.emit('clarification-requested', 'controller', `Controller requested clarification from ${aircraft.callsign}.`, aircraft.id);
      return { status: 'clarification-needed', action, message: `${aircraft.callsign}: please clarify your request.` };
    } else {
      return this.reject(action, 'Unsupported command type.');
    }
    if ((action.type === 'set-altitude' && aircraft.pendingRequest === 'lower:' + action.altitudeFt) ||
        (action.type === 'set-heading' && aircraft.pendingRequest === 'weather:' + aircraft.targetHeadingDeg)) {
      this.resolveRequest(aircraft);
    }
    return { status: 'accepted', action, message: `${aircraft.callsign}: ${this.describe(action)}. Pilot readback pending.` };
  }

  getSnapshot(): SimSnapshot {
    return { scenarioId: this.scenario.id, running: this.running, simTimeSec: this.simTimeSec,
      aircraft: this.aircraft.map(a => ({ ...a })), selectedAircraftId: this.selectedAircraftId,
      workload: this.workload(), score: this.score() };
  }

  getEvents(sinceEventId?: string): SimEvent[] {
    const from = sinceEventId ? Math.max(0, this.events.findIndex(e => e.id === sinceEventId) + 1) : 0;
    return this.events.slice(from).map(e => ({ ...e, data: e.data ? { ...e.data } : undefined }));
  }

  finish(): Debrief {
    if (!this.finished) { this.running = false; this.finished = true; this.endReason ??= 'completed'; this.emit('scenario-finished', 'system', 'Scenario completed.'); }
    const events = this.getEvents();
    return { score: this.score(), durationSec: this.simTimeSec, handledRequests: this.handledRequests,
      totalRequests: this.totalRequests, commandsAccepted: this.accepted, commandsRejected: this.rejected,
      events, summary: this.endReason === 'collision'
        ? 'Simulation ended: aircraft collision detected. Review the traffic conflict in the event record.'
        : this.endReason === 'ground-impact'
          ? 'Simulation ended: aircraft ground impact detected. Review the event record.'
          : this.totalRequests === 0 ? 'Scenario ended before a pilot request was triggered.' : `${this.handledRequests} of ${this.totalRequests} pilot requests handled.` };
  }

  private step(dt: number): void {
    this.simTimeSec = Math.round((this.simTimeSec + dt) * 10) / 10;
    for (const a of this.aircraft) {
      const turn = ((a.targetHeadingDeg - a.headingDeg + 540) % 360) - 180;
      a.headingDeg = wrapHeading(a.headingDeg + clamp(turn, -MAX_HEADING_RATE * dt, MAX_HEADING_RATE * dt));
      a.altitudeFt += clamp(a.targetAltitudeFt - a.altitudeFt, -MAX_ALTITUDE_RATE / 60 * dt, MAX_ALTITUDE_RATE / 60 * dt);
      a.speedKt += clamp(a.targetSpeedKt - a.speedKt, -MAX_SPEED_RATE * dt, MAX_SPEED_RATE * dt);
      const radians = a.headingDeg * Math.PI / 180;
      const nm = a.speedKt / 3600 * dt;
      a.xNm = clamp(a.xNm + Math.sin(radians) * nm, 0, 40);
      a.yNm = clamp(a.yNm + Math.cos(radians) * nm, 0, 40);
      if (a.altitudeFt <= 0) {
        a.altitudeFt = 0;
        this.endReason = 'ground-impact';
        this.emit('ground-impact', 'scenario', `${a.callsign} reached ground level. Simulation ended.`, a.id, { altitudeFt: 0 });
        this.terminateAfterIncident();
        return;
      }
    }
    // Horizontal proximity alone is not enough: vertically separated aircraft
    // at the same map position do not trigger a collision.
    for (let i = 0; i < this.aircraft.length; i++) {
      for (let j = i + 1; j < this.aircraft.length; j++) {
        const first = this.aircraft[i]; const second = this.aircraft[j];
        const horizontalDistanceNm = Math.hypot(first.xNm - second.xNm, first.yNm - second.yNm);
        const verticalSeparationFt = Math.abs(first.altitudeFt - second.altitudeFt);
        if (horizontalDistanceNm < COLLISION_DISTANCE_NM && verticalSeparationFt < COLLISION_VERTICAL_SEPARATION_FT) {
          this.endReason = 'collision';
          this.emit('collision', 'scenario', `${first.callsign} and ${second.callsign} collided. Simulation ended.`, first.id, {
            otherAircraftId: second.id, horizontalDistanceNm: Number(horizontalDistanceNm.toFixed(2)), verticalSeparationFt: Math.round(verticalSeparationFt),
          });
          this.terminateAfterIncident();
          return;
        }
      }
    }
    for (const checkIn of PILOT_CHECK_INS) {
      if (this.simTimeSec < checkIn.atSec || this.triggeredCheckIns.has(checkIn.aircraftId)) continue;
      this.triggeredCheckIns.add(checkIn.aircraftId);
      const a = this.aircraft.find(candidate => candidate.id === checkIn.aircraftId);
      if (a && a.status !== 'emergency') this.emit('pilot-check-in', 'pilot', `${a.callsign} checking in, inbound in the assigned sector.`, a.id, { pilotId: a.pilotId, interaction: 'check-in' });
    }
    const pacing = DIFFICULTY_PACING[this.difficulty];
    if (this.simTimeSec >= this.nextRequestSec) {
      this.nextRequestSec += pacing.interval;
      this.scheduleRequest();
    }
    if (!this.workloadRaised && this.simTimeSec >= pacing.workloadAtSec) {
      this.workloadRaised = true; this.emit('workload-increased', 'scenario', `Traffic workload increased at ${this.difficulty} difficulty: monitor outstanding requests.`);
    }
    if (this.simTimeSec >= this.scenario.durationSec) {
      this.simTimeSec = this.scenario.durationSec;
      this.finish();
    }
  }

  private terminateAfterIncident(): void {
    this.running = false;
    this.finished = true;
    this.emit('scenario-finished', 'system', this.endReason === 'collision' ? 'Scenario terminated after collision.' : 'Scenario terminated after ground impact.');
  }

  private workload(): SimSnapshot['workload'] {
    if (this.aircraft.some(a => a.status === 'emergency') || this.totalRequests - this.handledRequests >= 2 || this.simTimeSec >= DIFFICULTY_PACING[this.difficulty].workloadAtSec) return 'high';
    if (this.totalRequests > 0 || this.aircraft.length >= 3) return 'medium';
    return 'low';
  }
  private score(): number {
    // Transparent demo bookkeeping only: 30 points per outstanding pilot request,
    // 5 per rejected command. It is not an aviation competency assessment.
    const outstandingRequests = Math.max(0, this.totalRequests - this.handledRequests);
    return clamp(100 - 30 * outstandingRequests - 5 * this.rejected, 0, 100);
  }
  private describe(action: CommandAction): string {
    switch (action.type) {
      case 'set-heading': return `turn heading ${action.headingDeg}`;
      case 'set-altitude': return `descend or climb to ${action.altitudeFt} feet`;
      case 'set-speed': return `maintain ${action.speedKt} knots`;
      case 'hold': return `hold at ${action.fixId}`;
      case 'approve-request': return 'request approved';
      case 'deny-request': return 'request denied';
      case 'acknowledge': return 'request acknowledged';
      case 'request-clarification': return 'clarification requested';
    }
  }
  private acceptedAction(action: CommandAction, a: Aircraft, summary: string): void {
    this.accepted++; this.emit('command-accepted', 'controller', `${a.callsign}: ${summary}`, a.id, { command: action.type });
  }
  private scheduleRequest(): void {
    const available = this.aircraft.filter(a => !a.pendingRequest && a.status !== 'emergency');
    if (!available.length) return;
    const index = this.requestIndex++;
    const a = available[(this.runSeed + index) % available.length];
    // Start with a routine request. Rotate through both routine types and priority traffic.
    const kind = (index + this.runSeed % 2) % 3;
    const lower = Math.floor((Math.min(a.altitudeFt, a.targetAltitudeFt) - 1) / 1000) * 1000;
    if (kind === 0 && lower >= 1000) {
      this.issueRequest(a, 'lower:' + lower, 'requests descent to ' + lower + ' feet.');
    } else if (kind === 2) {
      const reason = PRIORITIES[(this.runSeed + index) % PRIORITIES.length];
      this.issueRequest(a, 'priority:' + reason, 'requests priority for landing due to ' + reason + '.');
    } else {
      const offset = (this.runSeed + index) % 2 ? 20 : -20;
      const heading = wrapHeading(Math.round(a.targetHeadingDeg / 5) * 5 + offset);
      this.issueRequest(a, 'weather:' + heading, 'requests heading ' + String(heading).padStart(3, '0') + ' to avoid weather.');
    }
  }

  private resolveRequest(a: Aircraft): void {
    a.pendingRequest = null;
    this.handledRequests++;
  }

  private issueRequest(a: Aircraft, requestId: string, message: string): void {
    this.totalRequests++;
    a.pendingRequest = requestId;
    this.emit('pilot-request', 'pilot', a.callsign + ' ' + message, a.id, { requestId });
  }
  private reject(action: CommandAction, reason: string): CommandResult {
    this.rejected++; this.emit('command-rejected', 'controller', reason, action.aircraftId, { command: action.type });
    return { status: 'rejected', action, message: reason, reason };
  }
  private emit(type: string, source: SimEvent['source'], summary: string, aircraftId?: string, data?: SimEvent['data']): void {
    this.events.push({ id: `evt-${this.events.length + 1}`, simTimeSec: this.simTimeSec, type, source, summary, ...(aircraftId ? { aircraftId } : {}), ...(data ? { data } : {}) });
  }
}
