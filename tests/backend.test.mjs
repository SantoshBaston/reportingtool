import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile, writeFile, readdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root=path.resolve(import.meta.dirname,'..');
const compiled=await mkdtemp(path.join(tmpdir(),'insuserve1-backend-tests-'));
for(const name of ['contracts','client-access','permissions','notifications','server','login-security','ui-utils','demo']){
  const source=await readFile(path.join(root,'lib',`${name}.ts`),'utf8');
  const result=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replace(/from '(\.\/[\w-]+)'/g,"from '$1.mjs'");
  await writeFile(path.join(compiled,`${name}.mjs`),result);
}
const {handleAction,getActor,readState,dateOnly,validatePeriod,accrueShift,isoInTimezone,allowedClientIds}=await import(pathToFileURL(path.join(compiled,'server.mjs')).href);
const {createDemo,demoRoleState}=await import(pathToFileURL(path.join(compiled,'demo.mjs')).href);
const {normalizeClientDomain,clientEmailMatchesDomain}=await import(pathToFileURL(path.join(compiled,'client-access.mjs')).href);
// Exercise the actual HTTP action adapter with a local env module, never live provider secrets.
await writeFile(path.join(compiled,'route-env.mjs'),'export let env = {}; export function setEnv(value) { env = value; }');
const routeSource=await readFile(path.join(root,'app/api/action/route.ts'),'utf8');
const routeCode=ts.transpileModule(routeSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText.replaceAll("'cloudflare:workers'","'./route-env.mjs'").replace(/from '@\/lib\/([\w-]+)'/g,"from './$1.mjs'");
await writeFile(path.join(compiled,'action-route.mjs'),routeCode);
const {setEnv:setRouteEnv}=await import(pathToFileURL(path.join(compiled,'route-env.mjs')).href);
const {POST:actionPost}=await import(pathToFileURL(path.join(compiled,'action-route.mjs')).href);
const migrationFiles=(await readdir(path.join(root,'drizzle'))).filter(f=>f.endsWith('.sql')).sort();
const migrations=await Promise.all(migrationFiles.map(f=>readFile(path.join(root,'drizzle',f),'utf8')));
class SqliteD1 {
  constructor(){this.sqlite=new DatabaseSync(':memory:');this.sqlite.exec('PRAGMA foreign_keys=ON');for(const migration of migrations)this.sqlite.exec(migration);}
  prepare(sql){const database=this;return {args:[],bind(...args){this.args=args;return this;},async first(){return database.sqlite.prepare(sql).get(...this.args)??null;},async all(){return {success:true,results:database.sqlite.prepare(sql).all(...this.args)};},async run(){const result=database.sqlite.prepare(sql).run(...this.args);return {success:true,meta:{changes:Number(result.changes),last_row_id:Number(result.lastInsertRowid)}};}};}
  async batch(statements){this.sqlite.exec('BEGIN IMMEDIATE');try{const results=[];for(const statement of statements)results.push(await statement.run());this.sqlite.exec('COMMIT');return results;}catch(error){this.sqlite.exec('ROLLBACK');throw error;}}
}
const owner={subject:'owner-subject',email:'owner@example.com'};
const options={bootstrapOwnerEmail:owner.email};
function request(who,action,payload={},key=crypto.randomUUID(),extraHeaders={}){return new Request('https://hub.example/api/action',{method:'POST',headers:{origin:'https://hub.example','content-type':'application/json',...(who?{'oai-authenticated-user-id':who.subject,'oai-authenticated-user-email':who.email}:{}),...extraHeaders},body:JSON.stringify({action,payload,idempotencyKey:key})});}
function stateRequest(who,range=''){return new Request(`https://hub.example/api/state${range}`,{headers:{'oai-authenticated-user-id':who.subject,'oai-authenticated-user-email':who.email}});}
const call=(db,who,action,payload={},key)=>handleAction(request(who,action,payload,key),db,options);
const status=(code)=>error=>error.status===code;
const today=()=>new Date().toISOString().slice(0,10);
async function fixture(){
  const db=new SqliteD1();const admin=(await call(db,owner,'bootstrap',{name:'Owner',timezone:'UTC'})).data.user;
  const people={};for(const [key,role] of [['employee','employee'],['backup','employee'],['manager','manager'],['otherManager','manager'],['it','it_admin'],['viewer','client'],['management','management']]){
    const identity={subject:`subject-${key}`,email:`${key.toLowerCase()}@${role==='client'?'alpha.example':'example.com'}`};const user=(await call(db,owner,'create_user',{name:key,email:identity.email,role,timezone:'UTC'})).data;await getActor(stateRequest(identity),db);people[key]={...identity,id:user.id};
  }
  const certificate=(await call(db,owner,'save_catalog_task',{name:'Certificates',category:'Client Services',unitsPerAht:1,ahtMinutes:20})).data;
  const download=(await call(db,owner,'save_catalog_task',{name:'Carrier Downloads',category:'Service VA',unitsPerAht:10,ahtMinutes:60})).data;
  const a=(await call(db,owner,'create_client',{name:'Alpha',domain:'alpha.example',timezone:'UTC',accountManagerId:people.manager.id,catalogTaskIds:[certificate.id]})).data;
  const b=(await call(db,owner,'create_client',{name:'Beta',domain:'beta.example',timezone:'UTC',accountManagerId:people.otherManager.id,catalogTaskIds:[download.id]})).data;
  await call(db,owner,'assign_employee',{clientId:a.id,userId:people.employee.id,kind:'primary'});
  await call(db,owner,'assign_employee',{clientId:a.id,userId:people.backup.id,kind:'backup'});
  await call(db,owner,'assign_employee',{clientId:a.id,userId:people.viewer.id,kind:'viewer'});
  const aTask=db.sqlite.prepare("SELECT id FROM task_definitions WHERE client_id=? AND name='Certificates'").get(a.id).id;
  const bTask=db.sqlite.prepare("SELECT id FROM task_definitions WHERE client_id=? AND name='Carrier Downloads'").get(b.id).id;
  return{db,admin,people,a,b,aTask,bTask,certificate,download};
}
function previousMonth(){const now=new Date();const start=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,1));const end=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),0));const monday=new Date(start);monday.setUTCDate(1+(8-start.getUTCDay())%7);const friday=new Date(monday);friday.setUTCDate(friday.getUTCDate()+4);return {start:start.toISOString().slice(0,10),end:end.toISOString().slice(0,10),monday:monday.toISOString().slice(0,10),friday:friday.toISOString().slice(0,10)};}
const log=(f,who=f.people.employee,extras={})=>call(f.db,who,'log_work',{clientId:f.a.id,taskId:f.aTask,serviceDate:today(),quantity:3,note:'Internal employee note',...extras});

