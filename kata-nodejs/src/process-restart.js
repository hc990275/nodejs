'use strict';

const DEFAULT_RESTART_DELAY_MS = 6000;

function createProcessRestarter({
    runtime = process,
    delayMs = DEFAULT_RESTART_DELAY_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    onError = error => console.error('[System] 原位重启失败:', error.message)
} = {}) {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new RangeError('INVALID_RESTART_DELAY');

    const executable = runtime && runtime.execPath;
    const execArgv = Array.isArray(runtime?.execArgv) ? runtime.execArgv : [];
    const argv = Array.isArray(runtime?.argv) ? runtime.argv : [];
    const env = runtime && runtime.env;
    const supported = typeof runtime?.execve === 'function' &&
        typeof executable === 'string' && executable.length > 0 && argv.length > 1 &&
        env && typeof env === 'object';
    const args = supported ? [executable, ...execArgv, ...argv.slice(1)] : null;
    let timer = null;
    let generation = 0;

    function schedule() {
        if (!supported || timer !== null) return false;
        const scheduledGeneration = ++generation;
        timer = setTimer(() => {
            if (scheduledGeneration !== generation) return;
            timer = null;
            try {
                runtime.execve(executable, args, env);
            } catch (error) {
                onError(error);
            }
        }, delayMs);
        return true;
    }

    function cancel() {
        if (timer === null) return false;
        clearTimer(timer);
        timer = null;
        generation++;
        return true;
    }

    return {
        supported,
        delayMs,
        schedule,
        cancel,
        get pending() { return timer !== null; }
    };
}

module.exports = { createProcessRestarter, DEFAULT_RESTART_DELAY_MS };
