'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createProcessRestarter, DEFAULT_RESTART_DELAY_MS } = require('../src/process-restart');

test('in-place restart preserves the current Node executable, flags, script arguments and environment', () => {
    const calls = [];
    let callback;
    let delay;
    const env = { SERVER_PORT: '20255', NODE_ENV: 'production' };
    const runtime = {
        execPath: '/opt/node/bin/node',
        execArgv: ['--max-old-space-size=96'],
        argv: ['/opt/node/bin/node', '/home/container/index.js', '--safe-mode'],
        env,
        execve(...args) { calls.push(args); }
    };
    const restarter = createProcessRestarter({
        runtime,
        setTimer(fn, ms) { callback = fn; delay = ms; return { id: 1 }; },
        clearTimer() {}
    });

    assert.equal(DEFAULT_RESTART_DELAY_MS, 6000);
    assert.equal(restarter.supported, true);
    assert.equal(restarter.schedule(), true);
    assert.equal(restarter.pending, true);
    assert.equal(restarter.schedule(), false);
    assert.equal(delay, DEFAULT_RESTART_DELAY_MS);

    callback();
    assert.equal(restarter.pending, false);
    assert.deepEqual(calls, [[
        '/opt/node/bin/node',
        ['/opt/node/bin/node', '--max-old-space-size=96', '/home/container/index.js', '--safe-mode'],
        env
    ]]);
});

test('container shutdown can cancel a pending in-place restart', () => {
    let callback;
    let cancelled = null;
    let execCalls = 0;
    const restarter = createProcessRestarter({
        runtime: {
            execPath: '/node', execArgv: [], argv: ['/node', '/app/index.js'], env: {},
            execve() { execCalls++; }
        },
        setTimer(fn) { callback = fn; return 'restart-timer'; },
        clearTimer(timer) { cancelled = timer; }
    });

    assert.equal(restarter.schedule(), true);
    assert.equal(restarter.cancel(), true);
    assert.equal(cancelled, 'restart-timer');
    assert.equal(restarter.pending, false);
    callback();
    assert.equal(execCalls, 0);
});

test('a throwing execve reports the error and leaves the restarter idle', () => {
    const failures = [];
    let callback;
    const restarter = createProcessRestarter({
        runtime: {
            execPath: '/node', execArgv: [], argv: ['/node', '/app/index.js'], env: {},
            execve() { throw new Error('EACCES'); }
        },
        setTimer(fn) { callback = fn; return 'timer'; },
        clearTimer() {},
        onError(error) { failures.push(error.message); }
    });

    assert.equal(restarter.schedule(), true);
    callback();
    assert.equal(restarter.pending, false);
    assert.deepEqual(failures, ['EACCES']);
    assert.equal(restarter.schedule(), true);
});

test('cancelled timers cannot perform a late execve', () => {
    let callback;
    let cancelled = false;
    let execCalls = 0;
    const restarter = createProcessRestarter({
        runtime: {
            execPath: '/node', execArgv: [], argv: ['/node', '/app/index.js'], env: {},
            execve() { execCalls++; }
        },
        setTimer(fn) { callback = fn; return 'timer'; },
        clearTimer(timer) { cancelled = timer === 'timer'; }
    });

    restarter.schedule();
    restarter.cancel();
    assert.equal(cancelled, true);
    callback();
    assert.equal(execCalls, 0);
});

test('in-place restart is unavailable when the runtime cannot exec itself', () => {
    let scheduled = false;
    const restarter = createProcessRestarter({
        runtime: { execPath: '/node', execArgv: [], argv: ['/node', '/app/index.js'], env: {} },
        setTimer() { scheduled = true; return 'timer'; },
        clearTimer() {}
    });

    assert.equal(restarter.supported, false);
    assert.equal(restarter.schedule(), false);
    assert.equal(scheduled, false);
});

test('native execve replaces the same Node process and reopens its script', { skip: process.platform === 'win32' || typeof process.execve !== 'function' }, t => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'kata-core-restart-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const runner = path.join(directory, 'runner.js');
    const helper = path.resolve(__dirname, '../src/process-restart.js');
    fs.writeFileSync(runner, `
'use strict';
if (process.env.KATA_RESTART_TEST_STAGE === 'after') {
    const samePid = String(process.pid) === process.env.KATA_RESTART_TEST_PID;
    console.log(JSON.stringify({ samePid, script: process.argv[1] }));
    process.exitCode = samePid ? 0 : 1;
} else {
    process.env.KATA_RESTART_TEST_STAGE = 'after';
    process.env.KATA_RESTART_TEST_PID = String(process.pid);
    const { createProcessRestarter } = require(${JSON.stringify(helper)});
    const restarter = createProcessRestarter({ delayMs: 10, onError(error) {
        console.error(error.message);
        process.exit(2);
    } });
    if (!restarter.schedule()) process.exit(3);
}
`, { encoding: 'utf8', mode: 0o600 });

    const result = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const outcome = JSON.parse(result.stdout.trim());
    assert.equal(outcome.samePid, true);
    assert.equal(outcome.script, runner);
});
