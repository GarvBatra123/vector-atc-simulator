# VECTOR Desktop Simulator

VECTOR is an Electron and React ATC workload simulator. The simulation engine owns aircraft state, commands, events, and scoring. AI providers generate pilot dialogue, speech transcription, voice playback, and an explanatory debrief; they cannot alter simulation state.

## Screenshots

![Live radar with four aircraft, flight strips and pilot communications](docs/screenshots/live-radar.png)

![Scenario briefing with difficulty, aircraft and emergency settings](docs/screenshots/scenario-briefing.png)

## Run

```powershell
npm install
npm run dev
```

Build the production renderer with `npm run build`. Electron reads provider credentials from `%APPDATA%\vector-atc-simulator\.env`:

```dotenv
INWORLD_API_KEY=your_inworld_portal_key
OPENAI_API_KEY=your_openai_project_key
```

Restart Electron after changing provider credentials. The standard keys stay in Electron's main process; live transcription uses a short-lived Realtime client secret in the renderer. `.env` is ignored by Git. Never commit credentials.

## Voice and radio

Push-to-talk streams 24 kHz PCM to OpenAI Realtime `gpt-live-transcribe`, displays partial transcript text while speaking, and submits the final command on release. If Realtime is unavailable, the app falls back to the recorded-file `gpt-transcribe` endpoint. Typed commands remain available and use the Transmit button.

Pilot calls are serialized on one radio channel. Starting push-to-talk pauses pilot playback and queued calls; queued transmissions resume afterward. Inworld Router generates pilot responses and `inworld-tts-2-flash` voices them. When the workspace voice catalog is available, VECTOR assigns available English voices across pilot genders and accent metadata. If the catalog exposes limited variety, the assignment is limited to those available voices.

## Answering pilot requests

The flight strip shows the open request and its requested altitude or heading. Hold PTT, name the aircraft, and say "approved as requested", "weather deviation approved", or "unable". Release to send. Approval applies the requested descent or weather heading. An explicit clearance to the requested value also resolves the request. A denial keeps the existing target. Routine requests rotate between runs. The briefing controls how many emergency aircraft start the session.

## Airspace catalogue

The briefing selects the airspace before the exercise. The included sector uses fictional airports and local coordinates in nautical miles.

For the first real region, import a licensed, dated extract from the state aeronautical information service. Keep the publication, effective date, AIRAC cycle where applicable, and reuse terms alongside each revision. Store geographic coordinates and elevations, then project them into the simulation. Identify each runway end by airport and designator so two airports can both have runway 09. Model sector boundaries and altitude limits separately from airports. Validate the resulting chart, procedures, and radio behavior against that region before offering it in the selector.

[ICAO overview of state AIPs and AIRAC](https://www.icao.int/airnavigation/aeronautical-information-management)

## Combined clearances

Address one aircraft and give its heading, altitude, and speed in any order. For example, say “Papa Alpha Charlie seven three two, descend to six thousand feet, maintain one eight zero knots, fly heading zero niner zero.” The pilot reads back the accepted instructions together.

## Runway practice

Choose **Runway practice** in the briefing to start NVA218 lined up for Alder Field runway 09. Hold PTT or type “NVA218, cleared to land runway zero niner.” The radar marks each threshold and shows the extended centerline. Northbank has runway 27. Aircraft position and altitude determine where touchdown occurs. Reaching the ground before the threshold ends the exercise as a ground impact.

## Scenario controls

Choose Beginner, Standard, or Advanced difficulty, aircraft count, and emergency count in the briefing screen. The simulator ends the run if two aircraft enter the configured proximity/separation threshold or an aircraft hits the ground outside a valid landing. Those are simplified simulation events, not real-world separation or flight-safety calculations.

Aircraft callsigns use fictional three-letter designators. Radio playback expands those codes using the ICAO spelling alphabet and speaks digits separately, including “niner.” The command parser accepts either compact or spoken callsign and number forms, such as `NVA218` and “November Victor Alpha two one eight.”

## Scope

The airspace, routes, aircraft, traffic and incidents are fictional. VECTOR is a training simulator, is not certified, and is not suitable for real-world aviation decisions or competency assessment. A credential embedded in or distributed with a desktop application is not confidential; public distribution requires a server-side credential broker.

