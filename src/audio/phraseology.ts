const phonetic: Record<string, string> = {
  A: 'Alpha', B: 'Bravo', C: 'Charlie', D: 'Delta', E: 'Echo', F: 'Foxtrot', G: 'Golf',
  H: 'Hotel', I: 'India', J: 'Juliett', K: 'Kilo', L: 'Lima', M: 'Mike', N: 'November',
  O: 'Oscar', P: 'Papa', Q: 'Quebec', R: 'Romeo', S: 'Sierra', T: 'Tango', U: 'Uniform',
  V: 'Victor', W: 'Whiskey', X: 'X-ray', Y: 'Yankee', Z: 'Zulu',
};
const digits: Record<string, string> = {
  '0': 'zero', '1': 'one', '2': 'two', '3': 'tree', '4': 'fower',
  '5': 'fife', '6': 'six', '7': 'seven', '8': 'eight', '9': 'niner',
};
const readDigits = (value: string) => [...value].map(digit => digits[digit]).join(' ');

/** Convert displayed alphanumeric callsigns and common ATC numbers to spoken radio words. */
export function toAviationReadout(text: string): string {
  let output = text.replace(/\b([A-Z]{3})(\d{1,4})\b/gi, (_match, letters: string, flightNumber: string) =>
    `${[...letters.toUpperCase()].map(letter => phonetic[letter]).join(' ')} ${readDigits(flightNumber)}`);
  output = output.replace(/\b(\d{1,2}),?([1-9])00\s*(?:feet|foot|ft)\b/gi,
    (_match, thousands: string, hundreds: string) => `${readDigits(thousands)} thousand ${readDigits(hundreds)} hundred feet`);
  output = output.replace(/\b(\d{1,2}),?000\s*(?:feet|foot|ft)\b/gi, (_match, thousands: string) => `${readDigits(thousands)} thousand feet`);
  output = output.replace(/\b\d{2,3}\b/g, digitsText => readDigits(digitsText));
  const digitPronunciation: Record<string, string> = { three: 'tree', four: 'fower', five: 'fife', nine: 'niner' };
  output = output.replace(/\b(three|four|five|nine)\b/gi, word => digitPronunciation[word.toLowerCase()] ?? word);
  return output;
}
