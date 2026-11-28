import type { PilotContext, PilotReply } from '../shared/contracts';

/**
 * Predictable offline pilot personalities. Provider generated wording can replace
 * the text later, but this adapter never receives an engine handle or mutates state.
 */
export interface PilotAdapter {
  reply(context: PilotContext): Promise<PilotReply>;
}

const styles: Record<string, { voice: string; opening: string[] }> = {
  calm: { voice: 'pilot-calm', opening: ['Roger,', 'Understood,', 'Affirm,'] },
  concise: { voice: 'pilot-concise', opening: ['Copy,', 'Wilco,', 'Roger,'] },
  nervous: { voice: 'pilot-nervous', opening: ['Uh, roger,', 'Understood,', 'Copy,'] },
  senior: { voice: 'pilot-senior', opening: ['Roger that,', 'Affirm,', 'Understood,'] },
};

function stableIndex(value: string, length: number): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  return hash % length;
}

function profileFor(callsign: string) {
  const key = callsign.toLowerCase();
  if (key.includes('604') || key.includes('nerv')) return styles.nervous;
  if (key.includes('218') || key.includes('calm')) return styles.calm;
  if (key.includes('720') || key.includes('sen')) return styles.senior;
  return styles.concise;
}

function formatReadback(context: PilotContext): string {
  const { aircraft, lastControllerMessage } = context;
  const instruction = lastControllerMessage.trim();
  const normalized = instruction.toLowerCase();
  const opening = profileFor(aircraft.callsign).opening[
    stableIndex(`${aircraft.id}:${instruction}`, profileFor(aircraft.callsign).opening.length)
  ];

  const heading = normalized.match(/(?:heading|course)\s+(\d{1,3})/);
  if (heading) return `${opening} ${aircraft.callsign}, heading ${Number(heading[1]) % 360}.`;
  const altitude = normalized.match(/(?:altitude|climb|descend|maintain)\D{0,20}(\d[\d,]*)/);
  if (altitude) return `${opening} ${aircraft.callsign}, altitude ${Number(altitude[1].replaceAll(',', '')).toLocaleString('en-US')} feet.`;
  const speed = normalized.match(/speed\D{0,16}(\d{2,3})/);
  if (speed) return `${opening} ${aircraft.callsign}, speed ${speed[1]} knots.`;
  if (/hold/.test(normalized)) return `${opening} ${aircraft.callsign}, holding as instructed.`;
  if (/clarif|say again|repeat/.test(normalized)) return `${aircraft.callsign}, say again slowly, please.`;
  if (/acknowledg|roger|wilco/.test(normalized)) return `${opening} ${aircraft.callsign}.`;
  return `${aircraft.callsign}, standing by. Please confirm the clearance.`;
}

export class DemoPilotAdapter implements PilotAdapter {
  async reply(context: PilotContext): Promise<PilotReply> {
    const clean = formatReadback(context).slice(0, 220);
    return { text: clean, voice: profileFor(context.aircraft.callsign).voice, provider: 'demo' };
  }
}

/** Builds a short unsolicited transmission for deterministic scenario triggers. */
export function demoPilotRequest(context: PilotContext, kind: 'traffic' | 'weather' | 'priority' = 'traffic'): PilotReply {
  const { callsign } = context.aircraft;
  const text = kind === 'priority'
    ? `${callsign}, requesting priority handling due to a fictional onboard issue.`
    : kind === 'weather'
      ? `${callsign}, requesting a small deviation around simulated weather.`
      : `${callsign}, requesting further descent when able.`;
  return { text, voice: profileFor(callsign).voice, provider: 'demo' };
}
