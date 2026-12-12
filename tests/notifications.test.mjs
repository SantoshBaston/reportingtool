import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root=path.resolve(import.meta.dirname,'..'),compiled=await mkdtemp(path.join(tmpdir(),'insuserve1-notifications-'));
for(const name of ['contracts','client-access','notifications']){
 const source=await readFile(path.join(root,'lib',`${name}.ts`),'utf8');
 const result=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace(/from '(\.\/[\w-]+)'/g,"from '$1.mjs'");
 await writeFile(path.join(compiled,`${name}.mjs`),result);
}
const service=await import(pathToFileURL(path.join(compiled,'notifications.mjs')).href);
const migrations=await Promise.all((await readdir(path.join(root,'drizzle'))).filter(f=>f.endsWith('.sql')).sort().map(file=>readFile(path.join(root,'drizzle',file),'utf8')));
after(()=>rm(compiled,{recursive:true,force:true}));
const ORIGIN='https://hub.example.com',TOKEN='private-provider-access-token',SECRET='private-client-secret';
const config=()=>({APP_ORIGIN:ORIGIN,NOTIFICATION_MS_TENANT_ID:'12345678-1234-1234-1234-123456789abc',NOTIFICATION_MS_CLIENT_ID:'abcdef12-abcd-abcd-abcd-abcdef123456',NOTIFICATION_MS_CLIENT_SECRET:SECRET,NOTIFICATION_FROM_EMAIL:'santosh@insuserve1.com'});
function fixture(t){
 const sql=new DatabaseSync(':memory:');sql.exec('PRAGMA foreign_keys=ON');for(const migration of migrations)sql.exec(migration);
 function statement(query,args=[]){return {bind:(...values)=>statement(query,values),first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args),success:true,meta:{}}),run:async()=>({success:true,meta:{changes:Number(sql.prepare(query).run(...args).changes)}})};}
 const db={prepare:query=>statement(query),batch:async statements=>{sql.exec('BEGIN IMMEDIATE');try{const results=[];for(const s of statements)results.push(await s.run());sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}};
 const addUser=(id,role,email=`${id}@example.com`,status='active')=>{const user={id,name:`Test ${id}`,email,role,status,timezone:'UTC',location:'',weeklyHours:40,managerId:null,createdAt:new Date().toISOString()};sql.prepare('INSERT INTO users(id,name,email,role,status,timezone,location,weekly_hours,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(user.id,user.name,user.email,user.role,user.status,user.timezone,user.location,user.weeklyHours,user.createdAt);return user;};
 const admin=addUser('admin','super_admin'),it=addUser('it','it_admin'),employee=addUser('employee','employee','employee@example.com','pending'),client=addUser('client','client','person@agency.example','pending'),manager=addUser('manager','manager'),ops=addUser('ops','operations_manager'),management=addUser('management','management');
 const clientAccount={id:'agency',name:'Agency & Partners',domain:'agency.example',status:'active'};
 sql.prepare("INSERT INTO clients(id,name,domain,service_type,location,timezone,shift_start,shift_end,weekly_hours,status,created_at) VALUES(?,?,?,'FT','','UTC','08:00','17:00',40,'active',?)").run(clientAccount.id,clientAccount.name,clientAccount.domain,new Date().toISOString());
 const assign=(target,kind)=>{const assignment={id:crypto.randomUUID(),clientId:clientAccount.id,userId:target.id,kind,createdAt:new Date().toISOString()};sql.prepare('INSERT INTO assignments(id,client_id,user_id,kind,created_at) VALUES(?,?,?,?,?)').run(assignment.id,assignment.clientId,assignment.userId,kind,assignment.createdAt);return assignment;};
 t.after(()=>sql.close());return {db,sql,admin,it,employee,client,manager,ops,management,addUser,assign,clientAccount,env:config()};
}
const queue=(f,target=f.employee,actor=f.admin,enabled=true)=>service.welcomeNotificationStatement(f.db,actor,target,enabled).run();
const welcome=(f,target=f.employee,actor=f.admin)=>service.dispatchWelcomeNotification(f.db,f.env,actor,target.id);
const input=(target,extras={})=>({userId:target.id,idempotencyKey:crypto.randomUUID(),expectedRecipientEmail:target.email,expectedRecipientRole:target.role,...extras});
const age=(f)=>f.sql.prepare('UPDATE user_notifications SET created_at=?,updated_at=?').run(new Date(Date.now()-600000).toISOString(),new Date(Date.now()-600000).toISOString());
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function graphMock(t,options={}){
 const calls=[];t.mock.method(globalThis,'fetch',async(url,init={})=>{
  calls.push({url:String(url),init});
  if(String(url).startsWith('https://login.microsoftonline.com/')){if(options.tokenHook)await options.tokenHook();if(options.tokenError)throw new Error('private-network-detail');return options.tokenStatus?json({error:SECRET},options.tokenStatus):json({access_token:TOKEN,token_type:'Bearer'});}
  if(String(url).startsWith('https://graph.microsoft.com/v1.0/users/')){if(options.sendHook)await options.sendHook();if(options.sendError)throw new Error('private-provider-detail');return options.sendStatus?json({error:TOKEN},options.sendStatus):new Response(null,{status:202});}
  throw new Error('Unexpected host');
 });return calls;
}

test('notification configuration uses dedicated sender, fixed HTTPS origin, and tenant/client GUIDs',()=>{
 assert.equal(service.notificationProviderStatus(config()).configured,true);
 assert.equal(service.notificationProviderStatus(config()).senderEmail,'santosh@insuserve1.com');
 for(const env of [{},{...config(),APP_ORIGIN:'http://hub.example.com'},{...config(),APP_ORIGIN:`${ORIGIN}/redirect`},{...config(),NOTIFICATION_MS_TENANT_ID:'common'},{...config(),NOTIFICATION_MS_TENANT_ID:'tenant/evil'},{...config(),NOTIFICATION_MS_CLIENT_ID:'invalid'},{...config(),NOTIFICATION_FROM_EMAIL:'person@example.com\r\nBcc:bad@example.com'}])assert.equal(service.notificationProviderStatus(env).configured,false);
 assert.ok(!JSON.stringify(service.notificationProviderStatus(config())).includes(SECRET));
});

test('missing configuration and opted-out welcome persist status without contacting Microsoft',async t=>{
 const f=fixture(t);const calls=graphMock(t);await queue(f);f.env={APP_ORIGIN:ORIGIN,NOTIFICATION_FROM_EMAIL:'santosh@insuserve1.com'};
 assert.equal((await welcome(f)).status,'not_configured');assert.equal((await welcome(f)).status,'not_configured');
 await queue(f,f.client,f.admin,false);assert.equal((await welcome(f,f.client)).status,'skipped');
 assert.equal(calls.length,0);assert.equal(f.sql.prepare('SELECT status FROM users WHERE id=?').get(f.employee.id).status,'pending');
});

test('welcome sends once to the authorized user through fixed Graph endpoints and stores acceptance only',async t=>{
 const f=fixture(t);const calls=graphMock(t);await queue(f);const result=await welcome(f);const again=await welcome(f);
 assert.equal(result.status,'accepted');assert.equal(again.status,'accepted');assert.ok(result.acceptedAt);assert.equal(calls.length,2);
 assert.equal(calls[0].url,`https://login.microsoftonline.com/${f.env.NOTIFICATION_MS_TENANT_ID}/oauth2/v2.0/token`);
 assert.equal(calls[0].init.body.get('grant_type'),'client_credentials');assert.equal(calls[0].init.body.get('scope'),'https://graph.microsoft.com/.default');
 assert.equal(calls[1].url,'https://graph.microsoft.com/v1.0/users/santosh%40insuserve1.com/sendMail');assert.equal(calls[1].init.redirect,'error');
 const payload=JSON.parse(calls[1].init.body);assert.deepEqual(payload.message.toRecipients,[{emailAddress:{address:f.employee.email}}]);assert.equal(payload.saveToSentItems,true);assert.ok(!('ccRecipients' in payload.message));assert.ok(!('bccRecipients' in payload.message));
 assert.ok(payload.message.body.content.includes(ORIGIN));assert.ok(payload.message.body.content.includes(f.employee.email));assert.ok(payload.message.body.content.includes('Site’s sharing settings'));assert.ok(payload.message.body.content.includes('No password'));
 const database=JSON.stringify(f.sql.prepare('SELECT * FROM user_notifications').all())+JSON.stringify(f.sql.prepare('SELECT * FROM audit_events').all());assert.ok(!database.includes(TOKEN));assert.ok(!database.includes(SECRET));
 assert.ok(!JSON.stringify(result).includes('claimToken'));assert.ok(!JSON.stringify(result).includes('claim_token'));
});

test('welcome templates escape names and describe every application role',()=>{
 for(const role of ['super_admin','operations_manager','manager','management','it_admin','employee','client']){
  const message=service.notificationMessage({kind:'welcome',clientName:null,responsibility:null},{name:'<img src=x onerror=alert(1)> & Person',email:'test@example.com',role},ORIGIN);
  assert.ok(!message.body.content.includes('<img'));assert.ok(message.body.content.includes('&lt;img'));assert.ok(message.body.content.includes(ORIGIN));assert.ok(message.body.content.includes('test@example.com'));
 }
 const assignment=service.notificationMessage({kind:'assignment',clientName:'Client <script>unsafe</script>',responsibility:'backup'},{name:'Backup',email:'backup@example.com',role:'employee'},ORIGIN);
 assert.ok(!assignment.body.content.includes('<script>'));assert.ok(assignment.body.content.includes('Request manager approval'));assert.ok(assignment.body.content.includes('Work remains locked'));
});

test('concurrent dispatch claims submit at most one Graph send',async t=>{
 const f=fixture(t);await queue(f);let release;let entered;const arrived=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
 const calls=graphMock(t,{tokenHook:async()=>{entered();await gate;}});
 const first=welcome(f);await arrived;const second=await welcome(f);assert.equal(second.status,'sending');release();assert.equal((await first).status,'accepted');assert.equal(calls.filter(c=>c.url.includes('/sendMail')).length,1);
});

test('Graph timeout and ambiguous server response remain unknown and are never automatically retried',async t=>{
 const f=fixture(t);const calls=graphMock(t,{sendError:true});await queue(f);assert.equal((await welcome(f)).status,'delivery_unknown');assert.equal((await welcome(f)).status,'delivery_unknown');assert.equal(calls.length,2);age(f);
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(f.employee)),{code:'duplicate_confirmation_required'});
 const fresh=await service.resendUserNotification(f.db,f.env,f.admin,input(f.employee,{confirmDuplicate:true}));assert.equal(fresh.status,'delivery_unknown');assert.equal(calls.length,4);
 const text=JSON.stringify(await service.readUserNotifications(f.db,f.admin));assert.ok(!text.includes('private-provider-detail'));
});

