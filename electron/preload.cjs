const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('vectorBridge', {
  interpretRequest: context => ipcRenderer.invoke('vector:interpret-request', context),
  pilotReply: (context) => ipcRenderer.invoke('vector:pilot-reply', context),
  speak: (text, voice) => ipcRenderer.invoke('vector:speak', text, voice),
  transcribe: (audio, mime) => ipcRenderer.invoke('vector:transcribe', audio, mime),
  createTranscriptionSecret: () => ipcRenderer.invoke('vector:create-transcription-secret'),
  evaluatePerformance: (debrief, communications) => ipcRenderer.invoke('vector:evaluate-performance', debrief, communications),
  getProviderStatus: () => ipcRenderer.invoke('vector:provider-status'),
});
