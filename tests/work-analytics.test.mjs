import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const compiled = await mkdtemp(path.join(tmpdir(), 'insuserve1-work-analytics-'));
const source = await readFile(path.join(root, 'lib/work-analytics.ts'), 'utf8');
await writeFile(path.join(compiled, 'work-analytics.mjs'), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
const { reportingDates, buildWorkChartData, collapseWorkRows, metricValue, reportTaskRows } = await import(pathToFileURL(path.join(compiled, 'work-analytics.mjs')).href);

const metrics = (totalVolume, estimatedMinutes) => ({ totalVolume, estimatedMinutes });
const entry = (clientId, employeeId, taskName, serviceDate, quantity, estimatedMinutes) => ({ clientId, employeeId, taskName, serviceDate, quantity, estimatedMinutes });
function fixture() {
  return {
    user: { id: 'manager', role: 'operations_manager' },
    users: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
    clients: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
    scope: { from: '2026-12-07', to: '2026-12-11' },
    entries: [entry('a', 'alice', 'Certificates', '2026-12-07', 1, 20)],
    reports: [{ totalVolume: 10000 }, { totalVolume: 10000 }],
    truncated: true,
    analytics: {
      ...metrics(15, 300),
      activeSeconds: 0, breakSeconds: 0, idleSeconds: 0, unverifiedSeconds: 0,
      byClient: [{ clientId: 'a', ...metrics(5, 100) }, { clientId: 'b', ...metrics(10, 200) }],
      byDay: [{ date: '2026-12-07', ...metrics(7, 140) }, { date: '2026-12-09', ...metrics(8, 160) }],
      byClientDay: [{ clientId: 'a', date: '2026-12-07', ...metrics(2, 40) }, { clientId: 'a', date: '2026-12-09', ...metrics(3, 60) }, { clientId: 'b', date: '2026-12-07', ...metrics(5, 100) }, { clientId: 'b', date: '2026-12-09', ...metrics(5, 100) }],
      byTask: [{ clientId: 'a', taskName: 'Certificates', ...metrics(5, 100) }, { clientId: 'b', taskName: 'Certificates', ...metrics(8, 160) }, { clientId: 'b', taskName: 'Policy checks', ...metrics(2, 40) }],
      byEmployee: [{ employeeId: 'alice', ...metrics(9, 180) }, { employeeId: 'bob', ...metrics(6, 120) }],
      byClientEmployee: [{ clientId: 'a', employeeId: 'alice', ...metrics(4, 80) }, { clientId: 'a', employeeId: 'bob', ...metrics(1, 20) }, { clientId: 'b', employeeId: 'alice', ...metrics(5, 100) }, { clientId: 'b', employeeId: 'bob', ...metrics(5, 100) }],
    },
  };
}

test('date ranges are inclusive, preserve weekends, and do not lose dates through DST', () => {
  assert.deepEqual(reportingDates('2026-03-06', '2026-03-10'), ['2026-03-06','2026-03-07','2026-03-08','2026-03-09','2026-03-10']);
  assert.equal(reportingDates('2026-12-01', '2026-12-31').length, 31);
  assert.deepEqual(reportingDates('2026-02-30', '2026-03-02'), []);
  assert.deepEqual(reportingDates('2026-12-11', '2026-12-07'), []);
});

test('complete aggregates win over truncated entry previews and daily gaps are zero-filled', () => {
  const data = buildWorkChartData(fixture());
  assert.equal(data.totalVolume, 15);
  assert.equal(data.estimatedMinutes, 300);
  assert.deepEqual(data.daily.map(r => r.totalVolume), [7, 0, 8, 0, 0]);
  assert.equal(data.tasks.reduce((sum, r) => sum + r.totalVolume, 0), 15);
  assert.equal(data.tasks.find(r => r.label === 'Certificates').totalVolume, 13);
});

test('selected-client trend, task mix and totals never borrow another client’s aggregate', () => {
  const data = buildWorkChartData(fixture(), 'a');
  assert.equal(data.totalVolume, 5);
  assert.deepEqual(data.daily.map(r => r.totalVolume), [2, 0, 3, 0, 0]);
  assert.equal(data.tasks.length, 1);
  assert.equal(data.tasks[0].totalVolume, 5);
  assert.equal(data.clients.length, 1);
  assert.equal(data.clients[0].label, 'Alpha');
});

test('selected-client employee output uses client-by-employee totals', () => {
  const data = buildWorkChartData(fixture(), 'a');
  assert.deepEqual(data.employees.map(r => [r.label, r.totalVolume]), [['Alice',4],['Bob',1]]);
  assert.equal(data.employees.reduce((sum, r) => sum + r.totalVolume, 0), 5);
});

test('missing filtered dimensions never use truncated detail rows or all-client day totals', () => {
  const state = fixture();
  delete state.analytics.byClientDay;
  delete state.analytics.byClientEmployee;
  const data = buildWorkChartData(state, 'a');
  assert.equal(data.trendAvailable, false);
  assert.equal(data.employeesAvailable, false);
  assert.deepEqual(data.daily, []);
  assert.deepEqual(data.employees, []);
  assert.equal(data.totalVolume, 5);
});

test('complete raw entries can fill absent dimensions while respecting client and date filters', () => {
  const state = fixture();
  state.truncated = false;
  delete state.analytics;
  state.entries = [entry('a','alice','Custom task','2026-12-08',3,45), entry('b','bob','Another task','2026-12-08',99,999), entry('a','alice','Old task','2026-12-01',200,1000)];
  const data = buildWorkChartData(state, 'a');
  assert.equal(data.totalVolume, 3);
  assert.deepEqual(data.daily.map(r => r.totalVolume), [0, 3, 0, 0, 0]);
  assert.deepEqual(data.tasks.map(r => r.label), ['Custom task']);
  assert.equal(data.employees[0].totalVolume, 3);
});

test('client charts use shared aggregates without summing overlapping report snapshots', () => {
  const state = fixture();
  state.user.role = 'client';
  const data = buildWorkChartData(state, 'a');
  assert.equal(data.totalVolume, 5);
  assert.equal(data.daily.reduce((sum, r) => sum + r.totalVolume, 0), 5);
  assert.deepEqual(data.employees, []);
  assert.equal(data.employeesAvailable, false);
});

test('client fallback never exposes raw entries or infers totals from report sums', () => {
  const state = fixture();
  state.user.role = 'client';
  state.truncated = false;
  delete state.analytics;
  const data = buildWorkChartData(state, 'a');
  assert.equal(data.totalVolume, 0);
  assert.equal(data.trendAvailable, false);
  assert.equal(data.tasksAvailable, false);
  assert.deepEqual(data.tasks, []);
  assert.deepEqual(data.employees, []);
});

test('Other categories preserve volume and estimated minutes exactly', () => {
  const rows = Array.from({ length: 9 }, (_, i) => ({ id: String(i), label: `Task ${i}`, totalVolume: i + 1, estimatedMinutes: (10 - i) * 7.5 }));
  for (const metric of ['volume', 'hours']) {
    const collapsed = collapseWorkRows(rows, metric, 6);
    assert.equal(collapsed.length, 6);
    assert.equal(collapsed.at(-1).memberCount, 4);
    assert.equal(collapsed.reduce((sum, r) => sum + r.totalVolume, 0), rows.reduce((sum, r) => sum + r.totalVolume, 0));
    assert.equal(collapsed.reduce((sum, r) => sum + r.estimatedMinutes, 0), rows.reduce((sum, r) => sum + r.estimatedMinutes, 0));
  }
  assert.equal(metricValue({ totalVolume: 10, estimatedMinutes: 90 }, 'hours'), 1.5);
});

test('unknown client filters and IT role receive no productivity chart data', () => {
  const state = fixture();
  assert.equal(buildWorkChartData(state, 'missing').scopeAvailable, false);
  assert.deepEqual(buildWorkChartData(state, 'missing').daily, []);
  state.user.role = 'it_admin';
  assert.equal(buildWorkChartData(state).scopeAvailable, false);
  assert.deepEqual(buildWorkChartData(state).tasks, []);
});

test('single-report task extraction groups snapshot rows without consulting other reports', () => {
  const rows = reportTaskRows({ summary: { tasks: [{ name:'Certificates', quantity:2, estimatedMinutes:40 }, { taskName:'Certificates', quantity:3, estimatedMinutes:60 }, { taskName:'Policy checks', quantity:1, estimatedMinutes:30 }] } });
  assert.deepEqual(rows.map(r => [r.label, r.totalVolume, r.estimatedMinutes]), [['Certificates',5,100],['Policy checks',1,30]]);
});
