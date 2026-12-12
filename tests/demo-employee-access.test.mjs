import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root=path.resolve(import.meta.dirname,'..');
const compiled=await mkdtemp(path.join(tmpdir(),'insuserve1-demo-employee-access-'));
for(const name of ['contracts','ui-utils','client-access','demo']){
 const source=await readFile(path.join(root,'lib',`${name}.ts`),'utf8');
 const output=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 await writeFile(path.join(compiled,`${name}.mjs`),output.replace(/(['"])\.\/(contracts|ui-utils|client-access)\1/g,'$1./$2.mjs$1'));
}
const {createDemo,demoRoleState,demoAction}=await import(pathToFileURL(path.join(compiled,'demo.mjs')).href);
const {dateKey}=await import(pathToFileURL(path.join(compiled,'ui-utils.mjs')).href);
after(()=>rm(compiled,{recursive:true,force:true}));
const employeeId='demo-employee';
const view=full=>demoRoleState(full,'employee',full.scope);
const clean=()=>{const full=createDemo();full.entries=[];full.reports=[];full.shifts=[];return full;};
const assignment=(full,clientId,kind)=>full.assignments.find(a=>a.userId===employeeId&&a.clientId===clientId&&a.kind===kind);
const work=(full,clientId)=>({clientId,taskId:full.tasks.find(t=>t.clientId===clientId).id,quantity:3,serviceDate:dateKey(new Date(),full.clients.find(c=>c.id===clientId).timezone)});
const approve=full=>demoAction(full,'manager','decide_backup',{requestId:'backup-pending',decision:'approved',reviewNote:'Coverage approved'});
const emptyScope=full=>{
 const scoped=view(full);
 for(const key of ['clients','assignments','tasks','entries','shifts','reports','backupRequests','audit','integrations'])assert.deepEqual(scoped[key],[],key);
 assert.equal(scoped.analytics.totalVolume,0);
 assert.deepEqual(scoped.analytics.byEmployee,[]);
};

test('employee demo returns assigned primary/backup clients and only the employee own activity',()=>{
 const full=createDemo();
 full.integrations.push({id:'private-mailbox',clientId:'alder',mailbox:'private@alder.example'});
 full.assignments.push({id:'wrong-manager-kind',clientId:'summit',userId:employeeId,kind:'manager',createdAt:new Date().toISOString()});
 const scoped=view(full);
 assert.deepEqual(scoped.clients.map(c=>c.id),['alder','harbor']);
 assert.deepEqual(scoped.users.map(u=>u.id),[employeeId]);
 assert.ok(scoped.assignments.every(a=>a.userId===employeeId&&['primary','backup'].includes(a.kind)));
 assert.ok(scoped.tasks.every(t=>['alder','harbor'].includes(t.clientId)));
 for(const key of ['entries','shifts','reports','backupRequests'])assert.ok(scoped[key].every(row=>row.employeeId===employeeId),key);
 assert.ok(scoped.analytics.byEmployee.every(row=>row.employeeId===employeeId));
 assert.ok(scoped.analytics.byClientEmployee.every(row=>row.employeeId===employeeId&&['alder','harbor'].includes(row.clientId)));
 for(const key of ['audit','integrations','providers','taskCatalog'])assert.deepEqual(scoped[key],[],key);
});

test('missing assignments and inactive or missing employee demo profiles fail closed',()=>{
 const unassigned=createDemo();unassigned.assignments=unassigned.assignments.filter(a=>a.userId!==employeeId);emptyScope(unassigned);
 for(const status of ['inactive','pending']){const full=createDemo();full.users.find(u=>u.id===employeeId).status=status;emptyScope(full);assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'alder'}),/active user/);}
 const missing=createDemo();missing.users=missing.users.filter(u=>u.role!=='employee');emptyScope(missing);assert.equal(view(missing).user.role,'employee');assert.equal(view(missing).user.status,'inactive');assert.throws(()=>demoAction(missing,'employee','start_shift',{}),/active user/);
});

test('client account creation and editing are reserved for Super Admin in demo',()=>{
 const full=createDemo();for(const role of ['employee','it_admin','manager','operations_manager','management','client']){
  assert.throws(()=>demoAction(full,role,'create_client',{name:'Unauthorized',catalogTaskIds:[]}),/role cannot/);
  assert.throws(()=>demoAction(full,role,'update_client',{id:'alder',name:'Unauthorized'}),/role cannot/);
 }
 const changed=demoAction(full,'super_admin','update_client',{id:'alder',name:'Updated account'});
 assert.equal(changed.clients.find(c=>c.id==='alder').name,'Updated account');
});

test('employee assignments validate responsibility, role, user and client without replacing coverage',()=>{
 const full=createDemo();
 assert.throws(()=>demoAction(full,'employee','assign_employee',{clientId:'alder',userId:employeeId,kind:'primary'}),/role cannot/);
 assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:'demo-manager',kind:'manager'}),/Super Admin/);
 assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:'demo-client',kind:'backup'}),/user role/);
 assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'missing',userId:employeeId,kind:'backup'}),/Choose a client/);
 assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:employeeId,kind:'viewer'}),/client user/);
 assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:employeeId,kind:'backup'}),/existing account responsibility/);
 assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:'demo-employee-3',kind:'primary'}),/already has a primary/);
 const retried=demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:employeeId,kind:'primary'});assert.deepEqual(retried.assignments,full.assignments);
 full.users.find(u=>u.id==='demo-employee-3').status='inactive';assert.throws(()=>demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:'demo-employee-3',kind:'backup'}),/Activate/);
});