test('bootstrap is owner-bound, explicit, authenticated and singleton',async()=>{const db=new SqliteD1();await assert.rejects(getActor(stateRequest(owner),db),status(409));await assert.rejects(handleAction(request(owner,'bootstrap'),db),status(503));await assert.rejects(call(db,{subject:'stranger',email:'other@example.com'},'bootstrap'),status(403));await assert.rejects(call(db,null,'bootstrap'),status(401));const key='owner-bootstrap-key';const a=await call(db,owner,'bootstrap',{name:'Owner'},key);const b=await call(db,owner,'bootstrap',{name:'Owner'},key);assert.equal(a.data.user.id,b.data.user.id);assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM users').get().n,1);await assert.rejects(call(db,owner,'bootstrap'),status(409));});
test('membership binds once to a trusted subject; inactive and unknown users are denied',async()=>{const f=await fixture();await assert.rejects(getActor(stateRequest({subject:'outsider',email:'outsider@example.com'}),f.db),status(403));await assert.rejects(getActor(stateRequest({subject:'other-subject',email:f.people.employee.email}),f.db),status(403));await call(f.db,owner,'update_user',{id:f.people.employee.id,status:'inactive'});await assert.rejects(getActor(stateRequest(f.people.employee),f.db),status(403));});
test('mutations require same-origin JSON and idempotency keys',async()=>{const f=await fixture();await assert.rejects(handleAction(request(owner,'update_settings',{},undefined,{origin:'https://evil.example'}),f.db,options),status(403));await assert.rejects(handleAction(request(owner,'update_settings',{},undefined,{'content-type':'text/plain'}),f.db,options),status(415));const req=new Request('https://hub.example/api/action',{method:'POST',headers:{origin:'https://hub.example','content-type':'application/json'},body:JSON.stringify({action:'create_user',payload:{}})});await assert.rejects(handleAction(req,f.db,options),status(400));});
test('IT may provision employees but cannot grant elevated roles or mutate productivity',async()=>{const f=await fixture();await call(f.db,f.people.it,'create_user',{name:'New employee',email:'new@example.com',role:'employee'});await assert.rejects(call(f.db,f.people.it,'create_user',{name:'Attack',email:'attack@example.com',role:'super_admin'}),status(403));await assert.rejects(call(f.db,f.people.it,'update_user',{id:f.admin.id,role:'employee'}),status(403));await assert.rejects(call(f.db,f.people.it,'create_client',{name:'Denied'}),status(403));await assert.rejects(call(f.db,f.people.it,'save_task',{clientId:f.a.id,name:'Denied',ahtMinutes:3}),status(403));});
test('manager scope and caller-supplied actor fields cannot grant access',async()=>{const f=await fixture();await assert.rejects(call(f.db,f.people.manager,'save_task',{clientId:f.b.id,name:'Not mine',ahtMinutes:5}),status(403));const e=(await log(f,f.people.employee,{employeeId:f.people.backup.id,actorId:f.admin.id,role:'super_admin'})).data;assert.equal(e.employeeId,f.people.employee.id);await assert.rejects(call(f.db,f.people.backup,'delete_entry',{id:e.id,employeeId:f.people.employee.id}),status(403));assert.ok(f.db.sqlite.prepare("SELECT count(*) n FROM audit_events WHERE action LIKE 'denied:%'").get().n>=2);});
test('primary assignment is unique and client assignment scope is enforced',async()=>{const f=await fixture();await assert.rejects(call(f.db,owner,'assign_employee',{clientId:f.a.id,userId:f.people.backup.id,kind:'primary'}),status(409));await assert.rejects(log(f,f.people.employee,{clientId:f.b.id,taskId:f.bTask}),status(403));});
test('backup needs assignment and scoped, non-self, currently active approval',async()=>{const f=await fixture();await assert.rejects(log(f,f.people.backup),status(403));const now=Date.now();const r=(await call(f.db,f.people.backup,'request_backup',{clientId:f.a.id,reason:'Cover absent primary',startsAt:new Date(now-60000).toISOString(),endsAt:new Date(now+3600000).toISOString()})).data;await assert.rejects(call(f.db,f.people.otherManager,'decide_backup',{requestId:r.id,decision:'approved'}),status(403));await assert.rejects(call(f.db,f.people.backup,'decide_backup',{requestId:r.id,decision:'approved'}),status(403));await call(f.db,f.people.manager,'decide_backup',{requestId:r.id,decision:'approved'});const e=(await log(f,f.people.backup)).data;assert.equal(e.backupRequestId,r.id);const yesterday=new Date(Date.now()-86400000).toISOString().slice(0,10);await assert.rejects(log(f,f.people.backup,{serviceDate:yesterday}),status(403));await call(f.db,f.people.manager,'revoke_backup',{requestId:r.id,reviewNote:'Primary returned'});await assert.rejects(log(f,f.people.backup),status(403));});
test('removing backup assignment revokes previously approved work access immediately',async()=>{const f=await fixture();const now=Date.now();const r=(await call(f.db,f.people.backup,'request_backup',{clientId:f.a.id,reason:'Cover',startsAt:new Date(now-60000).toISOString(),endsAt:new Date(now+3600000).toISOString()})).data;await call(f.db,f.people.manager,'decide_backup',{requestId:r.id,decision:'approved'});const assignment=f.db.sqlite.prepare("SELECT id FROM assignments WHERE user_id=? AND kind='backup'").get(f.people.backup.id);await call(f.db,owner,'remove_assignment',{id:assignment.id});assert.equal(f.db.sqlite.prepare('SELECT status FROM backup_requests WHERE id=?').get(r.id).status,'revoked');await assert.rejects(log(f,f.people.backup),status(403));});
test('AHT is captured per entry and task edits do not rewrite history',async()=>{const f=await fixture();const first=(await log(f)).data;await call(f.db,f.people.manager,'save_task',{id:f.aTask,clientId:f.a.id,name:'Certificates',ahtMinutes:25,unitsPerAht:1});const second=(await log(f)).data;assert.equal(first.ahtPerUnit,20);assert.equal(second.ahtPerUnit,25);const saved=f.db.sqlite.prepare('SELECT aht_per_unit,estimated_minutes FROM task_entries WHERE id=?').get(first.id);assert.equal(saved.aht_per_unit,20);assert.equal(saved.estimated_minutes,60);await call(f.db,owner,'assign_employee',{clientId:f.b.id,userId:f.people.employee.id,kind:'primary'});const carrier=(await log(f,f.people.employee,{clientId:f.b.id,taskId:f.bTask,quantity:25})).data;assert.equal(carrier.ahtPerUnit,6);assert.equal(carrier.estimatedMinutes,150);});
test('idempotency prevents duplicate writes and rejects key reuse for another payload',async()=>{const f=await fixture();const payload={clientId:f.a.id,taskId:f.aTask,serviceDate:today(),quantity:2};const key='same-work-entry-key';const one=await call(f.db,f.people.employee,'log_work',payload,key);const two=await call(f.db,f.people.employee,'log_work',payload,key);assert.equal(one.data.id,two.data.id);assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM task_entries').get().n,1);await assert.rejects(call(f.db,f.people.employee,'log_work',{...payload,quantity:3},key),status(409));});
test('invalid dates, fractional counts, paused clients and inactive tasks fail closed',async()=>{const f=await fixture();assert.throws(()=>dateOnly('2026-02-30'));await assert.rejects(log(f,f.people.employee,{quantity:1.5}),status(400));await assert.rejects(log(f,f.people.employee,{serviceDate:'2026-02-30'}),status(400));await call(f.db,owner,'update_client',{id:f.a.id,status:'paused'});await assert.rejects(log(f),status(403));await call(f.db,owner,'update_client',{id:f.a.id,status:'active'});await call(f.db,f.people.manager,'save_task',{id:f.aTask,active:false});await assert.rejects(log(f),status(400));});
test('report submission locks both deletion and new entries, rejection unlocks',async()=>{const f=await fixture();const e=(await log(f)).data;const r=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today(),note:'Internal'})).data;await assert.rejects(log(f),status(409));await assert.rejects(call(f.db,f.people.employee,'delete_entry',{id:e.id}),status(409));await assert.rejects(call(f.db,f.people.otherManager,'review_report',{reportId:r.id,decision:'approved'}),status(403));await call(f.db,f.people.manager,'review_report',{reportId:r.id,decision:'rejected',reviewNote:'Please correct'});await call(f.db,f.people.employee,'delete_entry',{id:e.id});assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM task_entries').get().n,0);});
test('daily, weekly and monthly snapshots coexist and shared aggregate totals deduplicate work',async()=>{const f=await fixture(),period=previousMonth();await log(f,f.people.employee,{serviceDate:period.monday,quantity:7});const reports=[];for(const[p,start,end]of [['daily',period.monday,period.monday],['weekly',period.monday,period.friday],['monthly',period.start,period.end]]){const r=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:p,startDate:start,endDate:end})).data;reports.push(r);await call(f.db,f.people.manager,'review_report',{reportId:r.id,decision:'approved'});await call(f.db,f.people.manager,'share_report',{reportId:r.id});}await assert.rejects(call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:period.monday,endDate:period.monday}),status(409));const s=await readState(stateRequest(f.people.viewer,`?from=${period.start}&to=${period.end}`),f.db);assert.equal(s.reports.length,3);assert.equal(s.analytics.totalVolume,7);assert.equal(s.analytics.estimatedMinutes,140);assert.equal(s.analytics.byEmployee.length,0);assert.deepEqual(s.analytics.byClientEmployee,[]);for(const group of ['byDay','byTask','byClientDay']){assert.equal(s.analytics[group].reduce((sum,row)=>sum+row.totalVolume,0),7);assert.equal(s.analytics[group].reduce((sum,row)=>sum+row.estimatedMinutes,0),140);}for(const r of s.reports){assert.equal(r.employeeId,'');assert.equal(r.note,'');assert.equal(r.reviewNote,'');assert.equal(r.reviewerId,null);assert.ok(!JSON.stringify(r.summary).includes(f.people.employee.id));}});
test('rejecting one overlapping report does not unlock work covered by another',async()=>{const f=await fixture(),period=previousMonth();const entry=(await log(f,f.people.employee,{serviceDate:period.monday})).data;const daily=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:period.monday,endDate:period.monday})).data;const weekly=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'weekly',startDate:period.monday,endDate:period.friday})).data;await call(f.db,f.people.manager,'review_report',{reportId:weekly.id,decision:'rejected',reviewNote:'Correct weekly summary'});assert.equal(f.db.sqlite.prepare('SELECT locked FROM task_entries WHERE id=?').get(entry.id).locked,1);await assert.rejects(call(f.db,f.people.employee,'delete_entry',{id:entry.id}),status(409));await call(f.db,f.people.manager,'review_report',{reportId:daily.id,decision:'rejected',reviewNote:'Correct daily summary'});assert.equal(f.db.sqlite.prepare('SELECT locked FROM task_entries WHERE id=?').get(entry.id).locked,0);});
test('weekly dates must be Monday-Friday and future periods cannot be submitted',async()=>{const f=await fixture();assert.throws(()=>validatePeriod('weekly','2026-12-07','2026-12-13'));validatePeriod('weekly','2026-12-07','2026-12-11');const future=new Date(Date.now()+86400000).toISOString().slice(0,10);await assert.rejects(call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:future,endDate:future}),status(400));});
test('client sees only shared aggregates and never raw employee records or internal notes',async()=>{const f=await fixture();await log(f);let s=await readState(stateRequest(f.people.viewer),f.db);for(const key of ['users','entries','shifts','audit','assignments','tasks','backupRequests','integrations'])assert.deepEqual(s[key],[]);assert.deepEqual(s.reports,[]);assert.equal(s.analytics.totalVolume,0);const r=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today(),note:'private internal note'})).data;await call(f.db,f.people.manager,'review_report',{reportId:r.id,decision:'approved',reviewNote:'private review'});s=await readState(stateRequest(f.people.viewer),f.db);assert.equal(s.reports.length,0);await call(f.db,f.people.manager,'share_report',{reportId:r.id});s=await readState(stateRequest(f.people.viewer),f.db);assert.equal(s.reports.length,1);assert.ok(!JSON.stringify(s).includes('private internal note'));assert.ok(!JSON.stringify(s).includes('private review'));});
test('IT receives no productivity; management is read-only with organization reporting',async()=>{const f=await fixture();await log(f);const it=await readState(stateRequest(f.people.it),f.db);for(const key of ['entries','shifts','reports','audit','backupRequests'])assert.deepEqual(it[key],[]);assert.equal(it.analytics,undefined);const management=await readState(stateRequest(f.people.management),f.db);assert.equal(management.entries.length,1);assert.equal(management.analytics.totalVolume,3);assert.ok(management.users.some(u=>u.id===f.people.employee.id));await assert.rejects(call(f.db,f.people.management,'save_task',{clientId:f.a.id,name:'Denied',ahtMinutes:5}),status(403));const other=await readState(stateRequest(f.people.otherManager),f.db);assert.equal(other.entries.length,0);assert.equal(other.analytics.totalVolume,0);});
test('server shift accounting conserves time and isolates break, idle and unverified time',()=>{const base={id:'s',employeeId:'e',clientId:'c',startedAt:'2026-12-01T08:00:00.000Z',endedAt:null,state:'active',deviceTimezone:'UTC',clientTimezone:'UTC',activeSeconds:0,breakSeconds:0,idleSeconds:0,unverifiedSeconds:0,lastHeartbeat:'2026-12-01T08:00:00.000Z',timezoneMismatch:false,clockDriftSeconds:0,maxHours:16,version:0};const a=accrueShift(base,'2026-12-01T08:05:00.000Z','break');assert.equal(a.activeSeconds,90);assert.equal(a.unverifiedSeconds,210);const b=accrueShift(a,'2026-12-01T08:06:00.000Z','idle');assert.equal(b.breakSeconds,60);const c=accrueShift(b,'2026-12-01T08:07:00.000Z','ended');assert.equal(c.idleSeconds,60);assert.equal(c.activeSeconds+c.breakSeconds+c.idleSeconds+c.unverifiedSeconds,420);assert.deepEqual(accrueShift(c,'2026-12-01T09:00:00.000Z','ended'),c);const cutoff=accrueShift(base,'2026-12-03T08:00:00.000Z','active');assert.equal(cutoff.endedAt,'2026-12-02T00:00:00.000Z');assert.equal(cutoff.activeSeconds+cutoff.unverifiedSeconds,16*3600);});
test('shift stop and repeated break calls are idempotent and prevent cross-client switching',async()=>{const f=await fixture();const s=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id,deviceTimezone:'Asia/Kolkata'})).data;await assert.rejects(call(f.db,f.people.employee,'start_shift',{clientId:f.b.id}),status(409));await assert.rejects(call(f.db,f.people.backup,'end_shift',{shiftId:s.id}),status(403));await call(f.db,f.people.employee,'break_start',{shiftId:s.id});await call(f.db,f.people.employee,'break_start',{shiftId:s.id});const during=(await call(f.db,f.people.employee,'heartbeat',{idle:false,clientNow:new Date(Date.now()+3600000).toISOString()})).data;assert.equal(during.state,'break');assert.ok(during.clockDriftSeconds>3500);const end=(await call(f.db,f.people.employee,'end_shift',{shiftId:s.id})).data;const again=(await call(f.db,f.people.employee,'end_shift',{shiftId:s.id})).data;assert.equal(end.endedAt,again.endedAt);assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM shifts WHERE ended_at IS NULL").get().n,0);});
test('revoked backup shift closes with unverified gap and cannot continue active tracking',async()=>{const f=await fixture();const now=Date.now();const r=(await call(f.db,f.people.backup,'request_backup',{clientId:f.a.id,reason:'Cover',startsAt:new Date(now-60000).toISOString(),endsAt:new Date(now+3600000).toISOString()})).data;await call(f.db,f.people.manager,'decide_backup',{requestId:r.id,decision:'approved'});const s=(await call(f.db,f.people.backup,'start_shift',{clientId:f.a.id})).data;f.db.sqlite.prepare('UPDATE shifts SET started_at=?,last_heartbeat=? WHERE id=?').run(new Date(now-60000).toISOString(),new Date(now-60000).toISOString(),s.id);await call(f.db,f.people.manager,'revoke_backup',{requestId:r.id});const result=(await call(f.db,f.people.backup,'heartbeat',{idle:false})).data;assert.equal(result.state,'ended');assert.equal(result.activeSeconds,0);assert.ok(result.unverifiedSeconds>=60);});
test('shift corrections require scoped manager, reason and elapsed-time reconciliation',async()=>{const f=await fixture();const s=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id})).data;const ended=(await call(f.db,f.people.employee,'end_shift',{shiftId:s.id})).data;await assert.rejects(call(f.db,f.people.manager,'adjust_shift',{shiftId:s.id,activeSeconds:999999,reason:'No'}),status(400));await assert.rejects(call(f.db,f.people.manager,'adjust_shift',{shiftId:s.id}),status(400));await assert.rejects(call(f.db,f.people.otherManager,'adjust_shift',{shiftId:s.id,reason:'Denied'}),status(403));await call(f.db,f.people.manager,'adjust_shift',{shiftId:s.id,reason:'Review completed',activeSeconds:ended.activeSeconds,breakSeconds:ended.breakSeconds,idleSeconds:ended.idleSeconds,unverifiedSeconds:ended.unverifiedSeconds});const audit=f.db.sqlite.prepare("SELECT details FROM audit_events WHERE action='adjust_shift'").get();assert.ok(audit.details.includes('before'));assert.ok(audit.details.includes('after'));assert.ok(audit.details.includes('Review completed'));});
test('complete SQL aggregates remain accurate when detailed rows are truncated',async()=>{const f=await fixture();const insert=f.db.sqlite.prepare('INSERT INTO task_entries(id,client_id,employee_id,task_id,task_name,service_date,quantity,aht_per_unit,estimated_minutes,note,created_at,locked) VALUES(?,?,?,?,?,?,1,20,20,?,?,0)');f.db.sqlite.exec('BEGIN');for(let i=0;i<5001;i++)insert.run(`large-${i}`,f.a.id,f.people.employee.id,f.aTask,'Certificates',today(),'','2026-01-01T00:00:00.000Z');f.db.sqlite.exec('COMMIT');const state=await readState(stateRequest(owner),f.db);assert.equal(state.entries.length,5000);assert.equal(state.truncated,true);assert.equal(state.analytics.totalVolume,5001);assert.equal(state.analytics.estimatedMinutes,100020);assert.equal(state.analytics.byTask[0].totalVolume,5001);assert.equal(state.analytics.byEmployee[0].totalVolume,5001);assert.equal(state.analytics.byClientDay[0].totalVolume,5001);assert.equal(state.analytics.byClientDay[0].estimatedMinutes,100020);assert.equal(state.analytics.byClientEmployee[0].totalVolume,5001);assert.equal(state.analytics.byClientEmployee[0].estimatedMinutes,100020);});
test('report rejection requires a meaningful correction note',async()=>{const f=await fixture();await log(f);const r=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today()})).data;await assert.rejects(call(f.db,f.people.manager,'review_report',{reportId:r.id,decision:'rejected',reviewNote:'   '}),status(400));assert.equal(f.db.sqlite.prepare('SELECT status FROM reports WHERE id=?').get(r.id).status,'submitted');});
test('client-local shift timestamp preserves server instant through date and DST changes',()=>{const winter='2026-01-01T01:02:03.456Z';assert.equal(isoInTimezone(winter,'America/Chicago'),'2025-12-31T19:02:03.456-06:00');const summer='2026-07-01T01:02:03.456Z';assert.equal(isoInTimezone(summer,'America/Chicago'),'2026-06-30T20:02:03.456-05:00');assert.equal(Date.parse(isoInTimezone(summer,'America/Chicago')),Date.parse(summer));assert.equal(isoInTimezone(winter,'Asia/Kolkata'),'2026-01-01T06:32:03.456+05:30');});
test('deactivating an employee closes any open shift with an audit trail',async()=>{const f=await fixture();const s=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id})).data;await call(f.db,owner,'update_user',{id:f.people.employee.id,status:'inactive'});const saved=f.db.sqlite.prepare('SELECT state,ended_at FROM shifts WHERE id=?').get(s.id);assert.equal(saved.state,'ended');assert.ok(saved.ended_at);assert.ok(f.db.sqlite.prepare("SELECT id FROM shift_events WHERE shift_id=? AND event='membership_access_ended'").get(s.id));});
test('IT cannot grant or remove manager scope but may assign a client viewer',async()=>{const f=await fixture();await assert.rejects(call(f.db,f.people.it,'assign_employee',{clientId:f.a.id,userId:f.people.otherManager.id,kind:'manager'}),status(403));const a=(await call(f.db,owner,'assign_employee',{clientId:f.a.id,userId:f.people.otherManager.id,kind:'manager'})).data;await assert.rejects(call(f.db,f.people.it,'remove_assignment',{id:a.id}),status(403));const viewerAssignment=f.db.sqlite.prepare("SELECT id FROM assignments WHERE user_id=? AND kind='viewer'").get(f.people.viewer.id);await call(f.db,f.people.it,'remove_assignment',{id:viewerAssignment.id});await call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,email:'viewer@beta.example'});await call(f.db,f.people.it,'assign_employee',{clientId:f.b.id,userId:f.people.viewer.id,kind:'viewer'});});


