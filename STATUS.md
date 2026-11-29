# VECTOR implementation status

## Shared architecture

Electron + React + TypeScript + Vite. `src/shared/contracts.ts` is the renderer/engine/provider bridge contract. The deterministic simulation engine is authoritative; AI only returns pilot text, transcription, TTS audio, and a debrief narrative. API secrets are loaded in Electron main from `%APPDATA%\vector-atc-simulator\.env`; the renderer receives no standard API key.

## Integrated MVP

- Desktop briefing screen with difficulty, aircraft-count, and emergency-count controls.
- Live radar and traffic strips. Aircraft display callsign, speed, altitude, and heading from the current engine snapshot. The briefing preview and live scope use a green radar palette.
- Single-channel FIFO pilot radio. It serializes pilot audio; push-to-talk pauses current pilot playback and keeps calls queued until the controller finishes. Controller readbacks then rejoin the same queue.
- OpenAI Realtime transcription path: Electron main mints a short-lived transcription secret; renderer streams mono 24 kHz PCM to `gpt-live-transcribe`, shows partial transcript deltas in the command field, commits on release, then automatically submits the final transcript. If live connection/transcription fails, it falls back to `gpt-transcribe` file transcription.
- Typed command input remains separate: a typed command is sent with Transmit. The parser normalizes compact and spoken callsigns, aviation phonetic letters, and spoken digits before interpreting heading, altitude, speed, hold, acknowledge, and clarification commands.
- Radio readout expands three-letter callsigns to the ICAO spelling alphabet and uses aviation digit pronunciations such as tree, fower, fife, and niner.
- Inworld Router provides pilot dialogue. Inworld TTS uses `inworld-tts-2-flash`. When the workspace voice catalog is reachable, the app reads English voice metadata and assigns pilot voices across the available genders and accent tags/descriptions/locales. Real variety depends on the workspace catalog.
- Collision event terminates the run below 0.5 NM horizontal distance and below 1,000 ft vertical separation. Ground impact terminates at zero altitude. These are simplified fictional simulation thresholds.
- PTT radio control explanation now states: live text appears and sends on release; typed commands use Transmit.

## Files

- Frontend: `src/components/App.tsx`, `src/style.css`
- Audio and radio: `src/audio/voice.ts`, `src/audio/phraseology.ts`
- Command normalization: `src/agents/commandInterpreter.ts`
- Scenario and engine: `src/scenarios/approach.ts`, `src/engine/SimulationEngine.ts`
- Provider bridge: `electron/main.cjs`, `electron/preload.cjs`, `src/shared/contracts.ts`

## Verification

- `npm run build`: passed after the integrated UI, engine, radio queue, phraseology, and live-transcription renderer changes.
- `node --check electron/main.cjs`: passed.
- `node --check electron/preload.cjs`: passed.
- Focused runtime assertions: passed for compact/spoken callsign equivalence, spoken altitude/heading/speed normalization, and phonetic/niner readout.
- Simulation agent ran focused checks for collision termination, vertical separation, ground impact, difficulty schedules, and configured traffic; it reported those checks passing.
- Live OpenAI Realtime token creation could not be verified from this environment: DNS resolution for `api.openai.com` failed. The implementation uses the documented `gpt-live-transcribe` Realtime flow, but an internet-connected Electron runtime is still required to confirm provider behavior.
- The Electron main/preload process changed, so close and relaunch the desktop app before testing Realtime transcription or new Inworld voice assignments. Renderer-only layout updates hot reload.
- Visual acceptance was not manually captured after the latest briefing layout update.

## Credentials and distribution

No key values are stored in source or this status file. The workspace credential file should remain local and ignored. Standard provider keys in a distributed desktop application cannot be kept confidential; public release needs a backend credential broker.

## Scope notice

VECTOR models fictional airspace and is not certified for real-world aviation use or competency assessment. The collision and ground-impact rules are game-simulation triggers, not operational safety calculations.

Debrief scrolling and Back to home verified in a 1150 × 650 Electron window. The final note was visible after scrolling. Compound clearance parsing passed all 13 regression cases and the production build passed. Live audio playback was not tested in this pass.

Recorded PTT through Electron, live speech recognition and Inworld TTS verified for NVA218. Independent transcription of the returned MP3 confirmed 4,000 feet, 180 knots, heading 090, then the full phonetic callsign. The initial immediate-speech trial lost callsign letters. Trials with a brief leading pause succeeded.

Pilot check-ins and priority requests now use scenario-specific wording based on FAA AIM sections 4-2 and 5-3. Electron radio log verified a descent check-in and hydraulic priority request. Live Inworld compound readback independently transcribed successfully. Build and 13 clearance tests passed.

Verified both pilot request MP3s from a live Inworld Electron session by independent transcription. Smoke-in-cabin distress opens with three Maydays. Ordinary hydraulic priority uses a plain request. Emergency aircraft skip scheduled routine check-ins.

Verified rotating routine, priority and emergency calls, grant/deny handling and matching explicit clearances. Production build and 27 tests passed. Electron recorded PTT accepted SKY604 weather deviation approval, set heading 245, and returned independently transcribed Inworld audio. The readback used local wording when the pilot text provider returned empty.

Live lower-altitude PTT verification: the old 100-token Router limit was exhausted entirely by reasoning. With an 800-token allowance, approval and denial both returned validated Inworld dialogue. Independent transcription of Inworld TTS confirmed 4000 and 5000 feet respectively and the complete phonetic NVA218 callsign. Flight strip target changed only on approval. Build and 27 tests passed.

Electron verification: Router generated the NVA218 descent request directly from lower:4000 on its first attempt. Inworld TTS generated the MP3; independent transcription confirmed Vector Approach, the full callsign and four thousand feet. The initial check-in exercised the new Router retry successfully.

Weather PTT contention test in Electron: MER411 was ready during PTT. SKY604 was the next pilot logged and heard after approval. Its Inworld audio ended before PAC732 replayed (68 ms gap) and MER411 played and logged. Actual and assigned headings changed from 225 to 245. Both SKY604 MP3s independently transcribed. Build and 30 tests passed.

Verified weather denial with recorded PTT: SKY604 requested 245, received unable, and read back its assigned heading 225 and full callsign through live Inworld Router and TTS. Independent transcription confirmed both. Assigned heading stayed 225; denial was the next audible and logged pilot transmission. Production build and 30 tests passed.

Verified AI interpretation of a recorded conversational refusal: SKY604 asked for 245, the controller said they could not give that turn and to stay on 225, OpenAI returned deny, and Inworld generated and voiced the next logged/audible readback with heading 225 and the phonetic callsign. Build and 31 tests passed.

Delayed provider-status test: raw Inworld response IDs matched both SKY604 radio entries. Recorded PTT conversational approval turned actual and assigned headings from 225 to 245. Both Inworld MP3s independently transcribed. The readback was the next pilot heard and logged.

The briefing now opens without a radar preview. The live workspace has one radar and a full-width, scrollable communications feed. Recorded PTT in native Electron produced incremental controller captions before release. A verified Inworld weather request and readback used actual TTS word timings. SKY604's target changed to 245 degrees. The production build and 32 automated tests passed. Layout checks covered 1120×651 through 1920×1080.

Runway practice verified in the catalogue-enabled production Electron renderer. The typed landing clearance put NVA218 down on Alder Field runway 09. A second run with an early descent ended with ground impact short of 09. Both used accelerated simulation time. All 39 automated tests passed, including separate-sector geometry and runway validation. The catalogue currently ships one fictional sector.