test('IT can explicitly reassign primary access after removal and employee account scope follows the user',()=>{
 let full=clean();const original=assignment(full,'alder','primary');
 full=demoAction(full,'it_admin','remove_assignment',{assignmentId:original.id});
 assert.deepEqual(view(full).clients.map(c=>c.id),['harbor']);
 full=demoAction(full,'it_admin','assign_employee',{clientId:'alder',userId:'demo-employee-3',kind:'primary'});
 assert.equal(full.assignments.find(a=>a.clientId==='alder'&&a.kind==='primary').userId,'demo-employee-3');
 assert.throws(()=>demoAction(full,'employee','log_work',work(full,'alder')),/manager-approved/);
 assert.deepEqual(full.entries,[]);
});

test('primary employee records only own work and cannot target another account or task',()=>{
 const full=clean();
 const logged=demoAction(full,'employee','log_work',{...work(full,'alder'),employeeId:'demo-employee-3'});
 assert.equal(logged.entries.length,1);assert.equal(logged.entries[0].employeeId,employeeId);assert.equal(logged.entries[0].clientId,'alder');
 assert.throws(()=>demoAction(full,'employee','log_work',work(full,'summit')),/manager-approved/);
 assert.throws(()=>demoAction(full,'employee','log_work',{...work(full,'alder'),taskId:full.tasks.find(t=>t.clientId==='summit').id}),/Select a task/);
 assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'summit'}),/assigned active account/);
});

test('backup recording and shifts require a scoped manager approval active for the work date',()=>{
 let full=clean();
 assert.throws(()=>demoAction(full,'employee','log_work',work(full,'harbor')),/manager-approved/);
 assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'harbor'}),/manager approval/);
 full=approve(full);
 full=demoAction(full,'employee','log_work',work(full,'harbor'));assert.equal(full.entries.at(-1).clientId,'harbor');
 full=demoAction(full,'employee','start_shift',{clientId:'harbor'});assert.equal(full.shifts.at(-1).clientId,'harbor');
 assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'alder'}),/End your current client shift/);
 const yesterday=new Date(Date.now()-86400000);assert.throws(()=>demoAction(full,'employee','log_work',{...work(full,'harbor'),serviceDate:dateKey(yesterday,'America/New_York')}),/manager-approved/);
 const outside=clean();outside.backupRequests.find(r=>r.id==='backup-approved').status='pending';assert.throws(()=>demoAction(outside,'manager','decide_backup',{requestId:'backup-approved',decision:'approved'}),/do not manage/);
});