test('new clients start without fixed tasks and accept any explicitly selected catalog subset',async()=>{
  const f=await fixture();
  const manual=(await call(f.db,owner,'save_catalog_task',{name:'Claims status follow-up',category:'Claims',unitsPerAht:1,ahtMinutes:12.5})).data;
  const blank=(await call(f.db,owner,'create_client',{name:'No services selected'})).data;
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM task_definitions WHERE client_id=?').get(blank.id).n,0);
  const selected=(await call(f.db,owner,'create_client',{name:'Custom services client',catalogTaskIds:[manual.id,f.download.id]})).data;
  const tasks=f.db.sqlite.prepare('SELECT name,catalog_task_id,aht_minutes,units_per_aht FROM task_definitions WHERE client_id=? ORDER BY name').all(selected.id);
  assert.deepEqual(tasks.map(t=>t.name),['Carrier Downloads','Claims status follow-up']);
  assert.deepEqual(new Set(tasks.map(t=>t.catalog_task_id)),new Set([manual.id,f.download.id]));
  assert.equal(tasks.find(t=>t.name==='Claims status follow-up').aht_minutes,12.5);
  for(const table of ['task_entries','reports','shifts'])assert.equal(f.db.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get().n,0);
  const state=await readState(stateRequest(owner),f.db);assert.equal(state.analytics.totalVolume,0);assert.equal(state.analytics.estimatedMinutes,0);
  await assert.rejects(call(f.db,owner,'create_client',{name:'Legacy preset',taskPreset:'client'}),status(400));
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM clients WHERE name='Legacy preset'").get().n,0);
});

test('catalog access is role-scoped and only Super Admin can edit the reusable list',async()=>{
  const f=await fixture();
  for(const who of [f.people.it,f.people.employee,f.people.backup,f.people.viewer,f.people.manager,f.people.management]){
    await assert.rejects(call(f.db,who,'save_catalog_task',{name:'Unauthorized catalog task',ahtMinutes:5}),status(403));
    await assert.rejects(call(f.db,who,'save_catalog_task',{id:f.certificate.id,active:false}),status(403));
  }
  for(const who of [f.people.it,f.people.employee,f.people.viewer])assert.deepEqual((await readState(stateRequest(who),f.db)).taskCatalog,[]);
  for(const who of [owner,f.people.manager,f.people.management])assert.equal((await readState(stateRequest(who),f.db)).taskCatalog.length,2);
});

