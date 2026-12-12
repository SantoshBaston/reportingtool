import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root=path.resolve(import.meta.dirname,'..');
const compiled=await mkdtemp(path.join(tmpdir(),'insuserve1-demo-notifications-'));
for(const name of ['contracts','ui-utils','client-access','demo']){
 const source=await readFile(path.join(root,'lib',`${name}.ts`),'utf8');
 const output=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 await writeFile(path.join(compiled,`${name}.mjs`),output.replace(/(['"])\.\/(contracts|ui-utils|client-access)\1/g,'$1./$2.mjs$1'));
}
const {createDemo,demoRoleState,demoAction,demoNotificationRequest}=await import(pathToFileURL(path.join(compiled,'demo.mjs')).href);
const {dateKey}=await import(pathToFileURL(path.join(compiled,'ui-utils.mjs')).href);
after(()=>rm(compiled,{recursive:true,force:true}));

const newUser=(role,sendWelcomeEmail=true)=>({name:`New ${role}`,email:`new-${role}@example.com`,role,location:'Chicago',timezone:'America/Chicago',weeklyHours:40,sendWelcomeEmail});
const request=(state,userId,notificationId)=>{const target=state.users.find(u=>u.id===userId);return{userId,expectedRecipientEmail:target.email,expectedRecipientRole:target.role,...(notificationId?{notificationId}:{})};};

test('demo welcome requests cover each named user role without claiming an email was sent',()=>{
 for(const role of ['employee','client','operations_manager','manager','management','it_admin','super_admin']){
  const full=demoAction(createDemo(),'super_admin','create_user',newUser(role));
  const target=full.users.find(u=>u.email===`new-${role}@example.com`),notice=full.userNotifications[0];
  assert.equal(notice.userId,target.id);
  assert.equal(notice.recipientRole,role);
  assert.equal(notice.kind,'welcome');
  assert.equal(notice.status,'not_configured');
  assert.equal(notice.attemptedAt,null);
  assert.equal(notice.acceptedAt,null);
  assert.equal(full.notificationProvider.configured,false);
 }
});

test('new assignment records a separate notification; identical assignment retry adds no duplicate',()=>{
 const initial=createDemo(),payload={clientId:'summit',userId:'demo-employee',kind:'backup'};
 const assigned=demoAction(initial,'it_admin','assign_employee',payload),notice=assigned.userNotifications[0];
 assert.equal(notice.kind,'assignment');
 assert.equal(notice.clientName,'Summit West Insurance');
 assert.equal(notice.responsibility,'backup');
 assert.equal(notice.status,'not_configured');
 assert.ok(assigned.assignments.some(a=>a.id===notice.assignmentId&&a.userId==='demo-employee'));
 assert.deepEqual(assigned.entries,initial.entries);
 assert.equal(demoAction(assigned,'it_admin','assign_employee',payload).userNotifications.length,1);
});

test('disabled welcome and assignment email options remain visibly skipped',()=>{
 const full=demoAction(createDemo(),'super_admin','create_user',newUser('employee',false));
 assert.equal(full.userNotifications[0].status,'skipped');
 const assigned=demoAction(full,'it_admin','assign_employee',{clientId:'summit',userId:'demo-employee',kind:'backup',sendAssignmentEmail:false});
 assert.equal(assigned.userNotifications[0].kind,'assignment');
 assert.equal(assigned.userNotifications[0].status,'skipped');
});

test('demo resend checks current recipient and role and remains a local unsent record',()=>{
 const full=demoAction(createDemo(),'super_admin','create_user',newUser('management'));
 const target=full.users.find(u=>u.email==='new-management@example.com');
 assert.throws(()=>demoNotificationRequest(full,'it_admin',request(full,target.id)),/unavailable/);
 assert.throws(()=>demoNotificationRequest(full,'employee',request(full,target.id)),/Super Admin or IT/);
 assert.throws(()=>demoNotificationRequest(full,'super_admin',{...request(full,target.id),expectedRecipientEmail:'old@example.com'}),/recipient changed/);
 const resent=demoNotificationRequest(full,'super_admin',request(full,target.id));
 assert.equal(resent.userNotifications[0].kind,'resend');
 assert.equal(resent.userNotifications[0].status,'not_configured');
 assert.equal(resent.userNotifications[0].acceptedAt,null);
 assert.match(resent.audit[0].details,/No email was sent/);
});

test('removed assignment cannot be selected for a demo assignment resend',()=>{
 const assigned=demoAction(createDemo(),'it_admin','assign_employee',{clientId:'summit',userId:'demo-employee',kind:'backup'}),notice=assigned.userNotifications[0];
 const removed=demoAction(assigned,'it_admin','remove_assignment',{assignmentId:notice.assignmentId});
 assert.throws(()=>demoNotificationRequest(removed,'it_admin',request(removed,'demo-employee',notice.id)),/no longer active/);
});

test('notification metadata is limited to permitted administrator views',()=>{
 let full=demoAction(createDemo(),'super_admin','create_user',newUser('management'));
 full=demoAction(full,'super_admin','create_user',newUser('employee'));
 assert.equal(demoRoleState(full,'super_admin').userNotifications.length,2);
 const it=demoRoleState(full,'it_admin');
 assert.equal(it.userNotifications.length,1);
 assert.equal(it.userNotifications[0].recipientRole,'employee');
 for(const role of ['employee','client','manager','operations_manager','management']){
  const scoped=demoRoleState(full,role);
  assert.deepEqual(scoped.userNotifications,[]);
  assert.equal(scoped.notificationProvider,undefined);
 }
});


test('named notification actor selection records the actual admin and denies invalid role matches',()=>{
 let full=demoAction(createDemo(),'super_admin','create_user',newUser('super_admin',false));
 const admin=full.users.find(u=>u.email==='new-super_admin@example.com');admin.status='active';
 const target=full.users.find(u=>u.id==='demo-employee');
 const changed=demoNotificationRequest(full,'super_admin',request(full,target.id),admin.id);
 assert.equal(changed.audit[0].actorId,admin.id);
 assert.equal(changed.userNotifications[0].status,'not_configured');
 for(const actorId of ['missing','demo-it','demo-employee'])assert.throws(()=>demoNotificationRequest(full,'super_admin',request(full,target.id),actorId),/Only Super Admin or IT/);
});