test('authentication and definite provider rejection persist safe failures without rolling back the user',async t=>{
 const f=fixture(t);const calls=graphMock(t,{tokenStatus:401});await queue(f);const result=await welcome(f);assert.equal(result.status,'failed');assert.equal(calls.length,1);assert.ok(f.sql.prepare('SELECT id FROM users WHERE id=?').get(f.employee.id));assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('unauthorized, inactive, stale-role and IT privileged-recipient requests are rejected',async t=>{
 const f=fixture(t);const calls=graphMock(t);await queue(f);
 for(const actor of [f.employee,f.client,f.manager,f.ops,f.management,{...f.admin,role:'it_admin'}])await assert.rejects(service.resendUserNotification(f.db,f.env,actor,input(f.employee)),{code:'forbidden'});
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.it,input(f.management)),{code:'forbidden'});
 f.sql.prepare("UPDATE users SET status='inactive' WHERE id='admin'").run();await assert.rejects(welcome(f),{code:'forbidden'});assert.equal(calls.length,0);
});

test('recipient and administrator changes before provider submission cancel queued sends',async t=>{
 const f=fixture(t);await queue(f);const calls=graphMock(t,{tokenHook:async()=>f.sql.prepare("UPDATE users SET email='new@example.com' WHERE id='employee'").run()});
 assert.equal((await welcome(f)).status,'cancelled');assert.equal(calls.length,1);
 const changed={...f.employee,email:'new@example.com'};await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(f.employee)),{code:'recipient_changed'});
 f.sql.prepare("UPDATE users SET status='inactive' WHERE id='employee'").run();await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(changed)),{code:'recipient_inactive'});
});

