import { createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RULESET_ID } from '../graybox/engine.mjs';

const SHA = value => createHash('sha256').update(value).digest('hex');
const runtimeImport = /^import \{ BOARD, DEFAULT_SEED, RULESET_ID, getLayout, simulate, validateSeed \} from '\.\.\/graybox\/engine\.mjs';\r?\n/;
const config = source => JSON.stringify(source,null,2)+'\n';

/** No arbitrary source, identifiers, credentials, or platform deployment inputs. */
export async function buildDouyin(options) {
  if (!options || Object.keys(options).join(',') !== 'outDir' || typeof options.outDir!=='string' || !options.outDir.trim()) {
    throw new TypeError('Use an output directory only; choose the AppID in the authorized developer IDE.');
  }
  const [engine,runtime] = await Promise.all([
    readFile(new URL('../graybox/engine.mjs',import.meta.url),'utf8'),
    readFile(new URL('./runtime.mjs',import.meta.url),'utf8'),
  ]);
  if (!runtimeImport.test(runtime)) throw new Error('Douyin renderer dependency contract changed.');
  const shared=engine.replace(/^export (const|function) /gm,'$1 ');
  const shell=runtime.replace(runtimeImport,'').replace(/^export function /gm,'function ');
  if (/^\s*(?:import|export)\s/m.test(shared+'\n'+shell)) throw new Error('Bundle requires dependency-free JavaScript.');
  const game=`/* Switchlane native graybox; rules ${RULESET_ID}; engine sha256 ${SHA(engine)} */\n(function () {\n'use strict';\n`
    +shared+'\n'+shell+`
const host = typeof GameGlobal === 'object' && GameGlobal ? GameGlobal : null;
const platform = typeof tt !== 'undefined' ? tt : host && host.tt;
const frame = typeof requestAnimationFrame === 'function'
  ? cb => requestAnimationFrame(cb) : host && typeof host.requestAnimationFrame === 'function'
    ? cb => host.requestAnimationFrame(cb) : undefined;
const cancelFrame = typeof cancelAnimationFrame === 'function'
  ? id => cancelAnimationFrame(id) : host && typeof host.cancelAnimationFrame === 'function'
    ? id => host.cancelAnimationFrame(id) : undefined;
createDouyinGame(platform, { raf: frame, cancelRaf: cancelFrame });
})();\n`;
  const files={
    'game.js':game,
    'game.json':config({deviceOrientation:'portrait'}),
    'project.config.json':config({description:'Switchlane native graybox',projectname:'Switchlane',setting:{es6:true}}),
  };
  const dir=resolve(options.outDir);
  await mkdir(dir,{recursive:true});
  if ((await readdir(dir)).length) throw new Error('Output directory must be empty; no existing files were replaced.');
  const written=[];
  try {
    for (const [name,body] of Object.entries(files)) {
      const path=resolve(dir,name);
      const file=await open(path,'wx');
      written.push(path);
      try { await file.writeFile(body); }
      finally { await file.close(); }
    }
  } catch (error) {
    await Promise.allSettled(written.map(path=>unlink(path)));
    throw error;
  }
  const artifacts=Object.entries(files).map(([name,body])=>({name,sha256:SHA(body),bytes:Buffer.byteLength(body)}));
  return { files:artifacts, rulesetId:RULESET_ID, engineSha256:SHA(engine), buildSha256:SHA(JSON.stringify(artifacts)) };
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const args=process.argv.slice(2);
  try {
    if (args.length!==2 || args[0]!=='--out' || args[1].startsWith('--')) {
      throw new Error('Usage: node packages/douyin-runtime/build.mjs --out OUTPUT_DIR');
    }
    const result=await buildDouyin({outDir:args[1]});
    console.log(JSON.stringify(result,null,2));
  } catch (error) {
    console.error('Native build stopped:',error.message);
    process.exitCode=1;
  }
}
