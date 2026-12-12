import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import ts from 'typescript';

const root=path.resolve(import.meta.dirname,'..'),compiled=await mkdtemp(path.join(tmpdir(),'insuserve1-login-security-'));
for(const name of ['contracts','client-access','permissions','notifications','server','login-security']){
 const source=await readFile(path.join(root,'lib',`${name}.ts`),'utf8');
 const result=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace(/from '(\.\/[\w-]+)'/g,"from '$1.mjs'");
 await writeFile(path.join(compiled,`${name}.mjs`),result);
}
const service=await import(pathToFileURL(path.join(compiled,'login-security.mjs')).href);
const migrations=await Promise.all((await readdir(path.join(root,'drizzle'))).filter(f=>f.endsWith('.sql')).sort().map(file=>readFile(path.join(root,'drizzle',file),'utf8')));
after(()=>rm(compiled,{recursive:true,force:true}));
const ORIGIN='https://workspace.example.com',KEY='a8'.repeat(32),SECRET='private-ms-client-secret',TOKEN='private-graph-bearer-token';
const config=()=>({APP_ORIGIN:ORIGIN,EMAIL_LOGIN_CODES_REQUIRED:'true',EMAIL_LOGIN_HMAC_KEY:KEY,NOTIFICATION_MS_TENANT_ID:'12345678-1234-1234-1234-123456789abc',NOTIFICATION_MS_CLIENT_ID:'abcdef12-abcd-abcd-abcd-abcdef123456',NOTIFICATION_MS_CLIENT_SECRET:SECRET,NOTIFICATION_FROM_EMAIL:'santosh@insuserve1.com'});
function fixture(t){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON');for(const migration of migrations)sql.exec(migration);
 function statement(query,args=[]){const run=()=>({success:true,meta:{changes:Number(sql.prepare(query).run(...args).changes)}});return{bind:(...values)=>statement(query,values),first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args),success:true,meta:{}}),run:async()=>run(),runSync:run};}
 const db={prepare:query=>statement(query),batch:async statements=>{sql.exec('BEGIN IMMEDIATE');try{const result=statements.map(s=>s.runSync());sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}}};
 const addUser=(id,role='employee')=>{const user={id,subjectId:`subject-${id}`,email:`${id}@example.com`,name:`Test ${id}`,role,status:'active',timezone:'UTC',location:'',weeklyHours:40,createdAt:new Date().toISOString()};sql.prepare('INSERT INTO users(id,subject_id,name,email,role,status,timezone,created_at) VALUES(?,?,?,?,?,?,?,?)').run(user.id,user.subjectId,user.name,user.email,user.role,user.status,user.timezone,user.createdAt);return user;};
 const admin=addUser('admin','super_admin'),employee=addUser('employee'),other=addUser('other');
 sql.prepare("INSERT INTO settings(id,org_timezone,idle_after_minutes,heartbeat_seconds,max_shift_hours,company_name,owner_user_id,created_at) VALUES(1,'UTC',5,30,16,'Insuserve1',?,?)").run(admin.id,admin.createdAt);
 t.after(()=>sql.close());return{db,sql,admin,employee,other,addUser,env:config()};
}
const request=(actor,action,extras={})=>new Request(`${ORIGIN}/api/security`,{method:action?'POST':'GET',headers:{'oai-authenticated-user-id':actor.subjectId,'oai-authenticated-user-email':actor.email,...(action?{origin:ORIGIN,'content-type':'application/json'}:{}),...(extras.headers??{}),...(extras.cookie?{cookie:extras.cookie}:{})},...(action?{body:extras.raw??JSON.stringify({action,...(extras.code?{code:extras.code}:{}),...(extras.body??{})})}:{})});
const run=(f,actor=f.employee,action,extras={})=>service.handleLoginSecurityRequest(request(actor,action,extras),f.db,extras.env??f.env);
const cookieValue=response=>response.headers.getSetCookie().filter(v=>!v.includes('Max-Age=0')).map(v=>v.split(';')[0]).join('; ');
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function mockGraph(t,options={}){
 const calls=[],codes=[];t.mock.method(globalThis,'fetch',async(url,init={})=>{
  calls.push({url:String(url),init});
  if(String(url).startsWith('https://login.microsoftonline.com/')){if(options.tokenHook)await options.tokenHook();return options.tokenStatus?json({error:SECRET},options.tokenStatus):json({access_token:TOKEN,token_type:'Bearer'});}
  if(String(url).startsWith('https://graph.microsoft.com/v1.0/users/')){const payload=JSON.parse(init.body);codes.push(payload.message.body.content.match(/\n\n(\d{6})\n\n/)[1]);if(options.sendHook)await options.sendHook();if(options.throwSend)throw new Error(TOKEN);return options.sendStatus?json({error:TOKEN},options.sendStatus):new Response(null,{status:202});}
  throw new Error('Unexpected request');
 });return{calls,codes};
}
async function issue(f,mock,actor=f.employee){const response=await run(f,actor,'send');return{response,cookie:cookieValue(response),code:mock.codes.at(-1)};}
async function authorize(f,mock,actor=f.employee){const sent=await issue(f,mock,actor);const response=await run(f,actor,'verify',{cookie:sent.cookie,code:sent.code});return{...sent,response,proof:cookieValue(response)};}
const clearCooldown=f=>f.sql.prepare("UPDATE login_security_limits SET next_send_at='2000-01-01T00:00:00.000Z'").run();

