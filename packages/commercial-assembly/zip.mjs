import {pngCRC} from '../commercial-art/png.mjs';

const sigLocal=0x04034b50,sigCentral=0x02014b50,sigEnd=0x06054b50;
const fixedDate=0x21; // DOS 1980-01-01; timestamp, file order and modes are reproducible.
const safePath=/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/u;

/** ZIP STORE, safe relative paths only; inputs are known finished build bytes. */
export function zipFiles(files) {
  const names=Object.keys(files).sort();
  if(!names.length||names.length>64||names.some(name=>name.length>120||!safePath.test(name)))throw Error('ASSEMBLY_ZIP_PATH');
  const local=[],directory=[];
  let offset=0,centralSize=0;
  for(const name of names){
    const file=files[name], key=Buffer.from(name,'ascii');
    if(!Buffer.isBuffer(file)||file.length===0||file.length>2*1024*1024)throw Error('ASSEMBLY_ZIP_SIZE');
    const crc=pngCRC(file);
    const h=Buffer.alloc(30);
    h.writeUInt32LE(sigLocal,0);h.writeUInt16LE(20,4);h.writeUInt16LE(fixedDate,12);h.writeUInt32LE(crc,14);
    h.writeUInt32LE(file.length,18);h.writeUInt32LE(file.length,22);h.writeUInt16LE(key.length,26);
    local.push(h,key,file);
    const e=Buffer.alloc(46);
    e.writeUInt32LE(sigCentral,0);e.writeUInt16LE((3<<8)|20,4);e.writeUInt16LE(20,6);e.writeUInt16LE(fixedDate,14);
    e.writeUInt32LE(crc,16);e.writeUInt32LE(file.length,20);e.writeUInt32LE(file.length,24);
    e.writeUInt16LE(key.length,28);e.writeUInt32LE((0o100644<<16)>>>0,38);e.writeUInt32LE(offset,42);
    directory.push(e,key);centralSize+=e.length+key.length;
    offset+=h.length+key.length+file.length;
  }
  if(offset+centralSize>14*1024*1024)throw Error('ASSEMBLY_ZIP_LIMIT');
  const end=Buffer.alloc(22);
  end.writeUInt32LE(sigEnd,0);end.writeUInt16LE(names.length,8);end.writeUInt16LE(names.length,10);
  end.writeUInt32LE(centralSize,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...directory,end],offset+centralSize+22);
}
