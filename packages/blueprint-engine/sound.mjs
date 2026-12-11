// Offline WebAudio score. Input rules do not depend on sound or wall time.
const familyVoice=Object.freeze({
  'dodge-collect': Object.freeze({base:392,type:'sine'}),
  'route-choice': Object.freeze({base:349.23,type:'triangle'}),
  'crate-push': Object.freeze({base:293.66,type:'triangle'}),
  'sequence-memory': Object.freeze({base:440,type:'sine'}),
});
const cueNotes=Object.freeze({
  interaction:[ [0,0,0.072,0.10] ],
  reward:[ [0,0,0.094,0.13], [5,0.073,0.101,0.12], [9,0.146,0.108,0.12] ],
  failure:[ [0,0,0.098,0.11], [-4,0.079,0.111,0.12], [-8,0.161,0.139,0.12] ],
  complete:[ [0,0,0.091,0.12], [4,0.071,0.086,0.12], [7,0.14,0.092,0.125], [12,0.21,0.138,0.12] ],
});

export function blueprintCueTones(family,kind) {
  if (!Object.hasOwn(familyVoice,family)||!Object.hasOwn(cueNotes,kind)) return [];
  const voice=familyVoice[family];
  return cueNotes[kind].map(([interval,delay,duration,volume])=>
    ({ frequency:voice.base*2**(interval/12), delay, duration, volume, type:voice.type }));
}

export function blueprintCueForOutcome(previous,next) {
  if (!previous||!next||previous.completed) return null;
  if(next.turn===previous.turn&&['shielded-wall','shielded-recall'].includes(next.outcome)
      &&next.outcome!==previous.outcome)return 'interaction';
  if(next.turn!==previous.turn+1)return null;
  if (next.completed) return next.won?'complete':'failure';
  if (['collected','delivered','shielded-delivery','crate-docked','memory-hit','memory-round'].includes(next.outcome)) return 'reward';
  if (['collision','blocked','low-energy','memory-miss'].includes(next.outcome)) return 'failure';
  if (['crate-walked','crate-pushed','memory-begin','shielded-collision'].includes(next.outcome) ||
      next.outcome==='clear'&&next.lane!==previous.lane) return 'interaction';
  return null;
}

/**
 * Real oscillator output, not instrumentation. AudioContext is first created
 * synchronously inside a caller's trusted user gesture. Runtime failures keep
 * the game playable and never substitute a visual animation for audio.
 */
export function createBlueprintAudio(family,{AudioContextClass,enabled=true,onState=()=>{}}={}) {
  let context=null, soundOn=Boolean(enabled), unavailable=typeof AudioContextClass!=='function', request=0;
  const voices=new Set();
  const state=()=>!soundOn?'muted':unavailable?'unavailable':context?.state==='running'?'running':'gesture-required';
  const report=()=>onState(state());
  function stopVoices(immediate=false) {
    if (!context) return;
    for (const {osc,gain} of voices) {
      const now=context.currentTime;
      try {
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(immediate?0:0.0001,now);
        osc.stop(now);
      } catch { /* It may have ended already. */ }
      try { osc.disconnect(); gain.disconnect(); } catch { /* Already disconnected. */ }
    }
    voices.clear();
  }
  function play(kind) {
    if (state()!=='running') return false;
    const notes=blueprintCueTones(family,kind);
    if (!notes.length) return false;
    stopVoices();
    const onset=context.currentTime+0.006;
    try {
      for (const n of notes) {
        const at=onset+n.delay,end=at+n.duration;
        const osc=context.createOscillator(), gain=context.createGain();
        osc.type=n.type; osc.frequency.value=n.frequency;
        gain.gain.setValueAtTime(0.0001,at);
        gain.gain.exponentialRampToValueAtTime(n.volume,at+0.013);
        gain.gain.exponentialRampToValueAtTime(0.0001,end);
        osc.connect(gain); gain.connect(context.destination);
        const voice={osc,gain}; voices.add(voice);
        osc.onended=()=>{
          voices.delete(voice);
          try {osc.disconnect();gain.disconnect();} catch { /* Already disconnected. */ }
        };
        osc.start(at); osc.stop(end+0.008);
      }
    } catch {
      stopVoices(true); unavailable=true; report(); return false;
    }
    return true;
  }
  function applyGesture(kind=null) {
    if (!soundOn||unavailable) return Promise.resolve(false);
    const current=++request;
    try {
      if (!context) context=new AudioContextClass();
      if (context.state==='running') {
        report();
        return Promise.resolve(kind===null||play(kind));
      }
      // Invoke resume directly in the gesture's task, before its promise settles.
      return Promise.resolve(context.resume()).then(()=>{
        report();
        if (current!==request||state()!=='running') return false;
        return kind===null||play(kind);
      },()=>{ report(); return false; });
    } catch {
      unavailable=true;report();return Promise.resolve(false);
    }
  }
  function setSound(next) {
    soundOn=Boolean(next);request++;
    if (!soundOn) stopVoices(true);
    report();
  }
  function quiet() {request++;stopVoices(true);}
  return {state,play,applyGesture,setSound,quiet};
}