test('setup status remains available without enabling the policy; enabled missing configuration fails closed',async t=>{
 const f=fixture(t);const mock=mockGraph(t);const pending={APP_ORIGIN:ORIGIN,NOTIFICATION_FROM_EMAIL:'santosh@insuserve1.com'};
 const status=await service.requireLoginVerification(request(f.employee),f.db,pending);assert.equal(status.mode,'setup_required');assert.equal(status.required,false);assert.equal(status.configured,false);assert.equal(status.verified,false);assert.match(status.maskedEmail,/^e\*+@example\.com$/);
 await assert.rejects(service.requireLoginVerification(request(f.employee),f.db,{...pending,EMAIL_LOGIN_CODES_REQUIRED:'true'}),{status:503,code:'EMAIL_SECURITY_UNAVAILABLE'});
 assert.equal((await service.requireLoginVerification(request(f.employee),f.db,{...f.env,EMAIL_LOGIN_CODES_REQUIRED:'false'})).mode,'disabled');assert.equal(mock.calls.length,0);
 for(const value of ['short','abcg'.repeat(16),'a'.repeat(63)])assert.equal((await service.readLoginSecurityStatus(request(f.employee),f.db,{...f.env,EMAIL_LOGIN_HMAC_KEY:value})).configured,false);
});

test('native identity and active membership remain mandatory; mandatory email must match every role',async t=>{
 const f=fixture(t);mockGraph(t);await assert.rejects(service.readLoginSecurityStatus(new Request(`${ORIGIN}/api/security`),f.db,f.env),{status:401});
 for(const role of ['super_admin','operations_manager','manager','management','it_admin','employee','client']){
  const user=f.addUser(`role-${role}`,role);f.sql.prepare('UPDATE users SET email=? WHERE id=?').run(`changed-${role}@example.com`,user.id);
  await assert.rejects(run(f,user,'send'),e=>e.status===403);
 }
 f.sql.prepare("UPDATE users SET status='inactive' WHERE id=?").run(f.employee.id);await assert.rejects(run(f,f.employee,'send'),{status:403});
});

test('code delivery uses only trusted email, fixed Graph endpoints and hashed stored secrets',async t=>{
 const f=fixture(t);const mock=mockGraph(t);const sent=await issue(f,mock);const status=await sent.response.json();
 assert.equal(status.accepted,true);assert.equal(status.challengePending,true);assert.ok(status.resendAfterSeconds>0&&status.resendAfterSeconds<=60);assert.equal(status.verified,false);assert.ok(Date.parse(status.expiresAt)>Date.now()+9*60*1000);
 assert.match(sent.cookie,/^__Host-insuserve1-challenge=[a-f0-9]{64}$/);const header=sent.response.headers.getSetCookie()[0];for(const part of ['HttpOnly','Secure','SameSite=Lax','Path=/'])assert.ok(header.includes(part));assert.ok(!header.includes('Max-Age'));
 const payload=JSON.parse(mock.calls[1].init.body);assert.deepEqual(payload.message.toRecipients,[{emailAddress:{address:f.employee.email}}]);assert.equal(payload.saveToSentItems,false);assert.equal(mock.calls[1].url,'https://graph.microsoft.com/v1.0/users/santosh%40insuserve1.com/sendMail');assert.equal(mock.calls[0].init.redirect,'error');
 const stored=JSON.stringify(f.sql.prepare('SELECT * FROM login_challenges').all())+JSON.stringify(f.sql.prepare('SELECT * FROM audit_events').all());for(const secret of [KEY,SECRET,TOKEN,sent.cookie.split('=')[1]])assert.ok(!stored.includes(secret));assert.ok(!stored.includes(`\"${sent.code}\"`));assert.match(f.sql.prepare('SELECT code_hash FROM login_challenges').get().code_hash,/^[a-f0-9]{64}$/);
 await assert.rejects(run(f,f.employee,'send',{body:{email:'attacker@example.com'}}),{code:'INVALID_REQUEST'});assert.equal(mock.calls.length,2);
});

