export {};
declare global { interface Window { vectorBridge?: import('./shared/contracts').VectorBridge & { onAudioReady?:(callback:(url:string)=>void)=>()=>void } } }
declare module '*.css';
