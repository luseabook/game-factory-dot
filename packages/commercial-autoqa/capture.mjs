/** Trusted local capture worker. The independent private key never goes into the API. */
import {parseArgs} from "node:util";
import {readFileSync,writeFileSync} from "node:fs";
import {captureRun} from "./browser.mjs";
const {values:args}=parseArgs({options:{
  plan:{type:"string"},artifact:{type:"string"},"artifact-key":{type:"string"},
  "capture-key":{type:"string"},out:{type:"string"},
}});
for(const option of ["plan","artifact","artifact-key","capture-key","out"]){
  if(!args[option])throw Error("Required option --"+option);
}
const plan=JSON.parse(readFileSync(args.plan,"utf8"));
const signed=JSON.parse(readFileSync(args.artifact,"utf8"));
const artifact={manifest:signed.manifest,signature:signed.signature,
  files:Object.fromEntries(Object.entries(signed.files).map(([n,b64])=>[n,Buffer.from(b64,"base64")]))};
const receipt=await captureRun({plan,artifact,
  artifactVerificationKey:readFileSync(args["artifact-key"]),captureSigningKey:readFileSync(args["capture-key"])});
writeFileSync(args.out,JSON.stringify(receipt),{flag:"wx",mode:0o600});
console.log(JSON.stringify({runId:plan.runId,kind:receipt.manifest.kind,caseCount:receipt.manifest.runs.length,
  frameCount:receipt.manifest.files.length,collectorFailure:receipt.manifest.failure?.code??null}));