test('catalog validates names, AHT and active unique selections before creating clients',async()=>{
  const f=await fixture();
  await assert.rejects(call(f.db,owner,'save_catalog_task',{name:' certificates ',ahtMinutes:5}),status(409));
  for(const payload of [{name:'Invalid zero',ahtMinutes:0},{name:'Invalid units',ahtMinutes:5,unitsPerAht:0},{name:'   ',ahtMinutes:5},{name:'Invalid active',ahtMinutes:5,active:'yes'}])await assert.rejects(call(f.db,owner,'save_catalog_task',payload),status(400));
  const inactive=(await call(f.db,owner,'save_catalog_task',{name:'Archived custom task',ahtMinutes:8,active:false})).data;
  const count=f.db.sqlite.prepare('SELECT count(*) n FROM clients').get().n;
  for(const selection of [[f.certificate.id,f.certificate.id],['missing'],[inactive.id],[''],new Array(51).fill(f.certificate.id),'wrong']){
    await assert.rejects(call(f.db,owner,'create_client',{name:'Invalid selections',catalogTaskIds:selection}),status(400));
  }
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM clients').get().n,count);
});

test('client catalog selection is snapshotted and later edits preserve client AHT and work history',async()=>{
  const f=await fixture();const entry=(await log(f)).data;
  await call(f.db,owner,'save_catalog_task',{id:f.certificate.id,name:'Certificates updated',ahtMinutes:99,active:false});
  const task=f.db.sqlite.prepare('SELECT * FROM task_definitions WHERE id=?').get(f.aTask);
  assert.equal(task.name,'Certificates');assert.equal(task.aht_minutes,20);assert.equal(task.active,1);assert.equal(task.catalog_task_id,f.certificate.id);
  const again=(await log(f)).data;assert.equal(again.ahtPerUnit,20);
  await call(f.db,f.people.manager,'save_task',{id:f.aTask,name:'Client certificate service',ahtMinutes:25,catalogTaskId:f.download.id});
  const custom=f.db.sqlite.prepare('SELECT * FROM task_definitions WHERE id=?').get(f.aTask);assert.equal(custom.catalog_task_id,f.certificate.id);
  const historical=f.db.sqlite.prepare('SELECT task_name,aht_per_unit,estimated_minutes FROM task_entries WHERE id=?').get(entry.id);
  assert.equal(historical.task_name,'Certificates');assert.equal(historical.aht_per_unit,20);assert.equal(historical.estimated_minutes,60);
  assert.equal(f.db.sqlite.prepare('SELECT aht_minutes FROM task_catalog WHERE id=?').get(f.certificate.id).aht_minutes,99);
});

test('adding selected services to existing clients checks scope and prevents duplicate attachments',async()=>{
  const f=await fixture();
  const newTask=(await call(f.db,owner,'save_catalog_task',{name:'Premium reconciliation',category:'Accounting',ahtMinutes:17})).data;
  for(const who of [f.people.it,f.people.employee,f.people.otherManager,f.people.management])await assert.rejects(call(f.db,who,'add_client_tasks',{clientId:f.a.id,catalogTaskIds:[newTask.id]}),status(403));
  const key='add-client-task-once';const first=await call(f.db,f.people.manager,'add_client_tasks',{clientId:f.a.id,catalogTaskIds:[newTask.id]},key);
  const replayed=await call(f.db,f.people.manager,'add_client_tasks',{clientId:f.a.id,catalogTaskIds:[newTask.id]},key);assert.deepEqual(first,replayed);
  const task=first.data.tasks[0];assert.equal(task.name,'Premium reconciliation');assert.equal(task.catalogTaskId,newTask.id);
  await assert.rejects(call(f.db,f.people.manager,'add_client_tasks',{clientId:f.a.id,catalogTaskIds:[newTask.id]}),status(409));
  await call(f.db,f.people.manager,'save_task',{id:task.id,active:false});
  await assert.rejects(call(f.db,f.people.manager,'add_client_tasks',{clientId:f.a.id,catalogTaskIds:[newTask.id]}),status(409));
  await call(f.db,f.people.manager,'save_task',{id:task.id,active:true});
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM task_definitions WHERE client_id=? AND catalog_task_id=?').get(f.a.id,newTask.id).n,1);
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM task_entries').get().n,0);
  assert.ok(f.db.sqlite.prepare("SELECT id FROM audit_events WHERE action='add_client_tasks' AND client_id=?").get(f.a.id));
});

test('catalog snapshot transaction rejects a concurrent change without partially creating a client',async()=>{
  const f=await fixture();const original=f.db.batch.bind(f.db);let raced=false;
  f.db.batch=async statements=>{if(!raced){raced=true;f.db.sqlite.prepare('UPDATE task_catalog SET aht_minutes=77 WHERE id=?').run(f.certificate.id);}return original(statements);};
  await assert.rejects(call(f.db,owner,'create_client',{name:'Raced client',catalogTaskIds:[f.certificate.id]}),status(409));
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM clients WHERE name='Raced client'").get().n,0);
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM task_definitions WHERE catalog_task_id=?').get(f.certificate.id).n,1);
});

test('additive catalog migration preserves existing client tasks and historical entry values',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON');
  for(let i=0;i<migrationFiles.length;i++)if(migrationFiles[i]<'0002')db.exec(migrations[i]);
  db.exec("INSERT INTO users(id,name,email,role,status,timezone,created_at) VALUES('legacy-user','Legacy','legacy@example.com','employee','active','UTC','2026-01-01T00:00:00Z')");
  db.exec("INSERT INTO clients(id,name,service_type,timezone,shift_start,shift_end,weekly_hours,status,created_at) VALUES('legacy-client','Existing DHW account','FT','UTC','08:00','17:00',40,'active','2026-01-01T00:00:00Z')");
  db.exec("INSERT INTO task_definitions(id,client_id,name,units_per_aht,aht_minutes,active,category) VALUES('legacy-task','legacy-client','Original client task',1,30,1,'Existing services')");
  db.exec("INSERT INTO task_entries(id,client_id,employee_id,task_id,task_name,service_date,quantity,aht_per_unit,estimated_minutes,created_at) VALUES('legacy-entry','legacy-client','legacy-user','legacy-task','Original client task','2026-01-01',4,30,120,'2026-01-01T00:00:00Z')");
  for(let i=0;i<migrationFiles.length;i++)if(migrationFiles[i]>='0002')db.exec(migrations[i]);
  const task=db.prepare('SELECT * FROM task_definitions WHERE id=?').get('legacy-task');assert.equal(task.name,'Original client task');assert.equal(task.aht_minutes,30);assert.equal(task.catalog_task_id,null);
  const entry=db.prepare('SELECT * FROM task_entries WHERE id=?').get('legacy-entry');assert.equal(entry.quantity,4);assert.equal(entry.aht_per_unit,30);assert.equal(entry.estimated_minutes,120);
  assert.equal(db.prepare('SELECT count(*) n FROM task_catalog').get().n,0);
  db.close();
});


test('BI volume groups reconcile and preserve client, employee and date scopes',async()=>{
  const f=await fixture(),period=previousMonth();
  const tuesday=new Date(Date.parse(period.monday)+86400000).toISOString().slice(0,10);
  const previousDay=new Date(Date.parse(period.monday)-86400000).toISOString().slice(0,10);
  await call(f.db,owner,'assign_employee',{clientId:f.b.id,userId:f.people.backup.id,kind:'primary'});
  const insert=f.db.sqlite.prepare('INSERT INTO task_entries(id,client_id,employee_id,task_id,task_name,service_date,quantity,aht_per_unit,estimated_minutes,note,created_at,locked) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)');
  for(const [id,clientId,employeeId,taskId,taskName,date,quantity,aht] of [
    ['bi-a-mon',f.a.id,f.people.employee.id,f.aTask,'Certificates',period.monday,2,20],
    ['bi-a-tue',f.a.id,f.people.employee.id,f.aTask,'Certificates',tuesday,3,20],
    ['bi-a-backup',f.a.id,f.people.backup.id,f.aTask,'Certificates',tuesday,4,20],
    ['bi-b-mon',f.b.id,f.people.backup.id,f.bTask,'Carrier Downloads',period.monday,5,6],
    ['bi-outside',f.a.id,f.people.employee.id,f.aTask,'Certificates',previousDay,99,20],
  ])insert.run(id,clientId,employeeId,taskId,taskName,date,quantity,aht,quantity*aht,'',`${date}T12:00:00Z`);
  const range=`?from=${period.monday}&to=${period.friday}`;
  const state=await readState(stateRequest(owner,range),f.db),a=state.analytics;
  assert.equal(a.totalVolume,14);assert.equal(a.estimatedMinutes,210);
  for(const key of ['byClient','byDay','byTask','byEmployee','byClientDay','byClientEmployee']){
    assert.equal(a[key].reduce((sum,row)=>sum+row.totalVolume,0),14,key);
    assert.equal(a[key].reduce((sum,row)=>sum+row.estimatedMinutes,0),210,key);
  }
  assert.deepEqual(a.byClientDay.filter(row=>row.clientId===f.a.id).map(row=>[row.date,row.totalVolume,row.estimatedMinutes]),[[period.monday,2,40],[tuesday,7,140]]);
  const selectedEmployees=a.byClientEmployee.filter(row=>row.clientId===f.a.id);
  assert.equal(selectedEmployees.find(row=>row.employeeId===f.people.employee.id).totalVolume,5);
  assert.equal(selectedEmployees.find(row=>row.employeeId===f.people.backup.id).totalVolume,4);
  for(const [who,total,allowedClients,allowedEmployees] of [
    [f.people.manager,9,[f.a.id],null],
    [f.people.otherManager,5,[f.b.id],null],
    [f.people.employee,5,[f.a.id],[f.people.employee.id]],
    [f.people.backup,9,[f.a.id,f.b.id],[f.people.backup.id]],
    [f.people.management,14,[f.a.id,f.b.id],null],
  ]){
    const scoped=(await readState(stateRequest(who,range),f.db)).analytics;
    assert.equal(scoped.totalVolume,total);
    for(const key of ['byClientDay','byClientEmployee']){
      assert.equal(scoped[key].reduce((sum,row)=>sum+row.totalVolume,0),total);
      assert.ok(scoped[key].every(row=>allowedClients.includes(row.clientId)));
    }
    if(allowedEmployees)assert.ok(scoped.byClientEmployee.every(row=>allowedEmployees.includes(row.employeeId)));
  }
  assert.equal((await readState(stateRequest(f.people.it,range),f.db)).analytics,undefined);
});

