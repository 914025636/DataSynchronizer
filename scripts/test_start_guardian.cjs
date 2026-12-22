const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

function createProject(t, mysqlPort = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'DataSynchronizer test '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const fixture = (file, content) => fs.writeFileSync(path.join(dir, file), content);
  for (const folder of ['node_modules', 'build', 'scripts']) fs.mkdirSync(path.join(dir, folder));
  for (const script of ['local-services.ps1', 'service-guardian.ps1']) {
    fs.copyFileSync(path.join(__dirname, script), path.join(dir, 'scripts', script));
  }
  // Nothing listens on these ports, so real services on the test machine are never guarded.
  fixture('.env', `MYSQL_PORT=${mysqlPort}\nREDIS_PORT=2\nQUESTDB_PROTOCOL=http\nQUESTDB_PORT=3\n`);
  for (const script of ['start.bat', 'stop.bat']) fs.copyFileSync(path.join(__dirname, '..', script), path.join(dir, script));
  fs.copyFileSync(path.join(__dirname, '..', 'start-all.ps1'), path.join(dir, 'supervisor.ps1'));
  // Isolate the process scan from any real collector on the test machine.
  fixture('start-all.ps1', `param([switch]$FromBatch)
if (-not $FromBatch) { throw 'Expected batch startup' }
function Get-CimInstance {
  param([string]$ClassName, [string]$Filter)
  if ($Filter -notlike '*node.exe*') { return CimCmdlets\\Get-CimInstance -ClassName $ClassName -Filter $Filter }
  if ($env:TEST_RUNNING -eq '1') { [pscustomobject]@{ CommandLine = 'node .\\build\\index.js'; ProcessId = 123 } }
}
& "$PSScriptRoot\\supervisor.ps1" @PSBoundParameters`);
  fixture('start-local-services.ps1', "param($ScriptRoot)\n'local' | Set-Content -Encoding ascii services.txt");
  fixture('start-questdb-docker.ps1', "'docker' | Set-Content -Encoding ascii services.txt");
  fixture('npm.cmd', '@echo %*>>builds.txt\r\n@exit /b 0\r\n');
  fixture(path.join('build', 'index.js'), `const fs = require('node:fs');
    fs.writeFileSync('producer.txt', 'started');
    setInterval(() => { if (['trades', 'orderbook', 'monitor'].every(role => fs.existsSync(role + '.txt'))) process.exit(0); }, 50);
    setTimeout(() => process.exit(0), 10000);`);
  fixture(path.join('build', 'stream_worker.js'), `require('node:fs').writeFileSync(process.env.MARKET_STREAM_WORKER_MODE + '.txt', process.env.REDIS_MARKET_STREAM_CONSUMER);
    setTimeout(() => process.exit(0), 12000);`);
  fixture(path.join('build', 'monitor.js'), "require('node:fs').writeFileSync('monitor.txt', 'started'); setInterval(() => {}, 1000);");

  const env = { ...process.env, DATASYNCHRONIZER_HOME: dir, PRECHECK_ONLY: '0', USE_DOCKER_QUESTDB: '0', TEST_RUNNING: '0' };
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
  env[pathKey] = dir + path.delimiter + env[pathKey];
  return { dir, env, fixture };
}

function runLauncher(t, { precheck = false, docker = false, running = false } = {}) {
  const { dir, env } = createProject(t);
  Object.assign(env, { PRECHECK_ONLY: precheck ? '1' : '0', USE_DOCKER_QUESTDB: docker ? '1' : '0', TEST_RUNNING: running ? '1' : '0' });
  const result = spawnSync(process.env.ComSpec, ['/d', '/c', '.\\start.bat'], {
    cwd: dir, env, encoding: 'utf8', timeout: 90000, input: '',
  });
  if (running) {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Existing DataSynchronizer Node process detected/);
    return dir;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8').trim();
  assert.equal(read('services.txt'), docker ? 'docker' : 'local');
  assert.equal(read('builds.txt'), 'run build');
  return dir;
}

