import { deflateSync,inflateSync } from 'node:zlib';
import { DEFAULT_SEED,simulate } from '../graybox/engine.mjs';
import { WIDTH,HEIGHT,renderFrame } from '../commercial-stream/frame.mjs';

const magic=Buffer.from([137,80,78,71,13,10,26,10]);
const table=Uint32Array.from({length:256},(_,i)=>{let x=i;for(let n=0;n<8;n++)x=(x&1)?0xedb88320^(x>>>1):x>>>1;return x>>>0;});
function crc(b){let x=0xffffffff;for(const byte of b)x=table[(x^byte)&255]^(x>>>8);return (x^0xffffffff)>>>0;}
function chunk(label,bytes){const body=Buffer.concat([Buffer.from(label),bytes]),out=Buffer.alloc(8+body.length);out.writeUInt32BE(bytes.length);body.copy(out,4);out.writeUInt32BE(crc(body),4+body.length);return out;}
export const CLIP_DURATION_MS=12_000,CLIP_FRAMES=48;
const FRAME_MS=CLIP_DURATION_MS/CLIP_FRAMES;
const rgbBytes=(WIDTH*3+1)*HEIGHT;
const stride=WIDTH*3+1;
function paeth(a,b,c){
  const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);
  return pa<=pb&&pa<=pc?a:pb<=pc?b:c;
}
function canonicalPixels(raw){
  // Consume only decoded RGB information. Re-filtering to fixed filter zero
  // and re-deflating removes trailing zlib bytes and extra coding channels.
  const pixels=Buffer.allocUnsafe(raw.length);
  for(let y=0;y<HEIGHT;y++){
    const row=y*stride,filter=raw[row];
    if(filter>4)throw Error('Invalid row filter');
    pixels[row]=0;
    if(filter===0){raw.copy(pixels,row+1,row+1,row+stride);continue;}
    for(let x=1;x<stride;x++){
      const index=row+x;
      const left=x>3?pixels[index-3]:0;
      const above=y>0?pixels[index-stride]:0;
      const corner=y>0&&x>3?pixels[index-stride-3]:0;
      const predict=filter===1?left:filter===2?above:filter===3?((left+above)>>1):paeth(left,above,corner);
      pixels[index]=(raw[index]+predict)&255;
    }
  }
  return pixels;
}

/** Decode only the header and lossless pixel stream. Metadata, text, paths and links are not permitted. */
export function frameParts(bytes){
  if(!(bytes instanceof Uint8Array)||bytes.length<45||bytes.length>256*1024)throw Error('Unbounded raster frame');
  const b=Buffer.from(bytes);
  if(!b.subarray(0,8).equals(magic))throw Error('Unexpected raster format');
  let offset=8,header=null,end=false;const data=[];
  while(offset+12<=b.length){
    const len=b.readUInt32BE(offset),tag=b.toString('ascii',offset+4,offset+8),tail=offset+8+len;
    if(tail+4>b.length||crc(b.subarray(offset+4,tail))!==b.readUInt32BE(tail))throw Error('Raster chunk checksum');
    const content=b.subarray(offset+8,tail);
    if(tag==='IHDR'&&!header&&offset===8&&len===13){
      if(content.readUInt32BE(0)!==WIDTH||content.readUInt32BE(4)!==HEIGHT||!content.subarray(8).equals(Buffer.from([8,2,0,0,0])))throw Error('Unsupported frame profile');
      header=content;
    }else if(tag==='IDAT'&&header&&!end&&content.length)data.push(content);
    else if(tag==='IEND'&&len===0&&data.length&&tail+4===b.length)end=true;
    else throw Error('Raster metadata or unexpected chunks');
    offset=tail+4;
  }
  if(!end)throw Error('Incomplete raster frame');
  const compressed=Buffer.concat(data);
  const raw=inflateSync(compressed,{maxOutputLength:rgbBytes});
  if(raw.length!==rgbBytes)throw Error('Invalid raster dimensions');
  return {header,compressed:deflateSync(canonicalPixels(raw),{level:4})};
}
export function sanitizePreviewFrame(input){const {header,compressed}=frameParts(input);return Buffer.concat([magic,chunk('IHDR',header),chunk('IDAT',compressed),chunk('IEND',Buffer.alloc(0))]);}

function animationFrame(i){
  const virtual=i*FRAME_MS;
  const round=Math.floor(virtual/4000),local=virtual%4000;
  const action=round===1?'bank':'direct';
  const frame=renderFrame({scenario:'A',seed:DEFAULT_SEED,elapsed:local>=750?local-750:null,
    outcome:local>=750?simulate({scenario:'A',seed:DEFAULT_SEED,action}):null,
    sessionId:'anonymous-storefront-raster',remainingRatio:(CLIP_DURATION_MS-virtual)/CLIP_DURATION_MS});
  return frameParts(frame);
}

/** A real, finite APNG highlight: 48 raster frames × 250 ms, one play, no embedded private metadata. */
function packClip(frameAt){
  const first=frameAt(0),ctl=Buffer.alloc(8);ctl.writeUInt32BE(CLIP_FRAMES);ctl.writeUInt32BE(1,4);
  const all=[magic,chunk('IHDR',first.header),chunk('acTL',ctl)];let sequence=0;
  for(let i=0;i<CLIP_FRAMES;i++){
    const frame=i?frameAt(i):first,ctrl=Buffer.alloc(26);ctrl.writeUInt32BE(sequence++);
    ctrl.writeUInt32BE(WIDTH,4);ctrl.writeUInt32BE(HEIGHT,8);ctrl.writeUInt16BE(FRAME_MS,20);ctrl.writeUInt16BE(1000,22);
    all.push(chunk('fcTL',ctrl));
    if(!i)all.push(chunk('IDAT',frame.compressed));
    else{const index=Buffer.alloc(4);index.writeUInt32BE(sequence++);all.push(chunk('fdAT',Buffer.concat([index,frame.compressed])));}
  }
  all.push(chunk('IEND',Buffer.alloc(0)));
  return Buffer.concat(all);
}
export function buildLicensedClip(){return packClip(animationFrame);}

/** True attested-frame packing: exact PNG pixel profile with no extra chunks or links. */
export function packAttestedPreviewClip(frames){
  if(!Array.isArray(frames)||frames.length!==CLIP_FRAMES)throw Error('Unexpected clip frame count');
  const rawSize=frames.reduce((sum,b)=>sum+(b instanceof Uint8Array?b.length:Infinity),0);
  if(rawSize>8*1024*1024)throw Error('Clip byte budget exceeded');
  return packClip(i=>frameParts(frames[i]));
}