test('client BI charts expose shared-covered work only without employee identities or time',async()=>{
  const f=await fixture(),period=previousMonth();
  const tuesday=new Date(Date.parse(period.monday)+86400000).toISOString().slice(0,10);
  await log(f,f.people.employee,{serviceDate:period.monday,quantity:2});
  await log(f,f.people.employee,{serviceDate:tuesday,quantity:3});
  for(const [date,share] of [[period.monday,true],[tuesday,false]]){
    const report=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:date,endDate:date})).data;
    await call(f.db,f.people.manager,'review_report',{reportId:report.id,decision:'approved'});
    if(share)await call(f.db,f.people.manager,'share_report',{reportId:report.id});
  }
  // A historical backup entry on a shared day is still private until that employee's own report is shared.
  f.db.sqlite.prepare('INSERT INTO task_entries(id,client_id,employee_id,task_id,task_name,service_date,quantity,aht_per_unit,estimated_minutes,note,created_at,locked) VALUES(?,?,?,?,?,?,7,20,140,?,?,0)').run('private-backup',f.a.id,f.people.backup.id,f.aTask,'Unshared internal task',period.monday,'private note',`${period.monday}T12:00:00Z`);
  await call(f.db,owner,'assign_employee',{clientId:f.b.id,userId:f.people.backup.id,kind:'primary'});
  await log(f,f.people.backup,{clientId:f.b.id,taskId:f.bTask,serviceDate:period.monday,quantity:6});
  const other=(await call(f.db,f.people.backup,'submit_report',{clientId:f.b.id,period:'daily',startDate:period.monday,endDate:period.monday})).data;
  await call(f.db,f.people.otherManager,'review_report',{reportId:other.id,decision:'approved'});
  await call(f.db,f.people.otherManager,'share_report',{reportId:other.id});
  const a=(await readState(stateRequest(f.people.viewer,`?from=${period.monday}&to=${period.friday}`),f.db)).analytics;
  assert.equal(a.totalVolume,2);assert.equal(a.estimatedMinutes,40);
  assert.deepEqual(a.byDay.map(row=>({...row})),[{date:period.monday,totalVolume:2,estimatedMinutes:40}]);
  assert.deepEqual(a.byTask.map(row=>({...row})),[{clientId:f.a.id,taskName:'Certificates',totalVolume:2,estimatedMinutes:40}]);
  assert.deepEqual(a.byClientDay.map(row=>({...row})),[{clientId:f.a.id,date:period.monday,totalVolume:2,estimatedMinutes:40}]);
  assert.deepEqual(a.byEmployee,[]);assert.deepEqual(a.byClientEmployee,[]);
  for(const key of ['activeSeconds','breakSeconds','idleSeconds','unverifiedSeconds'])assert.equal(a[key],0);
  const serialized=JSON.stringify(a);assert.ok(!serialized.includes(f.b.id));assert.ok(!serialized.includes(f.people.employee.id));assert.ok(!serialized.includes(f.people.backup.id));assert.ok(!serialized.includes('Unshared internal task'));
});

test('demo BI groups mirror shared-only visibility, deduplication and IT exclusion',()=>{
  const full=createDemo(),initial=demoRoleState(full,'client');
  const shared=full.reports.find(report=>report.status==='shared');
  full.reports.push({...shared,id:'overlapping-shared-copy',period:'monthly'});
  const source=full.entries.find(entry=>entry.clientId===shared.clientId);
  full.entries.push({...source,id:'hidden-demo-entry',employeeId:'demo-employee-2',taskName:'Unshared task',quantity:99,estimatedMinutes:1980});
  // Delimiter characters in a manually named task must survive chart grouping.
  source.taskName='Policy | renewal';
  const client=demoRoleState(full,'client');
  assert.equal(client.analytics.totalVolume,initial.analytics.totalVolume);
  for(const key of ['byDay','byTask','byClientDay'])assert.equal(client.analytics[key].reduce((sum,row)=>sum+row.totalVolume,0),client.analytics.totalVolume);
  assert.ok(client.analytics.byTask.some(row=>row.taskName==='Policy | renewal'));
  assert.ok(!JSON.stringify(client.analytics).includes('Unshared task'));
  assert.deepEqual(client.analytics.byEmployee,[]);assert.deepEqual(client.analytics.byClientEmployee,[]);
  assert.equal(demoRoleState(full,'it_admin').analytics,undefined);
  const employee=demoRoleState(full,'employee');
  assert.ok(employee.analytics.byClientEmployee.every(row=>row.employeeId===employee.user.id));
  assert.equal(employee.analytics.byClientDay.reduce((sum,row)=>sum+row.totalVolume,0),employee.analytics.totalVolume);
  assert.equal(employee.analytics.byClientEmployee.reduce((sum,row)=>sum+row.totalVolume,0),employee.analytics.totalVolume);
});

function assertEmptyClientScope(state){
  assert.deepEqual(state.clients,[]);assert.deepEqual(state.reports,[]);
  assert.equal(state.analytics.totalVolume,0);assert.equal(state.analytics.estimatedMinutes,0);
  for(const key of ['byClient','byDay','byTask','byClientDay','byEmployee','byClientEmployee'])assert.deepEqual(state.analytics[key],[]);
}
async function newClientIdentity(f,tag,address='new.viewer@alpha.example'){
  const who={subject:`client-subject-${tag}`,email:address};
  const user=(await call(f.db,owner,'create_user',{name:`Portal ${tag}`,email:address,role:'client',timezone:'UTC'})).data;
  await getActor(stateRequest(who),f.db);return{...who,id:user.id};
}
function injectViewer(db,userId,clientId,id=crypto.randomUUID()){
  db.sqlite.prepare("INSERT INTO assignments(id,client_id,user_id,kind,created_at) VALUES(?,?,?,'viewer',?)").run(id,clientId,userId,new Date().toISOString());return id;
}

test('client domain helpers normalize exact hostnames and reject suffixes, lookalikes and URLs',()=>{
  assert.equal(normalizeClientDomain('  ALPHA.Example  '),'alpha.example');
  assert.equal(normalizeClientDomain('service.alpha.example'),'service.alpha.example');
  assert.equal(clientEmailMatchesDomain(' Viewer+reports@ALPHA.Example ','alpha.example'),true);
  assert.equal(clientEmailMatchesDomain('viewer@service.alpha.example','service.alpha.example'),true);
  for(const address of ['viewer@service.alpha.example','viewer@alpha.example.evil','viewer@notalpha.example','viewer@alphа.example','viewer@ alpha.example','viewer@@alpha.example','viewer@alpha..example'])assert.equal(clientEmailMatchesDomain(address,'alpha.example'),false,address);
  for(const domain of ['', 'https://alpha.example','alpha.example/path','*.alpha.example','alpha.example:443','alpha.example.','.alpha.example','alpha..example','-alpha.example','alpha-.example','localhost','127.0.0.1',`${'a'.repeat(64)}.example`])assert.equal(normalizeClientDomain(domain),null,domain);
});

test('client viewers get only one explicitly assigned account even when another account has the same domain',async()=>{
  const f=await fixture();await log(f);
  const first=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today()})).data;
  await call(f.db,f.people.manager,'review_report',{id:first.id,decision:'approved'});await call(f.db,f.people.manager,'share_report',{id:first.id});
  const other=(await call(f.db,owner,'create_client',{name:'Same domain different book',domain:'alpha.example',timezone:'UTC',catalogTaskIds:[f.certificate.id]})).data;
  await call(f.db,owner,'assign_employee',{clientId:other.id,userId:f.people.employee.id,kind:'primary'});
  const task=f.db.sqlite.prepare('SELECT id FROM task_definitions WHERE client_id=?').get(other.id);
  await log(f,f.people.employee,{clientId:other.id,taskId:task.id,quantity:11});
  const hidden=(await call(f.db,f.people.employee,'submit_report',{clientId:other.id,period:'daily',startDate:today(),endDate:today()})).data;
  await call(f.db,owner,'review_report',{id:hidden.id,decision:'approved'});await call(f.db,owner,'share_report',{id:hidden.id});
  const state=await readState(stateRequest(f.people.viewer),f.db);
  assert.deepEqual(state.clients.map(client=>client.id),[f.a.id]);assert.deepEqual(state.reports.map(report=>report.id),[first.id]);assert.equal(state.analytics.totalVolume,3);
  for(const key of ['byClient','byTask','byClientDay'])assert.ok(state.analytics[key].every(row=>row.clientId===f.a.id));
  const actor=await getActor(stateRequest(f.people.viewer),f.db);assert.deepEqual(await allowedClientIds(actor,f.db),[f.a.id]);
  const existing=f.db.sqlite.prepare("SELECT id FROM assignments WHERE user_id=? AND kind='viewer'").get(f.people.viewer.id);
  const retry=(await call(f.db,f.people.it,'assign_employee',{clientId:f.a.id,userId:f.people.viewer.id,kind:'viewer'})).data;assert.equal(retry.id,existing.id);
  await assert.rejects(call(f.db,owner,'assign_employee',{clientId:other.id,userId:f.people.viewer.id,kind:'viewer'}),status(409));
  const unassigned=await newClientIdentity(f,'unassigned');assertEmptyClientScope(await readState(stateRequest(unassigned),f.db));
  const ambiguousId=injectViewer(f.db,f.people.viewer.id,other.id);
  assertEmptyClientScope(await readState(stateRequest(f.people.viewer),f.db));assert.deepEqual(await allowedClientIds(actor,f.db),[]);
  await call(f.db,f.people.it,'remove_assignment',{id:ambiguousId});assert.equal((await readState(stateRequest(f.people.viewer),f.db)).analytics.totalVolume,3);
});

test('viewer grants reject blank, invalid, different and subdomain accounts without implicit domain membership',async()=>{
  const f=await fixture(),viewer=await newClientIdentity(f,'validation');
  for(const [name,domain] of [['Blank',''],['Subdomain','service.alpha.example'],['Suffix','alpha.example.evil'],['Lookalike','notalpha.example']]){
    const client=(await call(f.db,owner,'create_client',{name,domain})).data;
    await assert.rejects(call(f.db,owner,'assign_employee',{clientId:client.id,userId:viewer.id,kind:'viewer'}),status(400));
  }
  for(const domain of ['https://alpha.example','alpha.example/path','*.alpha.example','alpha..example'])await assert.rejects(call(f.db,owner,'create_client',{name:'Invalid domain',domain}),status(400));
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM assignments WHERE user_id=? AND kind='viewer'").get(viewer.id).n,0);
  assertEmptyClientScope(await readState(stateRequest(viewer),f.db));
});

