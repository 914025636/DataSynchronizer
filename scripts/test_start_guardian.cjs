const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function runLauncher(t, { precheck = false, docker = false, running = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'DataSynchronizer test '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = (file, content) => fs.writeFileSync(path.join(dir, file), content);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.mkdirSync(path.join(dir, 'build'));
  fs.copyFileSync(path.join(__dirname, '..', 'start.bat'), path.join(dir, 'start.bat'));
  fs.copyFileSync(path.join(__dirname, '..', 'start-all.ps1'), path.join(dir, 'supervisor.ps1'));
  // Isolate the process scan from any real collector on the test machine.
  fixture('start-all.ps1', `param([switch]$FromBatch)
if (-not $FromBatch) { throw 'Expected batch startup' }
function Get-CimInstance {
  if ($env:TEST_RUNNING -eq '1') { [pscustomobject]@{ CommandLine = 'node .\\build\\index.js'; ProcessId = 123 } }
}
& "$PSScriptRoot\\supervisor.ps1" @PSBoundParameters`);
  fixture('start-local-services.ps1', "param($ScriptRoot)\n'local' | Set-Content -Encoding ascii services.txt");
  fixture('start-questdb-docker.ps1', "'docker' | Set-Content -Encoding ascii services.txt");
  fixture('npm.cmd', '@echo %*>>builds.txt\r\n@exit /b 0\r\n');
  fixture(path.join('build', 'index.js'), `const fs = require('node:fs');
    fs.writeFileSync('producer.txt', 'started');
    setInterval(() => { if (fs.existsSync('trades.txt') && fs.existsSync('orderbook.txt')) process.exit(0); }, 50);
    setTimeout(() => process.exit(0), 4000);`);
  fixture(path.join('build', 'stream_worker.js'), `require('node:fs').writeFileSync(process.env.MARKET_STREAM_WORKER_MODE + '.txt', process.env.REDIS_MARKET_STREAM_CONSUMER);
    setTimeout(() => process.exit(0), 6000);`);

  const env = {
    ...process.env, PRECHECK_ONLY: precheck ? '1' : '0', USE_DOCKER_QUESTDB: docker ? '1' : '0',
    TEST_RUNNING: running ? '1' : '0',
  };
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
  env[pathKey] = dir + path.delimiter + env[pathKey];
  const result = spawnSync(process.env.ComSpec, ['/d', '/c', 'start.bat'], {
    cwd: dir, env, encoding: 'utf8', timeout: 15000, input: '',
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

test('start.bat starts the producer and both distinct writer roles after one build', { skip: process.platform !== 'win32' }, t => {
  const dir = runLauncher(t);
  assert.ok(fs.existsSync(path.join(dir, 'producer.txt')));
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