test('start.bat starts the producer, the monitor and both distinct writer roles after one build', { skip: process.platform !== 'win32' }, t => {
  const dir = runLauncher(t);
  assert.ok(fs.existsSync(path.join(dir, 'producer.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'monitor.txt')));
  const consumers = ['trades', 'orderbook'].map(role => fs.readFileSync(path.join(dir, `${role}.txt`), 'utf8'));
  assert.notEqual(consumers[0], consumers[1]);
});

test('Docker precheck builds without launching any collector process', { skip: process.platform !== 'win32' }, t => {
  const dir = runLauncher(t, { precheck: true, docker: true });
  for (const role of ['producer', 'trades', 'orderbook']) assert.ok(!fs.existsSync(path.join(dir, `${role}.txt`)));
});

test('a second launch refuses to rebuild under an active producer', { skip: process.platform !== 'win32' }, t => {
  const dir = runLauncher(t, { running: true });
  assert.ok(!fs.existsSync(path.join(dir, 'services.txt')));
  assert.ok(!fs.existsSync(path.join(dir, 'builds.txt')));
});

test('a role that keeps failing leaves the others running until stop.bat ends them', { skip: process.platform !== 'win32' }, async t => {
  const { dir, env, fixture } = createProject(t);
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  const pids = () => read('pids.txt').trim().split('\n').map(Number);
  const isRunning = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const record = "require('node:fs').appendFileSync('pids.txt', process.pid + '\\n'); setInterval(() => {}, 1000);";
  fixture(path.join('build', 'index.js'), record);
  fixture(path.join('build', 'monitor.js'), record);
  fixture(path.join('build', 'stream_worker.js'), `if (process.env.MARKET_STREAM_WORKER_MODE === 'trades') { ${record} }
    else { require('node:fs').appendFileSync('failures.txt', 'x'); process.exit(1); }`);
  const cmd = (...args) => [process.env.ComSpec, ['/d', '/c', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 120000, input: '' }];

  const supervisor = spawn(...cmd('.\\start.bat'));
  const ended = new Promise(resolve => supervisor.once('exit', resolve));
  supervisor.stdout.resume();
  supervisor.stderr.resume();
  const deadline = Date.now() + 90000;
  while (!(fs.existsSync(path.join(dir, 'failures.txt')) && read('failures.txt').length >= 2) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(pids().length, 3);
  assert.ok(pids().every(isRunning));

  const second = spawnSync(...cmd('.\\start.bat'));
  assert.equal(second.status, 1);
  assert.match(second.stdout + second.stderr, /supervisor is already running/);

  const stopped = spawnSync(...cmd('.\\stop.bat'));
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.ok(!pids().some(isRunning));
  assert.equal(await ended, 0);
  assert.equal(pids().length, 3);
});

test('an unattended start is repeated until it works, and reported when it keeps failing', { skip: process.platform !== 'win32' }, t => {
  const { dir, env, fixture } = createProject(t);
  fixture('start-local-services.ps1', `param($ScriptRoot)
    Add-Content attempts.txt 'x' -Encoding ascii
    if (@(Get-Content attempts.txt).Count -lt 5) { throw 'QuestDB is "not ready" yet' }`);
  fixture(path.join('build', 'monitor.js'), `const fs = require('node:fs');
    const attempts = fs.readFileSync('attempts.txt', 'utf8').trim().split(/\\s+/).length;
    if (process.argv[2]) fs.appendFileSync('alerts.jsonl', JSON.stringify([attempts, process.argv[2], process.env.START_FAILURE]) + '\\n');
    else { fs.writeFileSync('monitor.txt', 'started'); setInterval(() => {}, 1000); }`);
  const result = spawnSync(process.env.ComSpec, ['/d', '/c', '.\\start.bat', 'auto'], {
    cwd: dir, env: { ...env, AUTO_RETRY_SECONDS: '2' }, encoding: 'utf8', timeout: 90000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'producer.txt')));
  const [log] = fs.readdirSync(path.join(dir, 'logs')).filter(name => name.startsWith('guardian-'));
  assert.match(fs.readFileSync(path.join(dir, 'logs', log), 'utf8'), /\[FAIL\] supervisor: QuestDB is "not ready" yet[\s\S]*\[START\] role=producer/);
  const alerts = fs.readFileSync(path.join(dir, 'alerts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(alerts, [[3, '--start-failed', 'QuestDB is "not ready" yet'], [5, '--started', null]]);
});

test('a cold start opens the QuestDB data directory that was served last', { skip: process.platform !== 'win32' }, async t => {
  const { dir, env, fixture } = createProject(t);
  const served = path.join(dir, 'market data');
  fs.mkdirSync(path.join(served, 'db'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'run'));
  fs.writeFileSync(path.join(served, 'db', '.data_id'), '');
  let parameters = [['cairo.root', 'QDB_CAIRO_ROOT', 'db', 'default'], ['cairo.sql.copy.work.root', 'QDB_CAIRO_SQL_COPY_WORK_ROOT', path.join(served, 'tmp'), 'default']];
  const questdb = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify({ query: 'show parameters', dataset: parameters }));
  }).listen(0, '127.0.0.1');
  t.after(() => questdb.close());
  await once(questdb, 'listening');
  fixture('data.ps1', `param([int]$Port)
. "$PSScriptRoot\\scripts\\local-services.ps1"
"before: $(Get-LastQuestDBDataDirectory)"
Save-QuestDBDataDirectory $Port 3>&1 | ForEach-Object { "warning: $_" }
"after: $(Get-LastQuestDBDataDirectory)"`);
  const run = async () => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'data.ps1'), questdb.address().port], { env });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    await once(child, 'close');
    return output.trim().split('\r\n');
  };

  assert.deepEqual(await run(), ['before: ', `after: ${served}`]);
  // Without an answer, the last known directory stays
  parameters = [];
  const [before, warning, after] = await run();
  assert.deepEqual([before, after], [`before: ${served}`, `after: ${served}`]);
  assert.match(warning, /data directory of this instance is unknown/);
  fs.rmSync(served, { recursive: true });
  assert.match((await run()).join(' '), /used so far is missing/);
});