test('client domain and viewer identity edits require compatible assignments and trusted email equality',async()=>{
  const f=await fixture();
  for(const domain of ['beta.example',''])await assert.rejects(call(f.db,owner,'update_client',{id:f.a.id,domain}),status(409));
  await assert.rejects(call(f.db,owner,'update_client',{id:f.a.id,domain:'https://alpha.example'}),status(400));
  const normalized=(await call(f.db,owner,'update_client',{id:f.a.id,domain:' ALPHA.EXAMPLE '})).data;assert.equal(normalized.domain,'alpha.example');
  await assert.rejects(call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,email:'viewer@beta.example'}),status(409));
  await assert.rejects(call(f.db,owner,'update_user',{id:f.people.viewer.id,role:'employee'}),status(409));
  await call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,email:'renamed@alpha.example'});
  await assert.rejects(getActor(stateRequest(f.people.viewer),f.db),error=>error.status===403&&error.code==='CLIENT_EMAIL_MISMATCH');
  const updated={...f.people.viewer,email:'renamed@alpha.example'};assert.equal((await readState(stateRequest(updated),f.db)).clients[0].id,f.a.id);
  await assert.rejects(getActor(stateRequest({...updated,subject:'different-person'}),f.db),status(403));
  await call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,status:'inactive'});await assert.rejects(readState(stateRequest(updated),f.db),status(403));
  await call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,status:'active'});
  const assignment=f.db.sqlite.prepare("SELECT id FROM assignments WHERE user_id=? AND kind='viewer'").get(f.people.viewer.id);
  await call(f.db,f.people.it,'remove_assignment',{id:assignment.id});assertEmptyClientScope(await readState(stateRequest(updated),f.db));
  await call(f.db,owner,'update_client',{id:f.a.id,domain:'beta.example'});await call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,email:'renamed@beta.example'});
  await call(f.db,f.people.it,'assign_employee',{clientId:f.a.id,userId:f.people.viewer.id,kind:'viewer'});
  assert.equal((await readState(stateRequest({...updated,email:'renamed@beta.example'}),f.db)).clients[0].id,f.a.id);
});

test('legacy invalid viewer data exposes no account, report or BI scope and can still be deactivated',async()=>{
  const f=await fixture();
  for(const domain of ['', 'https://alpha.example','alpha.example.evil','service.alpha.example','alpha..example']){
    f.db.sqlite.prepare('UPDATE clients SET domain=? WHERE id=?').run(domain,f.a.id);
    assertEmptyClientScope(await readState(stateRequest(f.people.viewer),f.db));
  }
  await call(f.db,f.people.it,'update_user',{id:f.people.viewer.id,name:'Temporarily restricted',status:'inactive'});
  assert.equal(f.db.sqlite.prepare('SELECT status FROM users WHERE id=?').get(f.people.viewer.id).status,'inactive');
});

test('current client row, identity and assignment constraints are rechecked after actor resolution',async()=>{
  for(const change of ['email','role','status','domain','second-assignment']){
    const f=await fixture();const other=(await call(f.db,owner,'create_client',{name:'Shared domain account',domain:'alpha.example'})).data;
    const prepare=f.db.prepare.bind(f.db);let changed=false;
    f.db.prepare=sql=>{if(!changed&&sql.startsWith('SELECT * FROM clients WHERE')){changed=true;
      if(change==='email')f.db.sqlite.prepare('UPDATE users SET email=? WHERE id=?').run('changed@alpha.example',f.people.viewer.id);
      if(change==='role')f.db.sqlite.prepare('UPDATE users SET role=? WHERE id=?').run('employee',f.people.viewer.id);
      if(change==='status')f.db.sqlite.prepare('UPDATE users SET status=? WHERE id=?').run('inactive',f.people.viewer.id);
      if(change==='domain')f.db.sqlite.prepare('UPDATE clients SET domain=? WHERE id=?').run('beta.example',f.a.id);
      if(change==='second-assignment')injectViewer(f.db,f.people.viewer.id,other.id);
    }return prepare(sql);};
    const state=await readState(stateRequest(f.people.viewer),f.db);assert.equal(changed,true,change);assertEmptyClientScope(state);
  }
});

test('viewer assignment transactions reject concurrent email, role, status, domain and second-account changes',async()=>{
  for(const change of ['email','role','status','domain','second-assignment']){
    const f=await fixture(),viewer=await newClientIdentity(f,`race-${change}`),other=(await call(f.db,owner,'create_client',{name:'Alternate account',domain:'alpha.example'})).data;
    const batch=f.db.batch.bind(f.db);let changed=false;
    f.db.batch=async statements=>{if(!changed){changed=true;
      if(change==='email')f.db.sqlite.prepare('UPDATE users SET email=? WHERE id=?').run('changed@alpha.example',viewer.id);
      if(change==='role')f.db.sqlite.prepare('UPDATE users SET role=? WHERE id=?').run('employee',viewer.id);
      if(change==='status')f.db.sqlite.prepare('UPDATE users SET status=? WHERE id=?').run('inactive',viewer.id);
      if(change==='domain')f.db.sqlite.prepare('UPDATE clients SET domain=? WHERE id=?').run('beta.example',f.a.id);
      if(change==='second-assignment')injectViewer(f.db,viewer.id,other.id);
    }return batch(statements);};
    await assert.rejects(call(f.db,owner,'assign_employee',{clientId:f.a.id,userId:viewer.id,kind:'viewer'}),status(409),change);
    assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM assignments WHERE user_id=? AND client_id=? AND kind='viewer'").get(viewer.id,f.a.id).n,0,change);
  }
});

test('domain and client-user edits cannot race a new incompatible viewer assignment',async()=>{
  for(const change of ['client-domain','user-email']){
    const f=await fixture();const assignment=f.db.sqlite.prepare("SELECT id FROM assignments WHERE user_id=? AND kind='viewer'").get(f.people.viewer.id);
    await call(f.db,owner,'remove_assignment',{id:assignment.id});
    const batch=f.db.batch.bind(f.db);let injected=false;
    f.db.batch=async statements=>{if(!injected){injected=true;injectViewer(f.db,f.people.viewer.id,f.a.id);}return batch(statements);};
    if(change==='client-domain')await assert.rejects(call(f.db,owner,'update_client',{id:f.a.id,domain:'beta.example'}),status(409));
    else await assert.rejects(call(f.db,owner,'update_user',{id:f.people.viewer.id,email:'viewer@beta.example'}),status(409));
    assert.equal(f.db.sqlite.prepare('SELECT domain FROM clients WHERE id=?').get(f.a.id).domain,'alpha.example');
    assert.equal(f.db.sqlite.prepare('SELECT email FROM users WHERE id=?').get(f.people.viewer.id).email,'viewer@alpha.example');
  }
  const f=await fixture(),batch=f.db.batch.bind(f.db);let changed=false;
  f.db.batch=async statements=>{if(!changed){changed=true;f.db.sqlite.prepare('UPDATE clients SET domain=? WHERE id=?').run('beta.example',f.a.id);}return batch(statements);};
  await assert.rejects(call(f.db,owner,'update_user',{id:f.people.viewer.id,email:'renamed@alpha.example'}),status(409));
  assert.equal(f.db.sqlite.prepare('SELECT email FROM users WHERE id=?').get(f.people.viewer.id).email,'viewer@alpha.example');
});

test('client users cannot mutate or replay former administrator mutation responses',async()=>{
  const f=await fixture();
  for(const action of ['create_client','update_client','create_user','update_user','assign_employee','remove_assignment','save_task','log_work','submit_report','share_report','heartbeat'])await assert.rejects(call(f.db,f.people.viewer,action,{id:f.a.id,clientId:f.a.id}),status(403),action);
  const payload={name:'Original creation',email:'created-by-it@example.com',role:'employee'},key='prior-it-user-create-key';
  await call(f.db,f.people.it,'create_user',payload,key);
  f.db.sqlite.prepare("UPDATE users SET role='client' WHERE id=?").run(f.people.it.id);
  await assert.rejects(call(f.db,f.people.it,'create_user',payload,key),error=>error.status===403&&error.code==='CLIENT_READ_ONLY');
  const db=new SqliteD1(),bootKey='former-owner-bootstrap-key';const created=(await call(db,owner,'bootstrap',{name:'Original owner'},bootKey)).data.user;
  db.sqlite.prepare("UPDATE users SET role='client' WHERE id=?").run(created.id);
  await assert.rejects(call(db,owner,'bootstrap',{name:'Original owner'},bootKey),status(403));
});

test('only Super Admin can create or change client account setup',async()=>{
  const f=await fixture();
  for(const who of Object.values(f.people)){
    await assert.rejects(call(f.db,who,'create_client',{name:'Unauthorized account'}),status(403));
    await assert.rejects(call(f.db,who,'update_client',{id:f.a.id,name:'Unauthorized rename',accountManagerId:f.people.otherManager.id}),status(403));
  }
  assert.equal(f.db.sqlite.prepare('SELECT name FROM clients WHERE id=?').get(f.a.id).name,'Alpha');
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM clients WHERE name='Unauthorized account'").get().n,0);
  const created=(await call(f.db,owner,'create_client',{name:'Super Admin account'})).data;
  await call(f.db,owner,'update_client',{id:created.id,name:'Updated by Super Admin'});
  assert.equal(f.db.sqlite.prepare('SELECT name FROM clients WHERE id=?').get(created.id).name,'Updated by Super Admin');
});