test('paused clients remain identifiable but cannot start shifts, record work or request backup work',()=>{
 const full=clean();full.clients.find(c=>c.id==='alder').status='paused';full.clients.find(c=>c.id==='harbor').status='paused';
 assert.equal(view(full).clients.length,2);
 assert.throws(()=>demoAction(full,'employee','log_work',work(full,'alder')),/manager-approved/);
 assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'alder'}),/assigned active/);
 assert.throws(()=>demoAction(full,'employee','request_backup',{clientId:'harbor',startsAt:new Date().toISOString(),endsAt:new Date(Date.now()+3600000).toISOString()}),/paused/);
});

test('removing the last work assignment closes the matching shift with unverified time',()=>{
 let full=clean();full=demoAction(full,'employee','start_shift',{clientId:'alder'});
 const shift=full.shifts.at(-1);shift.lastHeartbeat=new Date(Date.now()-120000).toISOString();const active=shift.activeSeconds;
 full=demoAction(full,'it_admin','remove_assignment',{assignmentId:assignment(full,'alder','primary').id});
 const ended=full.shifts.find(row=>row.id===shift.id);assert.equal(ended.state,'ended');assert.ok(ended.endedAt);assert.ok(ended.unverifiedSeconds>=120);assert.equal(ended.activeSeconds,active);
 assert.ok(!view(full).shifts.some(row=>row.id===shift.id));
});

test('backup removal revokes approvals and reassignment cannot revive old approval',()=>{
 let full=approve(clean());full=demoAction(full,'employee','start_shift',{clientId:'harbor'});
 full=demoAction(full,'it_admin','remove_assignment',{assignmentId:assignment(full,'harbor','backup').id});
 assert.equal(full.backupRequests.find(r=>r.id==='backup-pending').status,'revoked');assert.equal(full.shifts.at(-1).state,'ended');
 full=demoAction(full,'it_admin','assign_employee',{clientId:'harbor',userId:employeeId,kind:'backup'});
 assert.throws(()=>demoAction(full,'employee','log_work',work(full,'harbor')),/manager-approved/);
 assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'harbor'}),/manager approval/);
});

test('expired backup approval ends an active demo shift without crediting new active time',()=>{
 let full=approve(clean());full=demoAction(full,'employee','start_shift',{clientId:'harbor'});const shift=full.shifts.at(-1);shift.lastHeartbeat=new Date(Date.now()-60000).toISOString();
 full.backupRequests.find(r=>r.id==='backup-pending').endsAt=new Date(Date.now()-1000).toISOString();
 full=demoAction(full,'employee','heartbeat',{});assert.equal(full.shifts.at(-1).state,'ended');assert.equal(full.shifts.at(-1).activeSeconds,0);assert.ok(full.shifts.at(-1).unverifiedSeconds>=60);
});

test('legacy duplicate work responsibility retains a shift until the last account assignment is removed',()=>{
 let full=clean();full=demoAction(full,'employee','start_shift',{clientId:'alder'});
 full.assignments.push({id:'legacy-backup',clientId:'alder',userId:employeeId,kind:'backup',createdAt:new Date().toISOString()});
 full=demoAction(full,'it_admin','remove_assignment',{assignmentId:'legacy-backup'});assert.equal(full.shifts.at(-1).state,'active');assert.ok(!full.shifts.at(-1).endedAt);
});


