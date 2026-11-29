import type { Aircraft, CommandAction, CommandCandidate, SimSnapshot } from '../shared/contracts';
import { DEFAULT_AIRSPACE } from '../scenarios/airspace.ts';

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
  const digits = Object.fromEntries(Object.entries(SPOKEN_DIGITS).flatMap(([digit, words]) => words.map(word => [word, digit])));
  const cardinals: Record<string, number> = {
    ten:10, eleven:11, twelve:12, thirteen:13, fourteen:14, fifteen:15, sixteen:16,
    seventeen:17, eighteen:18, nineteen:19, twenty:20, thirty:30, forty:40, fifty:50,
    sixty:60, seventy:70, eighty:80, ninety:90,
  };
  const word = [...Object.keys(digits), ...Object.keys(cardinals), 'hundred', 'thousand', '\\d+'].join('|');
  const phrase = new RegExp(`\\b(?:${word})(?:[ -]+(?:${word}))*\\b`, 'gi');
  return text.replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/(hundred|thousand) and (?=\w)/gi, '$1 ').replace(phrase, raw => {
    const tokens = raw.toLowerCase().split(/[ -]+/);
    if (tokens.every(token => token in digits || /^\d+$/.test(token))) {
      return tokens.map(token => digits[token] ?? token).join('');
    }
    // Radio speeds and headings are also spoken as "one eighty" and "two seventy".
    if ((tokens.length === 2 || (tokens.length === 3 && tokens[2] in digits)) && tokens[0] in digits && cardinals[tokens[1]] >= 20) {
      return String(Number(digits[tokens[0]]) * 100 + cardinals[tokens[1]] + Number(digits[tokens[2]] ?? 0));
    }
    let total = 0;
    let group = 0;
    let digitRun = '';
    for (const token of tokens) {
      if (token in digits || /^\d+$/.test(token)) { digitRun += digits[token] ?? token; continue; }
      group += Number(digitRun);
      digitRun = '';
      if (token === 'thousand') { total += (group || 1) * 1000; group = 0; }
      else if (token === 'hundred') group = (group || 1) * 100;
      else group += cardinals[token];
    }
    return String(total + group + Number(digitRun));
  });
}
export function requestIntentContext(transcript: string, snapshot: SimSnapshot) {
  const normalized = normalizeSpokenNumbers(normalizeSpokenCallsigns(transcript, snapshot.aircraft));
  if (/\b(?:runway|land|landing)\b/i.test(normalized)) return;
  const aircraft = findAircraft(normalized, snapshot.aircraft);
  if (!aircraft?.pendingRequest) return;
  const { callsign, pendingRequest, targetHeadingDeg, targetAltitudeFt } = aircraft;
  const numbers = normalized.toUpperCase().replaceAll(callsign, '').match(/\d+/g) ?? [];
  const [kind, requested] = pendingRequest.split(':');
  const current = kind === 'weather' ? targetHeadingDeg : kind === 'lower' ? targetAltitudeFt : NaN;
  if (numbers.some(number => Number(number) !== current && Number(number) !== Number(requested))) return;
  return { callsign, pendingRequest, targetHeadingDeg, targetAltitudeFt, transcript };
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

// Named responses must describe the outstanding request for this aircraft.
const requestSubjects: Record<string, string> = {
  'weather deviation': 'weather', 'deviation': 'weather',
  'descent': 'lower', 'lower altitude': 'lower',
};
const responseSubject = '(request|weather deviation|deviation|descent|lower altitude)';
const approval = new RegExp(`^(?:${responseSubject}(?: is)? )?approved(?: as requested)?\\b`);
const denial = new RegExp(`^(?:${responseSubject}(?: is)? denied|unable(?: to approve)?(?: (?:the )?${responseSubject})?|negative|denied)\\b`);

/**
 * Conservative offline parser. It only returns an action when a callsign and a
 * supported command are explicit; the engine remains responsible for validation.
 */
export function interpretCommand(text: string, snapshot: SimSnapshot): CommandCandidate & { actions?: CommandAction[] } {
  const clean = normalizeSpokenNumbers(normalizeSpokenCallsigns(text, snapshot.aircraft)).trim().replace(/[,.!?]+$/g, '');
  if (!clean) return clarification('No speech or command was received.');
  const target = findAircraft(clean, snapshot.aircraft);
  if (!target) {
    const known = snapshot.aircraft.map((item) => item.callsign).join(', ');
    return clarification(`Name one aircraft explicitly (${known}).`);
  }
  let remaining = clean.toLowerCase().replace(new RegExp(`\\b${target.callsign}\\b`, 'gi'), ' ').trim();
  const aircraftId = target.id;
  const actions: CommandAction[] = [];
  const descriptions: string[] = [];
  while (remaining) {
    remaining = remaining.replace(/^(?:[\s,;:.!?]+|(?:and|then|please)\b\s*)+/, '');
    if (!remaining) break;
    let match: RegExpMatchArray | null;
    let action: CommandAction;
    let description: string;
    if ((match = remaining.match(/^(?:(?:turn\s+)?(?:left|right)\s+(?:(?:to\s+)?(?:heading\s+)?)?|(?:(?:fly|turn|maintain|set)\s+)?(?:heading|course)\s+(?:to\s+)?)(\d+)\b(?:\s*(?:degrees?|deg)\b)?/))) {
      const value = Number(match[1]);
      if (value > 360) return rejected('Heading must be between 000 and 360 degrees.');
      action = {type:'set-heading', aircraftId, headingDeg:value % 360};
      description = `heading ${String(value % 360).padStart(3,'0')}`;
    } else if ((match = remaining.match(/^(?:(?:reduce|increase|adjust|set|maintain)\s+(?:your\s+)?speed\s*(?:to|of)?\s*|speed\s+(?:to\s+)?|(?:slow|accelerate)(?:\s+down)?\s+(?:to\s+)?)(\d+)\b(?:\s*(?:knots?|kts?)\b)?/)) ||
               (match = remaining.match(/^(?:(?:maintain|reduce to|increase to)\s+)?(\d+)\s*(?:knots?|kts?)\b/))) {
      const speedKt = Number(match[1]);
      if (speedKt < 120 || speedKt > 300) return rejected('Speed must be between 120 and 300 knots.');
      action = {type:'set-speed', aircraftId, speedKt};
      description = `speed ${speedKt} knots`;
    } else if ((match = remaining.match(/^(?:(?:climb|descend)(?:\s+(?:to|and)\s+maintain|\s+to)?|maintain|(?:set\s+)?altitude(?:\s+(?:to|of))?)\s+(?:an?\s+altitude\s+of\s+)?(flight\s+level\s+|fl\s*)?(\d+)\b(?:\s*(?:feet|ft)\b)?/)) ||
               (match = remaining.match(/^(flight\s+level\s+|fl\s*)(\d+)\b/))) {
      const altitudeFt = Number(match[2]) * (match[1] ? 100 : 1);
      if (altitudeFt > 12000) return rejected('Altitude must be between 0 and 12,000 feet.');
      action = {type:'set-altitude', aircraftId, altitudeFt};
      description = `altitude ${altitudeFt.toLocaleString('en-US')} feet`;
    } else if ((match = remaining.match(/^(?:(?:cleared\s+to\s+)?land(?:\s+on)?[\s,]+runway\s+(\d{1,2})\b|runway\s+(\d{1,2})[\s,]+cleared\s+to\s+land\b)/))) {
      const runwayId = (match[1] ?? match[2]).padStart(2, '0');
      const { runways } = snapshot.airspace ?? DEFAULT_AIRSPACE;
      if (!runways.some(runway => runway.id === runwayId)) return rejected(`Unknown runway ${runwayId}. Available runways: ${runways.map(runway => runway.id).join(', ')}.`);
      action = { type: 'clear-to-land', aircraftId, runwayId };
      description = `cleared to land runway ${runwayId}`;
    } else if ((match = remaining.match(/^hold(?:\s+at|\s+over)?\s+([a-z0-9-]+)\b/))) {
      const fixId = match[1].toUpperCase();
      if (!KNOWN_FIXES.has(fixId)) return rejected(`Unknown fictional holding fix ${fixId}. Use NOVA, KILO, or ORBIT.`);
      action = {type:'hold', aircraftId, fixId};
      description = `hold at ${fixId}`;
    } else if ((match = remaining.match(approval)) || (match = remaining.match(denial))) {
      const subject = match[1] ?? match[2];
      if (subject && requestSubjects[subject] && target.pendingRequest?.split(':')[0] !== requestSubjects[subject]) {
        return clarification(`Confirm the pending request for ${target.callsign}.`);
      }
      const approved = approval.test(match[0]);
      if (actions.some(previous => previous.type === 'approve-request' || previous.type === 'deny-request')) {
        return clarification('Give one response to the pending request.');
      }
      action = {type: approved ? 'approve-request' : 'deny-request', aircraftId};
      description = approved ? 'request approved' : 'request denied';
    } else if ((match = remaining.match(/^(?:acknowledged?|roger|wilco)\b/))) {
      action = {type:'acknowledge', aircraftId};
      description = 'acknowledgement recorded';
    } else if ((match = remaining.match(/^(?:say again|repeat|clarify|clarification)\b/))) {
      action = {type:'request-clarification', aircraftId};
      description = 'clarification requested';
    } else return clarification(`Please repeat the clearance. Could not interpret "${remaining}".`);
    if (actions.some(previous => previous.type === action.type)) return clarification('Give one instruction per clearance type.');
    actions.push(action);
    descriptions.push(description);
    remaining = remaining.slice(match[0].length);
  }
  if (!actions.length) return clarification('Give the aircraft a heading, altitude, speed, or other supported instruction.');
  return {status:'accepted', action:actions[0], actions, message:`${target.callsign}: ${descriptions.join(', ')}.`};
}