test('employee accounts come from their own primary and backup assignments with only their activity',async()=>{
  const f=await fixture();
  await call(f.db,f.people.it,'assign_employee',{clientId:f.b.id,userId:f.people.employee.id,kind:'backup'});
  await call(f.db,f.people.it,'assign_employee',{clientId:f.b.id,userId:f.people.backup.id,kind:'primary'});
  await log(f,f.people.backup,{clientId:f.b.id,taskId:f.bTask,quantity:50});
  const own=(await log(f,f.people.employee,{quantity:7})).data;
  await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today()});
  await call(f.db,f.people.backup,'submit_report',{clientId:f.b.id,period:'daily',startDate:today(),endDate:today()});
  const state=await readState(stateRequest(f.people.employee),f.db);
  assert.deepEqual(new Set(state.clients.map(c=>c.id)),new Set([f.a.id,f.b.id]));
  assert.deepEqual(new Set(state.assignments.map(a=>`${a.clientId}:${a.kind}`)),new Set([`${f.a.id}:primary`,`${f.b.id}:backup`]));
  assert.ok(state.assignments.every(a=>a.userId===f.people.employee.id));
  assert.deepEqual(state.users.map(u=>u.id),[f.people.employee.id]);
  assert.deepEqual(new Set(state.tasks.map(t=>t.id)),new Set([f.aTask,f.bTask]));
  assert.equal(state.tasks.find(t=>t.id===f.bTask).ahtMinutes,60);
  assert.deepEqual(state.entries.map(e=>e.id),[own.id]);
  assert.equal(state.reports.length,1);assert.equal(state.reports[0].employeeId,f.people.employee.id);
  assert.equal(state.analytics.totalVolume,7);assert.deepEqual(state.analytics.byEmployee.map(e=>e.employeeId),[f.people.employee.id]);
  await assert.rejects(log(f,f.people.employee,{clientId:f.b.id,taskId:f.bTask}),status(403));
  await assert.rejects(call(f.db,f.people.employee,'start_shift',{clientId:f.b.id}),status(403));
});

test('employees without work assignments have no account, task or productivity scope',async()=>{
  const f=await fixture();await log(f);
  const unassigned={subject:'unassigned-subject',email:'unassigned@example.com'};
  const user=(await call(f.db,f.people.it,'create_user',{name:'Unassigned employee',email:unassigned.email,role:'employee'})).data;
  await getActor(stateRequest(unassigned),f.db);
  // A legacy assignment of an unrelated kind must not become employee work access.
  f.db.sqlite.prepare('INSERT INTO assignments(id,client_id,user_id,kind,created_at) VALUES(?,?,?,?,?)').run('legacy-employee-viewer',f.a.id,user.id,'viewer',new Date().toISOString());
  const state=await readState(stateRequest(unassigned),f.db);
  for(const key of ['clients','assignments','tasks','entries','reports','shifts','backupRequests'])assert.deepEqual(state[key],[],key);
  assert.equal(state.analytics.totalVolume,0);assert.deepEqual(state.analytics.byClient,[]);
  assert.deepEqual(await allowedClientIds(await getActor(stateRequest(unassigned),f.db),f.db),[]);
  await assert.rejects(log(f,unassigned),status(403));
  await assert.rejects(call(f.db,unassigned,'start_shift',{clientId:f.a.id}),status(403));
  await assert.rejects(call(f.db,unassigned,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today()}),status(403));
});

test('removing the last work assignment revokes employee visibility and closes its active shift',async()=>{
  const f=await fixture();const work=(await log(f)).data;
  const report=(await call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today()})).data;
  const shift=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id})).data;
  const assignment=f.db.sqlite.prepare("SELECT id FROM assignments WHERE client_id=? AND user_id=? AND kind='primary'").get(f.a.id,f.people.employee.id);
  await call(f.db,f.people.it,'remove_assignment',{assignmentId:assignment.id});
  const state=await readState(stateRequest(f.people.employee),f.db);
  for(const key of ['clients','assignments','tasks','entries','reports','shifts','backupRequests'])assert.deepEqual(state[key],[],key);
  assert.equal(state.analytics.totalVolume,0);
  assert.equal(f.db.sqlite.prepare('SELECT state FROM shifts WHERE id=?').get(shift.id).state,'ended');
  assert.ok(f.db.sqlite.prepare("SELECT id FROM shift_events WHERE shift_id=? AND event='account_access_removed'").get(shift.id));
  assert.ok(f.db.sqlite.prepare('SELECT id FROM task_entries WHERE id=?').get(work.id));
  assert.ok(f.db.sqlite.prepare('SELECT id FROM reports WHERE id=?').get(report.id));
  assert.equal((await readState(stateRequest(owner),f.db)).analytics.totalVolume,3);
  await assert.rejects(log(f),status(403));
  await assert.rejects(call(f.db,f.people.employee,'start_shift',{clientId:f.a.id}),status(403));
});

test('employee read queries recheck active role and assignment after resolving the signed-in actor',async()=>{
  for(const change of ['inactive','role','assignment']){
    const f=await fixture();await log(f);const actor=await getActor(stateRequest(f.people.employee),f.db);
    const prepare=f.db.prepare.bind(f.db);let changed=false;
    f.db.prepare=sql=>{if(!changed&&sql.startsWith('SELECT * FROM clients WHERE')){changed=true;
      if(change==='inactive')f.db.sqlite.prepare("UPDATE users SET status='inactive' WHERE id=?").run(f.people.employee.id);
      if(change==='role')f.db.sqlite.prepare("UPDATE users SET role='client' WHERE id=?").run(f.people.employee.id);
      if(change==='assignment')f.db.sqlite.prepare('DELETE FROM assignments WHERE user_id=?').run(f.people.employee.id);
    }return prepare(sql);};
    const state=await readState(stateRequest(f.people.employee),f.db);assert.ok(changed,change);
    for(const key of ['clients','assignments','tasks','entries','reports','shifts','backupRequests'])assert.deepEqual(state[key],[],`${change}:${key}`);
    assert.equal(state.analytics.totalVolume,0,change);assert.deepEqual(await allowedClientIds(actor,f.db),[],change);
  }
});

test('employee assignment grants and retries reject concurrent user or assignment changes',async()=>{
  for(const change of ['inactive','role','removed-retry']){
    const f=await fixture();const payload={clientId:f.b.id,userId:f.people.employee.id,kind:'backup'};
    if(change==='removed-retry')await call(f.db,f.people.it,'assign_employee',payload);
    const batch=f.db.batch.bind(f.db);let changed=false;
    f.db.batch=async statements=>{if(!changed){changed=true;
      if(change==='inactive')f.db.sqlite.prepare("UPDATE users SET status='inactive' WHERE id=?").run(f.people.employee.id);
      if(change==='role')f.db.sqlite.prepare("UPDATE users SET role='client' WHERE id=?").run(f.people.employee.id);
      if(change==='removed-retry')f.db.sqlite.prepare("DELETE FROM assignments WHERE user_id=? AND client_id=? AND kind='backup'").run(f.people.employee.id,f.b.id);
    }return batch(statements);};
    await assert.rejects(call(f.db,f.people.it,'assign_employee',payload),status(409),change);
    assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM assignments WHERE user_id=? AND client_id=? AND kind='backup'").get(f.people.employee.id,f.b.id).n,0,change);
  }
});

test('report submission cannot race removal of the employee account assignment',async()=>{
  const f=await fixture();await log(f);const batch=f.db.batch.bind(f.db);let removed=false;
  f.db.batch=async statements=>{if(!removed){removed=true;f.db.sqlite.prepare('DELETE FROM assignments WHERE user_id=?').run(f.people.employee.id);}return batch(statements);};
  await assert.rejects(call(f.db,f.people.employee,'submit_report',{clientId:f.a.id,period:'daily',startDate:today(),endDate:today()}),status(409));
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM reports').get().n,0);
  assert.equal(f.db.sqlite.prepare('SELECT locked FROM task_entries WHERE employee_id=?').get(f.people.employee.id).locked,0);
});

test('removing another account assignment does not close the employee current shift',async()=>{
  const f=await fixture();const other=(await call(f.db,f.people.it,'assign_employee',{clientId:f.b.id,userId:f.people.employee.id,kind:'backup'})).data;
  const shift=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id})).data;
  await call(f.db,f.people.it,'remove_assignment',{assignmentId:other.id});
  assert.equal(f.db.sqlite.prepare('SELECT ended_at FROM shifts WHERE id=?').get(shift.id).ended_at,null);
  assert.deepEqual((await readState(stateRequest(f.people.employee),f.db)).clients.map(c=>c.id),[f.a.id]);
});

test('employee primary and backup responsibilities cannot overlap or race for one account',async()=>{
  const f=await fixture();
  await assert.rejects(call(f.db,f.people.it,'assign_employee',{clientId:f.a.id,userId:f.people.employee.id,kind:'backup'}),error=>error.status===409&&error.code==='EMPLOYEE_ASSIGNMENT_CONFLICT');
  await assert.rejects(call(f.db,owner,'assign_employee',{clientId:f.a.id,userId:f.people.backup.id,kind:'primary'}),error=>error.status===409&&error.code==='EMPLOYEE_ASSIGNMENT_CONFLICT');
  const existing=f.db.sqlite.prepare("SELECT id FROM assignments WHERE client_id=? AND user_id=? AND kind='primary'").get(f.a.id,f.people.employee.id);
  const retried=(await call(f.db,f.people.it,'assign_employee',{clientId:f.a.id,userId:f.people.employee.id,kind:'primary'})).data;
  assert.equal(retried.id,existing.id);
  for(const kind of ['primary','backup']){
    const raced=await fixture(),batch=raced.db.batch.bind(raced.db);let injected=false;
    raced.db.batch=async statements=>{if(!injected){injected=true;raced.db.sqlite.prepare('INSERT INTO assignments(id,client_id,user_id,kind,created_at) VALUES(?,?,?,?,?)').run(`racing-${kind}`,raced.b.id,raced.people.employee.id,kind==='primary'?'backup':'primary',new Date().toISOString());}return batch(statements);};
    await assert.rejects(call(raced.db,f.people.it,'assign_employee',{clientId:raced.b.id,userId:raced.people.employee.id,kind}),status(409));
    assert.equal(raced.db.sqlite.prepare('SELECT count(*) n FROM assignments WHERE client_id=? AND user_id=? AND kind=?').get(raced.b.id,raced.people.employee.id,kind).n,0);
  }
});