test('single-use verification creates bounded server proof and permits protected APIs',async t=>{
 const f=fixture(t),mock=mockGraph(t);await assert.rejects(service.requireLoginVerification(request(f.employee),f.db,f.env),{status:428,code:'EMAIL_VERIFICATION_REQUIRED'});
 const result=await authorize(f,mock),status=await result.response.json();assert.equal(status.verified,true);assert.ok(Date.parse(status.sessionExpiresAt)>Date.now()+11*60*60*1000);assert.ok(Date.parse(status.sessionExpiresAt)<=Date.now()+12*60*60*1000);
 assert.match(result.proof,/^__Host-insuserve1-login=[a-f0-9]{64}$/);assert.equal(result.response.headers.getSetCookie().length,2);assert.ok(!result.response.headers.getSetCookie()[0].includes('Max-Age'));assert.ok(result.response.headers.getSetCookie()[1].includes('Max-Age=0'));
 assert.equal((await service.requireLoginVerification(request(f.employee,null,{cookie:result.proof}),f.db,f.env)).verified,true);
 await assert.rejects(run(f,f.employee,'verify',{cookie:result.cookie,code:result.code}),{code:'EMAIL_CODE_INVALID'});assert.equal(f.sql.prepare('SELECT count(*) n FROM login_sessions').get().n,1);
 const stored=JSON.stringify(f.sql.prepare('SELECT * FROM login_sessions').all());assert.ok(!stored.includes(result.proof.split('=')[1]));
});

test('a copied challenge or proof cannot cross users, emails, expiry, or key rotations',async t=>{
 const f=fixture(t),mock=mockGraph(t),sent=await issue(f,mock);
 await assert.rejects(run(f,f.other,'verify',{cookie:sent.cookie,code:sent.code}),{code:'EMAIL_CODE_INVALID'});
 await assert.rejects(run(f,f.employee,'verify',{code:sent.code}),{code:'EMAIL_CODE_INVALID'});
 const response=await run(f,f.employee,'verify',{cookie:sent.cookie,code:sent.code}),proof=cookieValue(response);
 await assert.rejects(service.requireLoginVerification(request(f.other,null,{cookie:proof}),f.db,f.env),{status:428});
 await assert.rejects(service.requireLoginVerification(request(f.employee,null,{cookie:proof}),f.db,{...f.env,EMAIL_LOGIN_HMAC_KEY:'b9'.repeat(32)}),{status:428});
 f.sql.prepare("UPDATE login_sessions SET expires_at='2000-01-01T00:00:00.000Z'").run();await assert.rejects(service.requireLoginVerification(request(f.employee,null,{cookie:proof}),f.db,f.env),{status:428});
 f.sql.prepare("UPDATE users SET email='changed@example.com' WHERE id=?").run(f.employee.id);await assert.rejects(service.requireLoginVerification(request(f.employee,null,{cookie:proof}),f.db,f.env),{code:'EMAIL_IDENTITY_MISMATCH'});
});

test('five incorrect codes lock a challenge, expiry rejects it, and resend invalidates the previous code',async t=>{
 const f=fixture(t),mock=mockGraph(t),first=await issue(f,mock);const wrong=first.code==='000000'?'111111':'000000';
 for(let i=0;i<5;i++)await assert.rejects(run(f,f.employee,'verify',{cookie:first.cookie,code:wrong}),{code:'EMAIL_CODE_INVALID'});
 await assert.rejects(run(f,f.employee,'verify',{cookie:first.cookie,code:first.code}),{code:'EMAIL_CODE_INVALID'});assert.equal(f.sql.prepare('SELECT attempts FROM login_challenges').get().attempts,5);assert.equal((await (await run(f,f.employee,null,{cookie:first.cookie})).json()).challengePending,false);
 clearCooldown(f);const second=await issue(f,mock);await assert.rejects(run(f,f.employee,'verify',{cookie:first.cookie,code:first.code}),{code:'EMAIL_CODE_INVALID'});
 f.sql.prepare("UPDATE login_challenges SET expires_at='2000-01-01T00:00:00.000Z'").run();await assert.rejects(run(f,f.employee,'verify',{cookie:second.cookie,code:second.code}),{code:'EMAIL_CODE_INVALID'});
});