test('a dead service is relaunched with its own command while its dependent role waits', { skip: process.platform !== 'win32' }, async t => {
  const reserved = net.createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => reserved.once('listening', resolve));
  const { port } = reserved.address();
  await new Promise(resolve => reserved.close(resolve));

  const { dir, env, fixture } = createProject(t, port);
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  const starts = () => read('mysqld.jsonl').trim().split('\n').map(line => JSON.parse(line));

  fs.copyFileSync(process.execPath, path.join(dir, 'mysqld.exe'));
  // The second start opens its port late, as a recovering database does.
  fixture('fake service.js', `const fs = require('node:fs');
    const restarted = fs.existsSync('mysqld.jsonl');
    fs.appendFileSync('mysqld.jsonl', JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n');
    setTimeout(() => require('node:net').createServer(socket => socket.end()).listen(${port}, '127.0.0.1'), restarted ? 4000 : 0);`);
  fixture('start-local-services.ps1', `param($ScriptRoot)
    . "$ScriptRoot\\scripts\\local-services.ps1"
    Start-Process "$ScriptRoot\\mysqld.exe" -ArgumentList '"fake service.js" "two words"' -WorkingDirectory $ScriptRoot -WindowStyle Hidden
    if (-not (Wait-LocalPort ${port} 10)) { throw 'fake service did not start' }`);
  fixture(path.join('build', 'index.js'), `const fs = require('node:fs');
    const probe = require('node:net').connect(${port}, '127.0.0.1');
    probe.once('error', () => { fs.appendFileSync('producer.txt', 'service down\\n'); process.exit(1); });
    probe.once('connect', () => {
      probe.destroy();
      fs.appendFileSync('producer.txt', 'service up\\n');
      const services = fs.readFileSync('mysqld.jsonl', 'utf8').trim().split('\\n').map(line => JSON.parse(line));
      if (services.length > 1) process.exit(0);
      process.kill(services[0].pid);
      setTimeout(() => process.exit(1), 1500);
    });`);
  fixture(path.join('build', 'stream_worker.js'), 'setInterval(() => {}, 1000);');

  // The relaunched service outlives the supervisor and would keep a stdout pipe open.
  const output = fs.openSync(path.join(dir, 'output.txt'), 'w');
  let result;
  try {
    result = spawnSync(process.env.ComSpec, ['/d', '/c', '.\\start.bat'], {
      cwd: dir, env, timeout: 120000, stdio: ['ignore', output, output],
    });
  } finally {
    fs.closeSync(output);
    starts().forEach(({ pid }) => { try { process.kill(pid); } catch { /* already gone */ } });
  }

  assert.equal(result.status, 0, read('output.txt'));
  assert.deepEqual(starts().map(({ args }) => args), [['two words'], ['two words']]);
  assert.equal(read('producer.txt'), 'service up\nservice up\n');
  const log = read(path.join('logs', fs.readdirSync(path.join(dir, 'logs')).find(name => name.startsWith('guardian-'))));
  assert.match(log, /\[DOWN\] service=mysql[\s\S]*\[START\] service=mysql[\s\S]*\[UP\] service=mysql[\s\S]*\[START\] role=producer pid=\d+ attempt=0/);
});

