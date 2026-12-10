import {createHash,createCipheriv,createDecipheriv,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const roles=new Set(['owner','operator','reviewer','worker','buyer','provider','auditor']);
export const keySafe = value => typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
export const digestSafe = value => typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export function actorAuthenticator(config) {
  if(!Array.isArray(config?.principals)||!config.principals.length||config.principals.length>2000)throw Error('Commercial identity configuration required');
  const hashes=new Set();
  const principals=config.principals.map(p=>{
    if(!p||!keySafe(p.tenantId)||!keySafe(p.userId)||!digestSafe(p.tokenHash)||!roles.has(p.role)||hashes.has(p.tokenHash))throw Error('Invalid identity configuration');
    hashes.add(p.tokenHash);
    return {...p,token:Buffer.from(p.tokenHash,'hex')};
  });
  return authorization=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(authorization||'')?.[1];
    if(!token)return null;
    const d=Buffer.from(hash(token),'hex');
    let match;
    for(const p of principals) if(timingSafeEqual(d,p.token))match=p;
    return match&&{tenantId:match.tenantId,userId:match.userId,role:match.role};
  };
}
export function install(db){
  db.exec(`
  CREATE TABLE IF NOT EXISTS comm_wallet(tenant TEXT PRIMARY KEY,available INTEGER NOT NULL CHECK(available>=0),held INTEGER NOT NULL CHECK(held>=0),spent INTEGER NOT NULL CHECK(spent>=0)) STRICT;
  CREATE TABLE IF NOT EXISTS comm_hold(id TEXT PRIMARY KEY,tenant TEXT NOT NULL, amount INTEGER NOT NULL, ref TEXT NOT NULL,state TEXT NOT NULL, UNIQUE(tenant,ref)) STRICT;
  CREATE TABLE IF NOT EXISTS comm_money_events(tenant TEXT NOT NULL,kind TEXT NOT NULL,ref TEXT NOT NULL, amount INTEGER NOT NULL,at INTEGER NOT NULL,actor TEXT NOT NULL,PRIMARY KEY(tenant,kind,ref)) STRICT;
  CREATE TABLE IF NOT EXISTS comm_vault(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,provider TEXT NOT NULL,name TEXT NOT NULL,iv TEXT NOT NULL,tag TEXT NOT NULL,cipher TEXT NOT NULL,added INTEGER NOT NULL,UNIQUE(tenant,provider,name)) STRICT;
  CREATE TABLE IF NOT EXISTS comm_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,tenant TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,status TEXT NOT NULL,at INTEGER NOT NULL) STRICT;
  `);
}
const readWallet=(db,t)=>db.prepare('SELECT available,held,spent FROM comm_wallet WHERE tenant=?').get(t)||{available:0,held:0,spent:0};
const cents=(v)=>Number.isSafeInteger(v)&&v>0&&v<=100000000;
const vaultId=(a,b,c)=>JSON.stringify([a,b,c]);
function vaultEncrypt(key,tenant,provider,name,secret){
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(vaultId(tenant,provider,name)));
  const bytes=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);
  return {iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),cipher:bytes.toString('hex')};
}
export function getProviderSecret(ctx,{credentialId,provider}){
  const row=ctx.db.prepare('SELECT * FROM comm_vault WHERE id=? AND tenant=? AND provider=?').get(credentialId,ctx.actor.tenantId,provider);
  if(!row||!ctx.vaultKey||!ctx.allowedProviders?.includes(provider))ctx.fail('CREDENTIAL_UNAVAILABLE','Configured credential not available',409);
  const d=createDecipheriv('aes-256-gcm',ctx.vaultKey,Buffer.from(row.iv,'hex'));
  d.setAAD(Buffer.from(vaultId(row.tenant,row.provider,row.name)));d.setAuthTag(Buffer.from(row.tag,'hex'));
  return Buffer.concat([d.update(Buffer.from(row.cipher,'hex')),d.final()]).toString('utf8');
}
export function handle(ctx,action,b){
  const {db,actor:{tenantId:t,userId:u,role},now,fail}=ctx;
  const allow=(...rs)=>{if(!rs.includes(role))fail('FORBIDDEN','此角色不可执行该操作',403);};
  if(action==='account.me')return {tenantId:t,userId:u,role};
  if(action==='account.audit'){
    allow('owner','auditor');
    return {events:db.prepare('SELECT seq,actor,action,status,at FROM comm_audit WHERE tenant=? ORDER BY seq DESC LIMIT 100').all(t)};
  }
  if(action==='vault.list'){
    allow('owner','operator');
    return {credentials:db.prepare('SELECT id,provider,name,added FROM comm_vault WHERE tenant=? ORDER BY added DESC').all(t)};
  }
  if(action==='vault.set'){
    allow('owner');
    if(!ctx.vaultKey)fail('VAULT_DISABLED','凭据保险箱未配置',409);
    if(!keySafe(b.name)||!ctx.allowedProviders?.includes(b.provider)||typeof b.secret!=='string'||b.secret.length<12||b.secret.length>4096)fail('BAD_INPUT','无效的凭据名称、供应商或密钥',422);
    const entry=vaultEncrypt(ctx.vaultKey,t,b.provider,b.name,b.secret);
    const put=db.prepare('INSERT INTO comm_vault VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant,provider,name) DO UPDATE SET iv=excluded.iv,tag=excluded.tag,cipher=excluded.cipher,added=excluded.added RETURNING id,provider,name,added');
    return put.get(randomUUID(),t,b.provider,b.name,entry.iv,entry.tag,entry.cipher,now);
  }
  if(action==='vault.remove'){
    allow('owner');
    if(!keySafe(b.credentialId))fail('BAD_INPUT','需要凭据 ID',422);
    if(!db.prepare('DELETE FROM comm_vault WHERE id=? AND tenant=?').run(b.credentialId,t).changes)fail('NOT_FOUND','凭据不存在',404);
    return {removed:true};
  }
  if(action==='billing.balance'){allow('owner','operator','auditor');return readWallet(db,t);}
  if(action==='billing.ledger'){
    allow('owner','auditor');
    return {entries:db.prepare('SELECT kind,ref AS reference,amount,at,actor FROM comm_money_events WHERE tenant=? ORDER BY at DESC LIMIT 100').all(t)};
  }
  const entry=(kind,ref,amount)=>db.prepare('INSERT INTO comm_money_events VALUES(?,?,?,?,?,?)').run(t,kind,ref,amount,now,u);
  if(action==='billing.credit'){
    allow('owner');
    if(!ctx.creditEnabled)fail('CREDIT_DISABLED','没有经过批准的积分入账通道',409);
    if(!cents(b.amount)||!keySafe(b.reference))fail('BAD_INPUT','积分金额或单号不合法',422);
    if(db.prepare("SELECT 1 FROM comm_money_events WHERE tenant=? AND kind='CREDIT' AND ref=?").get(t,b.reference))fail('DUPLICATE_REFERENCE','入账单号已处理',409);
    db.prepare('INSERT INTO comm_wallet VALUES(?,?,0,0) ON CONFLICT(tenant) DO UPDATE SET available=available+excluded.available').run(t,b.amount);
    entry('CREDIT',b.reference,b.amount);return readWallet(db,t);
  }
  if(action==='billing.reserve'){
    allow('owner','operator');
    if(!cents(b.amount)||!keySafe(b.reference))fail('BAD_INPUT','积分金额或单号不合法',422);
    if(b.reference.startsWith('gen:')&&ctx.gatewayInternal!==true)fail('FORBIDDEN','生成预算必须由网关登记',403);
    if(db.prepare('SELECT 1 FROM comm_hold WHERE tenant=? AND ref=?').get(t,b.reference))fail('DUPLICATE_REFERENCE','预留单号已处理',409);
    if(!db.prepare('UPDATE comm_wallet SET available=available-?,held=held+? WHERE tenant=? AND available>=?').run(b.amount,b.amount,t,b.amount).changes)fail('INSUFFICIENT_CREDITS','积分不足',409);
    const id=randomUUID();db.prepare("INSERT INTO comm_hold VALUES(?,?,?,?,'HELD')").run(id,t,b.amount,b.reference);entry('RESERVED',id,b.amount);
    return {reservationId:id,state:'HELD',balance:readWallet(db,t)};
  }
  if(action==='billing.settle'||action==='billing.release'){
    allow('owner','operator');
    if(!keySafe(b.reservationId))fail('BAD_INPUT','需要预留 ID',422);
    const row=db.prepare('SELECT * FROM comm_hold WHERE id=? AND tenant=?').get(b.reservationId,t);
    if(!row)fail('NOT_FOUND','未找到预留',404);
    if(row.ref.startsWith('gen:')&&ctx.gatewayAuthorizedHold!==row.id)fail('RECONCILE_REQUIRED','生成预算只能由授权网关处理',409);
    if(row.state!=='HELD')fail('INVALID_STATE','该预留已处理',409);
    const next=action==='billing.settle'?'SETTLED':'RELEASED';
    db.prepare('UPDATE comm_hold SET state=? WHERE id=? AND tenant=?').run(next,row.id,t);
    db.prepare('UPDATE comm_wallet SET available=available+?,held=held-?,spent=spent+? WHERE tenant=?').run(next==='RELEASED'?row.amount:0,row.amount,next==='SETTLED'?row.amount:0,t);
    entry(next,row.id,row.amount);return {reservationId:row.id,state:next,balance:readWallet(db,t)};
  }
  fail('NOT_FOUND','未知操作',404);
}
