import type { Aircraft } from '../shared/contracts';

export interface ScenarioDefinition {
  id: string;
  title: string;
  facts: string[];
  durationSec: number;
  fixes: Record<string, { xNm: number; yNm: number }>;
  aircraft: Aircraft[];
}

export const approachScenario: ScenarioDefinition = {
  id: 'vector-approach-01',
  title: 'Approach Sector 01',
  durationSec: 180,
  facts: ['Fictional airspace and procedures.', 'Three arrivals are converging on fictional Fix ALFA.'],
  fixes: {
    ALFA: { xNm: 20, yNm: 20 },
    BRAVO: { xNm: 30, yNm: 25 },
    CHARLIE: { xNm: 15, yNm: 30 },
  },
  aircraft: [
    { id: 'ac-218', callsign: 'NVA218', xNm: 8, yNm: 12, headingDeg: 42, altitudeFt: 7000, speedKt: 220, targetHeadingDeg: 45, targetAltitudeFt: 5000, targetSpeedKt: 190, status: 'arriving', priority: 1, pilotId: 'pilot-calm', pendingRequest: null },
    { id: 'ac-604', callsign: 'SKY604', xNm: 34, yNm: 8, headingDeg: 310, altitudeFt: 6000, speedKt: 210, targetHeadingDeg: 225, targetAltitudeFt: 4000, targetSpeedKt: 180, status: 'arriving', priority: 2, pilotId: 'pilot-urgent', pendingRequest: null },
    { id: 'ac-732', callsign: 'PAC732', xNm: 36, yNm: 35, headingDeg: 225, altitudeFt: 8000, speedKt: 230, targetHeadingDeg: 225, targetAltitudeFt: 6000, targetSpeedKt: 200, status: 'arriving', priority: 1, pilotId: 'pilot-novice', pendingRequest: null },
    { id: 'ac-411', callsign: 'MER411', xNm: 5, yNm: 36, headingDeg: 80, altitudeFt: 5000, speedKt: 200, targetHeadingDeg: 80, targetAltitudeFt: 5000, targetSpeedKt: 180, status: 'approach', priority: 1, pilotId: 'pilot-calm', pendingRequest: null },
  ],
};
