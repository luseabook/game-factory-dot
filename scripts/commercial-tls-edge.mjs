import http from 'node:http';
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

const limit=9*1024*1024;
const digest=x=>createHash('sha256').update(x).digest('hex');
const reject=(res,status,msg)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({error:{message:msg}}));};
export function createCommercialEdge({origin,backend,key,cert,rate=600,clock=Date.now,stripeWebhook=false,institutionWebhook=false}={}){
  const target=new URL(backend),front=new URL(origin);
  if(front.protocol!=='https:'||front.pathname!=='/'||front.search||front.hash||front.username||front.password||
     target.origin!==backend||target.protocol!=='http:'||target.hostname!=='127.0.0.1'||!target.port||
     !Number.isInteger(rate)||rate<10||rate>6000)throw Error('Require canonical HTTPS public origin and explicit loopback backend');
  const buckets=new Map();
  function accept(id){
    const now=clock(),window=Math.floor(now/60000);
    for(const [key,x] of buckets)if(x.window<window-1)buckets.delete(key);
    const old=buckets.get(id);
    if(!old&&buckets.size>=5000)return false;
    const x=old?.window===window?old:{window,requests:0};
    if(x.requests>=rate)return false;x.requests++;buckets.set(id,x);return true;
  }
  const server=https.createServer({key,cert,minVersion:'TLSv1.2',requestTimeout:18000,headersTimeout:10000,maxHeaderSize:24100},(req,res)=>{
    if(req.headers.host!==front.host)return reject(res,421,'Unexpected authority');
    if(!req.url?.startsWith('/')||req.url.startsWith('//')||req.url.includes('\\')||req.url.length>4000)return reject(res,400,'Invalid request path');
    const u=new URL(req.url,front);
    if(u.origin!==front.origin||!(u.pathname==='/'||u.pathname==='/commercial'||u.pathname.startsWith('/commercial/')||u.pathname==='/storefront'||u.pathname==='/storefront/'||u.pathname==='/storefront/api/listings'||u.pathname.startsWith('/storefront/api/listings/'))||
       !['GET','HEAD','POST'].includes(req.method))return reject(res,404,'Route unavailable');
    if(req.headers.origin&&req.headers.origin!==front.origin)return reject(res,403,'Cross-origin requests are blocked');
    const stripeCallback=stripeWebhook===true&&u.pathname==='/commercial/provider/stripe-webhook';
    const institutionCallback=institutionWebhook===true&&u.pathname==='/commercial/provider/institution-webhook';
    const paymentCallback=stripeCallback||institutionCallback;
    if(req.method==='POST'&&!['/commercial/api','/commercial/enroll'].includes(u.pathname)&&!paymentCallback)return reject(res,404,'Route unavailable');
    if(Number(req.headers['content-length']||0)>limit)return reject(res,413,'Request exceeded size boundary');
    // Do not trust a client-supplied X-Forwarded-For header.
    if(!accept(digest(req.socket.remoteAddress||'unknown')))return reject(res,429,'Rate exceeded');
    const headers={host:target.host};
    for(const k of ['content-type','authorization','idempotency-key','accept','content-length'])if(typeof req.headers[k]==='string')headers[k]=req.headers[k];
    if(stripeCallback&&typeof req.headers['stripe-signature']==='string')headers['stripe-signature']=req.headers['stripe-signature'];
    if(institutionCallback&&typeof req.headers['x-game-factory-institution-signature']==='string')
      headers['x-game-factory-institution-signature']=req.headers['x-game-factory-institution-signature'];
    if(req.headers.origin)headers.origin=target.origin;
    const up=http.request({hostname:target.hostname,port:target.port,method:req.method,path:u.pathname+u.search,headers,timeout:20000},reply=>{
      const h={'strict-transport-security':'max-age=31536000','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
      for(const name of ['content-type','content-security-policy','permissions-policy','cross-origin-resource-policy','retry-after'])if(typeof reply.headers[name]==='string')h[name]=reply.headers[name];
      if(typeof reply.headers.location==='string'&&/^\/commercial(?:\/|$)/.test(reply.headers.location))h.location=reply.headers.location;
      res.writeHead(reply.statusCode||502,h);reply.pipe(res);
    });
    up.on('timeout',()=>up.destroy(Error('backend timeout')));
    up.on('error',()=>{if(!res.headersSent)reject(res,502,'Private backend unavailable');else res.end();});
    let total=0,over=false;
    req.on('data',part=>{total+=part.length;if(total>limit&&!over){over=true;if(!res.headersSent)reject(res,413,'Request exceeded size boundary');up.destroy();req.resume();}});
    req.once('aborted',()=>up.destroy());
    res.once('close',()=>{if(!res.writableEnded)up.destroy();});
    req.pipe(up);
  });
  server.maxRequestsPerSocket=1000;
  return server;
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  if(process.env.GF_ENABLE_PUBLIC_EDGE!=='operator-approved')throw Error('Public edge is off by default');
  const origin=process.env.GF_PUBLIC_ORIGIN;
  const edge=createCommercialEdge({origin,stripeWebhook:process.env.FACTORY_STRIPE_WEBHOOK_ENABLED==='operator-reviewed',institutionWebhook:process.env.FACTORY_INSTITUTION_WEBHOOK_ENABLED==='operator-reviewed',backend:process.env.GF_CONTROL_BACKEND,key:readFileSync(process.env.GF_TLS_KEY_FILE),cert:readFileSync(process.env.GF_TLS_CERT_FILE)});
  const port=Number(new URL(origin).port||443);
  edge.listen(port,process.env.GF_EDGE_BIND||'127.0.0.1',()=>console.log('Commercial TLS edge listening with explicit operator configuration'));
}
