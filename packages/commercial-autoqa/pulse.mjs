import {spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {createConnection,createServer} from "node:net";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {AUDIO_RATE} from "./audio.mjs";

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sink="factory_qa";
const wrap=message=>Object.assign(new Error(message),{captureCode:"AUDIO_CAPTURE_UNAVAILABLE"});
async function terminate(proc){
  if(!proc||proc.exitCode!==null||proc.signalCode!==null)return;
  const done=new Promise(resolve=>proc.once("exit",resolve));
  proc.kill("SIGTERM");
  await Promise.race([done,sleep(500)]);
  if(proc.exitCode===null&&proc.signalCode===null)proc.kill("SIGKILL");
  await Promise.race([done,sleep(400)]);
}
function loopbackPort(){
  return new Promise((resolve,reject)=>{
    const probe=createServer();
    probe.on("error",reject);
    probe.listen(0,"127.0.0.1",()=>{const port=probe.address().port;probe.close(()=>resolve(port));});
  });
}
function listening(port){
  return new Promise(resolve=>{
    const socket=createConnection({host:"127.0.0.1",port});
    const done=ok=>{socket.destroy();resolve(ok);};
    socket.once("error",()=>done(false));socket.once("connect",()=>done(true));
    socket.setTimeout(100,()=>done(false));
  });
}

/** Isolated user-space loopback; never connects to the host's shared speaker or microphone. */
export async function createPulseCapture(){
  const dir=await mkdtemp(join(tmpdir(),"gf-audio-"));
  let pulse;
  async function close(){
    await terminate(pulse);
    await rm(dir,{recursive:true,force:true});
  }
  try{
    const port=await loopbackPort(),cookie=join(dir,"cookie");
    await writeFile(cookie,randomBytes(256),{mode:0o600,flag:"wx"});
    const env={...process.env,XDG_CONFIG_HOME:dir,XDG_CACHE_HOME:dir,XDG_RUNTIME_DIR:dir,PULSE_RUNTIME_PATH:dir,
      PULSE_SERVER:`tcp:127.0.0.1:${port}`,PULSE_COOKIE:cookie,PULSE_SINK:sink};
    pulse=spawn("pulseaudio",["--daemonize=no","-n","--use-pid-file=no","--disable-shm=true",
      "--exit-idle-time=90","--log-level=error",
      "-L",`module-native-protocol-tcp listen=127.0.0.1 port=${port} auth-anonymous=0 auth-cookie=${cookie}`,
      "-L",`module-null-sink sink_name=${sink} rate=${AUDIO_RATE} channels=1`],{
      env,stdio:"ignore",
    });
    let error=false;
    pulse.on("error",()=>{error=true;});
    let ready=false;
    for(let i=0;i<80&&!error&&pulse.exitCode===null;i++){
      if(await listening(port)){ready=true;break;}
      await sleep(30);
    }
    if(!ready)throw wrap("Private PulseAudio monitor did not start");
    const capture=async perform=>{
      const pcm=spawn("pacat",["--record","--raw","--format=s16le",`--rate=${AUDIO_RATE}`,
        "--channels=1",`--device=${sink}.monitor`,"--latency-msec=20"],{
        env,stdio:["ignore","pipe","ignore"],
      });
      let broken=false,bytes=0;
      const chunks=[];
      pcm.on("error",()=>{broken=true;});
      pcm.stdout.on("data",chunk=>{
        if(bytes+chunk.length>220000){broken=true;return;}
        chunks.push(chunk);bytes+=chunk.length;
      });
      async function waitFor(n,ms){
        const until=Date.now()+ms;
        while(bytes<n&&!broken&&pcm.exitCode===null&&Date.now()<until)await sleep(8);
        if(broken||bytes<n)throw wrap("Digital monitor did not deliver PCM");
      }
      try{
        await waitFor(9600,3000);
        const sampleOffset=Math.floor(bytes/2);
        if(sampleOffset>23000)throw wrap("Monitor timestamp jitter outside capture budget");
        await perform();
        const target=2*(sampleOffset+38400);
        await waitFor(target,3000);
        return {sampleOffset,raw:Buffer.concat(chunks).subarray(0,target)};
      }finally{await terminate(pcm);}
    };
    return {env,capture,close};
  }catch(error){await close();throw error.captureCode?error:wrap("Private audio adapter unavailable");}
}