test('assignment removal rejects a concurrent shift start instead of orphaning the shift',async()=>{
  const f=await fixture(),assignment=f.db.sqlite.prepare("SELECT id FROM assignments WHERE client_id=? AND user_id=? AND kind='primary'").get(f.a.id,f.people.employee.id);
  const batch=f.db.batch.bind(f.db);let started=false,shift;
  f.db.batch=async statements=>{if(!started){started=true;shift=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id})).data;}return batch(statements);};
  await assert.rejects(call(f.db,f.people.it,'remove_assignment',{assignmentId:assignment.id}),status(409));
  assert.ok(f.db.sqlite.prepare('SELECT id FROM assignments WHERE id=?').get(assignment.id));
  assert.equal(f.db.sqlite.prepare('SELECT ended_at FROM shifts WHERE id=?').get(shift.id).ended_at,null);
  await call(f.db,f.people.it,'remove_assignment',{assignmentId:assignment.id});
  assert.equal(f.db.sqlite.prepare('SELECT state FROM shifts WHERE id=?').get(shift.id).state,'ended');
});

test('concurrent legacy counterpart removals leave access until the final removal closes the shift',async()=>{
  const f=await fixture(),primary=f.db.sqlite.prepare("SELECT id FROM assignments WHERE client_id=? AND user_id=? AND kind='primary'").get(f.a.id,f.people.employee.id);
  f.db.sqlite.prepare('INSERT INTO assignments(id,client_id,user_id,kind,created_at) VALUES(?,?,?,?,?)').run('legacy-counterpart-backup',f.a.id,f.people.employee.id,'backup',new Date().toISOString());
  const shift=(await call(f.db,f.people.employee,'start_shift',{clientId:f.a.id})).data;
  const batch=f.db.batch.bind(f.db);let removed=false;
  f.db.batch=async statements=>{if(!removed){removed=true;await call(f.db,f.people.it,'remove_assignment',{assignmentId:'legacy-counterpart-backup'});}return batch(statements);};
  await assert.rejects(call(f.db,f.people.it,'remove_assignment',{assignmentId:primary.id}),status(409));
  assert.ok(f.db.sqlite.prepare('SELECT id FROM assignments WHERE id=?').get(primary.id));
  assert.equal(f.db.sqlite.prepare('SELECT ended_at FROM shifts WHERE id=?').get(shift.id).ended_at,null);
  await call(f.db,f.people.it,'remove_assignment',{assignmentId:primary.id});
  assert.equal(f.db.sqlite.prepare('SELECT state FROM shifts WHERE id=?').get(shift.id).state,'ended');
  assert.deepEqual((await readState(stateRequest(f.people.employee),f.db)).clients,[]);
});

test('new client, employee, operations and management users each queue one welcome email',async()=>{
  const f=await fixture();
  for(const role of ['client','employee','operations_manager','management']){
    const payload={name:`Welcome ${role}`,email:`welcome-${role}@example.com`,role},key=`welcome-create-${role}`;
    const created=(await call(f.db,owner,'create_user',payload,key)).data;
    const repeated=(await call(f.db,owner,'create_user',payload,key)).data;assert.equal(repeated.id,created.id);
    const row=f.db.sqlite.prepare('SELECT * FROM user_notifications WHERE id=?').get(`welcome_${created.id}`);
    assert.equal(row.kind,'welcome');assert.equal(row.status,'pending');assert.equal(row.recipient_email,payload.email);assert.equal(row.recipient_role,role);
    assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM user_notifications WHERE user_id=? AND kind='welcome'").get(created.id).n,1);
    await call(f.db,owner,'update_user',{id:created.id,name:'Renamed user'});
    assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM user_notifications WHERE user_id=? AND kind='welcome'").get(created.id).n,1);
  }
  const skipped=(await call(f.db,owner,'create_user',{name:'No automatic email',email:'skip-welcome@example.com',role:'employee',sendWelcomeEmail:false})).data;
  assert.equal(f.db.sqlite.prepare('SELECT status FROM user_notifications WHERE id=?').get(`welcome_${skipped.id}`).status,'skipped');
  await assert.rejects(call(f.db,owner,'create_user',{name:'Invalid email preference',email:'invalid-preference@example.com',role:'employee',sendWelcomeEmail:'yes'}),status(400));
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM users WHERE email='invalid-preference@example.com'").get().n,0);
});

test('only a new account assignment queues its separate assignment email',async()=>{
  const f=await fixture(),payload={clientId:f.b.id,userId:f.people.employee.id,kind:'primary'};
  const first=(await call(f.db,f.people.it,'assign_employee',payload)).data;
  const row=f.db.sqlite.prepare('SELECT * FROM user_notifications WHERE id=?').get(`assignment_${first.id}`);
  assert.equal(row.kind,'assignment');assert.equal(row.client_id,f.b.id);assert.equal(row.client_name,'Beta');assert.equal(row.responsibility,'primary');assert.equal(row.recipient_email,f.people.employee.email);assert.equal(row.status,'pending');
  assert.equal((await call(f.db,f.people.it,'assign_employee',payload)).data.id,first.id);
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM user_notifications WHERE assignment_id=?').get(first.id).n,1);
  const skipped=(await call(f.db,f.people.it,'assign_employee',{clientId:f.b.id,userId:f.people.backup.id,kind:'backup',sendAssignmentEmail:false})).data;
  assert.equal(f.db.sqlite.prepare('SELECT status FROM user_notifications WHERE id=?').get(`assignment_${skipped.id}`).status,'skipped');
  const original=f.db.sqlite.prepare('SELECT count(*) n FROM user_notifications').get().n;
  await assert.rejects(call(f.db,f.people.it,'assign_employee',{clientId:f.a.id,userId:f.people.employee.id,kind:'backup'}),status(409));
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM user_notifications').get().n,original);
});

test('notification records are exposed only to permitted provisioning roles',async()=>{
  const f=await fixture();const admin=await readState(stateRequest(owner),f.db);
  assert.ok(admin.userNotifications.some(n=>n.id===`welcome_${f.people.management.id}`));
  const it=await readState(stateRequest(f.people.it),f.db);
  assert.ok(it.userNotifications.some(n=>n.id===`welcome_${f.people.employee.id}`));
  assert.ok(it.userNotifications.every(n=>['client','employee'].includes(n.recipientRole)));
  for(const who of [f.people.employee,f.people.backup,f.people.viewer,f.people.manager,f.people.management])assert.deepEqual((await readState(stateRequest(who),f.db)).userNotifications,[]);
});

test('HTTP user creation and account assignment succeed while email sender is unconfigured',async()=>{
  const f=await fixture();setRouteEnv({DB:f.db,BOOTSTRAP_OWNER_EMAIL:owner.email});
  const payload={name:'HTTP employee',email:'http-user@example.com',role:'employee'},key='http-create-no-sender';
  const response=await actionPost(request(owner,'create_user',payload,key));assert.equal(response.status,200);
  const result=await response.json();assert.equal(result.ok,true);assert.equal(result.notification.status,'not_configured');
  assert.ok(f.db.sqlite.prepare('SELECT id FROM users WHERE id=?').get(result.data.id));
  const retry=await actionPost(request(owner,'create_user',payload,key));assert.equal(retry.status,200);assert.equal((await retry.json()).data.id,result.data.id);
  assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM user_notifications WHERE user_id=? AND kind='welcome'").get(result.data.id).n,1);
  const assigned=await actionPost(request(owner,'assign_employee',{clientId:f.b.id,userId:result.data.id,kind:'primary'}));assert.equal(assigned.status,200);
  const assignmentResult=await assigned.json();assert.equal(assignmentResult.notification.kind,'assignment');assert.equal(assignmentResult.notification.status,'not_configured');
  assert.ok(f.db.sqlite.prepare('SELECT id FROM assignments WHERE id=?').get(assignmentResult.data.id));
});

test('postcommit email errors cannot turn a successfully created user into a failed response',async()=>{
  const f=await fixture();setRouteEnv({DB:f.db,BOOTSTRAP_OWNER_EMAIL:owner.email});
  const prepare=f.db.prepare.bind(f.db);
  f.db.prepare=sql=>{if(sql==='SELECT * FROM users WHERE subject_id=?'&&f.db.sqlite.prepare('SELECT id FROM users WHERE email=?').get('email-error@example.com'))throw new Error('Simulated postcommit actor lookup failure');return prepare(sql);};
  const response=await actionPost(request(owner,'create_user',{name:'Committed despite notification issue',email:'email-error@example.com',role:'employee'}));
  assert.equal(response.status,200);const result=await response.json();assert.equal(result.ok,true);assert.match(result.notificationWarning,/record was saved/i);
  assert.ok(f.db.sqlite.prepare('SELECT id FROM users WHERE id=?').get(result.data.id));
  assert.equal(f.db.sqlite.prepare('SELECT status FROM user_notifications WHERE id=?').get(`welcome_${result.data.id}`).status,'pending');
});

test('notification-producing mutation replays still require current provisioning authority',async()=>{
  const f=await fixture(),create={name:'Created by IT',email:'created-by-provisioner@example.com',role:'employee'},assignment={clientId:f.b.id,userId:f.people.employee.id,kind:'primary'};
  await call(f.db,f.people.it,'create_user',create,'current-authority-create');
  await call(f.db,f.people.it,'assign_employee',assignment,'current-authority-assignment');
  for(const role of ['employee','management','manager']){
    f.db.sqlite.prepare('UPDATE users SET role=? WHERE id=?').run(role,f.people.it.id);
    await assert.rejects(call(f.db,f.people.it,'create_user',create,'current-authority-create'),status(403),role);
    await assert.rejects(call(f.db,f.people.it,'assign_employee',assignment,'current-authority-assignment'),status(403),role);
  }
  const privileged={name:'Operations leader',email:'replay-ops@example.com',role:'operations_manager'},managerAssignment={clientId:f.a.id,userId:f.people.otherManager.id,kind:'manager'};
  await call(f.db,owner,'create_user',privileged,'former-super-admin-create');
  await call(f.db,owner,'assign_employee',managerAssignment,'former-super-admin-assignment');
  f.db.sqlite.prepare("UPDATE users SET role='it_admin' WHERE id=?").run(f.admin.id);
  await assert.rejects(call(f.db,owner,'create_user',privileged,'former-super-admin-create'),status(403));
  await assert.rejects(call(f.db,owner,'assign_employee',managerAssignment,'former-super-admin-assignment'),status(403));
});