test('sample history covers four completed work weeks with coherent shifts, task totals and reports',()=>{
 const full=createDemo(),dates=[...new Set(full.entries.map(e=>e.serviceDate))];
 assert.equal(dates.length,20);
 assert.equal(new Date(`${full.scope.from}T12:00:00Z`).getUTCDay(),1);
 assert.equal(new Date(`${full.scope.to}T12:00:00Z`).getUTCDay(),5);
 assert.ok(full.scope.to<dateKey(new Date(),'America/Chicago'));
 assert.ok(full.entries.every(e=>e.serviceDate<=full.scope.to&&e.quantity>0&&e.estimatedMinutes===e.quantity*e.ahtPerUnit));
 assert.equal(full.shifts.length,80);
 for(const shift of full.shifts){
  const elapsed=(Date.parse(shift.endedAt)-Date.parse(shift.startedAt))/1000;
  assert.equal(shift.state,'ended');assert.equal(shift.lastHeartbeat,shift.endedAt);
  assert.ok(shift.activeSeconds>0&&shift.breakSeconds>0&&shift.idleSeconds>0&&shift.unverifiedSeconds>=0);
  assert.equal(shift.activeSeconds+shift.breakSeconds+shift.idleSeconds+shift.unverifiedSeconds,elapsed);
  assert.ok(shift.endedAt<full.serverNow);
 }
 const scoped=demoRoleState(full,'super_admin');
 assert.equal(scoped.analytics.byDay.length,5);
 assert.equal(scoped.analytics.byEmployee.length,4);
 assert.ok(scoped.analytics.activeSeconds>0&&scoped.analytics.breakSeconds>0&&scoped.analytics.idleSeconds>0);
 assert.ok(scoped.analytics.byEmployee.every(e=>e.activeSeconds>0&&e.totalVolume>0));
 assert.ok(demoRoleState(full,'employee',{from:full.scope.to,to:full.scope.to}).analytics.totalVolume>0);
 for(const report of full.reports){
  const entries=full.entries.filter(e=>e.clientId===report.clientId&&e.employeeId===report.employeeId&&e.serviceDate>=report.startDate&&e.serviceDate<=report.endDate);
  assert.equal(report.totalVolume,entries.reduce((sum,e)=>sum+e.quantity,0));
  assert.equal(report.estimatedMinutes,entries.reduce((sum,e)=>sum+e.estimatedMinutes,0));
  assert.equal(report.summary.tasks.reduce((sum,t)=>sum+t.quantity,0),report.totalVolume);
  assert.ok(report.endDate<=full.scope.to&&report.createdAt<full.serverNow);
 }
});

test('named employee previews and actions use the selected employee identity',()=>{
 const full=createDemo(),entryCount=full.entries.length;
 for(const employee of full.users.filter(u=>u.role==='employee'&&u.status==='active')){
  const scoped=demoRoleState(full,'employee',full.scope,employee.id);
  assert.equal(scoped.user.id,employee.id);
  assert.ok(scoped.entries.length>0&&scoped.analytics.activeSeconds>0);
  for(const key of ['entries','shifts','reports','backupRequests'])assert.ok(scoped[key].every(row=>row.employeeId===employee.id),key);
  const primary=full.assignments.find(a=>a.userId===employee.id&&a.kind==='primary');
  const client=full.clients.find(c=>c.id===primary.clientId);
  const changed=demoAction(full,'employee','log_work',{clientId:client.id,taskId:full.tasks.find(t=>t.clientId===client.id).id,serviceDate:dateKey(new Date(),client.timezone),quantity:2,note:'Selected sample employee'},employee.id);
  assert.equal(changed.entries.at(-1).employeeId,employee.id);
  assert.equal(changed.audit[0].actorId,employee.id);
  assert.equal(full.entries.length,entryCount);
 }
});

test('an explicit invalid or mismatched sample identity never falls back to the first role user',()=>{
 const full=createDemo();
 for(const id of ['missing','demo-admin','demo-client','demo-pending','demo-inactive']){
  const scoped=demoRoleState(full,'employee',full.scope,id);
  assert.deepEqual(scoped.clients,[]);assert.deepEqual(scoped.entries,[]);assert.equal(scoped.analytics.totalVolume,0);
  assert.throws(()=>demoAction(full,'employee','start_shift',{clientId:'alder'},id),/active user/);
 }
 assert.throws(()=>demoAction(full,'super_admin','create_user',{name:'Denied',email:'denied@example.com',role:'super_admin'},'demo-it'),/active user/);
});
