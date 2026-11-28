import type { Debrief, PerformanceEvaluation, RadioMessage } from '../shared/contracts';

function localEvaluation(debrief: Debrief): PerformanceEvaluation {
  return {
    summary: `Local debrief: ${debrief.score}/100; handled ${debrief.handledRequests} of ${debrief.totalRequests} requests; ${debrief.commandsAccepted} instructions accepted and ${debrief.commandsRejected} rejected.`,
    strengths: debrief.commandsAccepted > 0 ? ['Issued accepted controller instructions.'] : ['Reviewed the scenario outcome.'],
    improvements: debrief.handledRequests < debrief.totalRequests ? ['Resolve outstanding pilot requests before the scenario ends.'] : ['Keep monitoring all aircraft while handling each request.'],
    phraseologyNotes: ['Use an explicit callsign and one clear instruction at a time.'],
    score: debrief.score,
    provider: 'local',
  };
}

/** OpenAI feedback is explanatory only; the engine-computed score is preserved. */
export async function evaluatePerformance(debrief: Debrief, communications: RadioMessage[]): Promise<PerformanceEvaluation> {
  if (!window.vectorBridge) return localEvaluation(debrief);
  try {
    return await window.vectorBridge.evaluatePerformance(debrief, communications);
  } catch {
    return localEvaluation(debrief);
  }
}
