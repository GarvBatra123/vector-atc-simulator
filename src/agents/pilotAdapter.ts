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
    const clean = (context.radioOptions?.[0] ?? formatReadback(context)).slice(0, 220);
    return { text: clean, voice: profileFor(context.aircraft.callsign).voice, provider: 'demo' };
  }
}


export function checkInOptions(a: PilotContext['aircraft']): string[] {
  const current = Math.round(a.altitudeFt / 100) * 100;
  const target = a.targetAltitudeFt;
  const prefix = `Vector Approach, ${a.callsign}, `;
  if (current === target) return [prefix + `level ${target} feet.`];
  const trend = target > current ? 'climbing' : 'descending';
  return ['passing', 'leaving'].map(word => prefix + `${word} ${current} feet, ${trend} to ${target} feet.`);
}

export function requestLabel(id: string): string {
  const [kind, detail] = id.split(':');
  switch (kind) {
    case 'lower': return 'Lower altitude · ' + detail + ' ft';
    case 'weather': return 'Weather deviation · HDG ' + detail.padStart(3, '0');
    case 'emergency': return 'Emergency · ' + detail;
    case 'priority': return 'Priority · ' + detail;
    default: return 'Pilot request';
  }
}

export function requestOptions(callsign: string, id: string): string[] {
  const [kind, detail] = id.split(':');
  const prefix = 'Vector Approach, ' + callsign + ', ';
  switch (kind) {
    case 'lower': return [prefix + 'request descent to ' + detail + ' feet.', prefix + 'request lower, ' + detail + ' feet.', prefix + 'request ' + detail + ' feet.'];
    case 'weather': return [prefix + 'request heading ' + detail.padStart(3, '0') + ' to avoid weather.'];
    case 'emergency': return ['Mayday, Mayday, Mayday. ' + prefix + detail + ', request immediate landing.'];
    case 'priority': return [prefix + detail + ', request priority for landing.'];
    default: return [prefix + 'request priority for landing.'];
  }
}
