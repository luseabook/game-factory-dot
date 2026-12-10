import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { BOARD, getLayout } from '../graybox/engine.mjs';

export const WIDTH=854, HEIGHT=480, ANIMATION_MS=1200;
const stride=WIDTH*3+1, scale=WIDTH/BOARD.width;
const crcTable=Uint32Array.from({length:256},(_,i)=>{
  let n=i;
  for(let j=0;j<8;j++)n=(n&1)?(0xedb88320^(n>>>1)):(n>>>1);
  return n>>>0;
});
const pngMagic=Buffer.from([137,80,78,71,13,10,26,10]);
function chunk(name,data){
  const out=Buffer.allocUnsafe(data.length+12);out.writeUInt32BE(data.length);out.write(name,4,4,'ascii');data.copy(out,8);
  let crc=0xffffffff;for(let i=4;i<8+data.length;i++)crc=crcTable[(crc^out[i])&255]^(crc>>>8);
  out.writeUInt32BE((crc^0xffffffff)>>>0,out.length-4);return out;
}
function png(data){
  const head=Buffer.alloc(13);head.writeUInt32BE(WIDTH);head.writeUInt32BE(HEIGHT,4);head[8]=8;head[9]=2;
  return Buffer.concat([pngMagic,chunk('IHDR',head),chunk('IDAT',deflateSync(data,{level:1})),chunk('IEND',Buffer.alloc(0))]);
}
function canvas(){
  const pixels=Buffer.alloc(stride*HEIGHT);
  for(let y=0;y<HEIGHT;y++){
    const glow=Math.max(0,1-Math.abs(y/HEIGHT-.46)*2), green=Math.round(17+glow*9), blue=Math.round(22+glow*12);
    for(let x=0,i=y*stride+1;x<WIDTH;x++,i+=3){pixels[i]=13;pixels[i+1]=green;pixels[i+2]=blue;}
  }
  const row=(x,y,n,[r,g,b])=>{
    if(y<0||y>=HEIGHT)return;
    const end=Math.min(WIDTH,x+n), offset=y*stride+1;for(let i=Math.max(0,x);i<end;i++){const at=offset+i*3;pixels[at]=r;pixels[at+1]=g;pixels[at+2]=b;}
  };
  function rect(x,y,w,h,c){x=Math.round(x);y=Math.round(y);w=Math.round(w);h=Math.round(h);for(let i=Math.max(0,y);i<Math.min(HEIGHT,y+h);i++)row(x,i,w,c);}
  function disk(x,y,r,c){
    x=Math.round(x);y=Math.round(y);r=Math.round(r);
    for(let dy=-r;dy<=r;dy++){const k=Math.floor(Math.sqrt(r*r-dy*dy));row(x-k,y+dy,2*k+1,c);}
  }
  function line(a,b,w,c){
    const steps=Math.max(1,Math.ceil(Math.hypot(b.x-a.x,b.y-a.y)/Math.max(1,w/2)));
    for(let i=0;i<=steps;i++){const t=i/steps;disk(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t,w/2,c);}
  }
  return {pixels,rect,disk,line};
}
const scaled = p=>({x:p.x*scale,y:p.y*scale});
const dist = (a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const segmentPoint=(a,b,p)=>({x:a.x+(b.x-a.x)*p,y:a.y+(b.y-a.y)*p});

/** Only RGB projection leaves this module. The asset pack, vector data, and game code do not. */
export function renderFrame({scenario,seed,elapsed=null,outcome=null,sessionId,remainingRatio=1}){
  const cv=canvas(), layout=getLayout(scenario,seed);
  const start=scaled(layout.start), target=scaled(layout.target), rail=layout.railY*scale;
  for(let i=32;i<WIDTH;i+=32)cv.rect(i,0,1,HEIGHT,[23,35,42]);
  for(let i=32;i<HEIGHT;i+=32)cv.rect(0,i,WIDTH,1,[23,35,42]);
  cv.rect(0,rail-13,WIDTH,26,[17,29,34]);
  cv.rect(0,rail,WIDTH,2,[53,124,114]);
  for(let i=30;i<WIDTH;i+=32)cv.rect(i,rail-8,12,2,[84,178,159]);
  cv.disk(start.x,start.y,24,[30,64,67]);cv.disk(start.x,start.y,18,[18,33,39]);
  cv.disk(target.x,target.y,27,[42,91,87]);cv.disk(target.x,target.y,22,[23,58,57]);cv.disk(target.x,target.y,10,[91,228,192]);
  if(layout.wall){
    const {x,y,width,height}=layout.wall,w=width*scale,h=height*scale;
    cv.rect(x*scale-2,y*scale-2,w+4,h+4,[219,143,97]);
    cv.rect(x*scale,y*scale,w,h,[66,43,43]);
    for(let j=10;j<h;j+=12)cv.rect(x*scale+6,y*scale+j,w-12,1,[130,78,66]);
  }
  let puck=start;
  if(outcome){
    const points=outcome.trace.map(scaled);
    const lengths=points.slice(1).map((p,i)=>dist(p,points[i]));
    let left=lengths.reduce((sum,n)=>sum+n,0)*Math.min(1,Math.max(0,elapsed/ANIMATION_MS));
    for(let i=0;i<lengths.length;i++){
      const a=points[i],b=points[i+1],f=Math.min(1,left/(lengths[i]||1));
      if(f<=0)break;
      puck=segmentPoint(a,b,f);
      cv.line(a,puck,6,[57,143,136]);cv.line(a,puck,2,[137,242,217]);
      left-=lengths[i];
    }
    if(elapsed>=ANIMATION_MS){
      cv.disk(puck.x,puck.y,21,outcome.won?[74,171,148]:[193,102,79]);
      cv.disk(puck.x,puck.y,15,outcome.won?[37,89,85]:[103,56,55]);
    }
  }
  cv.disk(puck.x,puck.y,9,[110,250,215]);cv.disk(puck.x,puck.y,5,[223,255,244]);
  cv.rect(0,HEIGHT-5,WIDTH,5,[20,33,39]);cv.rect(0,HEIGHT-5,WIDTH*Math.max(0,Math.min(1,remainingRatio)),5,[68,195,163]);
  // Anonymous visual per-session marker; source assets and account names are not embedded.
  const mask=createHash('sha256').update(sessionId).digest().readUInt16BE();
  cv.rect(WIDTH-44,HEIGHT-44,33,33,[18,28,33]);
  for(let i=0;i<16;i++)cv.rect(WIDTH-40+(i%4)*7,HEIGHT-40+Math.floor(i/4)*7,4,4,(mask>>i)&1?[110,162,153]:[48,70,75]);
  return png(cv.pixels);
}