test('resend cooldown and ten-per-hour quota are per user and survive a new browser or logout',async t=>{
 const f=fixture(t),mock=mockGraph(t);let sent=await issue(f,mock);
 await assert.rejects(run(f,f.employee,'send'),e=>e.status===429&&e.retryAfterSeconds>0);
 await run(f,f.employee,'logout',{cookie:sent.cookie});await assert.rejects(run(f,f.employee,'send'),{status:429});
 for(let i=1;i<10;i++){clearCooldown(f);sent=await issue(f,mock);}
 clearCooldown(f);await assert.rejects(run(f,f.employee,'send'),e=>e.status===429&&e.retryAfterSeconds>3500);assert.equal(mock.codes.length,10);
 const independent=await issue(f,mock,f.other);assert.equal(independent.response.status,200);
});

test('twenty-per-hour guess budget spans resends and reset does not bypass it',async t=>{
 const f=fixture(t),mock=mockGraph(t);let last;
 for(let j=0;j<4;j++){clearCooldown(f);last=await issue(f,mock);const wrong=last.code==='000000'?'111111':'000000';for(let k=0;k<5;k++)await assert.rejects(run(f,f.employee,'verify',{cookie:last.cookie,code:wrong}),{code:'EMAIL_CODE_INVALID'});}
 clearCooldown(f);last=await issue(f,mock);await assert.rejects(run(f,f.employee,'verify',{cookie:last.cookie,code:last.code}),e=>e.status===429&&e.retryAfterSeconds>3500);assert.equal(f.sql.prepare('SELECT count(*) n FROM login_sessions').get().n,0);
});

