import {inflateSync} from 'node:zlib';

export const MAX_BYTES=2*1024*1024;
export const MAX_DIMENSION=2048;
const signature=Buffer.from([137,80,78,71,13,10,26,10]);
const sampleCount={0:1,2:3,3:1,4:2,6:4};
const validDepth={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
const allowedAncillary=new Set(['gAMA','cHRM','sRGB','sBIT','pHYs','tRNS']);
const beforePalette=new Set(['gAMA','cHRM','sRGB','sBIT']);
const crcTable=Uint32Array.from({length:256},(_,index)=>{
  let n=index;
  for(let i=0;i<8;i++)n=n&1?(0xedb88320^(n>>>1)):(n>>>1);
  return n>>>0;
});
export function pngCRC(bytes){
  let crc=0xffffffff;
  for(const b of bytes)crc=crcTable[(crc^b)&255]^(crc>>>8);
  return (crc^0xffffffff)>>>0;
}
function invalid(){throw new Error('只接受校验完整、无嵌入元数据、非交错的限幅 PNG。');}
export function inspectPng(bytes) {
  if(!Buffer.isBuffer(bytes)||bytes.length<57||bytes.length>MAX_BYTES||!bytes.subarray(0,8).equals(signature))invalid();
  const chunks=[],ancillary=new Set();
  let at=8,w=0,h=0,depth=0,color=0,palette=0,seenHeader=false,seenData=false,seenEnd=false;
  while(at<bytes.length){
    if(seenEnd||bytes.length-at<12)invalid();
    const len=bytes.readUInt32BE(at);
    if(len>MAX_BYTES||len>bytes.length-at-12)invalid();
    const type=bytes.toString('latin1',at+4,at+8);
    const end=at+8+len,data=bytes.subarray(at+8,end);
    if(!/^[A-Za-z]{4}$/u.test(type)||pngCRC(bytes.subarray(at+4,end))!==bytes.readUInt32BE(end))invalid();
    at=end+4;
    if(!seenHeader&&type!=='IHDR')invalid();
    if(type==='IHDR'){
      if(seenHeader||len!==13)invalid();seenHeader=true;
      w=data.readUInt32BE(0);h=data.readUInt32BE(4);depth=data[8];color=data[9];
      if(w<1||h<1||w>MAX_DIMENSION||h>MAX_DIMENSION||!(validDepth[color]?.includes(depth))||data[10]!==0||data[11]!==0||data[12]!==0)invalid();
    }else if(type==='PLTE'){
      if(seenData||palette||[0,4].includes(color)||len%3!==0||len<3||len>768||(color===3&&len/3>2**depth))invalid();
      palette=len/3;
    }else if(type==='IDAT'){
      if(color===3&&!palette)invalid();
      seenData=true;chunks.push(data);
    }else if(type==='IEND'){
      if(!seenData||len!==0)invalid();
      seenEnd=true;
    }else{
      if(seenData||!allowedAncillary.has(type)||ancillary.has(type)||(palette&&beforePalette.has(type)))invalid();
      ancillary.add(type);
      if(type==='sRGB'&&(len!==1||data[0]>3))invalid();
      if(type==='gAMA'&&(len!==4||data.readUInt32BE()===0))invalid();
      if(type==='cHRM'&&len!==32)invalid();
      if(type==='pHYs'&&(len!==9||data[8]>1))invalid();
      if(type==='sBIT'&&(len!==(color===3?3:sampleCount[color])||
          data.some(x=>x<1||x>(color===3?8:depth))))invalid();
      if(type==='tRNS'&&!(
          color===0&&len===2||color===2&&len===6||color===3&&palette&&len>=1&&len<=palette
        ))invalid();
    }
  }
  if(!seenEnd)invalid();
  const stride=Math.ceil(w*sampleCount[color]*depth/8)+1;
  const decodedBytes=stride*h;
  const compressed=Buffer.concat(chunks);
  let image;
  try{image=inflateSync(compressed,{maxOutputLength:decodedBytes+1,info:true});}catch{invalid();}
  if(image.buffer.length!==decodedBytes||image.engine.bytesWritten!==compressed.length)invalid();
  for(let y=0;y<h;y++)if(image.buffer[y*stride]>4)invalid();
  return {width:w,height:h,depth,colorType:color,byteLength:bytes.length};
}
