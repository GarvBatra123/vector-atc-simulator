/** Fictional sector geometry. Distances and runway dimensions are in nautical miles. */
export interface SectorPoint { xNm: number; yNm: number }
export interface SectorRunway {
  airportId?: string;
  id: string;
  airport: string;
  threshold: SectorPoint;
  end: SectorPoint;
  headingDeg: number;
  widthNm: number;
}
export interface AirspaceSector {
  id: string;
  title: string;
  runways: SectorRunway[];
  practiceRunwayId: string;
  fixes?: Record<string, SectorPoint>;
}

export const DEFAULT_AIRSPACE: AirspaceSector = {
  id: 'sector-01',
  title: 'Approach Sector 01',
  practiceRunwayId: '09',
  fixes: {
    ALFA: { xNm: 20, yNm: 20 },
    BRAVO: { xNm: 30, yNm: 25 },
    CHARLIE: { xNm: 15, yNm: 30 },
  },
  runways: [
  { id: '09', airport: 'Alder Field', threshold: { xNm: 15, yNm: 16 }, end: { xNm: 16.5, yNm: 16 }, headingDeg: 90, widthNm: 0.032 },
  { id: '27', airport: 'Northbank', threshold: { xNm: 26, yNm: 30 }, end: { xNm: 24.6, yNm: 30 }, headingDeg: 270, widthNm: 0.032 },
  ],
};
export const AIRSPACE_CATALOG: AirspaceSector[] = [DEFAULT_AIRSPACE];
export const RUNWAYS = DEFAULT_AIRSPACE.runways;

/** Along-track is negative before the landing threshold; cross-track is signed. */
export function runwayPosition(point: SectorPoint, runway: SectorRunway) {
  const dx = runway.end.xNm - runway.threshold.xNm;
  const dy = runway.end.yNm - runway.threshold.yNm;
  const length = Math.hypot(dx, dy);
  const x = point.xNm - runway.threshold.xNm;
  const y = point.yNm - runway.threshold.yNm;
  return { along: (x * dx + y * dy) / length, cross: (x * dy - y * dx) / length, length };
}
