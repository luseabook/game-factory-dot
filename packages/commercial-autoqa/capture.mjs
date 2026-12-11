/** Trusted local capture worker. The independent private key never goes into the API. */
import {parseArgs} from "node:util";
import {readFileSync,writeFileSync} from "node:fs";
import {captureRun} from "./browser.mjs";
import {hash,isHash,isObject} from "./plan.mjs";
const {values:args}=parseArgs({options:{
  plan:{type:"string"},artifact:{type:"string"},"artifact-key":{type:"string"},
  "capture-key":{type:"string"},out:{type:"string"},
}});
for(const option of ["plan","artifact","artifact-key","capture-key","out"]){
  if(!args[option])throw Error("Required option --"+option);
}
const plan=JSON.parse(readFileSync(args.plan,"utf8"));
const payload=JSON.parse(readFileSync(args.artifact,"utf8"));
let signed=payload.artifact??payload.package??payload;
if(!signed.files&&typeof signed.base64==="string"){
  const raw=Buffer.from(signed.base64,"base64");
  if(!isHash(signed.sha256)||raw.toString("base64")!==signed.base64||hash(raw)!==signed.sha256)
    throw Error("Signed package transport digest mismatch");
  signed=JSON.parse(raw.toString("utf8"));
}
if(!isObject(signed.files))throw Error("Signed artifact has no file collection");
const artifact={...signed,
  files:Object.fromEntries(Object.entries(signed.files).map(([n,b64])=>[n,Buffer.from(b64,"base64")]))};
const receipt=await captureRun({plan,artifact,
  artifactVerificationKey:readFileSync(args["artifact-key"]),captureSigningKey:readFileSync(args["capture-key"])});
writeFileSync(args.out,JSON.stringify(receipt),{flag:"wx",mode:0o600});
console.log(JSON.stringify({runId:plan.runId,kind:receipt.manifest.kind,caseCount:receipt.manifest.runs.length,
  frameCount:receipt.manifest.files.length,collectorFailure:receipt.manifest.failure?.code??null}));
