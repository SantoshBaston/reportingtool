import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const compiled = await mkdtemp(path.join(tmpdir(), 'insuserve1-demo-client-access-'));
for (const name of ['contracts', 'ui-utils', 'client-access', 'demo']) {
  const source = await readFile(path.join(root, 'lib', `${name}.ts`), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  await writeFile(path.join(compiled, `${name}.mjs`), output.replace(/(['"])\.\/(contracts|ui-utils|client-access)\1/g, '$1./$2.mjs$1'));
}
const { createDemo, demoRoleState, demoAction } = await import(pathToFileURL(path.join(compiled, 'demo.mjs')).href);
after(() => rm(compiled, { recursive: true, force: true }));

const clientUser = (state) => state.users.find(user => user.id === 'demo-client');
const viewer = (state) => state.assignments.find(assignment => assignment.userId === 'demo-client' && assignment.kind === 'viewer');
const clientView = (state) => demoRoleState(state, 'client', state.scope);
function noClientData(state) {
  const view = clientView(state);
  assert.deepEqual(view.clients, []);
  assert.deepEqual(view.reports, []);
  assert.deepEqual(view.entries, []);
  assert.equal(view.analytics.totalVolume, 0);
  assert.deepEqual(view.analytics.byClient, []);
  assert.deepEqual(view.analytics.byTask, []);
  assert.deepEqual(view.analytics.byClientDay, []);
  assert.deepEqual(view.analytics.byClientEmployee, []);
}

// These tests exercise the isolated demo's real state transformations, not a copy of the rules.
test('client demo returns only its explicit assigned account and shared activity', () => {
  const full = createDemo();
  const view = clientView(full);
  assert.deepEqual(view.clients.map(client => client.id), ['alder']);
  assert.ok(view.reports.length > 0);
  assert.ok(view.reports.every(report => report.clientId === 'alder' && report.status === 'shared'));
  assert.ok(view.analytics.totalVolume > 0);
  assert.ok(view.analytics.byTask.every(row => row.clientId === 'alder'));
  assert.ok(view.analytics.byClientDay.every(row => row.clientId === 'alder'));
  assert.deepEqual(view.analytics.byEmployee, []);
  assert.deepEqual(view.analytics.byClientEmployee, []);
  for (const collection of ['assignments', 'tasks', 'taskCatalog', 'entries', 'shifts', 'audit', 'backupRequests', 'integrations']) assert.deepEqual(view[collection], []);
  assert.deepEqual(view.users.map(user => user.id), ['demo-client']);
  assert.ok(view.reports.every(report => !report.employeeId && !report.reviewerId && !report.note && !report.reviewNote));
});

test('a matching domain and a non-viewer assignment never grant client report access', () => {
  const full = createDemo();
  full.assignments = full.assignments.filter(assignment => assignment.userId !== 'demo-client');
  noClientData(full);
  full.assignments.push({ id: 'wrong-kind', clientId: 'alder', userId: 'demo-client', kind: 'primary', createdAt: new Date().toISOString() });
  noClientData(full);
});

test('wrong, suffix, subdomain and unconfigured domains fail closed', () => {
  for (const email of ['taylor@harbor.example', 'taylor@notalder.example', 'taylor@team.alder.example', 'taylor@alder.example.evil.example']) {
    const full = createDemo();
    clientUser(full).email = email;
    noClientData(full);
  }
  for (const domain of ['', 'https://alder.example', '*.alder.example']) {
    const full = createDemo();
    full.clients.find(client => client.id === 'alder').domain = domain;
    noClientData(full);
  }
});

test('domain and email case normalization preserve a valid explicit assignment', () => {
  const full = createDemo();
  clientUser(full).email = 'TAYLOR@ALDER.EXAMPLE';
  full.clients.find(client => client.id === 'alder').domain = ' ALDER.EXAMPLE ';
  assert.deepEqual(clientView(full).clients.map(client => client.id), ['alder']);
});

test('multiple viewer assignments fail closed even for duplicate or same-domain accounts', () => {
  for (const clientId of ['alder', 'harbor']) {
    const full = createDemo();
    full.clients.find(client => client.id === 'harbor').domain = 'alder.example';
    full.assignments.push({ ...viewer(full), id: 'legacy-extra-viewer', clientId });
    noClientData(full);
  }
});

test('inactive and pending client profiles have no report scope in demo role previews', () => {
  for (const status of ['inactive', 'pending']) {
    const full = createDemo();
    clientUser(full).status = status;
    noClientData(full);
  }
});

test('viewer assignments validate client role, status and exact account domain', () => {
  const full = createDemo();
  assert.throws(() => demoAction(full, 'it_admin', 'assign_employee', { clientId: 'harbor', userId: 'demo-client', kind: 'viewer' }), /exact configured domain/);
  assert.throws(() => demoAction(full, 'it_admin', 'assign_employee', { clientId: 'alder', userId: 'demo-employee', kind: 'viewer' }), /client user/);
  clientUser(full).status = 'inactive';
  assert.throws(() => demoAction(full, 'super_admin', 'assign_employee', { clientId: 'alder', userId: 'demo-client', kind: 'viewer' }), /active or pending/);
  clientUser(full).status = 'active';
  full.clients.find(client => client.id === 'alder').domain = '';
  assert.throws(() => demoAction(full, 'super_admin', 'assign_employee', { clientId: 'alder', userId: 'demo-client', kind: 'viewer' }), /exact configured domain/);
});

test('same-account viewer retries are idempotent and same-domain second accounts are rejected', () => {
  const full = createDemo();
  const retried = demoAction(full, 'it_admin', 'assign_employee', { clientId: 'alder', userId: 'demo-client', kind: 'viewer' });
  assert.deepEqual(retried.assignments, full.assignments);
  assert.deepEqual(retried.entries, full.entries);
  full.clients.find(client => client.id === 'harbor').domain = 'alder.example';
  assert.throws(() => demoAction(full, 'it_admin', 'assign_employee', { clientId: 'harbor', userId: 'demo-client', kind: 'viewer' }), /only one assigned account/);
});

test('creating a client user does not auto-assign access and explicit assignment adds no task volume', () => {
  let full = createDemo();
  const beforeEntries = structuredClone(full.entries);
  const beforeTasks = structuredClone(full.tasks);
  full = demoAction(full, 'it_admin', 'create_user', { name: 'New viewer', email: 'NEW@HARBOR.EXAMPLE', role: 'client' });
  const user = full.users.find(user => user.email === 'new@harbor.example');
  assert.ok(user);
  assert.equal(user.status, 'pending');
  assert.ok(!full.assignments.some(assignment => assignment.userId === user.id));
  full = demoAction(full, 'it_admin', 'assign_employee', { clientId: 'harbor', userId: user.id, kind: 'viewer' });
  assert.deepEqual(full.assignments.filter(assignment => assignment.userId === user.id).map(assignment => [assignment.clientId, assignment.kind]), [['harbor', 'viewer']]);
  assert.deepEqual(full.entries, beforeEntries);
  assert.deepEqual(full.tasks, beforeTasks);
});

test('client domain edits must preserve viewer compatibility while blank setup is permitted', () => {
  const full = createDemo();
  for (const domain of ['other.example', '']) assert.throws(() => demoAction(full, 'super_admin', 'update_client', { id: 'alder', domain }), /Remove the client report assignment/);
  assert.throws(() => demoAction(full, 'super_admin', 'update_client', { id: 'harbor', domain: 'https://harbor.example' }), /valid client email domain/);
  const blank = demoAction(full, 'super_admin', 'create_client', { name: 'Setup account', domain: '', catalogTaskIds: [] });
  assert.equal(blank.clients.at(-1).domain, '');
  const normalized = demoAction(full, 'super_admin', 'update_client', { id: 'alder', domain: ' ALDER.EXAMPLE ' });
  assert.equal(normalized.clients.find(client => client.id === 'alder').domain, 'alder.example');
});

test('client user email and role edits preserve account binding and retain subject identity', () => {
  const full = createDemo();
  clientUser(full).subjectId = 'same-person-subject';
  assert.throws(() => demoAction(full, 'it_admin', 'update_user', { id: 'demo-client', email: 'taylor@harbor.example' }), /Remove the client report assignment/);
  assert.throws(() => demoAction(full, 'super_admin', 'update_user', { id: 'demo-client', role: 'employee' }), /Remove the client report assignment/);
  const changed = demoAction(full, 'it_admin', 'update_user', { id: 'demo-client', email: 'taylor.new@alder.example' });
  assert.equal(clientUser(changed).subjectId, 'same-person-subject');
  assert.equal(clientUser(changed).email, 'taylor.new@alder.example');
  assert.deepEqual(changed.assignments, full.assignments);
});

test('legacy invalid access can be deactivated or renamed, then repaired through explicit removal', () => {
  let full = createDemo();
  full.assignments.push({ ...viewer(full), id: 'extra-viewer', clientId: 'harbor' });
  assert.throws(() => demoAction(full, 'it_admin', 'update_user', { id: 'demo-client', email: 'new@alder.example' }), /ambiguous/);
  full = demoAction(full, 'it_admin', 'update_user', { id: 'demo-client', name: 'Updated name', status: 'inactive' });
  assert.equal(clientUser(full).name, 'Updated name');
  noClientData(full);
  full = demoAction(full, 'it_admin', 'remove_assignment', { id: 'extra-viewer' });
  full = demoAction(full, 'it_admin', 'update_user', { id: 'demo-client', email: 'new@alder.example', status: 'active' });
  assert.deepEqual(clientView(full).clients.map(client => client.id), ['alder']);
});


test('second named client sees only Harbor shared activity and overlapping reports count work once',()=>{
 const full=createDemo();
 const view=demoRoleState(full,'client',full.scope,'demo-client-2');
 assert.equal(view.user.email,'casey@harbor.example');
 assert.deepEqual(view.clients.map(c=>c.id),['harbor']);
 assert.ok(view.reports.every(r=>r.clientId==='harbor'&&r.status==='shared'&&!r.employeeId&&!r.reviewerId&&!r.note&&!r.reviewNote));
 const expected=full.entries.filter(e=>e.clientId==='harbor'&&e.serviceDate>=full.scope.from&&e.serviceDate<=full.scope.to).reduce((sum,e)=>sum+e.quantity,0);
 assert.equal(view.analytics.totalVolume,expected);assert.equal(view.analytics.byDay.length,5);
 for(const key of ['entries','shifts','assignments','tasks','audit','backupRequests'])assert.deepEqual(view[key],[]);
 full.reports.find(r=>r.id==='report-1').status='shared';
 assert.equal(demoRoleState(full,'client',full.scope,'demo-client-2').analytics.totalVolume,expected);
 const invalid=demoRoleState(full,'client',full.scope,'demo-employee-2');
 assert.deepEqual(invalid.clients,[]);assert.equal(invalid.analytics.totalVolume,0);
});