test('notification status reads never send email and IT cannot read elevated-user notifications',async t=>{
 const f=fixture(t);const calls=graphMock(t);await queue(f);await queue(f,f.management);
 assert.equal((await service.readUserNotifications(f.db,f.admin)).length,2);assert.equal((await service.readUserNotifications(f.db,f.it)).length,1);
 for(const actor of [f.employee,f.client,f.manager,f.ops,f.management])assert.deepEqual(await service.readUserNotifications(f.db,actor),[]);
 assert.equal(calls.length,0);
 f.sql.prepare("UPDATE user_notifications SET status='sending',updated_at='2000-01-01T00:00:00.000Z',attempted_at='2000-01-01T00:00:00.000Z',claim_token='abandoned' WHERE user_id='employee'").run();
 assert.equal((await service.readUserNotifications(f.db,f.it))[0].status,'delivery_unknown');assert.equal(f.sql.prepare("SELECT status FROM user_notifications WHERE user_id='employee'").get().status,'sending');
});

test('explicit resend is idempotent, confirms duplicates, and blocks recipient/sender overrides',async t=>{
 const f=fixture(t);const calls=graphMock(t);await queue(f);await welcome(f);age(f);
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(f.employee)),{code:'duplicate_confirmation_required'});
 const payload=input(f.employee,{confirmDuplicate:true});const sent=await service.resendUserNotification(f.db,f.env,f.admin,payload);const replay=await service.resendUserNotification(f.db,f.env,f.admin,payload);assert.equal(sent.id,replay.id);assert.equal(calls.length,4);
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,{...payload,userId:f.client.id,expectedRecipientEmail:f.client.email,expectedRecipientRole:f.client.role}),{code:'idempotency_conflict'});
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(f.employee,{to:'intruder@example.com'})),{code:'invalid_request'});
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(f.employee,{from:'intruder@example.com'})),{code:'invalid_request'});
});