test('concurrent valid submissions consume exactly once',async t=>{
 const f=fixture(t),mock=mockGraph(t),sent=await issue(f,mock);const results=await Promise.allSettled([run(f,f.employee,'verify',{cookie:sent.cookie,code:sent.code}),run(f,f.employee,'verify',{cookie:sent.cookie,code:sent.code})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.filter(r=>r.status==='rejected').length,1);assert.equal(f.sql.prepare('SELECT count(*) n FROM login_sessions').get().n,1);
});

test('concurrent send attempts reserve one challenge and submit one message',async t=>{
 const f=fixture(t);let release,entered;const gate=new Promise(resolve=>release=resolve),arrived=new Promise(resolve=>entered=resolve);const mock=mockGraph(t,{tokenHook:async()=>{entered();await gate;}});
 const pending=run(f,f.employee,'send');await arrived;await assert.rejects(run(f,f.employee,'send'),{status:429});release();await pending;assert.equal(mock.codes.length,1);
});

test('failed or ambiguous email sends invalidate the code and expose no provider secrets',async t=>{
 const f=fixture(t),mock=mockGraph(t,{throwSend:true});let failure;try{await run(f,f.employee,'send');}catch(error){failure=error;}assert.equal(failure.code,'EMAIL_CODE_SEND_FAILED');assert.equal(failure.retryAfterSeconds,60);
 const response=service.loginSecurityErrorResponse(failure);assert.equal(response.status,503);assert.equal(response.headers.get('retry-after'),'60');const body=JSON.stringify(await response.json());assert.ok(!body.includes(TOKEN));assert.ok(!body.includes(SECRET));assert.equal(f.sql.prepare('SELECT status,code_hash FROM login_challenges').get().status,'failed');assert.equal(f.sql.prepare('SELECT code_hash FROM login_challenges').get().code_hash,'');assert.equal(mock.codes.length,1);
});

test('membership change during token acquisition prevents email submission',async t=>{
 const f=fixture(t),mock=mockGraph(t,{tokenHook:async()=>f.sql.prepare("UPDATE users SET status='inactive' WHERE id=?").run(f.employee.id)});
 await assert.rejects(run(f,f.employee,'send'),{code:'EMAIL_CODE_SEND_FAILED'});assert.equal(mock.codes.length,0);assert.equal(mock.calls.length,1);
});

test('logout revokes proof even for inactive members or unavailable mail, and clears both cookies',async t=>{
 const f=fixture(t),mock=mockGraph(t),logged=await authorize(f,mock);f.sql.prepare("UPDATE users SET status='inactive' WHERE id=?").run(f.employee.id);
 const response=await run(f,f.employee,'logout',{cookie:logged.proof,env:{EMAIL_LOGIN_HMAC_KEY:KEY}});assert.equal((await response.json()).revoked,true);assert.equal(response.headers.getSetCookie().length,2);assert.ok(response.headers.getSetCookie().every(v=>v.includes('Max-Age=0')));assert.ok(f.sql.prepare('SELECT revoked_at FROM login_sessions').get().revoked_at);
 f.sql.prepare("UPDATE users SET status='active' WHERE id=?").run(f.employee.id);await assert.rejects(service.requireLoginVerification(request(f.employee,null,{cookie:logged.proof}),f.db,f.env),{status:428});
});

test('logout without the HMAC key revokes identity proofs before clearing cookies',async t=>{
 const f=fixture(t),mock=mockGraph(t),logged=await authorize(f,mock);await run(f,f.employee,'logout',{cookie:logged.proof,env:{}});assert.ok(f.sql.prepare('SELECT revoked_at FROM login_sessions').get().revoked_at);
});

test('logout with the challenge cookie revokes a verified proof response still in flight',async t=>{
 const f=fixture(t),mock=mockGraph(t),logged=await authorize(f,mock);
 // The browser has sent verify, but has not received its Set-Cookie response when logout begins.
 await run(f,f.employee,'logout',{cookie:logged.cookie});
 assert.equal(f.sql.prepare('SELECT status FROM login_challenges').get().status,'cancelled');
 await assert.rejects(service.requireLoginVerification(request(f.employee,null,{cookie:logged.proof}),f.db,f.env),{status:428});
});

test('logout storage failure does not report success or silently clear server revocation',async t=>{
 const f=fixture(t),mock=mockGraph(t),logged=await authorize(f,mock);const broken={...f.db,batch:async()=>{throw new Error('database inaccessible');}};
 await assert.rejects(service.handleLoginSecurityRequest(request(f.employee,'logout',{cookie:logged.proof}),broken,f.env));const response=service.loginSecurityErrorResponse(new Error('database inaccessible'));assert.equal(response.status,503);assert.equal(response.headers.getSetCookie().length,0);
});

test('mutation parsing rejects CSRF, malformed JSON, unexpected recipients and oversized bodies',async t=>{
 const f=fixture(t),mock=mockGraph(t);
 await assert.rejects(run(f,f.employee,'send',{headers:{origin:'https://attacker.example'}}),{status:403});
 await assert.rejects(run(f,f.employee,'logout',{headers:{origin:'https://attacker.example'}}),{status:403});
 await assert.rejects(run(f,f.employee,'send',{headers:{'content-type':'text/plain'}}),{status:415});
 await assert.rejects(run(f,f.employee,'send',{raw:'{broken'}),{status:400});
 await assert.rejects(run(f,f.employee,'send',{raw:' '.repeat(2049)}),{status:413});
 await assert.rejects(run(f,f.employee,'verify',{body:{code:123456}}),{status:400});
 await assert.rejects(run(f,f.employee,'send',{body:{to:'attacker@example.com'}}),{status:400});assert.equal(mock.calls.length,0);
});

test('only genuine first owner setup skips the gate, initialized bootstrap replays require verification',async t=>{
 const f=fixture(t);await assert.rejects(service.guardLoginForAction(request(f.admin),f.db,f.env,'bootstrap'),{status:428});await assert.rejects(service.guardLoginForAction(request(f.employee),f.db,f.env,'heartbeat'),{status:428});
 f.sql.prepare('DELETE FROM settings').run();f.sql.prepare('DELETE FROM users').run();await service.guardLoginForAction(request(f.admin),f.db,{...f.env,EMAIL_LOGIN_HMAC_KEY:undefined},'bootstrap');
});

test('every private API route is wired before reads, mutations or mail callbacks',async()=>{
 const state=await readFile(path.join(root,'app/api/state/route.ts'),'utf8');assert.ok(state.indexOf('await requireLoginVerification')<state.indexOf('...await readState'));
 const action=await readFile(path.join(root,'app/api/action/route.ts'),'utf8');assert.ok(action.indexOf('await guardLoginForAction')<action.indexOf('await handleAction'));
 const notifications=await readFile(path.join(root,'app/api/notifications/route.ts'),'utf8');assert.ok(notifications.indexOf('await requireLoginVerification')<notifications.indexOf('await handleNotificationRequest'));
 const mail=await readFile(path.join(root,'app/api/mail/[...path]/route.ts'),'utf8');assert.ok(mail.indexOf('await requireLoginVerification')<mail.indexOf('await handleMailRequest'));assert.ok(mail.includes('export const GET = handle'));assert.ok(mail.includes('export const POST = handle'));
});
