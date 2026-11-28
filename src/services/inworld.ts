import type { PilotContext, PilotReply } from '../shared/contracts';
import { DemoPilotAdapter, type PilotAdapter } from '../agents/pilotAdapter';

/** Calls the narrow Electron bridge; secrets and provider requests stay in main. */
export class InworldPilotAdapter implements PilotAdapter {
  private readonly fallback = new DemoPilotAdapter();

  async reply(context: PilotContext): Promise<PilotReply> {
    if (!window.vectorBridge) return this.fallback.reply(context);
    try {
      const result = await window.vectorBridge.pilotReply(context);
      if (!result.text?.trim()) return this.fallback.reply(context);
      return result;
    } catch {
      return this.fallback.reply(context);
    }
  }
}

export const pilotAdapter: PilotAdapter = new InworldPilotAdapter();

export async function inworldProviderStatus() {
  if (!window.vectorBridge) {
    return { inworldTts: false, inworldPilot: false, openaiTranscription: false, openaiEvaluation: false, mode: 'demo' as const };
  }
  try {
    return await window.vectorBridge.getProviderStatus();
  } catch {
    return { inworldTts: false, inworldPilot: false, openaiTranscription: false, openaiEvaluation: false, mode: 'demo' as const };
  }
}