test('HTTP notification route rejects GET, cross-origin, invalid JSON and missing recipient review',async t=>{
 const f=fixture(t);const calls=graphMock(t);
 await assert.rejects(service.handleNotificationRequest(new Request(`${ORIGIN}/api/notifications`),f.db,f.env,f.admin),{code:'method_not_allowed'});
 const request=(body,origin=ORIGIN)=>new Request(`${ORIGIN}/api/notifications`,{method:'POST',headers:{origin,'content-type':'application/json'},body});
 await assert.rejects(service.handleNotificationRequest(request(JSON.stringify(input(f.employee)),'https://evil.example'),f.db,f.env,f.admin),{code:'invalid_origin'});
 await assert.rejects(service.handleNotificationRequest(request('{bad'),f.db,f.env,f.admin),{code:'invalid_request'});
 await assert.rejects(service.handleNotificationRequest(request(JSON.stringify({userId:f.employee.id,idempotencyKey:crypto.randomUUID()})),f.db,f.env,f.admin),{code:'invalid_request'});
 assert.equal(calls.length,0);
});

test('assignment email names the client and responsibility without granting work or extra recipients',async t=>{
 const f=fixture(t);const calls=graphMock(t);const assigned=f.assign(f.employee,'backup');await service.assignmentNotificationStatement(f.db,f.admin,f.employee,f.clientAccount,assigned).run();
 const result=await service.dispatchAssignmentNotification(f.db,f.env,f.admin,assigned.id);assert.equal(result.kind,'assignment');assert.equal(result.status,'accepted');assert.equal(result.clientId,'agency');assert.equal(result.responsibility,'backup');
 const payload=JSON.parse(calls[1].init.body);assert.ok(payload.message.body.content.includes('Agency &amp; Partners'));assert.ok(payload.message.body.content.includes('Request manager approval'));assert.deepEqual(payload.message.toRecipients,[{emailAddress:{address:f.employee.email}}]);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM backup_requests').get().n,0);assert.equal(f.sql.prepare('SELECT count(*) n FROM assignments').get().n,1);
 assert.equal((await service.dispatchAssignmentNotification(f.db,f.env,f.admin,assigned.id)).status,'accepted');assert.equal(calls.length,2);
});

