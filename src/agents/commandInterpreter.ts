import type { Aircraft, CommandAction, CommandCandidate, SimSnapshot } from '../shared/contracts';

const KNOWN_FIXES = new Set(['NOVA', 'KILO', 'ORBIT']);
const PHONETIC: Record<string, string> = { A:'alpha',B:'bravo',C:'charlie',D:'delta',E:'echo',F:'foxtrot',G:'golf',H:'hotel',I:'india',J:'juliett',K:'kilo',L:'lima',M:'mike',N:'november',O:'oscar',P:'papa',Q:'quebec',R:'romeo',S:'sierra',T:'tango',U:'uniform',V:'victor',W:'whiskey',X:'x-ray',Y:'yankee',Z:'zulu' };
const SPOKEN_DIGITS: Record<string, string[]> = {
  '0':['zero','oh'], '1':['one'], '2':['two'], '3':['three','tree'], '4':['four','fower'],
  '5':['five','fife'], '6':['six'], '7':['seven'], '8':['eight'], '9':['nine','niner'],
};

/** Treat spoken callsign letters/numbers and typed callsigns as the same identifier. */
function normalizeSpokenCallsigns(text: string, aircraft: Aircraft[]): string {
  let normalized = text.toLowerCase().replace(/[’']/g, '');
  for (const item of aircraft) {
    const match = item.callsign.match(/^([A-Z]{3})(\d{1,4})$/i);
    if (!match) continue;
    const [, letters, number] = match;
    const letterForms = [letters.toLowerCase(), [...letters.toUpperCase()].map(letter => PHONETIC[letter]).join(' '), [...letters.toLowerCase()].join(' ')];
    const letterPattern = `(?:${letterForms.map(form => form.split(' ').join('[\\s-]+')).join('|')})`;
    const whole = item.callsign;
    const expression = new RegExp(`\\b(?:${whole}|${letterPattern}[\\s-]+(?:${numberFormPattern(number)}|${number}))\\b`, 'gi');
    normalized = normalized.replace(expression, item.callsign);
  }
  return normalized;
}

function numberFormPattern(number: string): string {
  return [...number].map(digit => `(?:${SPOKEN_DIGITS[digit].join('|')}|${digit})`).join('[\\s-]+');
}

function normalizeSpokenNumbers(text: string): string {
  const digitAlternatives = Object.values(SPOKEN_DIGITS).flat().join('|');
  const digitPattern = `(?:${digitAlternatives}|\\d)`;
  const toDigits = (phrase: string) => phrase.split(/[\s-]+/).map(token => {
    const digit = Object.entries(SPOKEN_DIGITS).find(([, words]) => words.includes(token));
    return digit?.[0] ?? token;
  }).join('');
  return text
    .replace(new RegExp(`\\b(${digitPattern}(?:[\\s-]+${digitPattern})?)\\s+thousand\\b`, 'gi'), (_match, value: string) => `${toDigits(value)}000`)
    .replace(new RegExp(`\\b${digitPattern}(?:[\\s-]+${digitPattern}){1,3}\\b`, 'gi'), toDigits);
}

function findAircraft(text: string, aircraft: Aircraft[]): Aircraft | undefined {
  const upper = text.toUpperCase();
  const matches = aircraft.filter((item) => {
    const call = item.callsign.toUpperCase();
    return new RegExp(`(^|[^A-Z0-9])${call.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Z0-9]|$)`).test(upper);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const clarification = (message: string): CommandCandidate => ({ status: 'clarification-needed', message });
const rejected = (message: string): CommandCandidate => ({ status: 'rejected', message });
const accepted = (action: CommandAction, message: string): CommandCandidate => ({ status: 'accepted', action, message });

/**
 * Conservative offline parser. It only returns an action when a callsign and a
 * supported command are explicit; the engine remains responsible for validation.
 */
export function interpretCommand(text: string, snapshot: SimSnapshot): CommandCandidate {
  const clean = normalizeSpokenNumbers(normalizeSpokenCallsigns(text, snapshot.aircraft)).trim().replace(/[,.!?]+$/g, '');
  if (!clean) return clarification('No speech or command was received.');
  const target = findAircraft(clean, snapshot.aircraft);
  if (!target) {
    const known = snapshot.aircraft.map((item) => item.callsign).join(', ');
    return clarification(`Name one aircraft explicitly (${known}).`);
  }
  const lower = clean.toLowerCase();
  let match: RegExpMatchArray | null;

  if ((match = lower.match(/\b(?:heading|course)\s+(?:to\s+)?(\d{1,3})\b/))) {
    const headingDeg = Number(match[1]);
    if (headingDeg > 360) return rejected('Heading must be between 000 and 360 degrees.');
    return accepted({ type: 'set-heading', aircraftId: target.id, headingDeg: headingDeg % 360 }, `${target.callsign}: heading ${String(headingDeg % 360).padStart(3, '0')}.`);
  }
  if ((match = lower.match(/\b(?:altitude|climb(?:\s+and\s+maintain|\s+to)?|descend(?:\s+and\s+maintain|\s+to)?|maintain)\D{0,24}(\d[\d,]*)\s*(?:feet|ft)?\b/))) {
    const altitudeFt = Number(match[1].replaceAll(',', ''));
    if (altitudeFt < 1000 || altitudeFt > 12000) return rejected('Altitude must be between 1,000 and 12,000 feet in this fictional scenario.');
    return accepted({ type: 'set-altitude', aircraftId: target.id, altitudeFt }, `${target.callsign}: altitude ${altitudeFt.toLocaleString('en-US')} feet.`);
  }
  if ((match = lower.match(/\bspeed\D{0,16}(\d{2,3})\s*(?:knots|kts)?\b/))) {
    const speedKt = Number(match[1]);
    if (speedKt < 120 || speedKt > 300) return rejected('Speed must be between 120 and 300 knots in this fictional scenario.');
    return accepted({ type: 'set-speed', aircraftId: target.id, speedKt }, `${target.callsign}: speed ${speedKt} knots.`);
  }
  if ((match = lower.match(/\bhold(?:\s+at|\s+over)?\s+([a-z0-9-]+)\b/))) {
    const fixId = match[1].toUpperCase();
    if (!KNOWN_FIXES.has(fixId)) return rejected(`Unknown fictional holding fix ${fixId}. Use NOVA, KILO, or ORBIT.`);
    return accepted({ type: 'hold', aircraftId: target.id, fixId }, `${target.callsign}: hold at ${fixId}.`);
  }
  if (/\b(?:acknowledge|acknowledged|roger|wilco)\b/.test(lower)) {
    return accepted({ type: 'acknowledge', aircraftId: target.id }, `${target.callsign}: acknowledgement recorded.`);
  }
  if (/\b(?:say again|repeat|clarify|clarification)\b/.test(lower)) {
    return accepted({ type: 'request-clarification', aircraftId: target.id }, `${target.callsign}: clarification requested.`);
  }
  return clarification('I could not identify a supported clearance. Say a callsign, then heading, altitude, speed, hold, acknowledge, or say again.');
}