test('only instances with an unambiguous start command are restartable', { skip: process.platform !== 'win32' }, t => {
  const { dir, fixture } = createProject(t);
  const row = (ProcessId, ParentProcessId, Name, CommandLine) => ({ ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath: CommandLine && `D:\\q db\\${Name}` });
  const java = row(10, 9, 'java.exe', '-m io.questdb/io.questdb.ServerMain');
  const cases = {
    service: { name: 'mysql', processes: [row(10, 9, 'mysqld.exe'), row(9, 1, 'mysqld.exe')], services: [{ ProcessId: 9, Name: 'MySQL84' }] },
    absolute: { name: 'questdb', processes: [java, row(9, 1, 'questdb.exe', '"D:\\q db\\questdb.exe" -d "D:\\data dir" ')] },
    relative: { name: 'questdb', processes: [java, row(9, 1, 'questdb.exe', '"D:\\q db\\questdb.exe" -d qdbroot')] },
    implicit: { name: 'questdb', processes: [java, row(9, 1, 'questdb.exe', '"D:\\q db\\questdb.exe"')] },
    docker: { name: 'redis', processes: [row(10, 1, 'com.docker.backend.exe', '"D:\\q db\\com.docker.backend.exe" run')] },
    forwarded: { name: 'redis', processes: [row(10, 1, 'svchost.exe', 'svchost.exe -k NetSvcs')], services: [{ ProcessId: 10, Name: 'iphlpsvc' }] },
  };
  fixture('cases.json', JSON.stringify(cases));
  fixture('detect.ps1', `$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\\scripts\\service-guardian.ps1"
function Get-NetTCPConnection { [pscustomobject]@{ LocalAddress = '0.0.0.0'; OwningProcess = 10 } }
function Get-CimInstance {
  param([string]$ClassName, [string]$Filter)
  $rows = if ($ClassName -eq 'Win32_Service') { $case.services } else { $case.processes }
  $rows | Where-Object { $_ -and $Filter -eq "ProcessId = $($_.ProcessId)" }
}
$result = @{}
foreach ($entry in (Get-Content "$PSScriptRoot\\cases.json" -Raw | ConvertFrom-Json).PSObject.Properties) {
  $case = $entry.Value
  $found = Get-ServiceInstance $case.name 1234
  $result[$entry.Name] = @($found.WindowsService, $found.Executable, $found.Arguments)
}
$result | ConvertTo-Json`);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'detect.ps1')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    service: ['MySQL84', null, null],
    absolute: [null, 'D:\\q db\\questdb.exe', '-d "D:\\data dir"'],
    relative: [null, null, null],
    implicit: [null, null, null],
    docker: [null, null, null],
    forwarded: [null, null, null],
  });
});

test('a role is retried forever, and slowly after ten quick failures', { skip: process.platform !== 'win32' }, t => {
  const { dir, fixture } = createProject(t);
  fixture('delay.ps1', `. "$PSScriptRoot\\scripts\\service-guardian.ps1"
(0, 1, 9, 10, 500 | ForEach-Object { Get-RoleRestartDelay $_ }) -join ','`);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'delay.ps1')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.stdout.trim(), '5,5,5,300,300', result.stderr);
});

test('a service that cannot be restarted is retried forever with growing delays', { skip: process.platform !== 'win32' }, t => {
  const { dir, fixture } = createProject(t);
  fixture('retry.ps1', `$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\\scripts\\service-guardian.ps1"
function Write-GuardianLog {}
function Test-InstanceRunning { $false }
$service = @{ Name = 'mysql'; Port = 1; Instance = @{}; Process = $null; Attempts = 0; UpSince = [DateTime]::UtcNow; DownSince = $null; NextStart = $null; WaitLoggedAt = $null }
$delays = foreach ($check in 1..8) {
  $before = [DateTime]::UtcNow
  Update-GuardedService $service @() 3>$null
  [Math]::Floor(($service.NextStart - $before).TotalSeconds)
  $service.NextStart = [DateTime]::UtcNow
}
$delays -join ','`);
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'retry.ps1')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.stdout.trim(), '5,10,20,40,60,60,60,60', result.stderr);
});
