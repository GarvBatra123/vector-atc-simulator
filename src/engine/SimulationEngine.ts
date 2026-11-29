import type { Aircraft, CommandAction, CommandResult, Debrief, SimEvent, SimSnapshot, SimulationDifficulty } from '../shared/contracts';
import { approachScenario, type ScenarioDefinition } from '../scenarios/approach.ts';

import { AIRSPACE_CATALOG, DEFAULT_AIRSPACE, runwayPosition, type AirspaceSector, type SectorRunway } from '../scenarios/airspace.ts';

interface LandingGuidance { runway: SectorRunway; lateral: boolean; vertical: boolean }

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
  private airspace: AirspaceSector;
  private guidance = new Map<string, LandingGuidance>();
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

  constructor(scenario: ScenarioDefinition = approachScenario) { this.scenario = scenario; this.airspace = scenario.airspace ?? DEFAULT_AIRSPACE; }

  start(
    scenarioId = this.scenario.id,
    seed = 1,
    difficulty: SimulationDifficulty = 'standard',
    config: { aircraftCount?: number; emergencyCount?: number; landingPractice?: boolean; airspaceId?: string } = {},
  ): SimSnapshot {
    if (scenarioId !== this.scenario.id) throw new RangeError(`Unknown scenario: ${scenarioId}`);
    if (!Object.hasOwn(DIFFICULTY_PACING, difficulty)) throw new RangeError(`Unknown difficulty: ${difficulty}`);
    const base = this.scenario.airspace ?? DEFAULT_AIRSPACE;
    const sector = !config.airspaceId || config.airspaceId === base.id ? base : AIRSPACE_CATALOG.find(item => item.id === config.airspaceId);
    if (!sector) throw new RangeError('Unknown airspace: ' + config.airspaceId);
    const practiceRunway = sector.runways.find(runway => runway.id === sector.practiceRunwayId);
    if (config.landingPractice && !practiceRunway) throw new RangeError('Airspace has no practice runway.');
    this.airspace = sector;
    this.difficulty = difficulty;
    const aircraftCount = Math.max(1, Math.min(this.scenario.aircraft.length, Math.floor(config.aircraftCount ?? this.scenario.aircraft.length)));
    const emergencyCount = Math.max(0, Math.min(aircraftCount, Math.floor(config.emergencyCount ?? 0)));
    this.aircraft = this.scenario.aircraft.slice(0, aircraftCount).map((a, index) => ({
      ...a,
      ...(index < emergencyCount ? { status: 'emergency' as const } : {}),
    }));
    this.guidance.clear();
    if (config.landingPractice && practiceRunway && this.aircraft[0]) {
      const runway = practiceRunway;
      const bearing = runway.headingDeg * Math.PI / 180;
      Object.assign(this.aircraft[0], { xNm: runway.threshold.xNm - 4.5 * Math.sin(bearing), yNm: runway.threshold.yNm - 4.5 * Math.cos(bearing),
        headingDeg: runway.headingDeg, targetHeadingDeg: runway.headingDeg, altitudeFt: 1200, targetAltitudeFt: 1200,
        speedKt: 145, targetSpeedKt: 145 });
    }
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
    if (aircraft.status === 'landed') return this.reject(action, 'Aircraft has already landed.');
    const guidance = this.guidance.get(aircraft.id);
    if (action.type === 'clear-to-land') {
      const runway = this.airspace.runways.find(r => r.id === action.runwayId);
      if (!runway) return this.reject(action, 'Unknown landing runway.');
      this.guidance.set(aircraft.id, { runway, lateral: true, vertical: true });
      aircraft.landingRunway = runway.id;
      aircraft.status = 'approach';
      aircraft.targetSpeedKt = 145;
      if (aircraft.pendingRequest?.match(/^(emergency|priority):/)) this.resolveRequest(aircraft);
      this.acceptedAction(action, aircraft, `Cleared to land runway ${runway.id}, ${runway.airport}.`);
    } else if (action.type === 'set-heading') {
      if (!Number.isFinite(action.headingDeg) || action.headingDeg < 0 || action.headingDeg > 360) return this.reject(action, 'Heading must be between 0 and 360 degrees.');
      if (guidance) guidance.lateral = false;
      aircraft.targetHeadingDeg = wrapHeading(action.headingDeg); this.acceptedAction(action, aircraft, `Heading set to ${aircraft.targetHeadingDeg}.`);
    } else if (action.type === 'set-altitude') {
      if (!Number.isFinite(action.altitudeFt) || action.altitudeFt < 0 || action.altitudeFt > 12000) return this.reject(action, 'Altitude must be between 0 and 12,000 feet.');
      if (guidance) guidance.vertical = false;
      aircraft.targetAltitudeFt = action.altitudeFt; this.acceptedAction(action, aircraft, `Altitude set to ${action.altitudeFt} feet.`);
    } else if (action.type === 'set-speed') {
      if (!Number.isFinite(action.speedKt) || action.speedKt < 120 || action.speedKt > 300) return this.reject(action, 'Speed must be between 120 and 300 knots.');
      aircraft.targetSpeedKt = action.speedKt; this.acceptedAction(action, aircraft, `Speed set to ${action.speedKt} knots.`);
    } else if (action.type === 'hold') {
      if (typeof action.fixId !== 'string' || action.fixId.length === 0) return this.reject(action, 'A fictional fix name is required.');
      const fixes = this.airspace.fixes ?? (this.scenario.airspace ? {} : this.scenario.fixes);
      const fix = fixes[action.fixId.toUpperCase()];
      if (!fix) return this.reject(action, 'That fictional fix is not in this scenario.');
      this.guidance.delete(aircraft.id);
      delete aircraft.landingRunway;
      aircraft.status = 'holding'; aircraft.targetHeadingDeg = wrapHeading(Math.atan2(fix.xNm - aircraft.xNm, fix.yNm - aircraft.yNm) * 180 / Math.PI);
      this.acceptedAction(action, aircraft, `Hold at ${action.fixId.toUpperCase()}.`);
    } else if (action.type === 'approve-request' || action.type === 'deny-request') {
      if (!aircraft.pendingRequest) return this.reject(action, 'This aircraft has no pending request.');
      const [kind, value] = aircraft.pendingRequest.split(':');
      if (action.type === 'approve-request') {
        if (kind === 'lower') { if (guidance) guidance.vertical = false; aircraft.targetAltitudeFt = Number(value); }
        if (kind === 'weather') { if (guidance) guidance.lateral = false; aircraft.targetHeadingDeg = Number(value); }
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
    return { airspace: this.airspace, scenarioId: this.scenario.id, running: this.running, simTimeSec: this.simTimeSec,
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
          ? events.find(e => e.type === 'ground-impact')?.summary ?? 'Simulation ended after ground impact.'
          : this.aircraft.every(a => a.status === 'landed') ? 'All aircraft landed.' : this.totalRequests === 0 ? 'Scenario ended before a pilot request was triggered.' : `${this.handledRequests} of ${this.totalRequests} pilot requests handled.` };
  }

  private step(dt: number): void {
    this.simTimeSec = Math.round((this.simTimeSec + dt) * 10) / 10;
    for (const a of this.aircraft) {
      if (a.status === 'landed') continue;
      const guidance = this.guidance.get(a.id);
      if (guidance) this.updateApproach(a, guidance);
      const before = { xNm: a.xNm, yNm: a.yNm, altitudeFt: a.altitudeFt };
      const turn = ((a.targetHeadingDeg - a.headingDeg + 540) % 360) - 180;
      a.headingDeg = wrapHeading(a.headingDeg + clamp(turn, -MAX_HEADING_RATE * dt, MAX_HEADING_RATE * dt));
      a.altitudeFt += clamp(a.targetAltitudeFt - a.altitudeFt, -MAX_ALTITUDE_RATE / 60 * dt, MAX_ALTITUDE_RATE / 60 * dt);
      a.speedKt += clamp(a.targetSpeedKt - a.speedKt, -MAX_SPEED_RATE * dt, MAX_SPEED_RATE * dt);
      const radians = a.headingDeg * Math.PI / 180;
      const nm = a.speedKt / 3600 * dt;
      a.xNm = clamp(a.xNm + Math.sin(radians) * nm, 0, 40);
      a.yNm = clamp(a.yNm + Math.cos(radians) * nm, 0, 40);
      if (a.altitudeFt <= 0) {
        // Find the point of contact inside the step, including a descent that reached its target early.
        const fraction = clamp(before.altitudeFt / (MAX_ALTITUDE_RATE / 60 * dt), 0, 1);
        a.xNm = before.xNm + (a.xNm - before.xNm) * fraction;
        a.yNm = before.yNm + (a.yNm - before.yNm) * fraction;
        a.altitudeFt = 0;
        if (!this.touchdown(a, guidance?.runway)) return;
      }
    }
    if (this.aircraft.length && this.aircraft.every(a => a.status === 'landed')) { this.finish(); return; }
    // Horizontal proximity alone is not enough: vertically separated aircraft
    // at the same map position do not trigger a collision.
    for (let i = 0; i < this.aircraft.length; i++) {
      for (let j = i + 1; j < this.aircraft.length; j++) {
        const first = this.aircraft[i]; const second = this.aircraft[j];
        if (first.status === 'landed' || second.status === 'landed') continue;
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
      if (a && a.status !== 'emergency' && a.status !== 'landed' && !a.landingRunway) this.emit('pilot-check-in', 'pilot', `${a.callsign} checking in, inbound in the assigned sector.`, a.id, { pilotId: a.pilotId, interaction: 'check-in' });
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

  private updateApproach(a: Aircraft, guidance: LandingGuidance): void {
    const { runway } = guidance;
    const { along, cross } = runwayPosition(a, runway);
    const onFinal = Math.abs(cross) < 0.15 && along >= -7 &&
      Math.abs(((a.headingDeg - runway.headingDeg + 540) % 360) - 180) < 15;
    if (guidance.lateral) {
      const radians = runway.headingDeg * Math.PI / 180;
      // Join from an approach fix, then steer down the extended centreline.
      const intercept = along < -0.5 && Math.abs(cross) < Math.max(0.3, -along / 2);
      const aim = intercept || onFinal ? along + 0.7 : -4;
      const dx = runway.threshold.xNm + aim * Math.sin(radians) - a.xNm;
      const dy = runway.threshold.yNm + aim * Math.cos(radians) - a.yNm;
      a.targetHeadingDeg = wrapHeading(Math.atan2(dx, dy) * 180 / Math.PI);
    }
    if (onFinal && guidance.vertical) {
      // Level until the simulated descent path begins. Aim 0.15 NM inside the runway.
      a.targetAltitudeFt = Math.max(0, Math.min(a.altitudeFt, (0.15 - along) * 300));
    }
  }

  private touchdown(a: Aircraft, runway?: SectorRunway): boolean {
    let reason = 'outside a cleared runway';
    if (runway) {
      const { along, cross, length } = runwayPosition(a, runway);
      const aligned = Math.abs(((a.headingDeg - runway.headingDeg + 540) % 360) - 180) <= 15;
      if (along >= 0 && along <= length && Math.abs(cross) <= runway.widthNm / 2 && aligned && a.speedKt <= 180) {
        a.status = 'landed';
        a.speedKt = a.targetSpeedKt = a.targetAltitudeFt = 0;
        a.pendingRequest = null;
        this.guidance.delete(a.id);
        this.emit('aircraft-landed', 'scenario', `${a.callsign} landed on runway ${runway.id} at ${runway.airport}.`, a.id, { runway: runway.id });
        return true;
      }
      reason = along < 0 ? 'short of runway ' + runway.id : along > length ? 'beyond runway ' + runway.id :
        Math.abs(cross) > runway.widthNm / 2 ? 'beside runway ' + runway.id : 'with unsafe alignment or speed on runway ' + runway.id;
    }
    this.endReason = 'ground-impact';
    this.emit('ground-impact', 'scenario', `${a.callsign} struck the ground ${reason}. Simulation ended.`, a.id,
      { runway: runway?.id ?? null, reason, altitudeFt: 0, xNm: a.xNm, yNm: a.yNm });
    this.terminateAfterIncident();
    return false;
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
    if (this.endReason === 'ground-impact' || this.endReason === 'collision') return 0;
    // Transparent demo bookkeeping only: 30 points per outstanding pilot request,
    // 5 per rejected command. It is not an aviation competency assessment.
    const outstandingRequests = Math.max(0, this.totalRequests - this.handledRequests);
    return clamp(100 - 30 * outstandingRequests - 5 * this.rejected, 0, 100);
  }
  private describe(action: CommandAction): string {
    switch (action.type) {
      case 'clear-to-land': return `cleared to land runway ${action.runwayId}`;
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
    const available = this.aircraft.filter(a => !a.pendingRequest && a.status !== 'emergency' && a.status !== 'landed' && !a.landingRunway);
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