test('revoked or changed assignment prevents mail and explicit assignment resend targets the original event',async t=>{
 const f=fixture(t);const calls=graphMock(t);const assigned=f.assign(f.client,'viewer');await service.assignmentNotificationStatement(f.db,f.admin,f.client,f.clientAccount,assigned).run();
 f.sql.prepare('DELETE FROM assignments WHERE id=?').run(assigned.id);assert.equal((await service.dispatchAssignmentNotification(f.db,f.env,f.admin,assigned.id)).status,'cancelled');assert.equal(calls.length,0);age(f);
 await assert.rejects(service.resendUserNotification(f.db,f.env,f.admin,input(f.client,{notificationId:`assignment_${assigned.id}`})),{code:'assignment_changed'});
});

test('assignment removal during token acquisition cancels before Graph send',async t=>{
 const f=fixture(t),assigned=f.assign(f.employee,'primary');await service.assignmentNotificationStatement(f.db,f.admin,f.employee,f.clientAccount,assigned).run();
 const calls=graphMock(t,{tokenHook:async()=>f.sql.prepare('DELETE FROM assignments WHERE id=?').run(assigned.id)});
 assert.equal((await service.dispatchAssignmentNotification(f.db,f.env,f.admin,assigned.id)).status,'cancelled');assert.equal(calls.length,1);
});

test('an HTTP 408 send outcome remains unknown rather than implying a safe retry',async t=>{
 const f=fixture(t);const calls=graphMock(t,{sendStatus:408});await queue(f);assert.equal((await welcome(f)).status,'delivery_unknown');assert.equal(calls.length,2);
});

test('a superseded send claim cannot submit to Graph after token acquisition resumes',async t=>{
 const f=fixture(t);await queue(f);const calls=graphMock(t,{tokenHook:async()=>f.sql.prepare("UPDATE user_notifications SET status='delivery_unknown',claim_token=NULL WHERE user_id='employee'").run()});
 assert.equal((await welcome(f)).status,'delivery_unknown');assert.equal(calls.length,1);assert.equal(f.sql.prepare("SELECT count(*) n FROM audit_events WHERE action='notification_accepted'").get().n,0);
});

test('late provider response cannot overwrite a superseded claim or record a false terminal audit',async t=>{
 const f=fixture(t);await queue(f);graphMock(t,{sendHook:async()=>f.sql.prepare("UPDATE user_notifications SET status='delivery_unknown',claim_token=NULL WHERE user_id='employee'").run()});
 assert.equal((await welcome(f)).status,'delivery_unknown');assert.equal(f.sql.prepare("SELECT count(*) n FROM audit_events WHERE action='notification_accepted'").get().n,0);
});
