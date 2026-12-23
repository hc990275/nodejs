/**
 * =========================================================================
 * 🚀 VPS-Tunnel: 纯原生 Node.js VLESS-WebSocket 隧道与微测网三网优选管理中枢
 * =========================================================================
 * 适配硬件规格：308 MB RAM | 716 MB NVMe | 25% CPU | 翼龙面板单端口环境
 * 核心设计指标：
 *   1. 纯原生 0 外部重型依赖，常态内存仅 20MB~30MB，彻底杜绝 OOM 崩溃；
 *   2. 原生 VLESS-over-WebSocket 协议握手与 RFC 6455 帧解析，0 二进制开销；
 *   3. 毫秒级定向连接控制：删除/封禁用户立即 0 毫秒掐断连接，新增用户立即连通，
 *      且对其他正在通信的在线用户绝对 0 影响（零闪断、零感知）；
 *   4. 微测网 (wetest.vip) 三网优选动态池清洗（电信 CT / 联通 CU / 移动 CM，彻底剔除 AWS）；
 *   5. 前台：微测网清爽专业风格三网测速大屏与用户控制台；
 *   6. 后台：Element UI 现代化明亮扁平后台，支持修改管理员密码并实时回写落盘 .env。
 * =========================================================================
 */

// 强制注入 Libuv 高性能异步并发线程池 (16 线程兼顾极速 DNS 解析与轻量级内存)
if (!process.env.UV_THREADPOOL_SIZE) {
    process.env.UV_THREADPOOL_SIZE = '16';
}

// 🚀 核心稳态保护: 忽略 stdout/stderr 管道破损错误 (Broken Pipe)
// 彻底阻断后台守护进程因父进程退出/管道断开时触发的 uncaughtException 递归死循环 (抹除 100% CPU 占用)
if (process.stdout && process.stdout.on) {
    process.stdout.on('error', (err) => {
        if (err && err.code === 'EPIPE') return;
    });
}
if (process.stderr && process.stderr.on) {
    process.stderr.on('error', (err) => {
        if (err && err.code === 'EPIPE') return;
    });
}

const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const url = require('url');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { createArgoSupervisor, effectiveToken } = require('./src/argo-supervisor');
const os = require('os');
const { hashPassword, verifyPassword, isLegacyHash, USERNAME_RE, esc: escHtml, isSameOriginRequest } = require('./src/security');
// 现代订阅转换引擎（六格式）：从 liuyang 移植，零依赖，支持 ECH 规范处理
const subConverter = require('./src/sub_converter');
// 前端 innerHTML 渲染用的转义函数（注入到管理页面脚本中，与 src/security.js 的 esc 同逻辑）
const ESC_JS = String(function esc(value) { return String(value ?? '').replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); });

// ==========================================
// 🚀 基础字节格式化工具函数
// ==========================================
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// ==========================================
// 🚀 全自动硬件资源探测与自适应管控引擎 (ResourceGovernor)
// 绝无任何硬编码！完全动态自适应 Linux Cgroups v1/v2、容器配额及宿主机物理规格
// ==========================================
class ResourceGovernor {
    constructor() {
        this.totalMemory = this.detectTotalMemory();
        this.effectiveCpu = this.detectEffectiveCpu();

        // 动态自适应配额计算（无硬编码）：
        // 1. 安全堆内存上限：按总可用物理内存的 45% 分配给 V8 堆（其余 55% 预留给外部进程如 cloudflared、系统内核网络栈缓冲）
        this.safeHeapLimit = Math.floor(this.totalMemory * 0.45);
        // 2. 内存严重警戒线（75% 总内存）：达到后立即主动触发 GC 并阻止新连接进入（反压保护）
        this.criticalMemoryThreshold = Math.floor(this.totalMemory * 0.75);
        // 3. 最大并发连接数自适应：依据总内存计算（每 1MB 内存承载约 1.2 个活跃连接，最小 60）
        this.maxTotalConnections = Math.max(60, Math.floor((this.totalMemory / (1024 * 1024)) * 1.2));
        // 4. Socket 高水位线动态适配：为了保障高吞吐与满速网络转发，全线提升为高性能 64KB (65536)；512MB 以上机器放宽至 128KB (131072)
        // 64KB 单连接满载仅消耗 0.06MB，配合系统 256MB ZRAM/Swap 缓冲完全轻松承载，彻底杜绝因水位线过小导致 targetSocket.pause 频繁抖动限速！
        this.socketHighWaterMark = (this.totalMemory >= 400 * 1024 * 1024) ? 131072 : 65536;

        this.currentCpuUsage = 0;
        this.lastCpuSample = process.cpuUsage();
        this.lastSampleTime = Date.now();
        this.isUnderMemoryPressure = false;
        this.isUnderCpuPressure = false;

        console.log(`[Governor] 🚀 自动探测硬件环境完成: 内存上限=${formatBytes(this.totalMemory)}, 有效CPU=${this.effectiveCpu.toFixed(2)}核, 安全堆配额=${formatBytes(this.safeHeapLimit)}, 自适应最大连接数=${this.maxTotalConnections}, Socket水位=${formatBytes(this.socketHighWaterMark)}`);

        this.startMonitor();
    }

    // 动态探测系统/容器物理内存硬上限
    detectTotalMemory() {
        let detected = 0;
        // 1. 探测 Linux Cgroups v2 (常见于新版 Docker/Pterodactyl/LXC)
        try {
            const v2Path = '/sys/fs/cgroup/memory.max';
            if (fs.existsSync(v2Path)) {
                const val = fs.readFileSync(v2Path, 'utf8').trim();
                if (val && val !== 'max') {
                    const parsed = parseInt(val, 10);
                    if (!isNaN(parsed) && parsed > 0) detected = parsed;
                }
            }
        } catch (_) {}

        // 2. 探测 Linux Cgroups v1
        if (!detected) {
            try {
                const v1Path = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
                if (fs.existsSync(v1Path)) {
                    const val = fs.readFileSync(v1Path, 'utf8').trim();
                    const parsed = parseInt(val, 10);
                    if (!isNaN(parsed) && parsed > 0 && parsed < 0x7FFFFFFFFFFFF000) {
                        detected = parsed;
                    }
                }
            } catch (_) {}
        }

        // 3. 降级探测宿主机原生物理内存
        const osTotal = os.totalmem();
        if (!detected || detected > osTotal) {
            detected = osTotal;
        }
        return detected;
    }

    // 动态探测系统/容器有效 CPU 核心数
    detectEffectiveCpu() {
        let detectedCpus = 0;
        // 1. 探测 Cgroups v2 cpu.max ("quota period" 或 "max period")
        try {
            const v2Path = '/sys/fs/cgroup/cpu.max';
            if (fs.existsSync(v2Path)) {
                const parts = fs.readFileSync(v2Path, 'utf8').trim().split(/\s+/);
                if (parts[0] !== 'max') {
                    const quota = parseInt(parts[0], 10);
                    const period = parseInt(parts[1], 10) || 100000;
                    if (!isNaN(quota) && quota > 0) detectedCpus = quota / period;
                }
            }
        } catch (_) {}

        // 2. 探测 Cgroups v1
        if (!detectedCpus) {
            try {
                const quotaPath = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us';
                const periodPath = '/sys/fs/cgroup/cpu/cpu.cfs_period_us';
                if (fs.existsSync(quotaPath) && fs.existsSync(periodPath)) {
                    const quota = parseInt(fs.readFileSync(quotaPath, 'utf8').trim(), 10);
                    const period = parseInt(fs.readFileSync(periodPath, 'utf8').trim(), 10);
                    if (quota > 0 && period > 0) detectedCpus = quota / period;
                }
            } catch (_) {}
        }

        if (!detectedCpus) {
            detectedCpus = os.cpus().length || 1;
        }
        return detectedCpus;
    }

    // 周期性轻量采样监控（每 3 秒执行一次，耗时 < 0.5ms）
    startMonitor() {
        setInterval(() => {
            const now = Date.now();
            const elapsedMs = now - this.lastSampleTime;
            if (elapsedMs > 0) {
                const diff = process.cpuUsage(this.lastCpuSample);
                const totalMicros = diff.user + diff.system;
                const capacityMicros = elapsedMs * 1000 * Math.max(0.1, this.effectiveCpu);
                this.currentCpuUsage = Math.min(100, Math.round((totalMicros / capacityMicros) * 100));
                this.lastCpuSample = process.cpuUsage();
                this.lastSampleTime = now;
            }

            const mem = process.memoryUsage();
            // 监测内存是否达到严重警戒水位 (75% 总内存) 或堆突破安全上限
            if (mem.rss > this.criticalMemoryThreshold || mem.heapUsed > this.safeHeapLimit) {
                if (!this.isUnderMemoryPressure) {
                    this.isUnderMemoryPressure = true;
                    console.warn(`[Governor] ⚠️ 触发内存警戒反压保护！当前 RSS: ${formatBytes(mem.rss)} / 物理上限: ${formatBytes(this.totalMemory)}`);
                }
                // 主动触发垃圾回收
                if (typeof global.gc === 'function') {
                    try { global.gc(); } catch (_) {}
                }
            } else if (mem.rss < this.criticalMemoryThreshold * 0.85) {
                if (this.isUnderMemoryPressure) {
                    this.isUnderMemoryPressure = false;
                    console.log(`[Governor] 🟢 内存回落至安全水位，已解除反压限制。当前 RSS: ${formatBytes(mem.rss)}`);
                }
            }

            // 🚀 闲置期温和回收机制: 每 60 秒当 CPU 负载较低且内存超过 64MB 时自动释放未引用 Buffer 与堆碎片
            if (!this.lastGentleGcTime) this.lastGentleGcTime = now;
            if (now - this.lastGentleGcTime > 60000) {
                this.lastGentleGcTime = now;
                if (!this.isUnderCpuPressure && mem.rss > 64 * 1024 * 1024 && typeof global.gc === 'function') {
                    try { global.gc(); } catch (_) {}
                }
            }

            this.isUnderCpuPressure = (this.currentCpuUsage > 85);
        }, 3000).unref();
    }

    // 检查是否允许接纳新的代理长连接（反压控制门禁）
    canAcceptConnection(currentTotalConns) {
        if (this.isUnderMemoryPressure) {
            return { allow: false, reason: '系统内存警戒反压 (Memory Pressure Backpressure)' };
        }
        if (currentTotalConns >= this.maxTotalConnections) {
            return { allow: false, reason: `已达系统自适应最大连接容量 (${this.maxTotalConnections})` };
        }
        return { allow: true };
    }
}

const governor = new ResourceGovernor();

// 🚀 预分配字节十六进制映射表 (彻底消除 UUID 解析时的堆对象分配与垃圾回收)
const byteToHex = [];
for (let i = 0; i < 256; i++) {
    byteToHex.push((i < 16 ? '0' : '') + i.toString(16));
}

function parseUuidFromBuffer(buf, offset = 1) {
    return (
        byteToHex[buf[offset]] + byteToHex[buf[offset + 1]] +
        byteToHex[buf[offset + 2]] + byteToHex[buf[offset + 3]] + '-' +
        byteToHex[buf[offset + 4]] + byteToHex[buf[offset + 5]] + '-' +
        byteToHex[buf[offset + 6]] + byteToHex[buf[offset + 7]] + '-' +
        byteToHex[buf[offset + 8]] + byteToHex[buf[offset + 9]] + '-' +
        byteToHex[buf[offset + 10]] + byteToHex[buf[offset + 11]] +
        byteToHex[buf[offset + 12]] + byteToHex[buf[offset + 13]] +
        byteToHex[buf[offset + 14]] + byteToHex[buf[offset + 15]]
    );
}


// ==========================================
// 1. 路径与持久化目录
// ==========================================
const BASE_DIR = __dirname;
const DATA_DIR = path.join(BASE_DIR, 'data');
const ENV_FILE = path.join(BASE_DIR, '.env');
const ENV_EXAMPLE_FILE = path.join(BASE_DIR, '.env.example');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ==========================================
// 2. .env 环境变量管理 (支持热修改并原子写盘)
// ==========================================
function parseEnvFile(filePath) {
    const envObj = {};
    if (!fs.existsSync(filePath)) return envObj;
    const content = fs.readFileSync(filePath, 'utf-8');
    content.split(/\r?\n/).forEach(line => {
        line = line.trim();
        if (!line || line.startsWith('#')) return;
        const eqIdx = line.indexOf('=');
        if (eqIdx !== -1) {
            const k = line.substring(0, eqIdx).trim();
            const v = line.substring(eqIdx + 1).trim();
            envObj[k] = v;
        }
    });
    return envObj;
}

function updateEnvFile(updates) {
    let lines = [];
    if (fs.existsSync(ENV_FILE)) {
        lines = fs.readFileSync(ENV_FILE, 'utf-8').split(/\r?\n/);
    } else if (fs.existsSync(ENV_EXAMPLE_FILE)) {
        // 首次写入（如首次设置管理员密码）：从 env 模板初始化，再覆盖本次键并写入默认值
        lines = fs.readFileSync(ENV_EXAMPLE_FILE, 'utf-8').split(/\r?\n/);
        console.log('[Env] 未发现 .env，已从 ' + path.basename(ENV_EXAMPLE_FILE) + ' 模板初始化');
    }
    const updatedKeys = new Set();
    const newLines = lines.map(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx !== -1) {
            const k = trimmed.substring(0, eqIdx).trim();
            if (updates.hasOwnProperty(k)) {
                updatedKeys.add(k);
                return `${k}=${updates[k]}`;
            }
        }
        return line;
    });

    for (const [k, v] of Object.entries(updates)) {
        if (!updatedKeys.has(k)) {
            newLines.push(`${k}=${v}`);
        }
    }

    const tmpFile = ENV_FILE + '.tmp.' + Date.now();
    fs.writeFileSync(tmpFile, newLines.join('\n'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpFile, ENV_FILE);
    console.log(`[Env] .env 配置文件已原子更新:`, Object.keys(updates).join(', '));
}


// 2.1 Cloudflare Argo 隧道智能感知与守护引擎
// ==========================================
// 核心逻辑：
// 1. 本地已有合法程序 -> 绝不重复下载，0毫秒直接启动；
// 2. 换服务器/新环境无程序 -> 自动探测 CPU/OS 架构，静默下载高速二进制并赋权运行；
// 3. 进程异常退出 -> 自动拉起自愈，无缝保障隧道高可用。

// 🚀 通用 Argo Token 纯化过滤器：自动去除 Windows / Linux 下复制的 cloudflared.exe service install 命令前缀
function cleanArgoToken(token) {
    if (!token || typeof token !== 'string') return '';
    let val = token.trim();
    // 优先提取从 eyJh 开始的标准 Base64 JWT 字符串
    const match = val.match(/eyJh[A-Za-z0-9_-]+/);
    if (match) return match[0];
    // 容错：剔除常见的服务安装或运行命令前缀与引号
    val = val.replace(/^(?:sudo\s+)?cloudflared(?:\.exe)?\s+(?:service\s+install|tunnel\s+run\s+--token)\s+["']?/i, '');
    val = val.replace(/["']?\s*$/, '');
    return val.trim();
}

// 🚀 通用 Argo 域名纯化过滤器：自动去除 http://、https:// 前缀、路径后缀以及端口号
function cleanArgoDomain(domain) {
    if (!domain || typeof domain !== 'string') return '';
    let val = domain.trim();
    val = val.replace(/^https?:\/\//i, '');
    val = val.replace(/\/.*$/, '');
    val = val.replace(/:\d+$/, '');
    return val.trim();
}

let argoStatus = 'stopped';
let argoLastLog = '';
let isArgoDownloading = false;

function downloadFileWithRedirect(targetUrl, destPath, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects <= 0) return reject(new Error('重定向层级过多'));
        const lib = targetUrl.startsWith('https') ? require('https') : require('http');
        const req = lib.get(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, targetUrl).toString();
                return downloadFileWithRedirect(nextUrl, destPath, maxRedirects - 1).then(resolve).catch(reject);
            }
            if (res.statusCode !== 200) {
                return reject(new Error(`下载失败 HTTP ${res.statusCode}`));
            }
            const fileStream = fs.createWriteStream(destPath);
            res.pipe(fileStream);
            fileStream.on('finish', () => {
                fileStream.close();
                resolve();
            });
            fileStream.on('error', err => {
                try { fs.unlinkSync(destPath); } catch (e) {}
                reject(err);
            });
        });
        req.on('error', reject);
        req.setTimeout(60000, () => {
            req.destroy();
            reject(new Error('下载连接超时'));
        });
    });
}

async function autoFetchCloudflared(destPath) {
    if (isArgoDownloading) return;
    isArgoDownloading = true;
    argoStatus = 'downloading';

    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    console.log(`[Argo] 🌐 检测到新环境无 ./cloudflared，准备自动匹配 (linux-${arch}) 进行静默极速下载...`);

    // 智能双轨源：优先官方全球静态高速源，次选稳定加速镜像，彻底剔除已失效卡顿的 ghproxy.net
    const downloadCandidates = [
        `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`,
        `https://pkg.cloudflare.com/cloudflared/latest/cloudflared-linux-${arch}`,
        `https://ghfast.top/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`,
        `https://mirror.ghproxy.com/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${arch}`
    ];

    const tmpFile = destPath + '.tmp.' + Date.now();
    let success = false;

    // 先尝试系统自带的 curl 命令 (若宿主环境具备 curl 则速度极快且稳健，设置 8 秒连接超时)
    try {
        const { execSync } = require('child_process');
        for (const dlUrl of downloadCandidates) {
            try {
                console.log(`[Argo] 尝试通过系统 curl 下载: ${dlUrl}`);
                execSync(`curl -L -s --connect-timeout 8 -m 35 "${dlUrl}" -o "${tmpFile}"`, { stdio: 'ignore' });
                if (fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 10 * 1024 * 1024) {
                    fs.renameSync(tmpFile, destPath);
                    success = true;
                    console.log(`[Argo] ✅ curl 极速下载完成并通过校验！`);
                    break;
                }
            } catch (ce) {}
        }
    } catch (e) {}

    // 若 curl 失败，使用纯原生 Node.js 流式下载器兜底
    if (!success) {
        for (const dlUrl of downloadCandidates) {
            try {
                console.log(`[Argo] 尝试通过原生 HTTP 流式下载: ${dlUrl}`);
                await downloadFileWithRedirect(dlUrl, tmpFile);
                if (fs.existsSync(tmpFile) && fs.statSync(tmpFile).size > 10 * 1024 * 1024) {
                    fs.renameSync(tmpFile, destPath);
                    success = true;
                    console.log(`[Argo] ✅ 原生 HTTP 流下载完成！`);
                    break;
                }
            } catch (err) {
                console.error(`[Argo] 节点下载重试: ${err.message}`);
            }
        }
    }

    isArgoDownloading = false;
    if (!success) {
        try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {}
        throw new Error('所有源下载均失败，请检查服务器公网网络连接');
    }
}

const normalizeArgoToken = cleanArgoToken;

async function launchArgo(token, stillWanted) {
    let binPath = path.join(BASE_DIR, 'cloudflared');
    let needsDownload = true;
    try {
        needsDownload = fs.statSync(binPath).size <= 10 * 1024 * 1024;
    } catch (_) { /* Look for an installed binary or download it. */ }
    if (needsDownload) {
        const result = require('child_process').spawnSync('which', ['cloudflared'], { encoding: 'utf8', timeout: 3000 });
        const systemPath = (result.stdout || '').trim();
        if (systemPath && fs.existsSync(systemPath)) {
            binPath = systemPath;
            needsDownload = false;
        }
    }
    if (needsDownload) await autoFetchCloudflared(binPath);
    if (!stillWanted()) return null;
    fs.accessSync(binPath, fs.constants.X_OK);
    const memoryLimit = governor.totalMemory <= 80 * 1024 * 1024 ? '12MiB'
        : governor.totalMemory <= 160 * 1024 * 1024 ? '20MiB'
        : governor.totalMemory <= 256 * 1024 * 1024 ? '25MiB' : '40MiB';
    const env = { ...process.env, GOMEMLIMIT: memoryLimit, GOGC: '50', TUNNEL_TOKEN: token, TUNNEL_GRACE_PERIOD: '3s' };
    const child = spawn(binPath, ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', 'run'], {
        cwd: BASE_DIR, stdio: ['ignore', 'pipe', 'pipe'], env
    });
    return new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', () => resolve(child));
    });
}

const argoSupervisor = createArgoSupervisor({
    launch: launchArgo,
    onState(state) {
        if (state !== argoStatus) console.log('[Argo] 状态:', state);
        argoStatus = state;
    },
    onLog(line) {
        argoLastLog = line;
        console.log('[Argo]', line);
    }
});

function startArgoTunnel(token) {
    argoSupervisor.configure(normalizeArgoToken(token));
}

// 优先读取 .env
const initialEnv = parseEnvFile(ENV_FILE);

// ==========================================
// 2.2 .env 文件变更智能监听与双向热重载
// ==========================================
let envWatchDebounce = null;
function reloadEnvHot() {
    try {
        const newEnv = parseEnvFile(ENV_FILE);
        console.log('[Env] ⚡ 监听到外部 .env 文件变动，正在执行内存双向热重载...');

        if (newEnv.ADMIN_PASSWORD && newEnv.ADMIN_PASSWORD !== ADMIN_PASSWORD) {
            ADMIN_PASSWORD = newEnv.ADMIN_PASSWORD;
            passwordSetupRequired = false;
            adminSessions.clear();
            console.log('[Env] 🔑 管理员密码已即时热更新！');
        }

        const nextToken = effectiveToken(newEnv, process.env, normalizeArgoToken);
        if (nextToken !== siteSettings.argoToken) {
            siteSettings.argoToken = nextToken;
            startArgoTunnel(nextToken);
            console.log('[Env] Argo Token 已变更:', nextToken ? '更换隧道进程' : '停止隧道');
        }

        if (newEnv.ARGO_DOMAIN !== undefined && newEnv.ARGO_DOMAIN !== siteSettings.argoDomain) {
            siteSettings.argoDomain = newEnv.ARGO_DOMAIN.trim();
            console.log('[Env] 🌐 Argo 穿透域名已热更新:', siteSettings.argoDomain);
        }

        if (newEnv.SUB_DOMAIN !== undefined && newEnv.SUB_DOMAIN !== siteSettings.subDomain) {
            siteSettings.subDomain = newEnv.SUB_DOMAIN.trim();
            console.log('[Env] 📡 节点主公网域名/IP已热更新:', siteSettings.subDomain);
        }

        if (newEnv.IP_REGISTER_COOLDOWN_SEC !== undefined) {
            siteSettings.ipRegisterCooldownSec = Math.max(0, parseInt(newEnv.IP_REGISTER_COOLDOWN_SEC, 10) || 0);
            console.log('[Env] 🛡️ 单 IP 注册冷却时间已热重载:', siteSettings.ipRegisterCooldownSec, '秒');
        }

                if (newEnv.SUBAPI !== undefined) {
            siteSettings.subApi = newEnv.SUBAPI.trim();
            console.log('[Env] 🔄 订阅转换后端已热更新:', siteSettings.subApi);
        }
        if (newEnv.SUBCONFIG !== undefined) {
            siteSettings.subConfig = newEnv.SUBCONFIG.trim();
        }
        if (newEnv.IP_DAILY_REGISTER_LIMIT !== undefined) {
            siteSettings.ipDailyRegisterLimit = Math.max(0, parseInt(newEnv.IP_DAILY_REGISTER_LIMIT, 10) || 0);
            console.log('[Env] 🛡️ 单 IP 每日注册上限已热重载:', siteSettings.ipDailyRegisterLimit, '个');
        }

        if (newEnv.ENABLE_ECH !== undefined) {
            siteSettings.enableECH = newEnv.ENABLE_ECH.trim() === 'true';
            console.log('[Env] 🛡️ ECH 开关已热更新:', siteSettings.enableECH);
        }
        if (newEnv.ECH_SNI !== undefined) {
            siteSettings.echSni = newEnv.ECH_SNI.trim();
            console.log('[Env] 🛡️ ECH SNI 已热更新:', siteSettings.echSni);
        }
        if (newEnv.ECH_DNS !== undefined) {
            siteSettings.echDns = newEnv.ECH_DNS.trim();
            console.log('[Env] 🛡️ ECH DoH 服务器已热更新:', siteSettings.echDns);
        }
        if (newEnv.CLIENT_FINGERPRINT !== undefined) {
            siteSettings.clientFingerprint = newEnv.CLIENT_FINGERPRINT.trim();
            console.log('[Env] 🛡️ 客户端混淆指纹已热更新:', siteSettings.clientFingerprint);
        }
    } catch (e) {
        console.error('[Env] 热重载异常:', e.message);
    }
}

// 监听父目录，原子替换或首次写入 .env 后仍能继续收取事件。
try {
    fs.watch(BASE_DIR, { persistent: false }, (_event, filename) => {
        if (filename && filename !== path.basename(ENV_FILE)) return;
        clearTimeout(envWatchDebounce);
        envWatchDebounce = setTimeout(reloadEnvHot, 500);
    });
} catch (err) {
    console.error('[Env] 无法监听配置:', err.code || 'unknown');
}

function getEnv(key, defVal = '') {
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
    if (initialEnv[key] !== undefined && initialEnv[key] !== '') return initialEnv[key];
    return defVal;
}

// VPS 端口与 TLS 证书配置
const PORT = parseInt(process.env.PORT || process.env.SERVER_PORT || initialEnv.PORT || initialEnv.SERVER_PORT || '80', 10);
const TLS_PORT = parseInt(process.env.TLS_PORT || initialEnv.TLS_PORT || '443', 10);
let CERT_PATH = getEnv('CERT_PATH', '');
let KEY_PATH = getEnv('KEY_PATH', '');

// 严格遵循 Fail-Closed 安全熔断铁律：严禁硬编码默认密码兜底
let ADMIN_PASSWORD = initialEnv.ADMIN_PASSWORD || getEnv('ADMIN_PASSWORD', '');
let passwordSetupRequired = !ADMIN_PASSWORD;
const setupRate = { failures: 0, until: 0 };
const adminLoginLimiter = {
    blocked() {
        if (Date.now() >= setupRate.until) setupRate.failures = 0;
        return setupRate.failures >= 8;
    },
    fail() { setupRate.failures++; setupRate.until = Date.now() + 900000; },
    clear() { setupRate.failures = 0; }
};
function cookieOptions(maxAge, req) {
    const secure = Boolean(req.socket.encrypted || process.env.NODE_ENV === 'production' ||
        initialEnv.ARGO_DOMAIN || initialEnv.SUB_DOMAIN && /^https:\/\//i.test(initialEnv.SUB_DOMAIN));
    return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

// ==========================================
// 2.2 服务器公网 IP 与真实地理位置探测引擎 (GeoIP)
// ==========================================
let serverGeo = {
    ip: '',
    countryCode: '',
    country: '',
    city: '',
    flag: '🌐',
    isp: ''
};

function getFlagEmoji(countryCode) {
    if (!countryCode || countryCode.length !== 2) return '🌐';
    const codePoints = countryCode
        .toUpperCase()
        .split('')
        .map(char => 127397 + char.charCodeAt(0));
    return String.fromCodePoint(...codePoints);
}

// 自动将国家代码转为地道中文 (Node.js 原生国际化标准，零硬编码字典)
function getRegionChineseName(countryCode) {
    if (!countryCode) return '';
    try {
        const regionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
        return regionNames.of(countryCode.toUpperCase()) || '';
    } catch (_) {
        return '';
    }
}

// 提取友好的服务器归属国家与地区标题 (绝不硬编码 VPS-Tunnel)
function getServerGeoTitle() {
    let parts = [];
    if (serverGeo.country) parts.push(serverGeo.country);
    if (serverGeo.city && serverGeo.city !== serverGeo.country) {
        const cleanCity = serverGeo.city.replace(/特别市|直辖市|市$/g, '') || serverGeo.city;
        parts.push(cleanCity);
    }
    const loc = parts.join('·');
    const flag = (serverGeo.flag && serverGeo.flag !== '🌐') ? serverGeo.flag + ' ' : '';
    if (loc) return `${flag}${loc}`;
    return '海外节点';
}

// 常见城市中文映射（ipinfo 只给英文城市名，补中文便于显示具体地区）
const CITY_ZH = {
    'Karlsruhe': '卡尔斯鲁厄', 'Frankfurt': '法兰克福', 'Frankfurt am Main': '法兰克福',
    'Berlin': '柏林', 'Munich': '慕尼黑', 'München': '慕尼黑', 'Hamburg': '汉堡',
    'Düsseldorf': '杜塞尔多夫', 'Singapore': '新加坡', 'Tokyo': '东京', 'Osaka': '大阪',
    'Seoul': '首尔', 'New York': '纽约', 'Los Angeles': '洛杉矶', 'Phoenix': '凤凰城',
    'San Jose': '圣何塞', 'London': '伦敦', 'Paris': '巴黎', 'Mumbai': '孟买',
    'Hong Kong': '中国香港', 'Taipei': '中国台湾'
};

function applyServerGeo(payload, label) {
    const ip = payload.query || payload.ip || '';
    const code = payload.countryCode || payload.country_code || payload.country || '';
    const cc = /^[A-Za-z]{2}$/.test(code) ? code.toUpperCase() : '';
    const countryZh = payload.country && !/^[A-Za-z]{2}$/.test(payload.country)
        ? payload.country : (getRegionChineseName(cc) || '');
    if (!ip || !countryZh) return false;
    serverGeo.ip = ip;
    serverGeo.countryCode = cc;
    serverGeo.flag = getFlagEmoji(cc);
    serverGeo.country = countryZh;
    if (cc === 'TW') { serverGeo.country = '中国台湾'; serverGeo.flag = '🇨🇳'; }
    const rawCity = payload.city || '';
    serverGeo.city = CITY_ZH[rawCity] || rawCity;
    serverGeo.isp = payload.isp || payload.org || '';
    console.log(`[GeoIP] 🌐 自动探测服务器公网身份 (${label}): ${serverGeo.flag} ${serverGeo.country}·${serverGeo.city || '-'} (IP: ${serverGeo.ip})`);
    if (!siteSettings.subDomain || isPlaceholderDomain(siteSettings.subDomain)) {
        siteSettings.subDomain = serverGeo.ip;
        console.log(`[GeoIP] ⚡ 自动应用公网 IP 为节点直连地址: ${serverGeo.ip}`);
    }
    return true;
}

function fetchGeoOnce(url, label, timeoutMs = 6000) {
    return new Promise(resolve => {
        let done = false;
        const finish = ok => { if (!done) { done = true; resolve(ok); } };
        let client;
        try {
            const lib = url.startsWith('https:') ? require('https') : require('http');
            const req = lib.get(url, { timeout: timeoutMs }, res => {
                let data = '';
                res.on('data', chunk => {
                    data += chunk;
                    if (data.length > 65536) req.destroy();
                });
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data);
                        if (json.status === 'success' || json.success === true || json.ip) {
                            finish(applyServerGeo(json, label));
                            return;
                        }
                    } catch (_) {}
                    finish(false);
                });
            });
            req.on('error', () => finish(false));
            req.on('timeout', () => { req.destroy(); finish(false); });
        } catch (_) { finish(false); }
    });
}

async function autoDetectServerGeo() {
    // 优先 HTTPS（共享主机常封 80 出站），按序回退，全部失败才显示「海外节点」
    const sources = [
        ['http://ip-api.com/json/?lang=zh-CN&fields=status,country,countryCode,city,query,isp', 'ip-api'],
        ['https://ipinfo.io/json', 'ipinfo-https'],
        ['https://ipwho.is/', 'ipwho-https']
    ];
    for (const [url, label] of sources) {
        if (await fetchGeoOnce(url, label)) return;
    }
}

// 占位符域名识别与有效 Host 提取引擎
function isPlaceholderDomain(d) {
    if (!d) return true;
    const lower = d.trim().toLowerCase();
    return lower.includes('example.com') || lower.includes('example.org') || lower === 'localhost' || lower === '127.0.0.1';
}

function getEffectiveHost() {
    const raw = (siteSettings.subDomain || '').trim();
    if (isPlaceholderDomain(raw)) {
        return serverGeo.ip || initialEnv.SERVER_IP || '127.0.0.1';
    }
    return raw;
}

// 启动即刻异步触发自动探测
setTimeout(() => { autoDetectServerGeo(); }, 100);

// ==========================================
// 3. 运营配置与三网优选池持久化
// ==========================================

// ==========================================
// 🚀 ECH (Encrypted Client Hello) RFC 1035 / RFC 8484 DNS Type 65 Wire-Format 权威解析引擎
// ==========================================
const echMemoryCache = new Map(); // sni -> { pem, expiresAt }

async function getCachedECH(sni = 'cloudflare-ech.com', dnsUrl = 'https://dns.alidns.com/dns-query') {
    const cacheKey = `${sni}@${dnsUrl}`;
    const now = Date.now();
    const cached = echMemoryCache.get(cacheKey);
    if (cached && cached.expiresAt > now && cached.pem) {
        return cached.pem;
    }

    try {
        const labels = sni.split('.');
        const qnameParts = [];
        for (const l of labels) {
            const buf = Buffer.from(l, 'utf8');
            qnameParts.push(Buffer.from([buf.length]), buf);
        }
        qnameParts.push(Buffer.from([0]));
        const qname = Buffer.concat(qnameParts);

        // Header: 12 bytes, ID: random, Flags: 0x0100 (RD=1), QDCOUNT: 1
        const id = Math.floor(Math.random() * 65535);
        const header = Buffer.alloc(12);
        header.writeUInt16BE(id, 0);
        header.writeUInt16BE(0x0100, 2);
        header.writeUInt16BE(1, 4);

        // Question: qname + QTYPE(65) + QCLASS(1)
        const qtail = Buffer.alloc(4);
        qtail.writeUInt16BE(65, 0); // Type 65 (HTTPS)
        qtail.writeUInt16BE(1, 2);  // Class 1 (IN)
        const dnsMsg = Buffer.concat([header, qname, qtail]);

        const parsedDns = url.parse(dnsUrl);
        const httpModule = parsedDns.protocol === 'http:' ? http : https;
        const options = {
            hostname: parsedDns.hostname,
            port: parsedDns.port || (parsedDns.protocol === 'http:' ? 80 : 443),
            path: parsedDns.path,
            method: 'POST',
            headers: {
                'Content-Type': 'application/dns-message',
                'Accept': 'application/dns-message',
                'Content-Length': dnsMsg.length
            },
            timeout: 2500
        };

        const resBuf = await new Promise((resolve, reject) => {
            const req = httpModule.request(options, (res) => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return reject(new Error('DoH status ' + res.statusCode));
                }
                const chunks = [];
                res.on('data', d => chunks.push(d));
                res.on('end', () => resolve(Buffer.concat(chunks)));
            });
            req.on('timeout', () => { req.destroy(); reject(new Error('DoH timeout')); });
            req.on('error', reject);
            req.write(dnsMsg);
            req.end();
        });

        if (resBuf.length >= 12) {
            const qdcount = resBuf.readUInt16BE(4);
            const ancount = resBuf.readUInt16BE(6);

            let p = 12;
            // Skip Question Section
            for (let i = 0; i < qdcount; i++) {
                while (p < resBuf.length) {
                    const len = resBuf[p++];
                    if (len === 0) break;
                    if ((len & 0xc0) === 0xc0) { p++; break; }
                    p += len;
                }
                p += 4;
            }

            // Parse Answer Section
            for (let i = 0; i < ancount && p < resBuf.length; i++) {
                if ((resBuf[p] & 0xc0) === 0xc0) {
                    p += 2;
                } else {
                    while (p < resBuf.length && resBuf[p] !== 0) {
                        p += resBuf[p] + 1;
                    }
                    p++;
                }
                if (p + 10 > resBuf.length) break;
                const rtype = resBuf.readUInt16BE(p);
                p += 8;
                const rdlen = resBuf.readUInt16BE(p);
                p += 2;

                if (rtype === 65 && p + rdlen <= resBuf.length) {
                    const rdata = resBuf.subarray(p, p + rdlen);
                    let np = 2; // Priority
                    while (np < rdata.length && rdata[np] !== 0) {
                        if ((rdata[np] & 0xc0) === 0xc0) { np += 2; break; }
                        np += rdata[np] + 1;
                    }
                    if (np < rdata.length && rdata[np] === 0) np++;

                    // SvcParams
                    while (np + 4 <= rdata.length) {
                        const key = rdata.readUInt16BE(np);
                        const valLen = rdata.readUInt16BE(np + 2);
                        np += 4;
                        if (key === 5 && np + valLen <= rdata.length) { // key 5 = ech
                            const echBytes = rdata.subarray(np, np + valLen);
                            const b64 = echBytes.toString('base64');
                            const pem = `-----BEGIN ECH CONFIGS-----\n${b64}\n-----END ECH CONFIGS-----`;
                            echMemoryCache.set(cacheKey, { pem, expiresAt: now + 30 * 60 * 1000 });
                            return pem;
                        }
                        np += valLen;
                    }
                }
                p += rdlen;
            }
        }
    } catch (e) {
        if (cached && cached.pem) return cached.pem;
    }
    return null;
}

// 把节点里的 ECH DNS 查询表达式预解析成 PEM（复用 getCachedECH 的缓存），
// 使 sub_converter 的 compatibility 放行 ECH 节点（否则会被误判为不兼容而过滤）。
async function prepareNodesEch(nodes) {
    const out = nodes.map(n => ({ ...n }));
    const tasks = [];
    for (const n of out) {
        if (!n.echConfigList || typeof n.echConfigList !== 'string') continue;
        if (!/^(?:[a-zA-Z0-9.-]+\+)?(?:https|udp|h2c):\/\//.test(n.echConfigList)) continue; // 只处理 DNS 查询表达式
        const expr = subConverter.parseEch(n.echConfigList);
        if (!expr || !expr.resolver) continue;
        const queryName = expr.queryName || n.sni || 'cloudflare-ech.com';
        // 用站点配置的 DoH 端点解析（已知可用），queryName 取表达式里的查询域名
        tasks.push((async () => {
            const pem = await getCachedECH(queryName, siteSettings.echDns || 'https://dns.alidns.com/dns-query');
            if (pem) { n.echConfigList = pem; n.echEnabled = true; }
            else { n.echResolutionFailed = true; n.echConfigList = ''; n.echEnabled = false; }
        })());
    }
    if (tasks.length) await Promise.allSettled(tasks);
    return out;
}

function patchClashWithECH(yamlStr, echSni = 'cloudflare-ech.com', echDns = 'https://dns.alidns.com/dns-query', fp = 'chrome', targetHost = '') {
    try {
        let content = yamlStr;
        const hostEntry = targetHost ? `    "${targetHost}":\n      - ${echDns}\n` : '';
        const policySnippet = `${hostEntry}    "${echSni}":\n      - ${echDns}`;

        if (/^\s{2}nameserver-policy:\s*(?:\n|$)/m.test(content)) {
            content = content.replace(/^(\s{2}nameserver-policy:\s*\n)/m, `$1${policySnippet}\n`);
        } else if (/^dns:\s*$/m.test(content)) {
            content = content.replace(/^dns:\s*$/m, `dns:\n  nameserver-policy:\n${policySnippet}`);
        } else if (!/^dns:\s*(?:\n|$)/m.test(content)) {
            content = `dns:\n  enable: true\n  nameserver-policy:\n${policySnippet}\n` + content;
        }

        const lines = content.split('\n');
        const newLines = [];
        let inProxies = false;
        let currentProxyLines = [];
        let baseIndent = 2;

        const flushProxy = () => {
            if (currentProxyLines.length === 0) return;
            const fullBlock = currentProxyLines.join('\n');
            const isTls = /tls:\s*true/i.test(fullBlock);
            if (isTls) {
                let hasFp = false;
                for (let i = 0; i < currentProxyLines.length; i++) {
                    if (/^\s*client-fingerprint:/i.test(currentProxyLines[i])) {
                        currentProxyLines[i] = currentProxyLines[i].replace(/client-fingerprint:\s*.*/, `client-fingerprint: ${fp}`);
                        hasFp = true;
                        break;
                    }
                }
                if (!hasFp) {
                    const indent = ' '.repeat(baseIndent + 2);
                    currentProxyLines.push(`${indent}client-fingerprint: ${fp}`);
                }

                if (!/ech-opts:/i.test(fullBlock)) {
                    const indent = ' '.repeat(baseIndent + 2);
                    currentProxyLines.push(`${indent}ech-opts:`);
                    currentProxyLines.push(`${indent}  enable: true`);
                    currentProxyLines.push(`${indent}  query-server-name: ${echSni}`);
                }
            }
            newLines.push(...currentProxyLines);
            currentProxyLines = [];
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();

            if (/^proxies:\s*$/i.test(trimmed)) {
                inProxies = true;
                newLines.push(line);
                continue;
            }

            if (inProxies && /^[a-zA-Z0-9_-]+:\s*$/i.test(trimmed) && !trimmed.startsWith('-')) {
                flushProxy();
                inProxies = false;
                newLines.push(line);
                continue;
            }

            if (inProxies) {
                if (trimmed.startsWith('- name:')) {
                    flushProxy();
                    baseIndent = line.search(/\S/);
                    currentProxyLines.push(line);
                } else if (currentProxyLines.length > 0) {
                    currentProxyLines.push(line);
                } else {
                    newLines.push(line);
                }
            } else {
                newLines.push(line);
            }
        }
        flushProxy();

        return newLines.join('\n');
    } catch (e) {
        return yamlStr;
    }
}

function patchSingboxWithECH(jsonStr, echPem, fp = 'chrome') {
    try {
        const obj = JSON.parse(jsonStr);
        if (Array.isArray(obj.outbounds)) {
            obj.outbounds.forEach(out => {
                if (out && out.tls && out.tls.enabled !== false) {
                    out.tls.utls = {
                        enabled: true,
                        fingerprint: fp
                    };
                    if (echPem) {
                        out.tls.ech = {
                            enabled: true,
                            config: echPem
                        };
                    }
                }
            });
        }
        return JSON.stringify(obj, null, 2);
    } catch (e) {
        return jsonStr;
    }
}

const DEFAULT_SETTINGS = {
    allowRegister: getEnv('DEFAULT_ALLOW_REGISTER', 'false') === 'true',
    defaultDays: parseInt(getEnv('DEFAULT_DAYS', '365'), 10),
    defaultTrafficGB: parseInt(getEnv('DEFAULT_TRAFFIC_GB', '100'), 10),
    ipRegisterCooldownSec: parseInt(getEnv('IP_REGISTER_COOLDOWN_SEC', '60'), 10), // 单 IP 注册冷却时间 (秒)
    ipDailyRegisterLimit: parseInt(getEnv('IP_DAILY_REGISTER_LIMIT', '3'), 10),     // 单 IP 24小时注册配额上限 (个)
    subApi: getEnv('SUBAPI', 'local'), // 订阅转换服务: local(本地原生零外传引擎) 或 https://api.v1.mk 等公网Subconverter
    subConfig: getEnv('SUBCONFIG', 'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/config/ACL4SSR_Online.ini'),
    subDomain: getEnv('SUB_DOMAIN', ''),
    argoToken: effectiveToken(initialEnv, process.env, normalizeArgoToken),
    argoDomain: getEnv('ARGO_DOMAIN', ''),

    // 🚀 ECH 全局安全防探测与客户端混淆指纹
    enableECH: getEnv('ENABLE_ECH', 'true') === 'true',
    echSni: getEnv('ECH_SNI', 'cloudflare-ech.com'),
    echDns: getEnv('ECH_DNS', 'https://dns.alidns.com/dns-query'),
    clientFingerprint: getEnv('CLIENT_FINGERPRINT', 'chrome'),

    // 原生端口直连节点开关 (默认关闭防被墙，按需开启)
    enableDirectNode: false,

    // 微测网三网优选独立开关 (彻底无 AWS)
    enableOptOfficial: true,
    enableOptCT: true,
    enableOptCU: true,
    enableOptCM: true,
    autoSyncWetest: true,

    // 🚀 自定义批量优选域名池 (支持纯域名、域名#备注、域名:端口#备注、域名:端口)
    // 默认开启并内置一批优选域名；管理员可在后台随时增删或关闭
    enableCustomDomains: true,
    customDomainsText: [
        'www.visa.comshopify.com',
        'www.shopify.com',
        'www.digitalocean.com',
        'icook.tw',
        'icook.hk',
        'ip.sb',
        'forum.gamer.com.tw',
        'saas.sin.fan',
        'www.web.com',
        'www.visa.com.sg'
    ].join('\n'),

    // 🚀 CM佬 Cloudflare 三网优选订阅器 (cf.090227.xyz)
    enableOptCMApi: true,
    cmApiCountCT: 6,
    cmApiCountCU: 8,
    cmApiCountCM: 8,
    cmApiSyncTime: '未同步',
    cmNodes: {
        ct: [],
        cu: [],
        cm: []
    },

    // 各运营商覆盖首选 IP
    optOfficialIp: '',
    optCTIp: '104.25.18.145',
    optCUIp: '104.19.152.130',
    optCMIp: '104.21.90.61',

    // 优选池缓存
    wetestSyncTime: '未同步',
    cfNodes: {
        official: [
            { ip: "104.16.132.229", colo: "HKG", rtt: 37 },
            { ip: "104.16.133.229", colo: "HKG", rtt: 38 },
            { ip: "172.67.182.190", colo: "HKG", rtt: 39 }
        ],
        ct: [
            { ip: "104.25.18.145", colo: "FRA", rtt: 168 },
            { ip: "104.25.19.145", colo: "LAX", rtt: 182 },
            { ip: "104.22.40.145", colo: "SJC", rtt: 185 }
        ],
        cu: [
            { ip: "104.19.152.130", colo: "SJC", rtt: 130 },
            { ip: "104.19.153.130", colo: "SJC", rtt: 135 },
            { ip: "104.18.33.111", colo: "LAX", rtt: 142 }
        ],
        cm: [
            { ip: "104.21.90.61", colo: "HKG", rtt: 48 },
            { ip: "104.21.91.61", colo: "HKG", rtt: 52 },
            { ip: "172.67.170.88", colo: "HKG", rtt: 56 }
        ]
    }
};

let siteSettings = Object.assign({}, DEFAULT_SETTINGS);
if (fs.existsSync(SETTINGS_FILE)) {
    try {
        const loaded = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        siteSettings = Object.assign({}, DEFAULT_SETTINGS, loaded);
    } catch (e) {
        console.error('[Settings] 读取 settings.json 异常，使用默认配置:', e.message);
    }
}

// 隧道凭据只来自部署环境或 .env，旧 settings.json 中的副本不得覆盖。
siteSettings.argoToken = DEFAULT_SETTINGS.argoToken;
for (const [envKey, field] of [['SUB_DOMAIN', 'subDomain'], ['ARGO_DOMAIN', 'argoDomain']]) {
    if (Object.hasOwn(initialEnv, envKey)) siteSettings[field] = initialEnv[envKey];
}

function publicSettings() {
    const { argoToken, ...visible } = siteSettings;
    return { ...visible, argoTokenConfigured: Boolean(argoToken) };
}

function saveSettings() {
    try {
        const tmp = SETTINGS_FILE + '.tmp.' + Date.now();
        const { argoToken, ...settingsToSave } = siteSettings;
        fs.writeFileSync(tmp, JSON.stringify(settingsToSave, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, SETTINGS_FILE);
    } catch (e) {
        console.error('[Settings] 保存 settings.json 失败:', e.message);
    }
}

// ==========================================
// 4. 用户账号库与 0 毫秒定向连接池控制
// ==========================================
let users = new Map(); // uuid -> userObject

// 活跃套接字映射表：uuid -> Set<{ clientSocket, targetSocket, wsStream }>
const activeConnections = new Map();

function loadUsers() {
    users.clear();
    if (fs.existsSync(USERS_FILE)) {
        try {
            const raw = JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
            if (Array.isArray(raw)) {
                raw.forEach(u => { if (u && u.uuid) users.set(u.uuid, u); });
            } else if (typeof raw === 'object' && raw !== null) {
                Object.values(raw).forEach(u => { if (u && u.uuid) users.set(u.uuid, u); });
            }
        } catch (e) {
            console.error('[Users] 读取 users.json 异常:', e.message);
        }
    }
}

let isUsersDirty = false;
let isSavingUsers = false;

function markUsersDirty() {
    isUsersDirty = true;
}

async function saveUsersAsync() {
    if (!isUsersDirty || isSavingUsers) return;
    isSavingUsers = true;
    try {
        const arr = Array.from(users.values());
        const jsonStr = JSON.stringify(arr);
        const tmp = USERS_FILE + '.tmp.' + Date.now();
        await fs.promises.writeFile(tmp, jsonStr, 'utf-8');
        await fs.promises.rename(tmp, USERS_FILE);
        isUsersDirty = false;
    } catch (e) {
        console.error('[Users] 异步保存 users.json 失败:', e.message);
    } finally {
        isSavingUsers = false;
    }
}

function saveUsers() {
    try {
        const arr = Array.from(users.values());
        const tmp = USERS_FILE + '.tmp.' + Date.now();
        fs.writeFileSync(tmp, JSON.stringify(arr), 'utf-8');
        fs.renameSync(tmp, USERS_FILE);
        isUsersDirty = false;
    } catch (e) {
        console.error('[Users] 同步保存 users.json 失败:', e.message);
    }
}

loadUsers();

/**
 * 核心特性：0 毫秒定向掐断用户所有活跃长连接！
 * @param {string} uuid 用户 UUID
 * @param {string} reason 断开原因
 */
function disconnectUser(uuid, reason = '管理指令即时熔断') {
    const conns = activeConnections.get(uuid);
    if (!conns || conns.size === 0) return 0;
    const count = conns.size;
    console.log(`[Pipeline] ⚡ 正在为用户 ${uuid} 定向掐断 ${count} 个活跃长连接 (原因: ${reason})...`);
    conns.forEach(item => {
        try {
            if (item.clientSocket && !item.clientSocket.destroyed) {
                item.clientSocket.destroy();
            }
            if (item.targetSocket && !item.targetSocket.destroyed) {
                item.targetSocket.destroy();
            }
        } catch (_) {}
    });
    activeConnections.delete(uuid);
    return count;
}

/**
 * 🚀 连接池单次原子注册与 180 秒空闲自毁看门狗引擎
 * 维护活跃连接上下文，具备最后活跃时间戳追踪与超时自动回收能力
 */
let totalZombieReclaimed = 0;

function registerUserConnection(uuid, clientSocket) {
    if (!activeConnections.has(uuid)) {
        activeConnections.set(uuid, new Set());
    }
    const item = { clientSocket, targetSocket: null, lastActive: Date.now() };
    const userConns = activeConnections.get(uuid);
    userConns.add(item);

    const cleanup = () => {
        userConns.delete(item);
        if (userConns.size === 0) activeConnections.delete(uuid);
    };
    clientSocket.once('close', cleanup);
    clientSocket.once('error', cleanup);
    return item;
}

function bindTargetSocket(item, targetSocket) {
    if (!item || !targetSocket) return;
    item.targetSocket = targetSocket;
    item.lastActive = Date.now();
    const cleanup = () => {
        try {
            if (item.clientSocket && !item.clientSocket.destroyed) {
                item.clientSocket.destroy();
            }
        } catch (_) {}
    };
    targetSocket.once('close', cleanup);
    targetSocket.once('error', cleanup);
}

// 🚀 全局闲置连接自毁看门狗: 每 30 秒巡检一次，超过 180 秒无数据交换的僵尸连接立即主动销毁回收
setInterval(() => {
    const now = Date.now();
    const IDLE_LIMIT = 180 * 1000;
    for (const [uuid, set] of activeConnections.entries()) {
        for (const item of set) {
            if (now - (item.lastActive || 0) > IDLE_LIMIT) {
                totalZombieReclaimed++;
                try { if (item.clientSocket && !item.clientSocket.destroyed) item.clientSocket.destroy(); } catch (_) {}
                try { if (item.targetSocket && !item.targetSocket.destroyed) item.targetSocket.destroy(); } catch (_) {}
                set.delete(item);
            }
        }
        if (set.size === 0) activeConnections.delete(uuid);
    }
}, 30000).unref();

// ==========================================
// 5. 微测网 (Wetest.vip) 异步抓取引擎 (仅 CF)
// ==========================================
function fetchJsonUrl(reqUrl, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        try {
            const parsed = new url.URL(reqUrl);
            const client = parsed.protocol === 'https:' ? require('https') : require('http');
            const req = client.get(reqUrl, { timeout: timeoutMs }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const parsedJson = JSON.parse(data);
                        resolve(parsedJson);
                    } catch (e) {
                        reject(new Error(`JSON 解析失败: ${e.message}`));
                    }
                });
            });
            req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
            req.on('error', err => reject(err));
        } catch (e) {
            reject(e);
        }
    });
}

function normalizeWetestItemList(rawList) {
    if (!Array.isArray(rawList)) return [];
    return rawList.map(item => {
        let ip = '', colo = '', rtt = 0;
        if (typeof item === 'string') {
            ip = item.trim();
        } else if (item && typeof item === 'object') {
            ip = (item.ip || item.node || '').trim();
            colo = (item.colo || item.datacenter || item.city || '').toUpperCase();
            rtt = parseInt(item.rtt_avg || item.rtt || item.ping || item.latency || 0, 10);
        }
        return { ip, colo, rtt };
    }).filter(x => x.ip && /^[\d\.]+$/.test(x.ip));
}

let isFetchingWetest = false;
let lastWetestFetchTime = 0;

async function fetchWetestCleanIps(force = false) {
    const now = Date.now();
    if (isFetchingWetest) {
        console.log('[Wetest] ⏳ 已有任务正在拉取中，复用现有请求，杜绝并发轰炸 CPU');
        return { success: true, settings: publicSettings() };
    }
    // 3 分钟防抖冷却 (除非 force=true 强制刷新)
    if (!force && lastWetestFetchTime > 0 && (now - lastWetestFetchTime < 180000)) {
        console.log('[Wetest] ⚡ 距离上次拉取未满 3 分钟，直接复用内存优选池，保护系统 CPU');
        return { success: true, settings: publicSettings() };
    }
    isFetchingWetest = true;
    lastWetestFetchTime = now;
    console.log('[Wetest] 开始从微测网全量动态拉取三网 Cloudflare 优选 IP (不含 AWS)...');
    const cfUrl = 'https://www.wetest.vip/api/cf2dns/get_cloudflare_ip?key=o1zrmHAF&type=v4';
    try {
        const cfRes = await fetchJsonUrl(cfUrl, 10000);
        if (cfRes && (cfRes.code === 200 || cfRes.status === 'success' || cfRes.info)) {
            const rawData = cfRes.data || cfRes.info || {};
            const cleanCT = normalizeWetestItemList(rawData.CT || rawData.ct || rawData.dx || rawData.telecom);
            const cleanCU = normalizeWetestItemList(rawData.CU || rawData.cu || rawData.lt || rawData.unicom);
            const cleanCM = normalizeWetestItemList(rawData.CM || rawData.cm || rawData.yd || rawData.mobile);
            const cleanCN = normalizeWetestItemList(rawData.CN || rawData.cn || rawData.all || rawData.anycast || []);

            const sortByRtt = (list) => list.sort((a, b) => (a.rtt || 999) - (b.rtt || 999));

            // 有多少抓多少！全量保留微测网抓取到的所有合格 IP，彻底解除人为数量限制
            if (cleanCT.length > 0) siteSettings.cfNodes.ct = sortByRtt(cleanCT);
            if (cleanCU.length > 0) siteSettings.cfNodes.cu = sortByRtt(cleanCU);
            if (cleanCM.length > 0) siteSettings.cfNodes.cm = sortByRtt(cleanCM);
            if (cleanCN.length > 0) siteSettings.cfNodes.official = sortByRtt(cleanCN);

            siteSettings.wetestSyncTime = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
            saveSettings();
            console.log(`[Wetest] ✅ 微测网三网 IP 抓取成功！CT:${siteSettings.cfNodes.ct.length}, CU:${siteSettings.cfNodes.cu.length}, CM:${siteSettings.cfNodes.cm.length}`);
            return { success: true, settings: publicSettings() };
        } else {
            throw new Error(cfRes ? (cfRes.msg || cfRes.message || 'API 结构异常') : '返回为空');
        }
    } catch (e) {
        console.error('[Wetest] ❌ 抓取失败:', e.message);
        return { success: false, error: e.message };
    } finally { isFetchingWetest = false; }
}

// 启动 3 秒后全自动静默执行微测网首轮优选 IP 同步，开箱即用，免手动点击
setTimeout(() => {
    if (siteSettings.autoSyncWetest !== false) {
        console.log('[Wetest] 🚀 服务启动就绪，正在全自动触发微测网首轮优选 IP 抓取...');
        fetchWetestCleanIps(true);
    }
}, 3000);
setInterval(() => {
    if (siteSettings.autoSyncWetest !== false) {
        fetchWetestCleanIps(true);
    }
}, 30 * 60 * 1000);

// ==========================================
// 5.1 🚀 CM佬三网优选 (cf.090227.xyz) 异步拉取引擎
// ==========================================
function parseCmApiLines(text) {
    if (!text || typeof text !== 'string') return [];
    return text.split(/\r?\n/).map(line => {
        let trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
        let hostPart = trimmed;
        const hashIdx = trimmed.indexOf('#');
        if (hashIdx !== -1) {
            hostPart = trimmed.substring(0, hashIdx).trim();
        }
        if (!hostPart) return null;
        let ip = hostPart;
        let port = 443;
        const colonIdx = hostPart.lastIndexOf(':');
        if (colonIdx !== -1 && !hostPart.endsWith(']')) {
            const p = parseInt(hostPart.substring(colonIdx + 1), 10);
            if (!isNaN(p) && p > 0 && p <= 65535) {
                port = p;
                ip = hostPart.substring(0, colonIdx).trim();
            }
        }
        if (!ip || !/^[\d\.]+$/.test(ip)) return null;
        return { ip, port };
    }).filter(Boolean);
}

let isFetchingCm = false;
let lastCmFetchTime = 0;

async function fetchCmApiIps(force = false) {
    const now = Date.now();
    if (isFetchingCm) {
        console.log('[CMApi] ⏳ 已有任务正在拉取中，复用现有请求，杜绝并发轰炸 CPU');
        return { success: true, settings: publicSettings() };
    }
    // 3 分钟防抖冷却 (除非 force=true 强制刷新)
    if (!force && lastCmFetchTime > 0 && (now - lastCmFetchTime < 180000)) {
        console.log('[CMApi] ⚡ 距离上次拉取未满 3 分钟，直接复用内存优选池，保护系统 CPU');
        return { success: true, settings: publicSettings() };
    }
    isFetchingCm = true;
    lastCmFetchTime = now;
    console.log('[CMApi] 开始从 cf.090227.xyz 动态拉取三网优选 IP...');
    const ctCount = Math.max(1, parseInt(siteSettings.cmApiCountCT, 10) || 6);
    const cuCount = Math.max(1, parseInt(siteSettings.cmApiCountCU, 10) || 8);
    const cmCount = Math.max(1, parseInt(siteSettings.cmApiCountCM, 10) || 8);

    const ctUrl = `https://cf.090227.xyz/ct?ips=${ctCount}`;
    const cuUrl = `https://cf.090227.xyz/cu?ips=${cuCount}`;
    const cmUrl = `https://cf.090227.xyz/cmcc?ips=${cmCount}`;

    try {
        const fetchText = (urlStr) => new Promise((resolve, reject) => {
            const parsed = new url.URL(urlStr);
            const client = parsed.protocol === 'https:' ? require('https') : require('http');
            const req = client.get(urlStr, { timeout: 10000, headers: { 'User-Agent': 'curl/7.88.1' } }, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => resolve(data));
            });
            req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
            req.on('error', err => reject(err));
        });

        const [ctText, cuText, cmText] = await Promise.allSettled([
            fetchText(ctUrl),
            fetchText(cuUrl),
            fetchText(cmUrl)
        ]);

        let updated = false;
        if (ctText.status === 'fulfilled') {
            const list = parseCmApiLines(ctText.value);
            if (list.length > 0) {
                siteSettings.cmNodes.ct = list;
                updated = true;
            }
        }
        if (cuText.status === 'fulfilled') {
            const list = parseCmApiLines(cuText.value);
            if (list.length > 0) {
                siteSettings.cmNodes.cu = list;
                updated = true;
            }
        }
        if (cmText.status === 'fulfilled') {
            const list = parseCmApiLines(cmText.value);
            if (list.length > 0) {
                siteSettings.cmNodes.cm = list;
                updated = true;
            }
        }

        if (updated) {
            siteSettings.cmApiSyncTime = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
            saveSettings();
            console.log(`[CMApi] ✅ CM佬三网 IP 抓取成功！CT:${siteSettings.cmNodes.ct.length}, CU:${siteSettings.cmNodes.cu.length}, CM:${siteSettings.cmNodes.cm.length}`);
            return { success: true, settings: publicSettings() };
        } else {
            throw new Error('未获取到有效的 IP 列表');
        }
    } catch (e) {
        console.error('[CMApi] ❌ 抓取失败:', e.message);
        return { success: false, error: e.message };
    } finally { isFetchingCm = false; }
}

// 启动 6 秒后全自动静默执行 CM佬首轮优选 IP 同步，开箱即用，免手动点击
setTimeout(() => {
    if (siteSettings.enableOptCMApi !== false) {
        console.log('[CMApi] 🚀 服务启动就绪，正在全自动触发 CM 优选 IP 首轮抓取...');
        fetchCmApiIps(true);
    }
}, 6000);
setInterval(() => {
    if (siteSettings.enableOptCMApi !== false) {
        fetchCmApiIps(true);
    }
}, 30 * 60 * 1000);

// ==========================================
// 6. 原生 RFC 6455 WebSocket 帧流解析与封包 (零拷贝极速转发引擎)
// ==========================================
/**
 * 🚀 零拷贝直传: 封装并直接向客户端 Socket 发送 Unmasked 二进制 WebSocket Frame
 * 引入 socket.cork() 聚合底层系统调用 (单次 writev 发送，减半 syscall，抹除碎片包)
 */
function sendWsBinary(socket, chunk) {
    const len = chunk.length;
    let header;
    if (len <= 125) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x82; // Fin=1, Opcode=2 (Binary)
        header[1] = len;  // Mask=0
    } else if (len <= 65535) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x82;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x82;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    // 连续写入内核发送缓冲区，通过 cork 合并为单次底层系统调用
    socket.cork();
    socket.write(header);
    const canWrite = socket.write(chunk);
    socket.uncork();
    return canWrite;
}

function createWsBinaryFrame(buffer) {
    const len = buffer.length;
    let header;
    if (len <= 125) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x82;
        header[1] = len;
    } else if (len <= 65535) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x82;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x82;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, buffer]);
}

/**
 * 🚀 原生极速 WebSocket 帧拆包流转换器
 * 核心优化：
 * 1. 消除冷启动与整帧数据的冗余 Buffer.concat
 * 2. 原地 32 位整型批量异或 (Fast 32-bit In-place Unmasking)，彻底消灭堆内存分配与垃圾回收
 */
class WsFrameDecoder {
    constructor(onPayload, onClose) {
        this.buffer = null;
        this.onPayload = onPayload;
        this.onClose = onClose;
    }

    push(chunk) {
        if (!this.buffer || this.buffer.length === 0) {
            this.buffer = chunk;
        } else {
            this.buffer = Buffer.concat([this.buffer, chunk]);
        }

        while (this.buffer && this.buffer.length >= 2) {
            const b0 = this.buffer[0];
            const b1 = this.buffer[1];
            const opcode = b0 & 0x0f;
            const isMasked = (b1 & 0x80) !== 0;
            let payloadLen = b1 & 0x7f;
            let offset = 2;

            if (opcode === 0x08) { // Close
                if (this.onClose) this.onClose();
                return;
            }

            if (payloadLen === 126) {
                if (this.buffer.length < 4) return;
                payloadLen = this.buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this.buffer.length < 10) return;
                payloadLen = Number(this.buffer.readBigUInt64BE(2));
                offset = 10;
            }

            const maskLen = isMasked ? 4 : 0;
            if (this.buffer.length < offset + maskLen + payloadLen) return;

            let maskKey = null;
            if (isMasked) {
                maskKey = this.buffer.subarray(offset, offset + 4);
                offset += 4;
            }

            const payload = this.buffer.subarray(offset, offset + payloadLen);
            this.buffer = this.buffer.subarray(offset + payloadLen);

            if (isMasked && maskKey) {
                // 🚀 原地 32 位整型批量异或 (In-place 32-bit XOR) 彻底消灭 Buffer.allocUnsafe
                const len = payload.length;
                const maskUInt32 = maskKey.readUInt32LE(0);
                let i = 0;
                const loopLimit = len - (len % 4);
                for (; i < loopLimit; i += 4) {
                    const val = payload.readUInt32LE(i);
                    payload.writeUInt32LE((val ^ maskUInt32) >>> 0, i);
                }
                for (; i < len; i++) {
                    payload[i] ^= maskKey[i % 4];
                }
                this.onPayload(payload);
            } else {
                this.onPayload(payload);
            }
        }
    }
}

// ==========================================
// 7. 原生 VLESS 协议解析与 TCP 出站透明代理
// ==========================================
function parseVlessHeader(buffer) {
    if (buffer.length < 24) return null;
    const version = buffer[0];
    // 🚀 零堆对象分配：通过预分配十六进制字节映射表解析 UUID
    const uuid = parseUuidFromBuffer(buffer, 1);

    let offset = 17;
    const addonLen = buffer[offset];
    offset += 1 + addonLen;

    const command = buffer[offset]; // 1 = TCP, 2 = UDP
    offset += 1;

    const port = buffer.readUInt16BE(offset);
    offset += 2;

    const addrType = buffer[offset];
    offset += 1;

    let address = '';
    if (addrType === 1) { // IPv4
        address = Array.from(buffer.subarray(offset, offset + 4)).join('.');
        offset += 4;
    } else if (addrType === 2) { // Domain
        const domainLen = buffer[offset];
        offset += 1;
        address = buffer.subarray(offset, offset + domainLen).toString('utf-8');
        offset += domainLen;
    } else if (addrType === 3) { // IPv6
        const parts = [];
        for (let i = 0; i < 16; i += 2) {
            parts.push(buffer.readUInt16BE(offset + i).toString(16));
        }
        address = parts.join(':');
        offset += 16;
    }

    const payload = buffer.subarray(offset);
    return { version, uuid, command, port, address, payload, headerLength: offset };
}

function handleVlessWebSocket(clientSocket, head) {
    let targetSocket = null;
    let targetConnected = false;
    let currentUser = null;
    let isHeaderProcessed = false;
    let connItem = null;
    const pendingPayloads = [];

    // 🚀 核心优化: 自适应套接字缓冲区与反压门禁 (根据硬件规格动态分配 16KB~64KB) 并禁用 Nagle 延迟
    try {
        clientSocket.setNoDelay(true);
        clientSocket.setKeepAlive(true, 30000);
        const hwm = governor.socketHighWaterMark;
        if (clientSocket._readableState) clientSocket._readableState.highWaterMark = hwm;
        if (clientSocket._writableState) clientSocket._writableState.highWaterMark = hwm;
    } catch (e) {}

    // 🚀 反压门禁检测: 当系统处于内存警戒状态或并发连接已达硬件极限时，拒止新长连接
    let totalOnlineConns = 0;
    activeConnections.forEach(set => totalOnlineConns += set.size);
    const gateCheck = governor.canAcceptConnection(totalOnlineConns);
    if (!gateCheck.allow) {
        console.warn(`[Governor] ⚡ 拒止新接入连接: ${gateCheck.reason} (当前活跃连接数: ${totalOnlineConns})`);
        clientSocket.destroy();
        return;
    }

    const decoder = new WsFrameDecoder(
        (data) => {
            if (!isHeaderProcessed) {
                isHeaderProcessed = true;
                const header = parseVlessHeader(data);
                if (!header) {
                    clientSocket.destroy();
                    return;
                }

                currentUser = users.get(header.uuid);
                if (!currentUser) {
                    console.log(`[Auth] ❌ 未知 UUID 请求已被拒: ${header.uuid}`);
                    clientSocket.destroy();
                    return;
                }
                if (!currentUser.enabled) {
                    console.log(`[Auth] 🚫 被封禁用户连接已被立即拒止: ${currentUser.username} (${currentUser.uuid})`);
                    clientSocket.destroy();
                    return;
                }
                if (Date.now() > currentUser.expireTime) {
                    console.log(`[Auth] ⏰ 到期用户连接已被拒止: ${currentUser.username}`);
                    clientSocket.destroy();
                    return;
                }
                if (currentUser.trafficUsed >= currentUser.trafficLimit) {
                    console.log(`[Auth] ⚠️ 流量超额用户已被熔断: ${currentUser.username}`);
                    clientSocket.destroy();
                    return;
                }

                // 🚀 单用户并发连接数自适应防护 (放宽至 64 连接，保障多线程测速与大文件下载跑满带宽)
                const userConns = activeConnections.get(currentUser.uuid);
                const maxUserConns = Math.min(64, Math.max(32, governor.maxTotalConnections || 64));
                if (userConns && userConns.size >= maxUserConns) {
                    console.warn(`[Governor] ⚠️ 用户 ${currentUser.username} 连接数已达单机并发上限 (${userConns.size}/${maxUserConns})，暂拒新连接以保护系统稳定性`);
                    clientSocket.destroy();
                    return;
                }

                // 🚀 单次原子注册进入活跃连接池 (彻底消灭重复包装对象与重复 Listener 挂载)
                connItem = registerUserConnection(currentUser.uuid, clientSocket);

                // 发送 VLESS 首帧握手成功响应: [version=0, addonLen=0]
                const vlessResp = Buffer.from([0x00, 0x00]);
                clientSocket.write(createWsBinaryFrame(vlessResp));

                // 🚀 建立出站 TCP 连接 (利用 64 线程 Libuv 极速原生并发解析，消除兼容性隐患)
                targetSocket = net.createConnection({
                    host: header.address,
                    port: header.port
                }, () => {
                    targetConnected = true;
                    // 双向绑定并联动释放
                    bindTargetSocket(connItem, targetSocket);

                    // 🚀 出站 Socket 极速模式: 禁用 Nagle 延迟，开启长连接探测与 64KB 高水位缓冲
                    try {
                        targetSocket.setNoDelay(true);
                        targetSocket.setKeepAlive(true, 30000);
                        const hwm = governor.socketHighWaterMark;
                        if (targetSocket._readableState) targetSocket._readableState.highWaterMark = hwm;
                        if (targetSocket._writableState) targetSocket._writableState.highWaterMark = hwm;
                    } catch (e) {}

                    // 180 秒双向空闲自毁机制防护，彻底终结极端网络抖动下的死悬挂连接
                    targetSocket.setTimeout(180000, () => {
                        totalZombieReclaimed++;
                        targetSocket.destroy();
                    });

                    if (header.payload && header.payload.length > 0) {
                        targetSocket.write(header.payload);
                        currentUser.trafficUsed += header.payload.length;
                        refreshIdleTimer();
                        markUsersDirty();
                    }
                    while (pendingPayloads.length > 0) {
                        const p = pendingPayloads.shift();
                        targetSocket.write(p);
                        currentUser.trafficUsed += p.length;
                        refreshIdleTimer();
                        markUsersDirty();
                    }
                });

                // 🚀 下行数据处理 (出站 -> 客户端)
                targetSocket.on('data', (chunk) => {
                    refreshIdleTimer();
                    if (currentUser) {
                        currentUser.trafficUsed += chunk.length;
                        markUsersDirty();
                        if (currentUser.trafficUsed >= currentUser.trafficLimit) {
                            disconnectUser(currentUser.uuid, '流量耗尽实时断流');
                            return;
                        }
                    }
                    // 零拷贝直传与背压
                    const canWrite = sendWsBinary(clientSocket, chunk);
                    if (!canWrite && targetSocket && !targetSocket.destroyed) {
                        targetSocket.pause();
                    }
                });

                // 🚀 下行背压恢复: 客户端缓冲区清空时，唤醒出站 socket
                clientSocket.on('drain', () => {
                    if (targetSocket && !targetSocket.destroyed) {
                        targetSocket.resume();
                    }
                });

                // 🚀 上行背压恢复: 出站 socket 缓冲区清空时，唤醒客户端 socket
                targetSocket.on('drain', () => {
                    if (clientSocket && !clientSocket.destroyed) {
                        clientSocket.resume();
                    }
                });

                targetSocket.on('error', (err) => {
                    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
                    clientSocket.destroy();
                });
                targetSocket.on('close', () => {
                    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
                    clientSocket.destroy();
                });
            } else {
                refreshIdleTimer();
                if (currentUser) {
                    currentUser.trafficUsed += data.length;
                    markUsersDirty();
                }
                if (targetConnected && targetSocket) {
                    // 🚀 上行背压控制: 当出站写入缓冲区堆满时挂起客户端，杜绝内存爆满与丢包重传
                    const canWrite = targetSocket.write(data);
                    if (!canWrite && clientSocket && !clientSocket.destroyed) {
                        clientSocket.pause();
                    }
                } else {
                    pendingPayloads.push(data);
                }
            }
        },
        () => {
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
            if (targetSocket) targetSocket.destroy();
            clientSocket.destroy();
        }
    );

    // 🚀 180 秒无数据双向空闲自毁看门狗
    let idleTimer = null;
    function refreshIdleTimer() {
        if (connItem) connItem.lastActive = Date.now();
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            totalZombieReclaimed++;
            try { if (clientSocket && !clientSocket.destroyed) clientSocket.destroy(); } catch (_) {}
            try { if (targetSocket && !targetSocket.destroyed) targetSocket.destroy(); } catch (_) {}
        }, 180000).unref();
    }
    refreshIdleTimer();

    clientSocket.setTimeout(180000, () => {
        totalZombieReclaimed++;
        clientSocket.destroy();
    });

    clientSocket.on('data', chunk => {
        refreshIdleTimer();
        decoder.push(chunk);
    });
    clientSocket.on('error', () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (targetSocket) targetSocket.destroy();
    });
    clientSocket.on('close', () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (targetSocket) targetSocket.destroy();
    });

    if (head && head.length > 0) {
        decoder.push(head);
    }
}

// 🚀 核心优化: 定时 30 秒执行纯异步非阻塞脏检查落盘 (无变动 0ms 跳过，绝不阻塞主事件循环)
setInterval(() => { saveUsersAsync(); }, 30000);

/**
 * 🚀 解析自定义优选域名单行规则
 * 支持格式：
 *   1. 纯域名：cf.090227.xyz
 *   2. 域名#备注：cf.090227.xyz#香港优选CDN
 *   3. 域名:端口#备注：cf.090227.xyz:8443#香港高防8443
 *   4. 域名:端口：cf.090227.xyz:2053
 */
function parseCustomDomainLine(line) {
    let trimmed = (line || '').trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith(';')) return null;

    let remark = '';
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx !== -1) {
        remark = trimmed.substring(hashIdx + 1).trim();
        trimmed = trimmed.substring(0, hashIdx).trim();
    }
    if (!trimmed) return null;

    let host = trimmed;
    let port = 443;

    // 处理域名:端口 (如 domain.com:8443 或 [2001:db8::1]:8443)
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx !== -1 && !trimmed.endsWith(']')) {
        const portStr = trimmed.substring(colonIdx + 1).trim();
        const p = parseInt(portStr, 10);
        if (!isNaN(p) && p > 0 && p <= 65535) {
            port = p;
            host = trimmed.substring(0, colonIdx).trim();
        }
    }
    if (!host) return null;

    return {
        host,
        port,
        remark: remark || (port === 443 ? host : `${host}:${port}`)
    };
}

// ==========================================
// 8. 订阅链接生成引擎 (Base64 / 节点格式)
// ==========================================
function generateUserNodes(user) {
    const list = [];
    const host = getEffectiveHost();
    const domain = siteSettings.argoDomain || getEffectiveHost();
    const geoTag = `${serverGeo.flag || '🌐'} ${serverGeo.country || '海外'}${serverGeo.city ? '·' + serverGeo.city : ''}`;

    const enableECH = siteSettings.enableECH !== false;
    const fp = siteSettings.clientFingerprint || 'chrome';
    const echSni = siteSettings.echSni || 'cloudflare-ech.com';
    const echDns = siteSettings.echDns || 'https://dns.alidns.com/dns-query';
    const echParam = encodeURIComponent(`${echSni}+${echDns}`);
    const tlsExtra = enableECH
        ? `&fp=${fp}&ech=${echParam}&echConfigList=${echParam}`
        : `&fp=${fp}`;

    // 1. VPS 原生端口直连节点 (默认关闭防被墙，按需在后台开启)
    if (siteSettings.enableDirectNode === true) {
        const directTag = `【${geoTag}·原生直连·${PORT}】-VLESS-WS`;
        list.push(`vless://${user.uuid}@${host}:${PORT}?encryption=none&security=none&type=ws&host=${encodeURIComponent(host)}&path=%2F#${encodeURIComponent(directTag)}`);
    }

    // 1.1 若配置了 Cloudflare Argo 隧道域名，额外下发专属 443 端口隧道直连节点
    if (siteSettings.argoDomain) {
        const argoTag = `【${geoTag}·Argo隧道·443】-VLESS-WS`;
        list.push(`vless://${user.uuid}@${siteSettings.argoDomain}:443?encryption=none&security=tls&sni=${encodeURIComponent(siteSettings.argoDomain)}&type=ws&host=${encodeURIComponent(siteSettings.argoDomain)}&path=%2F${tlsExtra}#${encodeURIComponent(argoTag)}`);
    }

    // 2. CF 官方 Anycast
    if (siteSettings.enableOptOfficial !== false) {
        const anyIp = siteSettings.optOfficialIp || (siteSettings.cfNodes.official[0] && siteSettings.cfNodes.official[0].ip) || domain;
        const tag = `【${geoTag}·Anycast·443】-VLESS-WS`;
        list.push(`vless://${user.uuid}@${anyIp}:443?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
    }

    // 3. CF 中国电信 (CT) 优选
    if (siteSettings.enableOptCT !== false) {
        const ctList = siteSettings.cfNodes.ct || [];
        ctList.forEach((n, idx) => {
            const ip = (idx === 0 && siteSettings.optCTIp) ? siteSettings.optCTIp : n.ip;
            const colo = n.colo ? `·${n.colo}` : '';
            const rtt = n.rtt ? `·${n.rtt}ms` : '';
            const tag = `【${geoTag}·电信优选${idx + 1}${colo}${rtt}】-VLESS-WS`;
            list.push(`vless://${user.uuid}@${ip}:443?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
        });
    }

    // 4. CF 中国联通 (CU) 优选
    if (siteSettings.enableOptCU !== false) {
        const cuList = siteSettings.cfNodes.cu || [];
        cuList.forEach((n, idx) => {
            const ip = (idx === 0 && siteSettings.optCUIp) ? siteSettings.optCUIp : n.ip;
            const colo = n.colo ? `·${n.colo}` : '';
            const rtt = n.rtt ? `·${n.rtt}ms` : '';
            const tag = `【${geoTag}·联通优选${idx + 1}${colo}${rtt}】-VLESS-WS`;
            list.push(`vless://${user.uuid}@${ip}:443?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
        });
    }

    // 5. CF 中国移动 (CM) 优选
    if (siteSettings.enableOptCM !== false) {
        const cmList = siteSettings.cfNodes.cm || [];
        cmList.forEach((n, idx) => {
            const ip = (idx === 0 && siteSettings.optCMIp) ? siteSettings.optCMIp : n.ip;
            const colo = n.colo ? `·${n.colo}` : '';
            const rtt = n.rtt ? `·${n.rtt}ms` : '';
            const tag = `【${geoTag}·移动优选${idx + 1}${colo}${rtt}】-VLESS-WS`;
            list.push(`vless://${user.uuid}@${ip}:443?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
        });
    }

    // 5.1 🚀 CM佬三网优选 API 节点 (严格按 CM电信1, CM联通1, CM移动1 命名)
    if (siteSettings.enableOptCMApi !== false && siteSettings.cmNodes) {
        (siteSettings.cmNodes.ct || []).forEach((n, idx) => {
            const tag = `【${geoTag}·CM电信${idx + 1}】-VLESS-WS`;
            list.push(`vless://${user.uuid}@${n.ip}:${n.port || 443}?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
        });
        (siteSettings.cmNodes.cu || []).forEach((n, idx) => {
            const tag = `【${geoTag}·CM联通${idx + 1}】-VLESS-WS`;
            list.push(`vless://${user.uuid}@${n.ip}:${n.port || 443}?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
        });
        (siteSettings.cmNodes.cm || []).forEach((n, idx) => {
            const tag = `【${geoTag}·CM移动${idx + 1}】-VLESS-WS`;
            list.push(`vless://${user.uuid}@${n.ip}:${n.port || 443}?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
        });
    }

    // 6. 🚀 自定义批量优选域名池 (纯域名、域名#备注、域名:端口#备注、域名:端口)
    if (siteSettings.enableCustomDomains && siteSettings.customDomainsText) {
        const lines = siteSettings.customDomainsText.split(/\r?\n/);
        lines.forEach(line => {
            const item = parseCustomDomainLine(line);
            if (item) {
                const tag = `【${geoTag}·${item.remark}】-VLESS-WS`;
                list.push(`vless://${user.uuid}@${item.host}:${item.port}?encryption=none&security=tls&sni=${encodeURIComponent(domain)}&type=ws&host=${encodeURIComponent(domain)}&path=%2F${tlsExtra}#${encodeURIComponent(tag)}`);
            }
        });
    }

    return list;
}

// ==========================================
// 9. HTTP 路由分发与 Session 鉴权
// ==========================================
const adminSessions = new Set();
const adminSessionCreatedAt = new Map(); // admin token -> 创建时间（TTL 清理）
const userSessions = new Map(); // token -> uuid
const sessionCreatedAt = new Map(); // user token -> 创建时间（TTL 清理）
const ADMIN_SESSION_TTL = 7 * 86400 * 1000;  // 管理员会话 7 天
const USER_SESSION_TTL = 30 * 86400 * 1000;  // 用户会话 30 天

// 定期清理过期会话，防内存泄漏与长期有效 token
setInterval(() => {
    const now = Date.now();
    for (const [t, at] of sessionCreatedAt) {
        if (now - at > USER_SESSION_TTL) { userSessions.delete(t); sessionCreatedAt.delete(t); }
    }
    for (const [t, at] of adminSessionCreatedAt) {
        if (now - at > ADMIN_SESSION_TTL) { adminSessions.delete(t); adminSessionCreatedAt.delete(t); }
    }
}, 60 * 60 * 1000).unref();

// 🛡️ 防薅风控核心：clientIp -> Array<number> (最近24小时内所有成功注册的时间戳毫秒列表)
const registerIpHistory = new Map();

// 辅助方法：获取客户端 IP 在过去 24 小时内的所有有效注册记录
function getRecentIpRegistrations(clientIp) {
    const now = Date.now();
    const oneDayAgo = now - 24 * 3600 * 1000;
    const history = registerIpHistory.get(clientIp) || [];
    const valid = history.filter(t => t > oneDayAgo);
    if (valid.length !== history.length) {
        if (valid.length === 0) {
            registerIpHistory.delete(clientIp);
        } else {
            registerIpHistory.set(clientIp, valid);
        }
    }
    return valid;
}

// 每 10 分钟自动清理 24 小时前的过期注册 IP 记录，彻底防止内存泄漏
setInterval(() => {
    const oneDayAgo = Date.now() - 24 * 3600 * 1000;
    for (const [ip, list] of registerIpHistory.entries()) {
        const valid = list.filter(t => t > oneDayAgo);
        if (valid.length === 0) {
            registerIpHistory.delete(ip);
        } else {
            registerIpHistory.set(ip, valid);
        }
    }
}, 10 * 60 * 1000).unref();

function getClientIp(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (cfIp) return cfIp.trim();
    const xff = req.headers['x-forwarded-for'];
    if (xff) return xff.split(',')[0].trim();
    const xReal = req.headers['x-real-ip'];
    if (xReal) return xReal.trim();
    return req.socket ? (req.socket.remoteAddress || '') : '';
}

function parseCookies(req) {
    const list = {};
    const rc = req.headers.cookie;
    if (rc) {
        rc.split(';').forEach(c => {
            const parts = c.split('=');
            list[parts.shift().trim()] = decodeURI(parts.join('='));
        });
    }
    return list;
}

function generateAdminToken() {
    // 纯随机会话 token：不再用 ADMIN_PASSWORD 派生 HMAC，避免密钥复用与伪造
    return crypto.randomBytes(24).toString('hex');
}

function verifyAdminToken(token) {
    if (!token || typeof token !== 'string') return false;
    if (!adminSessions.has(token)) return false;
    const at = adminSessionCreatedAt.get(token);
    if (!at) return true; // 兼容升级前已签发的旧会话
    return Date.now() - at <= ADMIN_SESSION_TTL;
}

function checkAdminAuth(req) {
    // 同源校验：阻断 CSRF（机器人 Cookie 分支带 Origin/Referer，与 Host 一致，正常通过）
    if (!isSameOriginRequest(req)) return false;
    const cookies = parseCookies(req);
    if (cookies.admin_token && verifyAdminToken(cookies.admin_token)) return true;
    // 安全加固：已移除 x-admin-token 明文密码校验与 URL ?token= 明文密码校验
    // （明文密码走 URL 会进日志/Referer；header 直接等于密码属于弱鉴权）。
    // 管理 API 统一通过 /admin/api/login 获取 admin_token Cookie 后鉴权。
    return false;
}

// ==========================================
// 10. Web 服务与 API
// ==========================================
const server = http.createServer(async (req, res) => {
    const parsedUrl = url.parse(req.url, true);
    // 兼容反向代理（如 LXI/Apache）对路径做百分号编码（如 '-' → '%2d'）或补尾斜杠的情况
    let decodedPath = parsedUrl.pathname;
    try { decodedPath = decodeURIComponent(decodedPath); } catch (_) {}
    const pathname = decodedPath.length > 1 ? decodedPath.replace(/\/+$/, '') : decodedPath;
    const method = req.method;

    // 通用 JSON 辅助
    const sendJson = (data, code = 200) => {
        res.writeHead(code, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
            'Pragma': 'no-cache',
            'Expires': '0'
        });
        res.end(JSON.stringify(data));
    };
    const sendHtml = (html, code = 200) => {
        const headers = {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
            'Pragma': 'no-cache',
            'Expires': '0'
        };
        const acceptEncoding = (req.headers['accept-encoding'] || '').toLowerCase();
        if (acceptEncoding.includes('gzip')) {
            zlib.gzip(Buffer.from(html, 'utf-8'), (err, compressed) => {
                if (!err && compressed) {
                    headers['Content-Encoding'] = 'gzip';
                    headers['Content-Length'] = compressed.length;
                    res.writeHead(code, headers);
                    return res.end(compressed);
                }
                res.writeHead(code, headers);
                res.end(html);
            });
        } else {
            res.writeHead(code, headers);
            res.end(html);
        }
    };

    // 读取 POST Body
    const readBody = (callback) => {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                callback(JSON.parse(body || '{}'));
            } catch (e) {
                sendJson({ error: '无效 JSON 请求' }, 400);
            }
        });
    };


// ========================================================
// 8.1 全能订阅转换与零信任安全脱敏引擎 (Universal Converter SOP)
// ========================================================
function parseVlessUri(uri) {
    try {
        const u = new URL(uri);
        const uuid = u.username;
        const server = u.hostname;
        const port = parseInt(u.port || '443', 10);
        const name = decodeURIComponent(u.hash.replace(/^#/, '')) || `${server}:${port}`;
        const params = u.searchParams;
        const tls = params.get('security') === 'tls';
        const sni = params.get('sni') || params.get('host') || server;
        const host = params.get('host') || sni;
        const path = params.get('path') || '/';
        const type = params.get('type') || 'ws';
        const fp = params.get('fp') || siteSettings.clientFingerprint || 'chrome';
        const ech = params.get('ech') || '';
        return { name, uuid, server, port, tls, sni, host, path, type, fp, ech };
    } catch (e) {
        return null;
    }
}

function generateClashConfig(parsedNodes, subName = 'VPS-Tunnel') {
    const validNodes = parsedNodes.filter(n => n !== null);
    const nodeNames = validNodes.map(n => n.name);
    const domain = siteSettings.argoDomain || siteSettings.subDomain || '127.0.0.1';

    let proxiesYaml = validNodes.map(n => {
        let block = `  - name: "${n.name}"
    type: vless
    server: "${n.server}"
    port: ${n.port}
    uuid: "${n.uuid}"
    cipher: auto
    udp: true
    tls: ${n.tls}
    skip-cert-verify: false
    servername: "${n.sni}"
    network: ws
    ws-opts:
      path: "${n.path}"
      headers:
        Host: "${n.host}"`;
        if (n.tls) {
            block += `
    client-fingerprint: "${n.fp || siteSettings.clientFingerprint || 'chrome'}"`;
            if (siteSettings.enableECH !== false) {
                block += `
    ech-opts:`;
                block += `
      enable: true`;
                block += `
      query-server-name: "${siteSettings.echSni || 'cloudflare-ech.com'}"`;
            }
        }
        return block;
    }).join('\n');

    const ctNames = validNodes.filter(n => n.name.includes('电信')).map(n => `"${n.name}"`);
    const cuNames = validNodes.filter(n => n.name.includes('联通')).map(n => `"${n.name}"`);
    const cmNames = validNodes.filter(n => n.name.includes('移动')).map(n => `"${n.name}"`);
    const directNames = validNodes.filter(n => n.name.includes('直连')).map(n => `"${n.name}"`);

    const quotedAll = nodeNames.map(n => `"${n}"`);

    let groupsYaml = `  - name: "🚀 节点选择"
    type: select
    proxies:
      - "⚡ 自动优选"
      - "🇨🇳 电信优选"
      - "🇨🇳 联通优选"
      - "🇨🇳 移动优选"
      - "🌐 直连优选"
      - DIRECT
      ${quotedAll.map(n => '- ' + n).join('\n      ')}

  - name: "⚡ 自动优选"
    type: url-test
    url: http://cp.cloudflare.com/generate_204
    interval: 300
    tolerance: 50
    proxies:
      ${quotedAll.map(n => '- ' + n).join('\n      ')}

  - name: "🇨🇳 电信优选"
    type: select
    proxies:
      ${(ctNames.length > 0 ? ctNames : quotedAll).map(n => '- ' + n).join('\n      ')}

  - name: "🇨🇳 联通优选"
    type: select
    proxies:
      ${(cuNames.length > 0 ? cuNames : quotedAll).map(n => '- ' + n).join('\n      ')}

  - name: "🇨🇳 移动优选"
    type: select
    proxies:
      ${(cmNames.length > 0 ? cmNames : quotedAll).map(n => '- ' + n).join('\n      ')}

  - name: "🌐 直连优选"
    type: select
    proxies:
      ${(directNames.length > 0 ? directNames : quotedAll).map(n => '- ' + n).join('\n      ')}

  - name: "🐟 漏网之鱼"
    type: select
    proxies:
      - "🚀 节点选择"
      - "⚡ 自动优选"
      - DIRECT`;

    return `# ========================================================
# 🚀 ${subName} Clash / Meta 专属开箱即用订阅配置
# 🛡️ 零信任安全脱敏架构 · ECH 强加密与三网自动测速
# ========================================================
port: 7890
socks-port: 7891
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
tcp-concurrent: true
external-controller: 127.0.0.1:9090

# 🚀 客户端内核级 TUN 模式接管引擎 (消除应用层二次封包)
tun:
  enable: true
  stack: mixed
  dns-hijack:
    - 0.0.0.0:53
    - "tcp://0.0.0.0:53"
  auto-route: true
  auto-detect-interface: true

dns:
  enable: true
  listen: 0.0.0.0:1053
  ipv6: false
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  nameserver:
    - https://dns.alidns.com/dns-query
    - https://doh.pub/dns-query
  nameserver-policy:
    "${domain}":
      - "${siteSettings.echDns || 'https://dns.alidns.com/dns-query'}"
    "${siteSettings.echSni || 'cloudflare-ech.com'}":
      - "${siteSettings.echDns || 'https://dns.alidns.com/dns-query'}"
  fallback:
    - https://1.1.1.1/dns-query
    - https://8.8.8.8/dns-query
  fallback-filter:
    geoip: true
    geoip-code: CN
    ipcidr:
      - 240.0.0.0/4

proxies:
${proxiesYaml}

proxy-groups:
${groupsYaml}

rules:
  - GEOIP,LAN,DIRECT
  - GEOIP,CN,DIRECT
  - GEOSITE,CN,DIRECT
  - MATCH,🚀 节点选择
`;
}

function generateSingboxConfig(parsedNodes, subName = 'VPS-Tunnel', echPem = null) {
    const validNodes = parsedNodes.filter(n => n !== null);
    const nodeTags = validNodes.map(n => n.name);

    const outbounds = [
        {
            type: "selector",
            tag: "🚀 节点选择",
            outbounds: ["⚡ 自动优选", ...nodeTags, "direct"]
        },
        {
            type: "urltest",
            tag: "⚡ 自动优选",
            outbounds: nodeTags,
            url: "http://cp.cloudflare.com/generate_204",
            interval: "3m",
            tolerance: 50
        }
    ];

    validNodes.forEach(n => {
        const tlsConfig = {
            enabled: n.tls,
            server_name: n.sni,
            insecure: false
        };
        if (n.tls) {
            tlsConfig.utls = {
                enabled: true,
                fingerprint: n.fp || siteSettings.clientFingerprint || 'chrome'
            };
            if (siteSettings.enableECH !== false && echPem) {
                tlsConfig.ech = {
                    enabled: true,
                    config: echPem
                };
            }
        }
        outbounds.push({
            type: "vless",
            tag: n.name,
            server: n.server,
            server_port: n.port,
            uuid: n.uuid,
            packet_encoding: "xudp",
            transport: {
                type: "ws",
                path: n.path,
                headers: {
                    Host: n.host
                }
            },
            tls: tlsConfig
        });
    });

    outbounds.push(
        { type: "direct", tag: "direct" },
        { type: "block", tag: "block" },
        { type: "dns", tag: "dns-out" }
    );

    const config = {
        log: { level: "info", timestamp: true },
        dns: {
            servers: [
                { tag: "dns-fakeip", address: "fakeip" },
                { tag: "dns-remote", address: "https://1.1.1.1/dns-query", address_resolver: "dns-local", strategy: "ipv4_only", detour: "🚀 节点选择" },
                { tag: "dns-local", address: "223.5.5.5", detour: "direct", strategy: "ipv4_only" },
                { tag: "dns-block", address: "rcode://success" }
            ],
            rules: [
                { outbound: "any", server: "dns-local" },
                { geosite: "cn", server: "dns-local" },
                { query_type: ["A", "AAAA"], server: "dns-fakeip" },
                { clash_mode: "Global", server: "dns-remote" }
            ],
            fakeip: {
                enabled: true,
                inet4_range: "198.18.0.0/15"
            },
            strategy: "ipv4_only"
        },
        inbounds: [
            {
                type: "tun",
                tag: "tun-in",
                interface_name: "tun0",
                inet4_address: "172.19.0.1/30",
                auto_route: true,
                strict_route: true,
                stack: "system",
                sniff: true
            },
            {
                type: "mixed",
                tag: "mixed-in",
                listen: "127.0.0.1",
                listen_port: 2080,
                sniff: true,
                sniff_override_destination: false
            }
        ],
        outbounds: outbounds,
        route: {
            rules: [
                { protocol: "dns", outbound: "dns-out" },
                { ip_is_private: true, outbound: "direct" },
                { geosite: "cn", outbound: "direct" },
                { geoip: "cn", outbound: "direct" },
                { clash_mode: "Direct", outbound: "direct" },
                { clash_mode: "Global", outbound: "🚀 节点选择" }
            ],
            auto_detect_interface: true
        }
    };

    return JSON.stringify(config, null, 2);
}


function generateQuantumultXConfig(parsedNodes, subName = 'VPS-Tunnel') {
    const validNodes = parsedNodes.filter(n => n !== null);

    // QX server_local 规范格式:
    // vless=server:port, method=none, password=uuid, obfs=ws, obfs-host=host, obfs-uri=path, fast-open=false, udp-relay=true, tag=名称, [tls=true, tls-verification=true, tls-host=sni]
    const serverLines = validNodes.map(n => {
        const cleanTag = n.name.replace(/[=,]/g, ' ');
        let line = `vless=${n.server}:${n.port}, method=none, password=${n.uuid}, obfs=ws, obfs-host=${n.host}, obfs-uri=${n.path}, fast-open=false, udp-relay=true, tag=${cleanTag}`;
        if (n.tls) {
            line += `, tls=true, tls-verification=true, tls-host=${n.sni}`;
        }
        return line;
    });

    const tags = validNodes.map(n => n.name.replace(/[=,]/g, ' '));
    const ctTags = validNodes.filter(n => n.name.includes('电信')).map(n => n.name.replace(/[=,]/g, ' '));
    const cuTags = validNodes.filter(n => n.name.includes('联通')).map(n => n.name.replace(/[=,]/g, ' '));
    const cmTags = validNodes.filter(n => n.name.includes('移动')).map(n => n.name.replace(/[=,]/g, ' '));

    const ctPolicy = ctTags.length > 0 ? `static=🇨🇳 电信优选, ${ctTags.join(', ')}, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/ChinaTelecom.png` : '';
    const cuPolicy = cuTags.length > 0 ? `static=🇨🇳 联通优选, ${cuTags.join(', ')}, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/ChinaUnicom.png` : '';
    const cmPolicy = cmTags.length > 0 ? `static=🇨🇳 移动优选, ${cmTags.join(', ')}, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/ChinaMobile.png` : '';

    const allTagsStr = tags.length > 0 ? tags.join(', ') : 'direct';

    return `# ========================================================
# 🚀 ${subName} Quantumult X 专属配置文件
# 🛡️ 零信任安全脱敏架构 · 极速策略分流
# ========================================================

[general]
server_check_url = http://www.gstatic.com/generate_204
dns_exclusion_list = *.cmpassport.com, *.id6.me, *.open.e.189.cn
excluded_routes = 192.168.0.0/16, 172.16.0.0/12, 100.64.0.0/10, 10.0.0.0/8

[dns]
server = 223.5.5.5
server = 119.29.29.29
server = 1.1.1.1

[policy]
static=🚀 节点选择, ⚡ 自动优选${ctTags.length > 0 ? ', 🇨🇳 电信优选' : ''}${cuTags.length > 0 ? ', 🇨🇳 联通优选' : ''}${cmTags.length > 0 ? ', 🇨🇳 移动优选' : ''}, direct, ${allTagsStr}, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/Rocket.png
url-latency-benchmark=⚡ 自动优选, ${allTagsStr}, check-interval=300, tolerance=50, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/Auto.png
${ctPolicy}
${cuPolicy}
${cmPolicy}
static=🐟 漏网之鱼, 🚀 节点选择, ⚡ 自动优选, direct, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/Final.png

[server_local]
${serverLines.join('\n')}

[filter_local]
geoip, cn, direct
final, 🚀 节点选择
`.replace(/\n\s*\n\s*\n/g, '\n\n');
}

function generateSurgeConfig(parsedNodes, subName = 'VPS-Tunnel') {
    const validNodes = parsedNodes.filter(n => n !== null);

    const proxyLines = validNodes.map(n => {
        const cleanName = n.name.replace(/[=,]/g, ' ');
        return `${cleanName} = vless, ${n.server}, ${n.port}, username=${n.uuid}, ws=true, ws-path=${n.path}, ws-headers=Host:${n.host}, tls=${n.tls}, sni=${n.sni}, skip-cert-verify=false, udp-relay=true`;
    });

    const cleanNames = validNodes.map(n => n.name.replace(/[=,]/g, ' '));
    const ctNames = validNodes.filter(n => n.name.includes('电信')).map(n => n.name.replace(/[=,]/g, ' '));
    const cuNames = validNodes.filter(n => n.name.includes('联通')).map(n => n.name.replace(/[=,]/g, ' '));
    const cmNames = validNodes.filter(n => n.name.includes('移动')).map(n => n.name.replace(/[=,]/g, ' '));

    const ctGroup = ctNames.length > 0 ? `🇨🇳 电信优选 = url-test, ${ctNames.join(', ')}, url=http://www.gstatic.com/generate_204, interval=300, tolerance=50` : '';
    const cuGroup = cuNames.length > 0 ? `🇨🇳 联通优选 = url-test, ${cuNames.join(', ')}, url=http://www.gstatic.com/generate_204, interval=300, tolerance=50` : '';
    const cmGroup = cmNames.length > 0 ? `🇨🇳 移动优选 = url-test, ${cmNames.join(', ')}, url=http://www.gstatic.com/generate_204, interval=300, tolerance=50` : '';

    const autoAll = cleanNames.length > 0 ? cleanNames.join(', ') : 'DIRECT';

    return `#!MANAGEMENT
# ========================================================
# 🚀 ${subName} Surge 专属托管配置
# 🛡️ 零信任安全脱敏架构 · 极速分流策略
# ========================================================

[General]
loglevel = notify
bypass-system = true
skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local
dns-server = 223.5.5.5, 119.29.29.29, 1.1.1.1
enhanced-mode-by-rule = false
show-error-page-for-reject = true
always-real-ip = *.srv.nintendo.net, *.stun.playstation.net, xbox.*.microsoft.com, *.xboxlive.com

[Proxy]
${proxyLines.join('\n')}

[Proxy Group]
🚀 节点选择 = select, ⚡ 自动优选${ctNames.length > 0 ? ', 🇨🇳 电信优选' : ''}${cuNames.length > 0 ? ', 🇨🇳 联通优选' : ''}${cmNames.length > 0 ? ', 🇨🇳 移动优选' : ''}, DIRECT, ${autoAll}
⚡ 自动优选 = url-test, ${autoAll}, url=http://www.gstatic.com/generate_204, interval=300, tolerance=50
${ctGroup}
${cuGroup}
${cmGroup}
🐟 漏网之鱼 = select, 🚀 节点选择, ⚡ 自动优选, DIRECT

[Rule]
DOMAIN-SUFFIX,local,DIRECT
IP-CIDR,127.0.0.0/8,DIRECT
IP-CIDR,172.16.0.0/12,DIRECT
IP-CIDR,192.168.0.0/16,DIRECT
IP-CIDR,10.0.0.0/8,DIRECT
IP-CIDR,100.64.0.0/10,DIRECT
GEOIP,CN,DIRECT
FINAL,🚀 节点选择,dns-failed
`.replace(/\n\s*\n\s*\n/g, '\n\n');
}

async function convertSubWithZeroTrust(user, target, rawNodes, settings, localEngineFn, echPem = null) {
    const subApi = (settings.subApi || '').trim();
    // 本地原生零外传引擎模式 (物理级内网闭环)
    if (!subApi || subApi === 'local' || !subApi.startsWith('http')) {
        return localEngineFn();
    }

    try {
        const httpLib = subApi.startsWith('https') ? https : http;
        // 1. 零信任虚拟占位脱敏 (铁律：绝不向公网Subconverter发送真实UUID与真实域名)
        const currentTargetHost = settings.argoDomain || settings.subDomain || serverGeo.ip || '127.0.0.1';
        const maskedNodes = rawNodes.map(uri => {
            return uri
                .replace(user.uuid, '00000000-0000-4000-8000-000000000000')
                .replace(currentTargetHost, 'example.com');
        });
        const maskedBase64 = Buffer.from(maskedNodes.join('\n'), 'utf-8').toString('base64');
        const subConfig = encodeURIComponent(settings.subConfig || 'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/config/ACL4SSR_Online.ini');
        const sourceUrl = encodeURIComponent(`data:text/plain;base64,${maskedBase64}`);
        const apiUrl = `${subApi}/sub?target=${target}&url=${sourceUrl}&config=${subConfig}&emoji=true&list=false&udp=true&scv=true`;

        // 2. 发起转换 (带 3 秒硬超时熔断保护)
        const converted = await new Promise((resolve, reject) => {
            const req = httpLib.get(apiUrl, { timeout: 3000 }, (res) => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return reject(new Error(`Subconverter HTTP ${res.statusCode}`));
                }
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => body += chunk);
                res.on('end', () => resolve(body));
            });
            req.on('timeout', () => { req.destroy(); reject(new Error('Subconverter timeout 3000ms')); });
            req.on('error', reject);
        });

        // 3. 内存原子回填真实凭据
        let restored = converted
            .replace(/00000000-0000-4000-8000-000000000000/g, user.uuid)
            .replace(/example\.com/g, currentTargetHost);

        // 4. 🚀 注入 ECH 与客户端指纹
        if (settings.enableECH !== false) {
            if (target === 'clash') {
                restored = patchClashWithECH(restored, settings.echSni, settings.echDns, settings.clientFingerprint, currentTargetHost);
            } else if (target === 'singbox') {
                restored = patchSingboxWithECH(restored, echPem, settings.clientFingerprint);
            }
        }

        return restored;
    } catch (err) {
        console.warn(`[SubConvert] ⚠️ 外部转换后端不可用 (${err.message})，已自愈降级为本地原生引擎！`);
        return localEngineFn();
    }
}

    // ──────────────── 1. 订阅导出 /sub (全能自适应与零信任脱敏) ────────────────
    if (pathname === '/sub') {
        const token = parsedUrl.query.token || parsedUrl.query.uuid;
        if (!token) return sendJson({ error: '缺少 token 或 uuid 参数' }, 400);
        const user = users.get(token);
        if (!user || !user.enabled || Date.now() > user.expireTime || user.trafficUsed >= user.trafficLimit) {
            return sendJson({ error: '订阅无效、已被封禁或已到期/超额' }, 403);
        }

        const rawNodes = generateUserNodes(user);
        // 用现代转换引擎解析 VLESS URI 为标准节点（支持 ECH/WS/TLS 等完整字段）
        let nodes;
        try { nodes = subConverter.parseNodesFromContent(rawNodes.join('\n')); }
        catch (e) { nodes = rawNodes.map(parseVlessUri).filter(Boolean).map(n => ({ ...n, type: 'vless', network: n.type, uuid: n.uuid, tls: n.tls, sni: n.sni, host: n.host, path: n.path, name: n.name, server: n.server, port: n.port })); }
        // 预解析 ECH DNS 查询表达式为 PEM，避免 ECH 节点被兼容性诊断误过滤
        if (nodes.length && siteSettings.enableECH !== false) {
            try { nodes = await prepareNodesEch(nodes); } catch (e) {}
        }

        const ua = (req.headers['user-agent'] || '').toLowerCase();
        const queryTarget = (parsedUrl.query.target || '').toLowerCase();

        // 智能探测客户端类型（六格式 + 通用）
        let target = 'base64';
        if (queryTarget === 'loon' || parsedUrl.query.loon !== undefined || ua.includes('loon')) {
            target = 'loon';
        } else if (queryTarget === 'clash' || parsedUrl.query.clash !== undefined || ua.includes('clash') || ua.includes('meta') || ua.includes('mihomo') || ua.includes('stash')) {
            target = 'clash';
        } else if (queryTarget === 'singbox' || queryTarget === 'sb' || parsedUrl.query.singbox !== undefined || parsedUrl.query.sb !== undefined || ua.includes('singbox') || ua.includes('sing-box')) {
            target = 'singbox';
        } else if (queryTarget === 'surge' || parsedUrl.query.surge !== undefined || ua.includes('surge')) {
            target = 'surge';
        } else if (queryTarget === 'qx' || queryTarget === 'quantumultx' || queryTarget === 'quantumult' || parsedUrl.query.qx !== undefined || ua.includes('quantumult')) {
            target = 'quantumultx';
        }

        // CORS 收口：回显合法来源而非通配 *，订阅靠 UUID token 鉴权，避免任意站点无限制读取
        const reqOrigin = (req.headers && req.headers.origin) ? String(req.headers.origin) : '';
        const commonHeaders = {
            'Profile-Update-Interval': '24',
            'Subscription-Userinfo': `upload=0; download=${user.trafficUsed}; total=${user.trafficLimit}; expire=${Math.floor(user.expireTime / 1000)}`,
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'Access-Control-Allow-Origin': reqOrigin || '*',
            'Vary': 'Origin'
        };

        const safeName = encodeURIComponent(user.username || 'user');
        const asciiName = (user.username || 'user').replace(/[^a-zA-Z0-9_-]/g, '_');

        // 用现代引擎生成六格式输出（本地零外传，不依赖公网 subconverter）
        if (target === 'clash') {
            const clashContent = subConverter.generateClashYaml(nodes);
            res.writeHead(200, { ...commonHeaders, 'Content-Type': 'application/x-yaml; charset=utf-8',
                'Content-Disposition': `attachment; filename="clash_${asciiName}.yaml"; filename*=UTF-8''clash_${safeName}.yaml` });
            return res.end(clashContent);
        } else if (target === 'singbox') {
            const sbContent = subConverter.generateSingboxJson(nodes);
            res.writeHead(200, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8',
                'Content-Disposition': `attachment; filename="singbox_${asciiName}.json"; filename*=UTF-8''singbox_${safeName}.json` });
            return res.end(sbContent);
        } else if (target === 'surge') {
            const surgeContent = subConverter.generateSurgeConf(nodes);
            res.writeHead(200, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8',
                'Content-Disposition': `attachment; filename="surge_${asciiName}.conf"` });
            return res.end(surgeContent);
        } else if (target === 'quantumultx') {
            const qxContent = subConverter.generateQuantumultXConfig(nodes);
            res.writeHead(200, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8',
                'Content-Disposition': `attachment; filename="quantumultx_${asciiName}.conf"` });
            return res.end(qxContent);
        } else if (target === 'loon') {
            const loonContent = subConverter.generateLoonConfig(nodes);
            res.writeHead(200, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8',
                'Content-Disposition': `attachment; filename="loon_${asciiName}.conf"` });
            return res.end(loonContent);
        } else {
            // 通用 Base64：用引擎规范化输出（标准 VLESS URI，含 ECH 规范字段）
            const base64Data = subConverter.generateBase64(nodes);
            res.writeHead(200, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8',
                'Content-Disposition': `attachment; filename="sub_${asciiName}.txt"; filename*=UTF-8''sub_${safeName}.txt` });
            return res.end(base64Data);
        }
    }

    // ──────────────── 2. 用户注册与登录 API ────────────────
    if (pathname === '/api/register' && method === 'POST') {
        if (siteSettings.allowRegister === false) {
            return sendJson({ error: '当前系统已关闭新用户自主注册' }, 403);
        }

        const clientIp = getClientIp(req) || '127.0.0.1';
        const now = Date.now();
        const cooldownSec = siteSettings.ipRegisterCooldownSec !== undefined ? Number(siteSettings.ipRegisterCooldownSec) : 60;
        const dailyLimit = siteSettings.ipDailyRegisterLimit !== undefined ? Number(siteSettings.ipDailyRegisterLimit) : 3;

        const recentRegistrations = getRecentIpRegistrations(clientIp);

        // 1. 单 IP 24小时注册配额上限检测 (dailyLimit > 0 时生效)
        if (dailyLimit > 0 && recentRegistrations.length >= dailyLimit) {
            const earliestTime = recentRegistrations[0];
            const unlockTime = earliestTime + 24 * 3600 * 1000;
            const remainHours = Math.max(1, Math.ceil((unlockTime - now) / (3600 * 1000)));
            return sendJson({
                error: `防薅保护：同一 IP 24 小时内最多仅允许注册 ${dailyLimit} 个账号，您今日配额已用尽（预计 ${remainHours} 小时后恢复）`
            }, 429);
        }

        // 2. 单 IP 注册冷却间隔检测 (cooldownSec > 0 时生效)
        if (cooldownSec > 0 && recentRegistrations.length > 0) {
            const lastRegTime = recentRegistrations[recentRegistrations.length - 1];
            const cooldownMs = cooldownSec * 1000;
            if (now - lastRegTime < cooldownMs) {
                const remainSec = Math.ceil((cooldownMs - (now - lastRegTime)) / 1000);
                return sendJson({
                    error: `防薅保护：同一 IP 需间隔 ${cooldownSec} 秒才能再次注册，请等待 ${remainSec} 秒后再试`
                }, 429);
            }
        }

        readBody(data => {
            const username = (data.username || '').trim();
            const password = (data.password || '').trim();
            if (!USERNAME_RE.test(username)) return sendJson({ error: '用户名需为 3 至 48 位字母、数字、点、下划线或连字符' }, 400);
            if (password.length < 10 || password.length > 256) return sendJson({ error: '密码长度需为 10 至 256 位' }, 400);

            for (const u of users.values()) {
                if (u.username === username) return sendJson({ error: '用户名已被注册' }, 400);
            }

            // 注册成功，记录到该 IP 的 24 小时历史时间线
            const updatedHistory = registerIpHistory.get(clientIp) || [];
            updatedHistory.push(Date.now());
            registerIpHistory.set(clientIp, updatedHistory);

            const uuid = crypto.randomUUID();
            const newUser = {
                uuid,
                username,
                passwordHash: hashPassword(password),
                trafficLimit: siteSettings.defaultTrafficGB * 1024 * 1024 * 1024,
                trafficUsed: 0,
                expireTime: Date.now() + siteSettings.defaultDays * 86400 * 1000,
                enabled: true,
                createdAt: new Date().toISOString()
            };
            users.set(uuid, newUser);
            saveUsers();
            console.log(`[Auth] 🆕 用户注册成功: ${username} (IP: ${clientIp}) | 1分钟防薅锁已生效`);
            const sessionToken = crypto.randomBytes(16).toString('hex');
            userSessions.set(sessionToken, uuid);
            sessionCreatedAt.set(sessionToken, Date.now());
            res.setHeader('Set-Cookie', `user_token=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
            sendJson({ success: true, message: '注册并登录成功', uuid, user: { username, uuid } });
        });
        return;
    }

    if (pathname === '/api/login' && method === 'POST') {
        readBody(data => {
            const username = (data.username || '').trim();
            const password = (data.password || '').trim();

            for (const u of users.values()) {
                if (u.username === username && verifyPassword(password, u.passwordHash)) {
                    // 旧 SHA-256 哈希透明升级为 PBKDF2
                    if (isLegacyHash(u.passwordHash)) {
                        u.passwordHash = hashPassword(password);
                        saveUsers();
                    }
                    const sessionToken = crypto.randomBytes(16).toString('hex');
                    userSessions.set(sessionToken, u.uuid);
                    sessionCreatedAt.set(sessionToken, Date.now());
                    res.setHeader('Set-Cookie', `user_token=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
                    return sendJson({ success: true, user: { username: u.username, uuid: u.uuid } });
                }
            }
            sendJson({ error: '用户名或密码错误' }, 401);
        });
        return;
    }

    if (pathname === '/api/logout') {
        const cookies = parseCookies(req);
        if (cookies.user_token) { userSessions.delete(cookies.user_token); sessionCreatedAt.delete(cookies.user_token); }
        res.setHeader('Set-Cookie', 'user_token=; Path=/; SameSite=Lax; Max-Age=0');
        res.writeHead(302, { Location: '/' });
        return res.end();
    }

    // ──────────────── 3. 管理员鉴权 API ────────────────
    if (pathname === '/admin/api/login' && method === 'POST') {
        if (!isSameOriginRequest(req)) return sendJson({ error: '请求来源无效' }, 403);
        if (passwordSetupRequired || !ADMIN_PASSWORD) return sendJson({ error: '请先设置管理员密码' }, 409);
        if (adminLoginLimiter.blocked()) return sendJson({ error: '尝试次数过多，请稍后再试' }, 429);
        readBody(data => {
            const pwd = typeof data?.password === 'string' ? data.password.trim() : '';
            if (pwd === ADMIN_PASSWORD) {
                const sToken = generateAdminToken();
                adminSessions.add(sToken);
                adminSessionCreatedAt.set(sToken, Date.now());
                adminLoginLimiter.clear();
                res.setHeader('Set-Cookie', `admin_token=${sToken}; ${cookieOptions(604800, req)}`);
                return sendJson({ success: true, token: sToken });
            }
            adminLoginLimiter.fail();
            sendJson({ error: '管理员密码错误' }, 401);
        });
        return;
    }

    // 首次进入强制设置：无需初始化口令；落盘成功后才启用登录，未设置前管理接口一律拒绝。
    if (pathname === '/admin/api/setup-password' && method === 'POST') {
        if (!isSameOriginRequest(req)) return sendJson({ error: '请求来源无效' }, 403);
        if (!passwordSetupRequired) return sendJson({ error: '管理员密码已设置，无需重复设置' }, 409);
        readBody(data => {
            if (!passwordSetupRequired) return sendJson({ error: '管理员密码已设置，无需重复设置' }, 409);
            const rateKey = `admin-setup:${getClientIp(req) || 'unknown'}`;
            if (adminLoginLimiter.blocked(rateKey)) return sendJson({ error: '尝试次数过多，请稍后再试' }, 429);
            const pwd = typeof data.password === 'string' ? data.password.trim() : '';
            const confirm = typeof data?.confirm === 'string' ? data.confirm.trim() : '';
            if (pwd.length < 10 || pwd.length > 256 || /[\r\n\0]/.test(pwd)) {
                return sendJson({ error: '密码须为 10 至 256 位，且不能包含换行或空字符' }, 400);
            }
            if (pwd !== confirm) return sendJson({ error: '两次输入的密码不一致' }, 400);
            try {
                updateEnvFile({ ADMIN_PASSWORD: pwd, ADMIN_SETUP_TOKEN: '' });
            } catch (_) {
                return sendJson({ error: '无法保存密码，请检查 .env 写入权限后重试' }, 500);
            }
            ADMIN_PASSWORD = pwd;
            passwordSetupRequired = false;
            adminLoginLimiter.clear(rateKey);
            const sToken = crypto.randomBytes(16).toString('hex');
            adminSessions.add(sToken);
            adminSessionCreatedAt.set(sToken, Date.now());
            res.setHeader('Set-Cookie', `admin_token=${sToken}; ${cookieOptions(28800, req)}`);
            sendJson({ success: true });
            console.log('[Security] 🔐 管理员首次密码已设置并持久化到 .env');
        });
        return;
    }

    if (pathname === '/admin/logout') {
        // 同步删除服务端会话，避免登出后 token 仍然有效
        const cookies = parseCookies(req);
        if (cookies.admin_token) { adminSessions.delete(cookies.admin_token); adminSessionCreatedAt.delete(cookies.admin_token); }
        res.setHeader('Set-Cookie', 'admin_token=; Path=/; Max-Age=0');
        res.writeHead(302, { Location: '/admin' });
        return res.end();
    }

    // ==========================================
    // 🚀 微秒级本地端口环回与桥接握手探针函数
    // ==========================================
    function probePort(port, timeoutMs = 800) {
        return new Promise((resolve) => {
            const start = process.hrtime.bigint();
            const client = net.createConnection({ host: '127.0.0.1', port: port, timeout: timeoutMs }, () => {
                const end = process.hrtime.bigint();
                const rttMs = Number(end - start) / 1e6;
                client.destroy();
                resolve({ ok: true, rttMs: Number(rttMs.toFixed(2)), status: 'ACTIVE', port });
            });
            client.on('error', (err) => {
                resolve({ ok: false, rttMs: -1, status: 'ERROR', error: err.message, port });
            });
            client.on('timeout', () => {
                client.destroy();
                resolve({ ok: false, rttMs: -1, status: 'TIMEOUT', error: '连接超时', port });
            });
        });
    }

    function probeUnixSocket(sockPath = '/tmp/vps-tunnel.sock', timeoutMs = 800) {
        return new Promise((resolve) => {
            if (!fs.existsSync(sockPath)) {
                return resolve({ ok: false, rttMs: -1, status: 'NOT_FOUND', path: sockPath });
            }
            const start = process.hrtime.bigint();
            const client = net.createConnection({ path: sockPath, timeout: timeoutMs }, () => {
                const end = process.hrtime.bigint();
                const rttMs = Number(end - start) / 1e6;
                client.destroy();
                resolve({ ok: true, rttMs: Number(rttMs.toFixed(2)), status: 'ACTIVE', path: sockPath });
            });
            client.on('error', (err) => {
                resolve({ ok: false, rttMs: -1, status: 'ERROR', error: err.message, path: sockPath });
            });
            client.on('timeout', () => {
                client.destroy();
                resolve({ ok: false, rttMs: -1, status: 'TIMEOUT', error: '连接超时', path: sockPath });
            });
        });
    }

    // 管理员 API 保护门禁
    if (pathname.startsWith('/admin/api/')) {
        if (!checkAdminAuth(req)) return sendJson({ error: '未授权访问' }, 401);
        if (pathname === '/admin/api/restart' && method === 'POST') {
            sendJson({ success: true, message: '核心微服务正在安全自愈重启中，平台守护将即刻载入最新代码...' });
            setTimeout(() => {
                console.log('[Kernel] 🔄 管理员下发重启指令，进程即将退出由翼龙平台守护自动恢复...');
                cleanupBeforeExit();
            }, 300);
            return;
        }

        // 🚀 微秒级健康心跳探针 API: 检测 19900/8001/8080/IPC 及 Argo 隧道状态
        if (pathname === '/admin/api/health-check') {
            const [probeMain, probe8001, probe8080, probeIpc] = await Promise.all([
                probePort(PORT),
                probePort(8001),
                probePort(8080),
                probeUnixSocket('/tmp/vps-tunnel.sock')
            ]);
            const isHealthy = probeMain.ok && (PORT === 8001 || probe8001.ok) && (argoStatus === 'connected' || !siteSettings.argoToken);
            return sendJson({
                healthy: isHealthy,
                timestamp: Date.now(),
                mainPort: probeMain,
                bridge8001: probe8001,
                bridge8080: probe8080,
                ipcSocket: probeIpc,
                argo: {
                    status: argoStatus,
                    domain: siteSettings.argoDomain || '',
                    hasToken: Boolean(siteSettings.argoToken),
                    lastLog: argoLastLog
                },
                zombieReclaimed: totalZombieReclaimed
            });
        }

        // 🚀 Argo 专属独立打通/控制 API: 立即保存并拉起/重启/停止 Cloudflare 隧道
        if (pathname === '/admin/api/argo/action' && method === 'POST') {
            readBody(data => {
                const action = data.action || 'start';
                if (action !== 'start' && action !== 'stop') return sendJson({ error: '无效的隧道操作' }, 400);
                const inputToken = normalizeArgoToken(data.token);
                const updated = {};
                if (action === 'stop') updated.ARGO_TOKEN = '';
                else if (inputToken && inputToken !== siteSettings.argoToken) updated.ARGO_TOKEN = inputToken;
                if (data.domain !== undefined) updated.ARGO_DOMAIN = cleanArgoDomain(data.domain);
                if (Object.keys(updated).length) updateEnvFile(updated);
                if (Object.hasOwn(updated, 'ARGO_TOKEN')) siteSettings.argoToken = updated.ARGO_TOKEN;
                if (Object.hasOwn(updated, 'ARGO_DOMAIN')) siteSettings.argoDomain = updated.ARGO_DOMAIN;
                saveSettings();
                if (action === 'stop') {
                    startArgoTunnel('');
                    return sendJson({ success: true, message: '已清除 Token 并请求停止隧道', status: argoStatus });
                }

                if (!siteSettings.argoToken) {
                    return sendJson({ error: '请先填入有效的 Argo 隧道 Token' }, 400);
                }

                console.log('[Argo] 管理员请求应用隧道设置');
                startArgoTunnel(siteSettings.argoToken);
                return sendJson({ success: true, message: '隧道设置已应用，请查看当前连接状态', status: argoStatus });
            });
            return;
        }

        // 🚑 一键自愈 API: 查杀冲突孤儿进程、重启 Argo 隧道、复位桥接、回收超时僵尸连接
        if (pathname === '/admin/api/self-heal' && method === 'POST') {
            console.log('[Self-Heal] 检查当前隧道并回收超时连接');
            const token = siteSettings.argoToken;
            startArgoTunnel(token);
            let reclaimedCount = 0;
            const now = Date.now();
            for (const [uuid, set] of activeConnections.entries()) {
                for (const item of set) {
                    if (now - (item.lastActive || 0) > 180000) {
                        try { if (item.clientSocket && !item.clientSocket.destroyed) item.clientSocket.destroy(); } catch (_) {}
                        try { if (item.targetSocket && !item.targetSocket.destroyed) item.targetSocket.destroy(); } catch (_) {}
                        set.delete(item);
                        reclaimedCount++;
                        totalZombieReclaimed++;
                    }
                }
                if (set.size === 0) activeConnections.delete(uuid);
            }
            await new Promise(r => setTimeout(r, 1000));
            const [probeMain, probe8001, probe8080, probeIpc] = await Promise.all([
                probePort(PORT),
                probePort(8001),
                probePort(8080),
                probeUnixSocket('/tmp/vps-tunnel.sock')
            ]);
            const isHealthy = probeMain.ok && (PORT === 8001 || probe8001.ok) && (argoStatus === 'connected' || !token);
            return sendJson({
                success: true,
                message: `自愈完成！已重启 Argo 隧道并回收 ${reclaimedCount} 个超时僵尸连接`,
                healthy: isHealthy,
                health: {
                    mainPort: probeMain,
                    bridge8001: probe8001,
                    bridge8080: probe8080,
                    ipcSocket: probeIpc,
                    argoStatus: argoStatus
                },
                zombieReclaimed: totalZombieReclaimed
            });
        }

        if (pathname === '/admin/api/status') {
            const mem = process.memoryUsage();
            let totalOnlineConns = 0;
            activeConnections.forEach(set => totalOnlineConns += set.size);
            return sendJson({
                uptime: Math.floor(process.uptime()),
                memoryRss: formatBytes(mem.rss),
                memoryHeap: formatBytes(mem.heapUsed),
                totalMemory: formatBytes(governor.totalMemory),
                effectiveCpu: Number(governor.effectiveCpu.toFixed(2)),
                cpuUsage: governor.currentCpuUsage + '%',
                safeHeapLimit: formatBytes(governor.safeHeapLimit),
                maxConnections: governor.maxTotalConnections,
                isUnderPressure: governor.isUnderMemoryPressure,
                argoStatus: argoStatus,
                argoLastLog: argoLastLog,
                onlineConnections: totalOnlineConns,
                zombieReclaimed: totalZombieReclaimed,
                port: PORT,
                domain: getEffectiveHost(),
                serverGeo: serverGeo,
                settings: publicSettings(),
                usersCount: users.size
            });
        }

        if (pathname === '/admin/api/sync-wetest' && method === 'POST') {
            fetchWetestCleanIps(true).then(result => {
                if (result.success) {
                    sendJson({ success: true, message: '微测网三网 IP 全量更新成功', settings: publicSettings() });
                } else {
                    sendJson({ error: result.error || '同步失败' }, 500);
                }
            });
            return;
        }

        if (pathname === '/admin/api/sync-cm' && method === 'POST') {
            fetchCmApiIps(true).then(result => {
                if (result.success) {
                    sendJson({ success: true, message: 'CM佬三网优选 IP 全量更新成功', settings: publicSettings() });
                } else {
                    sendJson({ error: result.error || '同步失败' }, 500);
                }
            });
            return;
        }

        if (pathname === '/admin/api/settings' && method === 'POST') {
            readBody(data => {
                const envUpdates = {};

                // 1. 密码热修改与回写 .env
                if (data.newAdminPassword && data.newAdminPassword.trim().length >= 5) {
                    ADMIN_PASSWORD = data.newAdminPassword.trim();
                    envUpdates.ADMIN_PASSWORD = ADMIN_PASSWORD;
                    console.log(`[Auth] 🔑 管理员密码已热修改为新密码并落盘 .env！`);
                }

                // 2. 运营配置
                if (data.allowRegister !== undefined) siteSettings.allowRegister = Boolean(data.allowRegister);
                if (data.defaultDays !== undefined) siteSettings.defaultDays = parseInt(data.defaultDays, 10);
                if (data.defaultTrafficGB !== undefined) siteSettings.defaultTrafficGB = parseInt(data.defaultTrafficGB, 10);
                if (data.ipRegisterCooldownSec !== undefined) {
                    siteSettings.ipRegisterCooldownSec = Math.max(0, parseInt(data.ipRegisterCooldownSec, 10) || 0);
                    envUpdates.IP_REGISTER_COOLDOWN_SEC = siteSettings.ipRegisterCooldownSec;
                }
                if (data.subApi !== undefined) {
                    siteSettings.subApi = data.subApi.trim();
                    envUpdates.SUBAPI = siteSettings.subApi;
                }
                if (data.subConfig !== undefined) {
                    siteSettings.subConfig = data.subConfig.trim();
                    envUpdates.SUBCONFIG = siteSettings.subConfig;
                }
                if (data.ipDailyRegisterLimit !== undefined) {
                    siteSettings.ipDailyRegisterLimit = Math.max(0, parseInt(data.ipDailyRegisterLimit, 10) || 0);
                    envUpdates.IP_DAILY_REGISTER_LIMIT = siteSettings.ipDailyRegisterLimit;
                }

                // 🚀 ECH 参数接收与回写
                if (data.enableECH !== undefined) {
                    siteSettings.enableECH = Boolean(data.enableECH);
                    envUpdates.ENABLE_ECH = String(siteSettings.enableECH);
                }
                if (data.echSni !== undefined) {
                    siteSettings.echSni = data.echSni.trim() || 'cloudflare-ech.com';
                    envUpdates.ECH_SNI = siteSettings.echSni;
                }
                if (data.echDns !== undefined) {
                    siteSettings.echDns = data.echDns.trim() || 'https://dns.alidns.com/dns-query';
                    envUpdates.ECH_DNS = siteSettings.echDns;
                }
                if (data.clientFingerprint !== undefined) {
                    siteSettings.clientFingerprint = data.clientFingerprint.trim() || 'chrome';
                    envUpdates.CLIENT_FINGERPRINT = siteSettings.clientFingerprint;
                }
                if (data.subDomain !== undefined) {
                    const val = data.subDomain.trim();
                    siteSettings.subDomain = isPlaceholderDomain(val) ? (serverGeo.ip || '') : val;
                    envUpdates.SUB_DOMAIN = siteSettings.subDomain;
                }

                // 表单留空保持原值。显式清除只通过 .env 或明确的控制操作。
                const nextToken = normalizeArgoToken(data.argoToken);
                if (nextToken && nextToken !== siteSettings.argoToken) {
                    envUpdates.ARGO_TOKEN = nextToken;
                }
                if (data.argoDomain !== undefined) {
                    siteSettings.argoDomain = cleanArgoDomain(data.argoDomain);
                    envUpdates.ARGO_DOMAIN = siteSettings.argoDomain;
                }

                // 4. 三网优选与自定义域名开关
                if (data.enableOptOfficial !== undefined) siteSettings.enableOptOfficial = Boolean(data.enableOptOfficial);
                if (data.enableOptCT !== undefined) siteSettings.enableOptCT = Boolean(data.enableOptCT);
                if (data.enableOptCU !== undefined) siteSettings.enableOptCU = Boolean(data.enableOptCU);
                if (data.enableOptCM !== undefined) siteSettings.enableOptCM = Boolean(data.enableOptCM);
                if (data.autoSyncWetest !== undefined) siteSettings.autoSyncWetest = Boolean(data.autoSyncWetest);
                if (data.enableCustomDomains !== undefined) siteSettings.enableCustomDomains = Boolean(data.enableCustomDomains);
                if (data.customDomainsText !== undefined) siteSettings.customDomainsText = String(data.customDomainsText).trim();
                if (data.enableDirectNode !== undefined) siteSettings.enableDirectNode = Boolean(data.enableDirectNode);

                // 🚀 CM佬 API 参数配置
                if (data.enableOptCMApi !== undefined) siteSettings.enableOptCMApi = Boolean(data.enableOptCMApi);
                if (data.cmApiCountCT !== undefined) siteSettings.cmApiCountCT = Math.max(1, parseInt(data.cmApiCountCT, 10) || 6);
                if (data.cmApiCountCU !== undefined) siteSettings.cmApiCountCU = Math.max(1, parseInt(data.cmApiCountCU, 10) || 8);
                if (data.cmApiCountCM !== undefined) siteSettings.cmApiCountCM = Math.max(1, parseInt(data.cmApiCountCM, 10) || 8);

                if (data.optOfficialIp !== undefined) siteSettings.optOfficialIp = data.optOfficialIp.trim();
                if (data.optCTIp !== undefined) siteSettings.optCTIp = data.optCTIp.trim();
                if (data.optCUIp !== undefined) siteSettings.optCUIp = data.optCUIp.trim();
                if (data.optCMIp !== undefined) siteSettings.optCMIp = data.optCMIp.trim();

                if (Object.keys(envUpdates).length > 0) {
                    updateEnvFile(envUpdates);
                    if (Object.hasOwn(envUpdates, 'ARGO_TOKEN')) {
                        siteSettings.argoToken = envUpdates.ARGO_TOKEN;
                        startArgoTunnel(siteSettings.argoToken);
                    }
                }

                saveSettings();
                sendJson({ success: true, message: '系统参数与隧道配置已成功落盘热生效！', settings: publicSettings() });
            });
            return;
        }

        // 用户管理 API: 增、删、改、查、封、解封、重置、续期
        if (pathname === '/admin/api/users') {
            const list = Array.from(users.values()).map(u => ({
                uuid: u.uuid,
                username: u.username,
                trafficUsed: u.trafficUsed || 0,
                trafficLimit: u.trafficLimit || 0,
                trafficUsedStr: formatBytes(u.trafficUsed || 0),
                trafficLimitStr: formatBytes(u.trafficLimit || 0),
                trafficLimitGB: Math.round((u.trafficLimit || 0) / (1024 * 1024 * 1024)),
                trafficUsedMB: Math.round((u.trafficUsed || 0) / (1024 * 1024)),
                expireTime: u.expireTime,
                expireDateStr: new Date(u.expireTime).toLocaleDateString('zh-CN'),
                expireDateISO: new Date(u.expireTime).toISOString().split('T')[0],
                enabled: u.enabled,
                isExpired: Date.now() > u.expireTime,
                isExhausted: (u.trafficUsed || 0) >= (u.trafficLimit || 0),
                onlineConns: (activeConnections.get(u.uuid) || new Set()).size,
                createdAt: u.createdAt || null,
                createdTime: u.createdAt ? new Date(u.createdAt).getTime() : (u.expireTime ? (u.expireTime - 30 * 86400 * 1000) : 0),
                createdDateStr: u.createdAt ? new Date(u.createdAt).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : (u.expireTime ? new Date(u.expireTime - 30 * 86400 * 1000).toLocaleDateString('zh-CN') : '-')
            }));
            return sendJson({ users: list });
        }

        if (pathname === '/admin/api/user/add' && method === 'POST') {
            readBody(data => {
                const username = (data.username || '').trim();
                if (!username) return sendJson({ error: '用户名不能为空' }, 400);
                for (const u of users.values()) {
                    if (u.username === username) return sendJson({ error: '该用户名已存在' }, 400);
                }
                const uuid = (data.uuid && data.uuid.trim().length >= 32) ? data.uuid.trim() : crypto.randomUUID();
                if (users.has(uuid)) return sendJson({ error: '该 UUID 已存在冲突' }, 400);
                const pwd = (data.password && data.password.trim().length >= 6) ? data.password.trim() : crypto.randomBytes(12).toString('base64url');
                const days = parseInt(data.days || siteSettings.defaultDays, 10);
                const trafficGB = parseInt(data.trafficGB || siteSettings.defaultTrafficGB, 10);

                const newUser = {
                    uuid,
                    username,
                    passwordHash: hashPassword(pwd),
                    trafficLimit: trafficGB * 1024 * 1024 * 1024,
                    trafficUsed: 0,
                    expireTime: Date.now() + days * 86400 * 1000,
                    enabled: true,
                    createdAt: new Date().toISOString()
                };
                users.set(uuid, newUser);
                saveUsers();
                console.log(`[Users] ➕ 管理员新增用户: ${username} (${uuid}) | 0ms即刻连接`);
                sendJson({ success: true, message: '用户添加成功，0毫秒即刻连通！', user: newUser });
            });
            return;
        }

        if (pathname === '/admin/api/user/update' && method === 'POST') {
            readBody(data => {
                const originalUuid = (data.originalUuid || '').trim();
                const user = users.get(originalUuid);
                if (!user) return sendJson({ error: '目标用户不存在' }, 404);

                let targetUuid = originalUuid;
                // 1. 修改 UUID
                if (data.newUuid && data.newUuid.trim() && data.newUuid.trim() !== originalUuid) {
                    const candidate = data.newUuid.trim();
                    if (candidate.length < 10) return sendJson({ error: 'UUID 长度过短' }, 400);
                    if (users.has(candidate)) return sendJson({ error: '新 UUID 已存在冲突' }, 400);
                    disconnectUser(originalUuid, '管理员更新了UUID');
                    users.delete(originalUuid);
                    user.uuid = candidate;
                    targetUuid = candidate;
                    users.set(targetUuid, user);
                }

                // 2. 修改用户名
                if (data.username && data.username.trim()) {
                    const newName = data.username.trim();
                    for (const [uid, u] of users.entries()) {
                        if (uid !== targetUuid && u.username === newName) {
                            return sendJson({ error: '该用户名已被占用' }, 400);
                        }
                    }
                    user.username = newName;
                }

                // 3. 修改密码
                if (data.newPassword && data.newPassword.trim()) {
                    if (data.newPassword.trim().length < 10) return sendJson({ error: '新密码至少10位' }, 400);
                    user.passwordHash = hashPassword(data.newPassword.trim());
                    console.log(`[Users] 🔑 管理员已重设用户 ${user.username} 密码`);
                }

                // 4. 修改总配额流量 (GB)
                if (data.trafficLimitGB !== undefined) {
                    const gb = parseFloat(data.trafficLimitGB);
                    if (!isNaN(gb) && gb >= 0) {
                        user.trafficLimit = Math.round(gb * 1024 * 1024 * 1024);
                    }
                }

                // 5. 修改或清零已用流量
                if (data.resetTraffic) {
                    user.trafficUsed = 0;
                } else if (data.trafficUsedGB !== undefined && data.trafficUsedGB !== '') {
                    const usedGb = parseFloat(data.trafficUsedGB);
                    if (!isNaN(usedGb) && usedGb >= 0) {
                        user.trafficUsed = Math.round(usedGb * 1024 * 1024 * 1024);
                    }
                }

                // 6. 修改到期时间 (日期 YYYY-MM-DD)
                if (data.expireDate && data.expireDate.trim()) {
                    const d = new Date(data.expireDate.trim() + 'T23:59:59');
                    if (!isNaN(d.getTime())) {
                        user.expireTime = d.getTime();
                    }
                }

                // 7. 账号状态 (enabled)
                if (data.enabled !== undefined) {
                    const nextEnabled = Boolean(data.enabled);
                    if (user.enabled && !nextEnabled) {
                        disconnectUser(targetUuid, '管理端编辑为封禁');
                    }
                    user.enabled = nextEnabled;
                }

                saveUsers();
                console.log(`[Users] ✏️ 用户信息已成功更新: ${user.username} (${targetUuid})`);
                sendJson({ success: true, message: '用户信息已成功保存！', user });
            });
            return;
        }

        if (pathname === '/admin/api/user/toggle-ban' && method === 'POST') {
            readBody(data => {
                const uuid = data.uuid;
                const user = users.get(uuid);
                if (!user) return sendJson({ error: '用户不存在' }, 404);
                user.enabled = !user.enabled;
                saveUsers();

                let disconnectedCount = 0;
                if (!user.enabled) {
                    disconnectedCount = disconnectUser(uuid, '管理端封禁');
                }
                console.log(`[Users] 用户 ${user.username} 状态已变更为: ${user.enabled ? '正常' : '已封禁'} (掐断连接数: ${disconnectedCount})`);
                sendJson({ success: true, enabled: user.enabled, disconnectedCount });
            });
            return;
        }

        if (pathname === '/admin/api/user/delete' && method === 'POST') {
            readBody(data => {
                const uuid = data.uuid;
                if (!users.has(uuid)) return sendJson({ error: '用户不存在' }, 404);
                const count = disconnectUser(uuid, '管理端删除用户');
                users.delete(uuid);
                saveUsers();
                console.log(`[Users] ❌ 用户 ${uuid} 已彻底删除并掐断 ${count} 个活跃连接`);
                sendJson({ success: true, message: `已删除用户并立即切断 ${count} 个活跃连接` });
            });
            return;
        }

        if (pathname === '/admin/api/user/reset-traffic' && method === 'POST') {
            readBody(data => {
                const user = users.get(data.uuid);
                if (!user) return sendJson({ error: '用户不存在' }, 404);
                user.trafficUsed = 0;
                saveUsers();
                sendJson({ success: true, message: '流量已重置清零' });
            });
            return;
        }

        if (pathname === '/admin/api/user/renew' && method === 'POST') {
            readBody(data => {
                const user = users.get(data.uuid);
                if (!user) return sendJson({ error: '用户不存在' }, 404);
                const addDays = parseInt(data.days || 30, 10);
                const baseTime = user.expireTime > Date.now() ? user.expireTime : Date.now();
                user.expireTime = baseTime + addDays * 86400 * 1000;
                saveUsers();
                sendJson({ success: true, expireDateStr: new Date(user.expireTime).toLocaleDateString('zh-CN') });
            });
            return;
        }

        if (pathname === '/admin/api/user/edit-limit' && method === 'POST') {
            readBody(data => {
                const user = users.get(data.uuid);
                if (!user) return sendJson({ error: '用户不存在' }, 404);
                const gb = parseInt(data.trafficGB, 10);
                if (gb > 0) {
                    user.trafficLimit = gb * 1024 * 1024 * 1024;
                    saveUsers();
                    sendJson({ success: true, trafficLimitStr: formatBytes(user.trafficLimit) });
                } else {
                    sendJson({ error: '限额必须大于0' }, 400);
                }
            });
            return;
        }
    }

    // ──────────────── 4. 管理后台 HTML 渲染 (/admin) ────────────────
    if (pathname === '/admin') {
        const isAdmin = checkAdminAuth(req);
        if (!isAdmin) {
            return sendHtml(renderAdminLoginPage(passwordSetupRequired));
        }
        return sendHtml(renderAdminDashboardPage());
    }

    // ──────────────── 5. 首页 HTML 渲染 (微测网风格三网大屏) ────────────────
    const cookies = parseCookies(req);
    let currentUser = null;
    if (cookies.user_token && userSessions.has(cookies.user_token)) {
        currentUser = users.get(userSessions.get(cookies.user_token));
    }
    return sendHtml(renderHomepage(currentUser));
});

// ==========================================
// 11. WebSocket Upgrade 监听处理
// ==========================================
server.on('upgrade', (req, socket, head) => {
    const secKey = req.headers['sec-websocket-key'];
    if (!secKey) {
        socket.destroy();
        return;
    }
    const hash = crypto.createHash('sha1').update(secKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const respHeaders = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${hash}`,
        ''
    ].join('\r\n');

    socket.write(respHeaders + '\r\n');
    handleVlessWebSocket(socket, head);
});

// ==========================================
// 12. 前端视图模版渲染 (微测网风格 + Element UI)
// ==========================================
function renderHomepage(currentUser) {
    const cf = siteSettings.cfNodes;
    const subUrl = currentUser ? `/sub?token=${currentUser.uuid}` : '';
    const trafficPercent = currentUser ? Math.min(100, Math.round((currentUser.trafficUsed / currentUser.trafficLimit) * 100)) : 0;
    const daysLeft = currentUser ? Math.max(0, Math.ceil((currentUser.expireTime - Date.now()) / (86400 * 1000))) : 0;
    const isArgoActive = !!siteSettings.argoDomain;

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escHtml(getServerGeoTitle())} · ${PORT}</title>
    <style>
        :root {
            --primary: #2563eb;
            --primary-hover: #1d4ed8;
            --primary-light: #eff6ff;
            --success: #16a34a;
            --success-light: #f0fdf4;
            --warning: #d97706;
            --warning-light: #fffbeb;
            --danger: #dc2626;
            --danger-light: #fef2f2;
            --bg-page: #f8fafc;
            --bg-card: #ffffff;
            --border: #e2e8f0;
            --text-main: #0f172a;
            --text-sub: #475569;
            --text-muted: #94a3b8;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            background: var(--bg-page);
            color: var(--text-main);
            line-height: 1.5;
            font-size: 13px;
            min-height: 100vh;
        }
        .container {
            max-width: 1180px;
            margin: 0 auto;
            padding: 24px 20px 40px;
        }
        /* 顶部导航 */
        header.top-nav {
            background: #ffffff;
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 12px 20px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 24px;
            box-shadow: 0 1px 3px 0 rgba(0,0,0,0.03);
            flex-wrap: wrap;
            gap: 12px;
        }
        .nav-brand {
            display: flex;
            align-items: center;
            gap: 10px;
        }
        .brand-icon {
            width: 32px;
            height: 32px;
            background: var(--primary);
            color: #ffffff;
            border-radius: 8px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 18px;
        }
        .brand-text h1 {
            font-size: 16px;
            font-weight: 700;
            color: var(--text-main);
            letter-spacing: -0.3px;
        }
        .brand-text p {
            font-size: 11px;
            color: var(--text-muted);
        }
        .nav-right {
            display: flex;
            align-items: center;
            gap: 10px;
        }
        .btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            padding: 7px 16px;
            font-size: 13px;
            font-weight: 600;
            border-radius: 6px;
            cursor: pointer;
            border: 1px solid var(--border);
            background: #ffffff;
            color: var(--text-main);
            text-decoration: none;
            transition: all 0.15s ease-in-out;
            white-space: nowrap;
        }
        .btn:hover { background: #f8fafc; border-color: #cbd5e1; }
        .btn-primary { background: var(--primary); color: #ffffff; border-color: var(--primary); }
        .btn-primary:hover { background: var(--primary-hover); }
        .btn-success { background: var(--success); color: #ffffff; border-color: var(--success); }
        .btn-success:hover { background: #15803d; }
        .btn-sm { padding: 4px 10px; font-size: 12px; }

        /* 核心指标看板 */
        .kpi-row {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
            gap: 16px;
            margin-bottom: 24px;
        }
        .kpi-card {
            background: #ffffff;
            border: 1px solid var(--border);
            border-radius: 8px;
            padding: 16px 20px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            box-shadow: 0 1px 2px 0 rgba(0,0,0,0.02);
        }
        .kpi-title {
            font-size: 12px;
            font-weight: 500;
            color: var(--text-sub);
            margin-bottom: 4px;
        }
        .kpi-metric {
            font-size: 20px;
            font-weight: 700;
            color: var(--text-main);
            letter-spacing: -0.4px;
        }
        .kpi-hint {
            font-size: 11px;
            color: var(--text-muted);
            margin-top: 3px;
        }
        .kpi-icon-box {
            width: 44px;
            height: 44px;
            border-radius: 8px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 20px;
            flex-shrink: 0;
        }

        /* 用户控制台卡片 (登录后) */
        .user-console-card {
            background: #ffffff;
            border: 1px solid #bfdbfe;
            border-radius: 10px;
            padding: 22px 24px;
            margin-bottom: 24px;
            box-shadow: 0 4px 12px rgba(37, 99, 235, 0.05);
        }
        .user-console-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 16px;
            flex-wrap: wrap;
            gap: 10px;
            border-bottom: 1px solid #eff6ff;
            padding-bottom: 12px;
        }
        .user-welcome {
            font-size: 16px;
            font-weight: 700;
            color: var(--text-main);
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .user-expire-tag {
            font-size: 12px;
            font-weight: 600;
            color: var(--primary);
            background: #eff6ff;
            padding: 4px 12px;
            border-radius: 9999px;
            border: 1px solid #dbeafe;
        }
        .traffic-progress-bar {
            width: 100%;
            height: 8px;
            background: #f1f5f9;
            border-radius: 4px;
            overflow: hidden;
            margin: 8px 0 16px;
        }
        .traffic-progress-fill {
            height: 100%;
            background: var(--primary);
            border-radius: 4px;
            transition: width 0.3s;
        }
        .sub-input-row {
            display: flex;
            gap: 10px;
            align-items: center;
            flex-wrap: wrap;
            background: #f8fafc;
            border: 1px solid var(--border);
            border-radius: 8px;
            padding: 8px 12px;
        }
        .sub-url-field {
            flex: 1;
            min-width: 280px;
            border: none;
            outline: none;
            background: transparent;
            font-family: Consolas, monospace;
            font-size: 12px;
            color: var(--text-main);
        }

        /* 三网优选矩阵卡片 */
        .section-panel {
            background: #ffffff;
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 22px 24px;
            margin-bottom: 24px;
            box-shadow: 0 1px 3px 0 rgba(0,0,0,0.02);
        }
        .section-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 18px;
            border-bottom: 1px solid #f1f5f9;
            padding-bottom: 12px;
            flex-wrap: wrap;
            gap: 10px;
        }
        .section-title {
            font-size: 15px;
            font-weight: 700;
            color: var(--text-main);
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .section-subtitle {
            font-size: 12px;
            color: var(--text-sub);
            margin-top: 2px;
        }

        /* 运营商分栏表格 */
        .carrier-section-title {
            font-size: 13px;
            font-weight: 700;
            margin: 18px 0 8px;
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .table-wrap {
            overflow-x: auto;
            border: 1px solid var(--border);
            border-radius: 6px;
            margin-bottom: 16px;
        }
        table {
            width: 100%;
            border-collapse: collapse;
            text-align: left;
            font-size: 12px;
        }
        th {
            background: #f8fafc;
            color: #475569;
            padding: 10px 14px;
            font-weight: 600;
            border-bottom: 1px solid var(--border);
        }
        td {
            padding: 10px 14px;
            border-bottom: 1px solid #f1f5f9;
            color: var(--text-main);
        }
        tr:last-child td { border-bottom: none; }
        tr:hover td { background: #f8fafc; }

        .badge-carrier {
            display: inline-flex;
            align-items: center;
            padding: 2px 8px;
            border-radius: 4px;
            font-size: 11px;
            font-weight: 600;
        }
        .badge-ct { background: #eff6ff; color: #2563eb; border: 1px solid #dbeafe; }
        .badge-cu { background: #fffbeb; color: #d97706; border: 1px solid #fde68a; }
        .badge-cm { background: #f0fdf4; color: #16a34a; border: 1px solid #bbf7d0; }
        .badge-any { background: #f8fafc; color: #475569; border: 1px solid #e2e8f0; }

        .rtt-pill {
            font-weight: 700;
            color: #16a34a;
            background: #f0fdf4;
            padding: 2px 6px;
            border-radius: 4px;
            display: inline-block;
        }

        /* 模态弹窗 */
        .modal-mask {
            position: fixed;
            inset: 0;
            background: rgba(15, 23, 42, 0.45);
            display: none;
            align-items: center;
            justify-content: center;
            z-index: 1000;
            backdrop-filter: blur(2px);
        }
        .modal-dialog {
            background: #ffffff;
            border-radius: 10px;
            width: 90%;
            max-width: 420px;
            padding: 24px 26px;
            box-shadow: 0 20px 25px -5px rgba(0,0,0,0.1);
            border: 1px solid var(--border);
        }
        .modal-top {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 18px;
            padding-bottom: 10px;
            border-bottom: 1px solid #f1f5f9;
        }
        .modal-top h3 { font-size: 15px; font-weight: 700; }
        .form-row { margin-bottom: 16px; }
        .form-row label {
            display: block;
            font-size: 12px;
            font-weight: 600;
            color: var(--text-sub);
            margin-bottom: 6px;
        }
        .form-row input {
            width: 100%;
            height: 38px;
            padding: 0 12px;
            font-size: 13px;
            border: 1px solid var(--border);
            border-radius: 6px;
            outline: none;
        }
        .form-row input:focus {
            border-color: var(--primary);
            box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1);
        }
        footer.page-footer {
            text-align: center;
            font-size: 12px;
            color: var(--text-muted);
            margin-top: 30px;
        }

        /* 移动端深度自适应适配 (iPhone / Android / 平板) */
        @media (max-width: 768px) {
            .container { padding: 12px 10px 30px; }
            header.top-nav {
                flex-direction: column;
                align-items: stretch;
                padding: 12px 14px;
                gap: 12px;
            }
            .nav-brand { justify-content: flex-start; }
            .nav-right {
                justify-content: space-between;
                width: 100%;
                border-top: 1px dashed var(--border);
                padding-top: 10px;
            }
            .kpi-row {
                grid-template-columns: 1fr 1fr;
                gap: 10px;
            }
            .kpi-card { padding: 12px 14px; }
            .kpi-metric { font-size: 16px; }
            .kpi-icon-box { width: 36px; height: 36px; font-size: 16px; }
            .user-console-card { padding: 16px 14px; }
            .sub-input-row { flex-direction: column; align-items: stretch; }
            .sub-url-field { width: 100%; min-width: auto; }
            .sub-input-row .btn { width: 100%; height: 36px; }
            .section-panel { padding: 16px 12px; }
            .table-wrap {
                overflow-x: auto;
                -webkit-overflow-scrolling: touch;
            }
            .table-wrap table {
                min-width: 540px;
            }
            .modal-dialog {
                width: 95%;
                padding: 18px 16px;
            }
        }
</style>
</head>
<body>
    <div class="container">
        <!-- 顶部导航 -->
        <header class="top-nav">
            <div class="nav-brand">
                <div class="brand-icon">⚡</div>
                <div class="brand-text">
                    <h1>${escHtml(getServerGeoTitle())} · ${PORT}</h1>
                    <p>原生极简 Node.js 微核 · 0依赖 · 毫秒级三网调度</p>
                </div>
            </div>
            <div class="nav-right">
                ${currentUser ? `
                    <span style="font-size:13px; color:var(--text-sub);">👤 <strong>${escHtml(currentUser.username)}</strong></span>
                    <a href="/api/logout" class="btn btn-sm">退出登录</a>
                ` : `
                    <button class="btn btn-sm btn-primary" onclick="openModal('loginModal')">登录控制台</button>
                    ${siteSettings.allowRegister ? `<button class="btn btn-sm btn-success" onclick="openModal('regModal')">免费注册</button>` : ''}
                `}
                <a href="/admin" class="btn btn-sm" style="border-left:1px dashed var(--border); margin-left:4px;">🛠️ 管理后台</a>
            </div>
        </header>

        <!-- KPI 指标概览 -->
        <div class="kpi-row">
            <div class="kpi-card">
                <div>
                    <div class="kpi-title">核心协议服务</div>
                    <div class="kpi-metric" style="color:var(--success);">🟢 VLESS 在线</div>
                    <div class="kpi-hint">支持 0ms 零感知热切换</div>
                </div>
                <div class="kpi-icon-box" style="background:#f0fdf4; color:#16a34a;">🛡️</div>
            </div>
            <div class="kpi-card">
                <div>
                    <div class="kpi-title">直连端口与隧道</div>
                    <div class="kpi-metric" style="font-size:16px; font-family:Consolas, monospace;">${PORT} / ${isArgoActive ? '443直通' : '单端口'}</div>
                    <div class="kpi-hint">${isArgoActive ? 'Argo 穿透已绑定' : '翼龙原生端口直连'}</div>
                </div>
                <div class="kpi-icon-box" style="background:#eff6ff; color:#2563eb;">⚡</div>
            </div>
            <div class="kpi-card">
                <div>
                    <div class="kpi-title">三网优选动态池</div>
                    <div class="kpi-metric" style="font-size:15px; color:#d97706;">微测网清洗池</div>
                    <div class="kpi-hint">${siteSettings.wetestSyncTime}</div>
                </div>
                <div class="kpi-icon-box" style="background:#fffbeb; color:#d97706;">🌐</div>
            </div>
            <div class="kpi-card">
                <div>
                    <div class="kpi-title">常驻内存 RSS</div>
                    <div class="kpi-metric" style="color:#16a34a;">${formatBytes(process.memoryUsage().rss)}</div>
                    <div class="kpi-hint">规格 308MB (占用约 8%)</div>
                </div>
                <div class="kpi-icon-box" style="background:#f0fdf4; color:#16a34a;">🧠</div>
            </div>
        </div>

        <!-- 用户登录后控制台 -->
        ${currentUser ? `
        <div class="user-console-card">
            <div class="user-console-header">
                <div class="user-welcome">
                    <span>✨ 欢迎使用个人专属通道</span>
                    <span style="color:var(--primary); font-weight:700;">(${currentUser.username})</span>
                </div>
                <div class="user-expire-tag">
                    剩余有效期：<strong>${daysLeft}</strong> 天 (至 ${new Date(currentUser.expireTime).toLocaleDateString()})
                </div>
            </div>
            <div>
                <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--text-sub);">
                    <span>已消耗流量：<strong>${formatBytes(currentUser.trafficUsed)}</strong> / ${formatBytes(currentUser.trafficLimit)}</span>
                    <span style="font-weight:600; color:${trafficPercent > 90 ? '#dc2626' : (trafficPercent > 70 ? '#d97706' : '#2563eb')};">使用进度：${trafficPercent}%</span>
                </div>
                <div class="traffic-progress-bar">
                    <div class="traffic-progress-fill" style="width:${trafficPercent}%; background:${trafficPercent > 90 ? '#dc2626' : (trafficPercent > 70 ? '#d97706' : '#2563eb')};"></div>
                </div>
            </div>
            <div class="sub-input-row" style="margin-bottom:8px;">
                <input type="text" id="subUrlInput" readonly value="${subUrl}" data-subpath="${subUrl}" onclick="this.select()" title="点击即可全选复制" class="sub-url-field" />
                <button class="btn btn-sm btn-primary" onclick="copySubUrlUniversal('')" title="智能自适应客户端 UA">📋 复制智能自适应订阅</button>
                <button class="btn btn-sm" onclick="showNodeModal()">👁️ 节点明文</button>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                <button class="btn btn-sm" style="background:#eff6ff; color:#2563eb; border-color:#bfdbfe;" onclick="copySubUrlUniversal('&target=clash')" title="生成专属 Clash YAML 订阅">🐱 复制 Clash 订阅</button>
                <button class="btn btn-sm" style="background:#f0fdf4; color:#16a34a; border-color:#bbf7d0;" onclick="copySubUrlUniversal('&target=singbox')" title="生成专属 Sing-box JSON 订阅">📦 复制 Sing-box 订阅</button>
                <button class="btn btn-sm" style="background:#fef2f2; color:#dc2626; border-color:#fecaca;" onclick="copySubUrlUniversal('&target=surge')" title="生成专属 Surge 配置">🍎 复制 Surge 订阅</button>
                <button class="btn btn-sm" style="background:#fdf2f8; color:#db2777; border-color:#fbcfe8;" onclick="copySubUrlUniversal('&target=qx')" title="生成专属 Quantumult X 配置">⭕ 复制 QX 订阅</button>
                <button class="btn btn-sm" style="background:#fffbeb; color:#d97706; border-color:#fde68a;" onclick="copySubUrlUniversal('&b64=1')" title="生成通用 Base64 订阅链接">🔗 复制通用 Base64</button>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                <button class="btn btn-sm" style="background:#2563eb; color:#fff;" onclick="oneClickImportClash()" title="唤起 Clash 客户端直接导入配置">⚡ 一键导入 Clash</button>
                <button class="btn btn-sm" style="background:#dc2626; color:#fff;" onclick="oneClickImportSurge()" title="唤起 Surge 客户端直接导入托管配置">🍎 一键导入 Surge</button>
                <button class="btn btn-sm" style="background:#db2777; color:#fff;" onclick="oneClickImportQX()" title="唤起 Quantumult X 导入配置">⭕ 一键导入 Quantumult X</button>
            </div>
        </div>
        ` : ''}

        <!-- 三网 CDN 动态优选矩阵 -->
        <div class="section-panel">
            <div class="section-header">
                <div>
                    <div class="section-title">📊 微测网三网 CDN 优选延迟矩阵 (动态抓取)</div>
                    <div class="section-subtitle">每 30 分钟深度清洗剔除 AWS，保留全国电信、联通、移动极佳低延迟 IP。</div>
                </div>
            </div>

            <!-- 电信 -->
            <div class="carrier-section-title" style="color:#2563eb;">
                <span>🇨🇳 中国电信 (China Telecom) 专属优选</span>
                <span class="badge-carrier badge-ct">${cf.ct.length} 个活跃节点</span>
            </div>
            <div class="table-wrap">
                <table>
                    <thead>
                        <tr>
                            <th style="width:180px;">优选节点 IPv4</th>
                            <th style="width:140px;">核心机房 (Colo)</th>
                            <th style="width:140px;">全国平均 Ping</th>
                            <th>运营商与调度策略</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${renderCarrierRows('中国电信 (CT)', 'badge-ct', cf.ct, siteSettings.optCTIp)}
                    </tbody>
                </table>
            </div>

            <!-- 联通 -->
            <div class="carrier-section-title" style="color:#d97706;">
                <span>🇨🇳 中国联通 (China Unicom) 专属优选</span>
                <span class="badge-carrier badge-cu">${cf.cu.length} 个活跃节点</span>
            </div>
            <div class="table-wrap">
                <table>
                    <thead>
                        <tr>
                            <th style="width:180px;">优选节点 IPv4</th>
                            <th style="width:140px;">核心机房 (Colo)</th>
                            <th style="width:140px;">全国平均 Ping</th>
                            <th>运营商与调度策略</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${renderCarrierRows('中国联通 (CU)', 'badge-cu', cf.cu, siteSettings.optCUIp)}
                    </tbody>
                </table>
            </div>

            <!-- 移动 -->
            <div class="carrier-section-title" style="color:#16a34a;">
                <span>🇨🇳 中国移动 (China Mobile) 专属优选</span>
                <span class="badge-carrier badge-cm">${cf.cm.length} 个活跃节点</span>
            </div>
            <div class="table-wrap">
                <table>
                    <thead>
                        <tr>
                            <th style="width:180px;">优选节点 IPv4</th>
                            <th style="width:140px;">核心机房 (Colo)</th>
                            <th style="width:140px;">全国平均 Ping</th>
                            <th>运营商与调度策略</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${renderCarrierRows('中国移动 (CM)', 'badge-cm', cf.cm, siteSettings.optCMIp)}
                    </tbody>
                </table>
            </div>

            <!-- Anycast -->
            <div class="carrier-section-title" style="color:#475569;">
                <span>🌐 Cloudflare 官方 Anycast 调度节点</span>
                <span class="badge-carrier badge-any">${cf.official.length} 个节点</span>
            </div>
            <div class="table-wrap">
                <table>
                    <thead>
                        <tr>
                            <th style="width:180px;">调度节点 IPv4</th>
                            <th style="width:140px;">核心机房 (Colo)</th>
                            <th style="width:140px;">全国平均 Ping</th>
                            <th>运营商与调度策略</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${renderCarrierRows('CF Anycast', 'badge-any', cf.official, siteSettings.optOfficialIp)}
                    </tbody>
                </table>
            </div>
        </div>

        <footer class="page-footer">
            <p>VPS-Tunnel 纯原生 Node.js VLESS 极速中枢 · 308MB RAM 轻量规格专享</p>
        </footer>
    </div>

    <!-- 弹窗 1: 用户登录 (支持按回车直接登录) -->
    <div class="modal-mask" id="loginModal">
        <div class="modal-dialog">
            <div class="modal-top">
                <h3>👤 登录个人控制台</h3>
                <span style="font-size:14px; cursor:pointer; color:#94a3b8;" onclick="closeModal('loginModal')">✕</span>
            </div>
            <form id="userLoginForm" onsubmit="event.preventDefault(); doLogin();">
                <div class="form-row">
                    <label>登录用户名</label>
                    <input type="text" id="loginUser" placeholder="请输入用户名" autofocus />
                </div>
                <div class="form-row">
                    <label>登录密码</label>
                    <input type="password" id="loginPwd" placeholder="请输入密码并敲击回车" onkeydown="if(event.key==='Enter'||event.keyCode===13){event.preventDefault();doLogin();}" />
                </div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:20px;">
                    <button type="button" class="btn" onclick="closeModal('loginModal')">取消</button>
                    <button type="submit" id="btnLoginSubmit" class="btn btn-primary">登 录</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 弹窗 2: 用户注册 (支持回车注册) -->
    <div class="modal-mask" id="regModal">
        <div class="modal-dialog">
            <div class="modal-top">
                <h3>✨ 注册新专属账号</h3>
                <span style="font-size:14px; cursor:pointer; color:#94a3b8;" onclick="closeModal('regModal')">✕</span>
            </div>
            <form id="userRegForm" onsubmit="event.preventDefault(); doRegister();">
                <div class="form-row">
                    <label>用户名 (至少 3 位)</label>
                    <input type="text" id="regUser" placeholder="输入您的用户名" />
                </div>
                <div class="form-row">
                    <label>设置密码 (至少 6 位)</label>
                    <input type="password" id="regPwd" placeholder="输入登录密码并敲击回车" onkeydown="if(event.key==='Enter'||event.keyCode===13){event.preventDefault();doRegister();}" />
                </div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:20px;">
                    <button type="button" class="btn" onclick="closeModal('regModal')">取消</button>
                    <button type="submit" id="btnRegSubmit" class="btn btn-success">立即注册</button>
                </div>
            </form>
        </div>
    </div>

    <!-- 弹窗 3: 节点明文直连复制弹窗 -->
    <div class="modal-mask" id="nodeModal">
        <div class="modal-dialog" style="max-width:560px;">
            <div class="modal-top">
                <h3>📋 专属单节点配置直连列表</h3>
                <span style="font-size:14px; cursor:pointer; color:#94a3b8;" onclick="closeModal('nodeModal')">✕</span>
            </div>
            <div style="font-size:12px; color:var(--text-sub); margin-bottom:12px;">点击对应按钮直接一键复制单节点 VLESS 链接，或直接复制文本导入客户端：</div>
            <div id="nodeListContainer" style="max-height:360px; overflow-y:auto; display:flex; flex-direction:column; gap:10px;">
                <div style="text-align:center; padding:20px; color:#94a3b8;">正在生成节点列表...</div>
            </div>
            <div style="display:flex; justify-content:flex-end; margin-top:16px;">
                <button type="button" class="btn" onclick="closeModal('nodeModal')">关 闭</button>
            </div>
        </div>
    </div>

    <script>
        function openModal(id) {
            document.getElementById(id).style.display = 'flex';
            if (id === 'loginModal') document.getElementById('loginUser').focus();
            if (id === 'regModal') document.getElementById('regUser').focus();
        }
        function closeModal(id) { document.getElementById(id).style.display = 'none'; }

        async function doLogin() {
            const u = document.getElementById('loginUser').value.trim();
            const p = document.getElementById('loginPwd').value.trim();
            const btn = document.getElementById('btnLoginSubmit');
            if (!u || !p) return alert('请输入用户名和密码');
            btn.disabled = true;
            btn.innerText = '登录中...';
            try {
                const res = await fetch('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: u, password: p })
                });
                const d = await res.json();
                if (res.ok) {
                    location.reload();
                } else {
                    alert('登录失败: ' + (d.error || '账号或密码不正确'));
                }
            } catch(e) {
                alert('网络连接错误，请重试');
            } finally {
                btn.disabled = false;
                btn.innerText = '登 录';
            }
        }

        async function doRegister() {
            const u = document.getElementById('regUser').value.trim();
            const p = document.getElementById('regPwd').value.trim();
            const btn = document.getElementById('btnRegSubmit');
            if (!u || !p) return alert('请完整填写用户名与密码');
            btn.disabled = true;
            btn.innerText = '注册中...';
            try {
                const res = await fetch('/api/register', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: u, password: p })
                });
                const d = await res.json();
                if (res.ok) {
                    alert('🎉 注册成功！已为您自动登录专属通道。');
                    location.reload();
                } else {
                    alert('注册失败: ' + (d.error || '未知错误'));
                }
            } catch(e) {
                alert('网络错误，请重试');
            } finally {
                btn.disabled = false;
                btn.innerText = '立即注册';
            }
        }

        function copyTextUniversal(text, successMsg = '✅ 复制成功！') {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(() => {
                    alert(successMsg);
                }).catch(() => {
                    prompt('请按 Ctrl+C 复制以下文本:', text);
                });
            } else {
                prompt('请按 Ctrl+C 复制以下文本:', text);
            }
        }

        function copySubUrlUniversal(extra = '') {
            const el = document.getElementById('subUrlInput');
            if (!el) return;
            let fullUrl = el.value;
            if (fullUrl.startsWith('/')) {
                fullUrl = window.location.origin + fullUrl;
            }
            if (extra) {
                fullUrl += extra;
            }
            copyTextUniversal(fullUrl, '✅ 专属订阅链接已成功复制！可直接导入客户端使用。');
        }

        function oneClickImportClash() {
            const el = document.getElementById('subUrlInput');
            if (!el) return;
            let fullUrl = el.value;
            if (fullUrl.startsWith('/')) fullUrl = window.location.origin + fullUrl;
            const clashUrl = fullUrl + '&target=clash';
            window.location.href = 'clash://install-config?url=' + encodeURIComponent(clashUrl);
        }

        function oneClickImportSurge() {
            const el = document.getElementById('subUrlInput');
            if (!el) return;
            let fullUrl = el.value;
            if (fullUrl.startsWith('/')) fullUrl = window.location.origin + fullUrl;
            const surgeUrl = fullUrl + '&target=surge';
            window.location.href = 'surge:///install-config?url=' + encodeURIComponent(surgeUrl);
        }

        function oneClickImportQX() {
            const el = document.getElementById('subUrlInput');
            if (!el) return;
            let fullUrl = el.value;
            if (fullUrl.startsWith('/')) fullUrl = window.location.origin + fullUrl;
            const qxUrl = fullUrl + '&target=qx';
            window.location.href = 'quantumult-x:///update-configuration?remote-resource=' + encodeURIComponent(qxUrl);
        }


        function copyDecodedLink(encLink) {
            try {
                const link = decodeURIComponent(encLink);
                copyTextUniversal(link, '✅ 该节点直连链接已成功复制到剪贴板！');
            } catch(e) {
                copyTextUniversal(encLink, '✅ 该节点直连链接已成功复制！');
            }
        }

        async function showNodeModal() {
            // 局部 HTML 转义，防订阅内容注入
            function escN(v) { return String(v ?? '').replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
            const el = document.getElementById('subUrlInput');
            if (!el) return;
            let fullUrl = el.value;
            if (fullUrl.startsWith('/')) {
                fullUrl = window.location.origin + fullUrl;
            }
            openModal('nodeModal');
            const cont = document.getElementById('nodeListContainer');
            cont.innerHTML = '<div style="text-align:center; padding:16px;">正在拉取明文节点...</div>';
            try {
                // 确保拉取通用 Base64 或明文
                const fetchUrl = fullUrl.includes('?') ? (fullUrl + '&b64=1') : (fullUrl + '?b64=1');
                const res = await fetch(fetchUrl);
                const txt = await res.text();
                let rawTxt = txt.trim();

                // 智能 Base64 解码：若返回是 Base64 编码，自动还原为换行明文
                if (rawTxt.indexOf('vless://') === -1) {
                    try {
                        rawTxt = atob(rawTxt);
                    } catch(e) {
                        try {
                            rawTxt = decodeURIComponent(escape(atob(rawTxt)));
                        } catch(e2) {}
                    }
                }

                // 安全按换行符拆分节点 (使用 String.fromCharCode 彻底消除正则断行语法错误)
                const lf = String.fromCharCode(10);
                const cr = String.fromCharCode(13);
                const lines = rawTxt.split(lf).map(function(l) {
                    return l.replace(cr, '').trim();
                }).filter(function(l) {
                    return l.indexOf('vless://') === 0;
                });
                if (lines.length === 0) {
                    cont.innerHTML = '<div style="text-align:center; padding:16px; color:#dc2626;">未解析到节点配置，请检查账号状态</div>';
                    return;
                }

                cont.innerHTML = lines.map(function(link, idx) {
                    let label = '节点 #' + (idx + 1);
                    const hashIdx = link.indexOf('#');
                    if (hashIdx !== -1) {
                        try { label = decodeURIComponent(link.substring(hashIdx + 1)); } catch(e){}
                    }
                    const encLink = encodeURIComponent(link);
                    return '<div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:10px 12px; display:flex; align-items:center; justify-content:space-between; gap:10px;">' +
                        '<div style="flex:1; min-width:0;">' +
                            '<div style="font-weight:700; color:#0f172a; font-size:12px; margin-bottom:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' + escN(label) + '</div>' +
                            '<div style="font-family:Consolas, monospace; font-size:11px; color:#64748b; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' + escN(link) + '</div>' +
                        '</div>' +
                        '<button class="btn btn-sm btn-primary" data-link="' + encLink + '" onclick="copyDecodedLink(this.dataset.link)">复制</button>' +
                    '</div>';
                }).join('');
            } catch(e) {
                cont.innerHTML = '<div style="color:#dc2626; padding:16px; text-align:center;">获取节点失败: ' + (e.message || '网络异常') + '</div>';
            }
        }

        window.addEventListener('load', () => {
            const subInput = document.getElementById('subUrlInput');
            if (subInput && subInput.dataset.subpath) {
                subInput.value = window.location.origin + subInput.dataset.subpath;
            }
        });
    </script>
</body>
</html>`;
}

function renderCarrierRows(carrierName, badgeClass, list, overrideIp) {
    if (!list || list.length === 0) {
        return `<tr><td colspan="4" style="text-align:center; padding:16px; color:#94a3b8;">微测网动态抓取中...</td></tr>`;
    }
    return list.map((item, idx) => {
        const isOverride = idx === 0 && overrideIp && overrideIp !== item.ip;
        const displayIp = isOverride ? overrideIp : item.ip;
        return `<tr>
            <td>
                <strong style="font-family:Consolas, monospace; font-size:13px; color:#0f172a;">${displayIp}</strong>
                ${isOverride ? '<span style="font-size:10px; color:#d97706; background:#fffbeb; padding:1px 5px; border-radius:3px; border:1px solid #fde68a; margin-left:4px;">首选覆盖</span>' : ''}
            </td>
            <td>
                <span style="font-weight:700; color:#2563eb; background:#eff6ff; padding:2px 8px; border-radius:4px; border:1px solid #dbeafe; font-family:Consolas, monospace;">${item.colo || 'HKG'}</span>
            </td>
            <td>
                <span class="rtt-pill">${item.rtt ? item.rtt + ' ms' : '--'}</span>
            </td>
            <td>
                <div style="display:flex; align-items:center; gap:8px;">
                    <span class="badge-carrier ${badgeClass}">${carrierName}</span>
                    <span style="color:#16a34a; font-weight:600; font-size:12px;">🟢 畅通直连</span>
                    <span style="font-size:11px; color:#64748b;">(第 ${idx + 1} 优选)</span>
                </div>
            </td>
        </tr>`;
    }).join('');
}

// ──────────────── 管理后台页面渲染 ────────────────
// ──────────────── 管理后台页面渲染 ────────────────
function renderAdminLoginPage(setupMode = false) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escHtml(getServerGeoTitle())} · VPS-Tunnel 登录</title>
    <style>
        :root {
            --el-primary: #2563eb;
            --el-primary-hover: #1d4ed8;
            --el-bg: #f1f5f9;
            --el-text-main: #0f172a;
            --el-text-sub: #475569;
            --el-border: #cbd5e1;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            background: #f1f5f9;
            color: var(--el-text-main);
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
        }
        .login-box {
            background: #ffffff;
            border: 1px solid #e2e8f0;
            border-radius: 12px;
            width: 100%;
            max-width: 400px;
            padding: 36px 32px;
            box-shadow: 0 10px 25px -5px rgba(15, 23, 42, 0.08), 0 8px 10px -6px rgba(15, 23, 42, 0.04);
        }
        .brand-header {
            text-align: center;
            margin-bottom: 28px;
        }
        .brand-badge {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 48px;
            height: 48px;
            border-radius: 10px;
            background: #eff6ff;
            color: #2563eb;
            font-size: 26px;
            margin-bottom: 12px;
            border: 1px solid #dbeafe;
        }
        .brand-title {
            font-size: 20px;
            font-weight: 700;
            color: #0f172a;
            letter-spacing: -0.3px;
        }
        .brand-desc {
            font-size: 13px;
            color: #64748b;
            margin-top: 5px;
        }
        .form-group {
            margin-bottom: 20px;
            text-align: left;
        }
        .form-label {
            display: block;
            font-size: 13px;
            font-weight: 600;
            color: #334155;
            margin-bottom: 8px;
        }
        .input-control {
            width: 100%;
            height: 42px;
            padding: 0 14px;
            font-size: 14px;
            border: 1px solid #cbd5e1;
            border-radius: 6px;
            outline: none;
            background: #ffffff;
            color: #0f172a;
            transition: all 0.15s ease-in-out;
        }
        .input-control:focus {
            border-color: #2563eb;
            box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
        }
        .submit-btn {
            width: 100%;
            height: 42px;
            background: #2563eb;
            color: #ffffff;
            border: none;
            border-radius: 6px;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
            transition: background-color 0.15s;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
        }
        .submit-btn:hover {
            background: #1d4ed8;
        }
        .submit-btn:disabled {
            opacity: 0.7;
            cursor: not-allowed;
        }
        .error-alert {
            display: none;
            background: #fef2f2;
            border: 1px solid #fee2e2;
            color: #dc2626;
            font-size: 13px;
            padding: 10px 12px;
            border-radius: 6px;
            margin-bottom: 18px;
            align-items: center;
            gap: 8px;
        }
        .card-footer {
            margin-top: 24px;
            text-align: center;
            font-size: 12px;
            color: #94a3b8;
            border-top: 1px solid #f1f5f9;
            padding-top: 16px;
        }
        body.setup-locked { background: #0f172a; }
        .setup-backdrop {
            position: fixed; inset: 0;
            background: rgba(15, 23, 42, 0.62);
            backdrop-filter: blur(4px);
            display: flex; align-items: center; justify-content: center;
            padding: 20px; z-index: 9999;
        }
        .setup-modal {
            background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px;
            width: 100%; max-width: 430px; padding: 30px 28px;
            box-shadow: 0 24px 60px -12px rgba(15, 23, 42, 0.45);
        }
        .setup-modal-head { text-align: center; margin-bottom: 14px; }
        .setup-modal-badge {
            display: inline-flex; align-items: center; justify-content: center;
            width: 46px; height: 46px; border-radius: 10px;
            background: #eff6ff; color: #2563eb; font-size: 24px;
            border: 1px solid #dbeafe; margin-bottom: 10px;
        }
        .setup-modal h3 { font-size: 17px; font-weight: 700; color: #0f172a; }
        .setup-modal-tip {
            background: #eff6ff; border: 1px solid #dbeafe; color: #1e40af;
            font-size: 13px; line-height: 1.6; padding: 10px 12px;
            border-radius: 6px; margin-bottom: 18px;
        }
        @media (max-width: 480px) { .setup-modal { padding: 24px 20px; } }
    </style>
</head>
<body${setupMode ? ' class="setup-locked"' : ''}>
    ${setupMode ? `
    <div class="setup-backdrop" role="dialog" aria-modal="true" aria-labelledby="setupTitle">
        <div class="setup-modal">
            <div class="setup-modal-head">
                <div class="setup-modal-badge">🔐</div>
                <h3 id="setupTitle">首次使用 · 设置管理员密码</h3>
            </div>
            <div class="setup-modal-tip">管理后台当前没有密码。请先设置管理员密码后才能进入；未设置前无法访问管理后台。</div>
            <div id="errMsg" class="error-alert"></div>
            <form id="adminLoginForm" onsubmit="event.preventDefault(); doSetupPassword();">
                <div class="form-group">
                    <label class="form-label" for="pwd">设置管理员密码（10–256 位）</label>
                    <input type="password" id="pwd" class="input-control" placeholder="设置管理员密码" autocomplete="new-password" minlength="10" maxlength="256" required autofocus />
                </div>
                <div class="form-group">
                    <label class="form-label" for="pwd2">确认管理员密码</label>
                    <input type="password" id="pwd2" class="input-control" placeholder="再次输入密码" autocomplete="new-password" required />
                </div>
                <button type="submit" id="btnSubmit" class="submit-btn">设置密码并进入</button>
            </form>
            <div class="card-footer"><span>密码会写入部署配置并立即生效；设置成功后自动进入后台。请由管理员本人完成首次设置。</span></div>
        </div>
    </div>
    ` : `
    <div class="login-box">
        <div class="brand-header">
            <div class="brand-badge">🛡️</div>
            <div class="brand-title">VPS-Tunnel 运维控制台</div>
            <div class="brand-desc">512MB 原生轻核 · 0依赖高性能隧道</div>
        </div>

        <div id="errMsg" class="error-alert"></div>

        <form id="adminLoginForm" onsubmit="event.preventDefault(); doAdminLogin();">
            <div class="form-group">
                <label class="form-label" for="pwd">管理员认证密钥 (ADMIN_PASSWORD)</label>
                <input type="password" id="pwd" class="input-control" placeholder="请输入管理员登录密码并回车" autofocus autocomplete="current-password" onkeydown="if(event.key==='Enter'||event.keyCode===13){event.preventDefault();doAdminLogin();}" />
            </div>
            <button type="submit" id="btnSubmit" class="submit-btn">登 录 控 制 台</button>
        </form>
        <div class="card-footer"><span>翼龙面板单端口专享 · 敲击回车直接登录</span></div>
    </div>
    `}

    <script>
        const SETUP_MODE = ${setupMode};
        async function doSetupPassword() {
            const p = document.getElementById('pwd');
            const p2 = document.getElementById('pwd2');
            const errDiv = document.getElementById('errMsg');
            const btn = document.getElementById('btnSubmit');
            const pwd = p.value.trim(), confirm = p2.value.trim();
            if (!pwd) {
                errDiv.style.display = 'flex'; errDiv.innerText = '⚠️ 请输入密码'; p.focus(); return;
            }
            if (pwd !== confirm) {
                errDiv.style.display = 'flex'; errDiv.innerText = '⚠️ 两次密码不一致'; p2.select(); return;
            }
            errDiv.style.display = 'none'; btn.disabled = true; btn.innerText = '正在设置...';
            try {
                const res = await fetch('/admin/api/setup-password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: pwd, confirm })
                });
                const data = await res.json();
                if (res.ok) { location.href = '/admin'; }
                else { errDiv.style.display = 'flex'; errDiv.innerText = '❌ ' + (data.error || '设置失败'); }
            } catch (e) {
                errDiv.style.display = 'flex'; errDiv.innerText = '❌ 网络异常';
            } finally { btn.disabled = false; btn.innerText = '设置密码并进入'; }
        }

        async function doAdminLogin() {
            const pwdInput = document.getElementById('pwd');
            const p = pwdInput.value.trim();
            const errDiv = document.getElementById('errMsg');
            const btn = document.getElementById('btnSubmit');

            if (!p) {
                errDiv.style.display = 'flex';
                errDiv.innerText = '⚠️ 请输入管理员登录密码';
                pwdInput.focus();
                return;
            }

            errDiv.style.display = 'none';
            btn.disabled = true;
            btn.innerText = '正在验证密钥...';

            try {
                const res = await fetch('/admin/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: p })
                });
                const data = await res.json();
                if (res.ok) {
                    location.href = '/admin';
                } else {
                    errDiv.style.display = 'flex';
                    errDiv.innerText = '❌ 认证失败: ' + (data.error || '密码错误，请核对 .env');
                    pwdInput.select();
                }
            } catch (e) {
                errDiv.style.display = 'flex';
                errDiv.innerText = '❌ 网络请求异常，请检查服务器连接';
            } finally {
                btn.disabled = false;
                btn.innerText = '登 录 控 制 台';
            }
        }

        window.addEventListener('load', () => {
            const pwdInput = document.getElementById('pwd');
            if (pwdInput) {
                pwdInput.focus();
                pwdInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.keyCode === 13) {
                        e.preventDefault();
                        if (SETUP_MODE) doSetupPassword(); else doAdminLogin();
                    }
                });
            }
            const pwd2 = document.getElementById('pwd2');
            if (pwd2) pwd2.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); doSetupPassword(); }
            });
        });
    </script>
</body>
</html>`;
}

function renderAdminDashboardPage() {
    const geoTitle = escHtml(getServerGeoTitle());
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${geoTitle} 运维管理中枢 (Pro Admin)</title>
    <style>
        :root {
            --primary: #2563eb;
            --primary-hover: #1d4ed8;
            --primary-light: #eff6ff;
            --success: #16a34a;
            --success-light: #f0fdf4;
            --warning: #d97706;
            --warning-light: #fffbeb;
            --danger: #dc2626;
            --danger-light: #fef2f2;
            --bg-page: #f8fafc;
            --bg-card: #ffffff;
            --border-color: #e2e8f0;
            --text-main: #0f172a;
            --text-sub: #475569;
            --text-muted: #94a3b8;
            --sidebar-bg: #0f172a;
            --sidebar-hover: #1e293b;
            --sidebar-active: #2563eb;
            --sidebar-text: #94a3b8;
            --sidebar-text-active: #ffffff;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
            background: var(--bg-page);
            color: var(--text-main);
            font-size: 13px;
            min-height: 100vh;
            display: flex;
        }
        /* 左侧固定侧边栏 */
        aside.sidebar {
            width: 220px;
            background: var(--sidebar-bg);
            flex-shrink: 0;
            display: flex;
            flex-direction: column;
            border-right: 1px solid #1e293b;
            min-height: 100vh;
        }
        .sidebar-brand {
            height: 56px;
            padding: 0 18px;
            display: flex;
            align-items: center;
            gap: 10px;
            border-bottom: 1px solid #1e293b;
        }
        .brand-logo {
            width: 30px;
            height: 30px;
            background: #2563eb;
            border-radius: 6px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 16px;
            color: #fff;
        }
        .brand-name {
            font-size: 14px;
            font-weight: 700;
            color: #ffffff;
            letter-spacing: -0.2px;
        }
        .brand-tag {
            font-size: 10px;
            padding: 1px 5px;
            background: rgba(37, 99, 235, 0.2);
            color: #60a5fa;
            border-radius: 4px;
            border: 1px solid rgba(96, 165, 250, 0.3);
            margin-left: auto;
        }
        .sidebar-menu {
            flex: 1;
            padding: 14px 10px;
            list-style: none;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .menu-item {
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 10px 14px;
            border-radius: 6px;
            color: var(--sidebar-text);
            font-weight: 500;
            cursor: pointer;
            transition: all 0.15s ease-in-out;
            user-select: none;
        }
        .menu-item:hover {
            background: var(--sidebar-hover);
            color: #f1f5f9;
        }
        .menu-item.active {
            background: var(--sidebar-active);
            color: var(--sidebar-text-active);
            font-weight: 600;
        }
        .sidebar-footer {
            padding: 14px 16px;
            border-top: 1px solid #1e293b;
            font-size: 11px;
            color: #64748b;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        /* 右侧主体布局 */
        .main-wrapper {
            flex: 1;
            display: flex;
            flex-direction: column;
            min-width: 0;
            overflow-y: auto;
        }
        /* 顶部导航条 */
        header.top-header {
            height: 56px;
            background: #ffffff;
            border-bottom: 1px solid var(--border-color);
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 0 24px;
            position: sticky;
            top: 0;
            z-index: 100;
        }
        .header-title-box {
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .header-breadcrumb {
            font-size: 13px;
            color: var(--text-sub);
        }
        .header-breadcrumb strong {
            color: var(--text-main);
            font-weight: 600;
        }
        .header-actions {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        .status-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 10px;
            background: #f0fdf4;
            color: #16a34a;
            border: 1px solid #bbf7d0;
            border-radius: 9999px;
            font-size: 12px;
            font-weight: 500;
        }
        .pulse-dot {
            width: 7px;
            height: 7px;
            background: #16a34a;
            border-radius: 50%;
            box-shadow: 0 0 0 2px rgba(22, 163, 74, 0.2);
        }
        /* 内容区域 */
        .content-container {
            padding: 24px;
            max-width: 1280px;
            width: 100%;
            margin: 0 auto;
        }
        /* KPI 卡片组 */
        .kpi-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
            gap: 16px;
            margin-bottom: 20px;
        }
        .kpi-card {
            background: var(--bg-card);
            border: 1px solid var(--border-color);
            border-radius: 8px;
            padding: 16px 18px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            box-shadow: 0 1px 2px 0 rgba(0, 0, 0, 0.03);
        }
        .kpi-label {
            font-size: 12px;
            font-weight: 500;
            color: var(--text-sub);
            margin-bottom: 4px;
        }
        .kpi-val {
            font-size: 22px;
            font-weight: 700;
            color: var(--text-main);
            letter-spacing: -0.5px;
        }
        .kpi-sub {
            font-size: 11px;
            color: var(--text-muted);
            margin-top: 3px;
        }
        .kpi-icon-wrap {
            width: 44px;
            height: 44px;
            border-radius: 8px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 20px;
            flex-shrink: 0;
        }
        /* 面板卡片主体 */
        .card-panel {
            background: var(--bg-card);
            border: 1px solid var(--border-color);
            border-radius: 8px;
            padding: 20px 22px;
            margin-bottom: 20px;
            box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.03);
        }
        .panel-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 18px;
            flex-wrap: wrap;
            gap: 12px;
            border-bottom: 1px solid #f1f5f9;
            padding-bottom: 14px;
        }
        .panel-title {
            font-size: 15px;
            font-weight: 700;
            color: var(--text-main);
            display: flex;
            align-items: center;
            gap: 8px;
        }
        .panel-subtitle {
            font-size: 12px;
            color: var(--text-sub);
            margin-top: 3px;
        }
        /* 按钮与控件 */
        .btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            padding: 7px 14px;
            font-size: 12px;
            font-weight: 600;
            border-radius: 6px;
            cursor: pointer;
            border: 1px solid var(--border-color);
            background: #ffffff;
            color: var(--text-main);
            transition: all 0.15s ease-in-out;
            text-decoration: none;
            white-space: nowrap;
        }
        .btn:hover { background: #f8fafc; border-color: #cbd5e1; }
        .btn-primary { background: var(--primary); color: #fff; border-color: var(--primary); }
        .btn-primary:hover { background: var(--primary-hover); }
        .btn-success { background: var(--success); color: #fff; border-color: var(--success); }
        .btn-success:hover { background: #15803d; }
        .btn-danger { background: var(--danger); color: #fff; border-color: var(--danger); }
        .btn-danger:hover { background: #b91c1c; }
        .btn-sm { padding: 4px 8px; font-size: 11px; }

        /* 表格样式 */
        .table-wrap {
            overflow-x: auto;
            border: 1px solid var(--border-color);
            border-radius: 6px;
        }
        th.sortable {
            cursor: pointer;
            user-select: none;
            transition: all 0.2s ease;
        }
        .mobile-clickable-cell {
            cursor: pointer;
            padding: 3px 5px;
            border-radius: 4px;
            transition: all 0.15s ease;
        }
        .mobile-clickable-cell:hover {
            background: #eff6ff;
        }
        .mobile-sub-tag {
            display: none;
        }
        th.sortable:hover {
            background-color: #f1f5f9;
            color: var(--primary);
        }
        .sort-icon {
            display: inline-block;
            margin-left: 3px;
            font-size: 11px;
            opacity: 0.75;
        }

        /* 现代化 Element UI 风格分页器 */
        .pagination-bar {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 12px 16px;
            border-top: 1px solid var(--border-color);
            background: #ffffff;
            flex-wrap: wrap;
            gap: 10px;
        }
        .page-btn {
            min-width: 30px;
            height: 30px;
            padding: 0 8px;
            font-size: 12px;
            font-weight: 500;
            border: 1px solid var(--border-color);
            background: #ffffff;
            color: var(--text-main);
            border-radius: 4px;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            transition: all 0.15s ease-in-out;
            user-select: none;
        }
        .page-btn:hover:not(:disabled) {
            color: var(--primary);
            border-color: var(--primary);
            background: var(--primary-light);
        }
        .page-btn.active {
            background: var(--primary);
            color: #ffffff;
            border-color: var(--primary);
            font-weight: 600;
        }
        .page-btn:disabled {
            color: #cbd5e1;
            background: #f8fafc;
            border-color: #e2e8f0;
            cursor: not-allowed;
        }
        .page-ellipsis {
            padding: 0 4px;
            color: #94a3b8;
            font-size: 12px;
            user-select: none;
        }
        table {
            width: 100%;
            border-collapse: collapse;
            text-align: left;
        }
        th {
            background: #f8fafc;
            color: #475569;
            padding: 11px 14px;
            font-weight: 600;
            font-size: 12px;
            border-bottom: 1px solid var(--border-color);
            white-space: nowrap;
        }
        td {
            padding: 12px 14px;
            border-bottom: 1px solid #f1f5f9;
            color: var(--text-main);
            vertical-align: middle;
        }
        tr:last-child td { border-bottom: none; }
        tr:hover td { background: #f8fafc; }

        .tag {
            display: inline-flex;
            align-items: center;
            padding: 3px 8px;
            border-radius: 4px;
            font-size: 11px;
            font-weight: 600;
            white-space: nowrap;
        }
        .tag-ok { background: #f0fdf4; color: #16a34a; border: 1px solid #bbf7d0; }
        .tag-ban { background: #fef2f2; color: #dc2626; border: 1px solid #fecaca; }
        .tag-warn { background: #fffbeb; color: #d97706; border: 1px solid #fde68a; }

        .uuid-badge {
            font-family: Consolas, monospace;
            cursor: pointer;
            color: #2563eb;
            background: #eff6ff;
            padding: 3px 7px;
            border-radius: 4px;
            font-size: 12px;
            border: 1px solid #dbeafe;
            display: inline-block;
            transition: all 0.15s;
        }
        .uuid-badge:hover { background: #dbeafe; }

        /* 进度条 */
        .progress-bar-wrap {
            width: 110px;
            height: 6px;
            background: #e2e8f0;
            border-radius: 3px;
            overflow: hidden;
            margin-top: 4px;
        }
        .progress-bar-inner {
            height: 100%;
            background: #2563eb;
            border-radius: 3px;
        }

        /* 运营商配置卡片 */
        .carrier-card {
            background: #ffffff;
            border: 1px solid var(--border-color);
            border-radius: 8px;
            padding: 16px;
            margin-bottom: 14px;
        }
        .carrier-card-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 10px;
        }

        /* 表单样式 */
        .form-row { margin-bottom: 16px; }
        .form-row label {
            display: block;
            font-size: 12px;
            font-weight: 600;
            color: var(--text-sub);
            margin-bottom: 6px;
        }
        .form-row input, .form-row select, .form-row textarea {
            width: 100%;
            padding: 8px 12px;
            font-size: 13px;
            border: 1px solid var(--border-color);
            border-radius: 6px;
            outline: none;
            background: #ffffff;
            color: var(--text-main);
            transition: border-color 0.15s;
        }
        .form-row input:focus, .form-row select:focus, .form-row textarea:focus {
            border-color: var(--primary);
            box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.1);
        }

        /* 终端输出视窗 (符合宪法黑底绿字) */
        .terminal-box {
            background: #0f172a;
            border: 1px solid #1e293b;
            border-radius: 6px;
            padding: 14px 16px;
            font-family: Consolas, "Courier New", monospace;
            font-size: 12px;
            color: #22c55e;
            line-height: 1.6;
            min-height: 160px;
            max-height: 300px;
            overflow-y: auto;
            white-space: pre-wrap;
        }

        /* 弹窗遮罩 */
        .modal-mask {
            position: fixed;
            inset: 0;
            background: rgba(15, 23, 42, 0.5);
            display: none;
            align-items: center;
            justify-content: center;
            z-index: 1000;
            backdrop-filter: blur(2px);
        }
        .modal-card {
            background: #ffffff;
            border-radius: 10px;
            width: 90%;
            max-width: 480px;
            padding: 24px 26px;
            box-shadow: 0 20px 25px -5px rgba(0,0,0,0.1), 0 10px 10px -5px rgba(0,0,0,0.04);
            border: 1px solid var(--border-color);
        }
        .modal-title-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-bottom: 18px;
            border-bottom: 1px solid #f1f5f9;
            padding-bottom: 10px;
        }
        .modal-title-bar h3 {
            font-size: 15px;
            font-weight: 700;
            color: var(--text-main);
        }

        /* 搜索框 */
        .search-box {
            display: flex;
            align-items: center;
            gap: 6px;
            background: #ffffff;
            border: 1px solid var(--border-color);
            border-radius: 6px;
            padding: 0 10px;
            height: 32px;
        }
        .search-box input {
            border: none;
            outline: none;
            font-size: 12px;
            width: 160px;
        }

        /* 移动端深度自适应适配 (Element Plus Pro 移动端规范) */
        @media (max-width: 768px) {
            body {
                flex-direction: column;
            }
            aside.sidebar {
                width: 100%;
                min-height: auto;
                border-right: none;
                border-bottom: 1px solid #1e293b;
            }
            .sidebar-brand {
                height: 48px;
                padding: 0 14px;
            }
            .sidebar-menu {
                flex-direction: row;
                overflow-x: auto;
                padding: 6px 10px;
                gap: 6px;
                -webkit-overflow-scrolling: touch;
            }
            .menu-item {
                padding: 6px 12px;
                font-size: 12px;
                white-space: nowrap;
                flex-shrink: 0;
            }
            .sidebar-footer { display: none; }
            header.top-header {
                height: 48px;
                padding: 0 14px;
            }
            .header-breadcrumb { display: none; }
            .content-container {
                padding: 12px 10px;
            }
            .kpi-grid {
                grid-template-columns: 1fr 1fr;
                gap: 10px;
            }
            .kpi-card { padding: 12px 14px; }
            .kpi-val { font-size: 17px; }
            .kpi-icon-wrap { width: 36px; height: 36px; font-size: 16px; }
            .card-panel { padding: 14px 12px; }
            .panel-header {
                flex-direction: column;
                align-items: stretch;
                gap: 10px;
            }
            .search-box { width: 100%; }
            .search-box input { width: 100%; }
            .table-wrap {
                overflow-x: hidden !important;
            }
            .table-wrap table {
                min-width: 100% !important;
                width: 100% !important;
                table-layout: fixed;
            }
            .table-wrap th, .table-wrap td {
                padding: 8px 6px !important;
            }
            /* 手机端隐藏冗余列：UUID、注册时间、到期时间、状态标签、桌面操作按钮 */
            .col-desktop {
                display: none !important;
            }
            /* 手机端 3 列专属自适应比例 */
            .col-mobile-user {
                width: 44% !important;
            }
            .col-mobile-traffic {
                width: 38% !important;
            }
            .col-mobile-online {
                width: 18% !important;
                text-align: center !important;
            }
            .mobile-clickable-cell {
                cursor: pointer;
                border-radius: 4px;
                padding: 4px 6px;
                background: #f8fafc;
                border: 1px dashed #cbd5e1;
                transition: background 0.15s ease;
            }
            .mobile-clickable-cell:active {
                background: #e2e8f0;
            }
            .mobile-sub-tag {
                display: block !important;
                font-size: 10px;
                color: #64748b;
                margin-top: 2px;
            }
            .panel-toolbar {
                display: flex;
                flex-direction: column;
                gap: 8px;
                width: 100%;
            }
            .panel-toolbar .search-box,
            .panel-toolbar select {
                width: 100% !important;
                box-sizing: border-box;
            }
            .panel-toolbar-btns {
                display: flex;
                gap: 8px;
                width: 100%;
            }
            .panel-toolbar-btns .btn {
                flex: 1;
                justify-content: center;
            }
            .modal-card {
                width: 95%;
                max-width: 440px;
                max-height: 88vh;
                overflow-y: auto;
                padding: 16px 14px;
            }
        }
</style>
</head>
<body>
    <!-- 左侧侧边栏导航 -->
    <aside class="sidebar">
        <div class="sidebar-brand">
            <div class="brand-logo">🛡️</div>
            <div class="brand-name" id="adminBrandName">${geoTitle}</div>
            <span class="brand-tag">v2.6 Pro</span>
        </div>
        <ul class="sidebar-menu">
            <li class="menu-item active" id="menu_users" onclick="switchNav('users')">
                <span>👥</span> <span>用户风控中心</span>
            </li>
            <li class="menu-item" id="menu_cdn" onclick="switchNav('cdn')">
                <span>🚀</span> <span>三网优选调度</span>
            </li>
            <li class="menu-item" id="menu_sys" onclick="switchNav('sys')">
                <span>⚡</span> <span>隧道与系统变量</span>
            </li>
            <li class="menu-item" id="menu_status" onclick="switchNav('status')">
                <span>📊</span> <span>容器探针监控</span>
            </li>
        </ul>
        <div class="sidebar-footer">
            <div style="color:#e2e8f0; font-weight:600;">Linux VPS 高性能中枢</div>
            <div>0依赖 · 单端口 · 0ms即刻生效</div>
        </div>
    </aside>

    <!-- 右侧主体内容 -->
    <div class="main-wrapper">
        <header class="top-header">
            <div class="header-title-box">
                <span style="font-size:16px;">📂</span>
                <span class="header-breadcrumb">控制台 / <strong id="curNavTitle">用户风控中心</strong></span>
            </div>
            <div class="header-actions">
                <div class="status-badge">
                    <span class="pulse-dot"></span>
                    <span>核心引擎运行中</span>
                </div>
                <button class="btn btn-sm" onclick="restartCoreService()" style="background:#eff6ff; color:#2563eb; border-color:#bfdbfe;" title="平滑重启 Node 微服务以应用全新配置">🔄 重启核心</button>
                <a href="/" target="_blank" class="btn btn-sm">🌐 前台微测网 ↗</a>
                <a href="/admin/logout" class="btn btn-sm btn-danger">退出登录</a>
            </div>
        </header>

        <div class="content-container">
            <!-- 🚑 智能探针异常告警横幅 (自动监测 8001 / 19900 与 Argo 隧道，异常时显现并支持一键自愈) -->
            <div id="selfHealAlertBanner" style="display:none; background:#fef0f0; border:1px solid #fde2e2; border-radius:6px; padding:12px 18px; margin-bottom:16px; align-items:center; justify-content:space-between; gap:12px; color:#f56c6c;">
                <div style="display:flex; align-items:center; gap:10px; font-size:13px; font-weight:500;">
                    <span style="font-size:18px;">⚠️</span>
                    <span id="selfHealAlertMsg">检测到本地 8001 桥接或 Argo 隧道握手异常（可能导致客户端节点测速全部为 -1），建议立即执行自愈！</span>
                </div>
                <div style="display:flex; gap:8px;">
                    <button class="btn btn-sm btn-danger" onclick="triggerSelfHeal(this)" style="background:#f56c6c; border-color:#f56c6c; color:#fff; font-weight:600;">🚑 一键自愈修复</button>
                </div>
            </div>

            <!-- 核心 KPI 动态指标栏 -->
            <div class="kpi-grid">
                <div class="kpi-card">
                    <div>
                        <div class="kpi-label">注册用户总数</div>
                        <div class="kpi-val" id="kpi_user_count">--</div>
                        <div class="kpi-sub">风控池持久化落盘</div>
                    </div>
                    <div class="kpi-icon-wrap" style="background:#eff6ff; color:#2563eb;">👥</div>
                </div>
                <div class="kpi-card">
                    <div>
                        <div class="kpi-label">活跃并发长连接</div>
                        <div class="kpi-val" id="kpi_conns" style="color:#16a34a;">0</div>
                        <div class="kpi-sub">0ms 立即定向掐断支持</div>
                    </div>
                    <div class="kpi-icon-wrap" style="background:#f0fdf4; color:#16a34a;">⚡</div>
                </div>
                <div class="kpi-card">
                    <div>
                        <div class="kpi-label">Node.js RSS 内存</div>
                        <div class="kpi-val" id="kpi_rss" style="color:#2563eb;">--</div>
                        <div class="kpi-sub">常驻极低 · 高并发零卡顿</div>
                    </div>
                    <div class="kpi-icon-wrap" style="background:#eff6ff; color:#2563eb;">🧠</div>
                </div>
                <div class="kpi-card">
                    <div>
                        <div class="kpi-label">微测网动态同步</div>
                        <div class="kpi-val" id="kpi_wetest_status" style="font-size:16px; color:#d97706;">自动就绪</div>
                        <div class="kpi-sub" id="kpi_wetest_time">最近同步: --</div>
                    </div>
                    <div class="kpi-icon-wrap" style="background:#fffbeb; color:#d97706;">🌐</div>
                </div>
            </div>

            <!-- PANEL 1: 用户管理与风控 -->
            <div class="card-panel" id="panel_users">
                <div class="panel-header">
                    <div>
                        <div class="panel-title">👥 用户账号与定向风控控制台</div>
                        <div class="panel-subtitle">⚡ 账号即改即效：删除/封禁立即定向切断连接，新增/解封立即可用，对其他在线用户绝对 0 影响。</div>
                    </div>
                    <div class="panel-toolbar" style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                        <div class="search-box" style="position:relative; display:flex; align-items:center; min-width:220px;">
                            <span>🔍</span>
                            <input type="text" id="userSearchInput" name="search_user_no_autofill" autocomplete="off" placeholder="输入用户名或 UUID 实时搜索..." oninput="filterUsers()" style="padding-right:24px;" />
                            <span id="clearUserSearchBtn" onclick="clearUserSearch()" style="position:absolute; right:8px; cursor:pointer; color:#94a3b8; font-size:12px; display:none;" title="清空搜索">✕</span>
                        </div>
                        <select id="userSortSelect" onchange="changeUserSortSelect(this.value)" style="padding:4px 8px; font-size:12px; height:34px; border:1px solid #cbd5e1; border-radius:4px; background:#fff; color:#334155; cursor:pointer;" title="快速排序">
                            <option value="default">↕️ 默认排列</option>
                            <option value="onlineConns_desc">⚡ 在线 (从多到少 降序)</option>
                            <option value="onlineConns_asc">⚡ 在线 (从少到多 升序)</option>
                            <option value="createdTime_desc">📅 注册时间 (最新优先 降序)</option>
                            <option value="createdTime_asc">📅 注册时间 (最早优先 升序)</option>
                            <option value="trafficUsed_desc">📊 流量使用 (从大到小 降序)</option>
                            <option value="trafficUsed_asc">📊 流量使用 (从小到大 升序)</option>
                        </select>
                        <div class="panel-toolbar-btns">
                            <button class="btn btn-primary" onclick="openAddUserModal()">➕ 添加新用户</button>
                            <button class="btn" onclick="fetchUsers()">🔄 刷新</button>
                        </div>
                    </div>
                </div>

                <div class="table-wrap">
                    <table>
                        <thead>
                            <tr>
                                <th class="col-mobile-user" style="width:120px;">账号名称</th>
                                <th class="col-desktop" style="width:240px;">专属连接 UUID (点击复制)</th>
                                <th class="col-mobile-traffic sortable" style="width:150px;" onclick="toggleUserSort('trafficUsed')" id="th_sort_trafficUsed" title="点击切换流量使用正序/降序">已用流量 <span class="sort-icon" id="icon_sort_trafficUsed">⇅</span></th>
                                <th class="col-desktop sortable" style="width:130px;" onclick="toggleUserSort('createdTime')" id="th_sort_createdTime" title="点击切换注册时间正序/降序">注册时间 <span class="sort-icon" id="icon_sort_createdTime">⇅</span></th>
                                <th class="col-desktop" style="width:100px;">到期时间</th>
                                <th class="col-desktop" style="width:80px;">状态</th>
                                <th class="col-mobile-online sortable" style="width:85px; text-align:center;" onclick="toggleUserSort('onlineConns')" id="th_sort_onlineConns" title="点击切换在线连接正序/降序">在线 <span class="sort-icon" id="icon_sort_onlineConns">⇅</span></th>
                                <th class="col-desktop" style="min-width:280px;">运维与设置</th>
                            </tr>
                        </thead>
                        <tbody id="usersTbody">
                            <tr><td colspan="8" style="text-align:center; padding:24px; color:var(--text-muted);">正在载入用户数据...</td></tr>
                        </tbody>
                    </table>

                    <!-- 现代化分页导航条 (每页固定5条) -->
                    <div id="usersPagination" class="pagination-bar">
                        <div class="pagination-info" id="usersPaginationInfo" style="font-size:12px; color:var(--text-sub);">
                            共 <b id="totalUsersCount" style="color:var(--text-main);">0</b> 条用户 · 每页 <b>5</b> 条 · 第 <b id="currentUserPageNum" style="color:var(--primary);">1</b> / <span id="totalUserPagesNum">1</span> 页
                        </div>
                        <div class="pagination-controls" style="display:flex; gap:6px; align-items:center;">
                            <button class="page-btn" id="btnUserPrevPage" onclick="prevUserPage()" title="上一页">‹ 上一页</button>
                            <div id="userPageNumbers" style="display:flex; gap:4px; align-items:center;"></div>
                            <button class="page-btn" id="btnUserNextPage" onclick="nextUserPage()" title="下一页">下一页 ›</button>
                        </div>
                    </div>
                </div>
            </div>

            <!-- PANEL 2: 三网优选调度 -->
            <div class="card-panel" id="panel_cdn" style="display:none;">
                <div class="panel-header">
                    <div>
                        <div class="panel-title">🚀 微测网三网动态优选分发中心</div>
                        <div class="panel-subtitle">自动清洗剔除 AWS，精准将真实电信、联通、移动优选节点分发给订阅客户端。</div>
                    </div>
                    <button class="btn btn-primary" id="btnSyncWetest" onclick="manualSyncWetest()">🔄 立即全量拉取微测网</button>
                </div>

                <!-- 🛡️ 原生端口直连节点开关 (默认关闭，防公网 IP 被封) -->
                <div class="carrier-card" style="border-left:4px solid #ef4444; margin-bottom:16px;">
                    <div class="carrier-card-header">
                        <div>
                            <span style="font-weight:700; color:#dc2626; font-size:14px;">🛡️ VPS 原生端口直连节点 (Raw IP:Port)</span>
                            <div style="font-size:12px; color:#64748b; margin-top:2px;">无 CDN/Argo 保护的原生 IP 端口直连。国内直连容易被墙，默认关闭，按需开启。</div>
                        </div>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; color:#dc2626; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableDirectNode" /> <span>启用直连下发</span>
                        </label>
                    </div>
                </div>

                <div style="background:#f8fafc; border:1px solid var(--border-color); border-radius:6px; padding:12px 16px; margin-bottom:16px;">
                    <label style="display:flex; align-items:center; gap:8px; font-weight:600; cursor:pointer;">
                        <input type="checkbox" id="cfg_autoSyncWetest" />
                        <span>启用后台自动拉取：每隔 30 分钟静默自愈同步微测网最优三网 IP 列表</span>
                    </label>
                </div>

                <!-- 电信 -->
                <div class="carrier-card" style="border-left:4px solid #2563eb;">
                    <div class="carrier-card-header">
                        <span style="font-weight:700; color:#2563eb; font-size:14px;">🇨🇳 中国电信 (CT) 专属优选</span>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; color:#2563eb; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableOptCT" /> <span>启用下发</span>
                        </label>
                    </div>
                    <div class="form-row" style="margin-bottom:0;">
                        <label>首选固定 IPv4 (留空则全自动采用微测网电信第一名)</label>
                        <input type="text" id="cfg_optCTIp" placeholder="例如: 104.25.18.145" />
                    </div>
                </div>

                <!-- 联通 -->
                <div class="carrier-card" style="border-left:4px solid #d97706;">
                    <div class="carrier-card-header">
                        <span style="font-weight:700; color:#d97706; font-size:14px;">🇨🇳 中国联通 (CU) 专属优选</span>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; color:#d97706; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableOptCU" /> <span>启用下发</span>
                        </label>
                    </div>
                    <div class="form-row" style="margin-bottom:0;">
                        <label>首选固定 IPv4 (留空则全自动采用微测网联通第一名)</label>
                        <input type="text" id="cfg_optCUIp" placeholder="例如: 104.19.152.130" />
                    </div>
                </div>

                <!-- 移动 -->
                <div class="carrier-card" style="border-left:4px solid #16a34a;">
                    <div class="carrier-card-header">
                        <span style="font-weight:700; color:#16a34a; font-size:14px;">🇨🇳 中国移动 (CM) 专属优选</span>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; color:#16a34a; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableOptCM" /> <span>启用下发</span>
                        </label>
                    </div>
                    <div class="form-row" style="margin-bottom:0;">
                        <label>首选固定 IPv4 (留空则全自动采用微测网移动第一名)</label>
                        <input type="text" id="cfg_optCMIp" placeholder="例如: 104.21.90.61" />
                    </div>
                </div>

                <!-- 官方 Anycast -->
                <div class="carrier-card" style="border-left:4px solid #64748b;">
                    <div class="carrier-card-header">
                        <span style="font-weight:700; color:#475569; font-size:14px;">🌐 Cloudflare 官方 Anycast 调度</span>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableOptOfficial" /> <span>启用下发</span>
                        </label>
                    </div>
                    <div class="form-row" style="margin-bottom:0;">
                        <label>首选域名或 IP (留空则自动跟随节点主公网域名)</label>
                        <input type="text" id="cfg_optOfficialIp" placeholder="留空自动跟随主域名" />
                    </div>
                </div>

                <!-- 🚀 批量自定义优选域名池 -->
                <div class="carrier-card" style="border-left:4px solid #8b5cf6; margin-top:16px;">
                    <div class="carrier-card-header">
                        <div>
                            <span style="font-weight:700; color:#6d28d9; font-size:14px;">🚀 批量自定义优选域名池 (Custom Optimal Domains)</span>
                            <div style="font-size:12px; color:#64748b; margin-top:2px;">支持批量添加 CDN 优选加速域名或自定义端口，自动生成订阅节点</div>
                        </div>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableCustomDomains" /> <span style="color:#6d28d9;">启用域名下发</span>
                        </label>
                    </div>
                    <div class="form-row" style="margin-bottom:0;">
                        <label style="display:flex; justify-content:space-between; align-items:center;">
                            <span>优选域名列表 (每行一个)</span>
                            <span style="font-weight:normal; color:#8b5cf6; font-size:12px;" id="custom_domains_count_badge">共 0 个有效域名</span>
                        </label>
                        <textarea id="cfg_customDomainsText" rows="6" placeholder="支持批量添加，每行一个，支持以下格式：&#10;1. 纯域名：cf.090227.xyz&#10;2. 域名#备注：cf.090227.xyz#香港优选CDN&#10;3. 域名:端口#备注：cf.090227.xyz:8443#香港高防8443&#10;4. 域名:端口：cf.090227.xyz:2053" style="font-family:Consolas, Monaco, monospace; font-size:13px; line-height:1.5;" oninput="updateCustomDomainsCount()"></textarea>
                        <div style="font-size:11px; color:#64748b; margin-top:6px; line-height:1.6;">
                            💡 <b>格式规范</b>：<br/>
                            • <b>纯域名</b>：默认使用 443 端口与 TLS，别名自动采用域名（如 <code>cf.090227.xyz</code>）<br/>
                            • <b>域名#备注</b>：指定个性化节点别名（如 <code>hk.example.com#香港优质CDN</code>）<br/>
                            • <b>域名:端口#备注</b>：支持自定义非标准 TLS 端口（如 <code>hk.example.com:8443#高防8443</code>）<br/>
                            • <b>域名:端口</b>：如 <code>hk.example.com:2053</code><br/>
                            • <b>穿透回源</b>：系统自动绑定后端主隧道域名为 SNI & Host，确保 CDN 优选流量稳定回源！
                        </div>
                    </div>
                </div>

                <!-- ⚡ CM 佬三网优选订阅器 API -->
                <div class="carrier-card" style="border-left:4px solid #0284c7; margin-top:16px;">
                    <div class="carrier-card-header">
                        <div>
                            <span style="font-weight:700; color:#0369a1; font-size:14px;">⚡ CM佬 Cloudflare 三网优选订阅器 (cf.090227.xyz)</span>
                            <div style="font-size:12px; color:#64748b; margin-top:2px;">极速纯文本接口直拉，节点将自动格式化命名为 CM电信 / CM联通 / CM移动</div>
                        </div>
                        <label style="display:flex; align-items:center; gap:6px; font-weight:600; cursor:pointer;">
                            <input type="checkbox" id="cfg_enableOptCMApi" /> <span style="color:#0369a1;">启用 CM佬优选</span>
                        </label>
                    </div>
                    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:12px; margin-bottom:12px;">
                        <div class="form-row" style="margin-bottom:0;">
                            <label>电信拉取数量 (ips)</label>
                            <input type="number" id="cfg_cmApiCountCT" min="1" max="50" value="6" />
                        </div>
                        <div class="form-row" style="margin-bottom:0;">
                            <label>联通拉取数量 (ips)</label>
                            <input type="number" id="cfg_cmApiCountCU" min="1" max="50" value="8" />
                        </div>
                        <div class="form-row" style="margin-bottom:0;">
                            <label>移动拉取数量 (ips)</label>
                            <input type="number" id="cfg_cmApiCountCM" min="1" max="50" value="8" />
                        </div>
                    </div>
                    <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-top:10px;">
                        <button class="btn btn-secondary" style="padding:6px 14px; font-size:12px; color:#0284c7; border-color:#bae6fd;" id="btn_sync_cm" onclick="syncCmApi()">🔄 立即全量拉取 CM佬优选</button>
                        <span style="font-size:12px; color:#64748b;">上次同步: <b id="cm_sync_time_text" style="color:#0f172a;">未同步</b></span>
                    </div>
                </div>

                <button class="btn btn-primary" style="padding:8px 20px; margin-top:16px;" onclick="saveCdnSettings()">💾 保存三网优选策略</button>
            </div>

            <!-- PANEL 3: 隧道穿透与系统变量 -->
            <div class="card-panel" id="panel_sys" style="display:none;">
                <div class="panel-header">
                    <div>
                        <div class="panel-title">⚡ Cloudflare Argo 穿透与系统全局参数</div>
                        <div class="panel-subtitle">配置 443 端口直连与用户自注册权限，修改结果实时回写持久化。</div>
                    </div>
                </div>

                <!-- Argo 隧道配置 -->
                <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:16px; margin-bottom:20px;">
                    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
                        <span style="font-weight:700; color:#16a34a; font-size:14px;">⚡ Cloudflare Argo 隧道 443 直通配置 (适配 CF 最新 Zero Trust 规则)</span>
                        <div style="display:flex; align-items:center; gap:8px;">
                            <span id="argoRuntimeStatusBadge" style="font-size:12px; font-weight:600; padding:2px 8px; border-radius:4px; background:#e2e8f0; color:#475569;">⚪ 检查中...</span>
                            <span style="font-size:12px; color:#15803d;">免公网 IPv4 · 突破面板限制</span>
                        </div>
                    </div>

                    <!-- 适配 CF 新规智能引导提示框 -->
                    <div id="argoStepGuideBox" style="display:none; border-radius:6px; padding:12px 14px; margin-bottom:14px; font-size:12px; line-height:1.6;"></div>

                    <div class="form-row">
                        <label style="display:flex; justify-content:space-between; align-items:center;">
                            <span>Cloudflare Argo 隧道 Token (ARGO_TOKEN)</span>
                            <span style="font-size:11px; color:#16a34a; font-weight:600;">先行打通 · 必填</span>
                        </label>
                        <textarea id="cfg_argoToken" rows="3" placeholder="在此粘贴 Cloudflare 零信任面板 (Zero Trust) 生成的 Tunnel Token (以 eyJh 开头，或整条安装命令)" style="font-family:Consolas, monospace; font-size:12px;" oninput="handleArgoTokenInput(this)" onpaste="handleArgoTokenPaste(event, this)"></textarea>
                        <span style="font-size:11px; color:#16a34a; margin-top:4px; display:block;">💡 适配 CF 最新规则：新版 CF 强制要求先连通隧道才允许继续绑定域名。支持直接粘贴整条 cloudflared service install 命令或纯 Token；先填此处保存，系统即刻在后台与 CF 边缘握手！</span>
                    </div>
                    <div class="form-row" style="margin-bottom:0;">
                        <label style="display:flex; justify-content:space-between; align-items:center;">
                            <span>Argo 隧道穿透主域名 (ARGO_DOMAIN)</span>
                            <span style="font-size:11px; color:#64748b; font-weight:600;">选填 · 隧道连通后在 CF 网页端绑定再回填</span>
                        </label>
                        <input type="text" id="cfg_argoDomain" placeholder="例如: tunnel.yourdomain.com (在 CF 网页点击 Next 绑定后再填入)" onblur="handleArgoDomainBlur(this)" />
                        <span style="font-size:11px; color:#64748b; margin-top:4px; display:block;">💡 说明：CF 隧道 Token 本身不含域名信息，需先连通隧道方可在 CF 网页端设置域名。设置完成后回填至此处，系统将全自动生成 443 直连与三网优选节点！</span>
                    </div>

                    <!-- 专属操作按钮栏：立即打通、刷新状态、断开连接 -->
                    <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-top:16px; padding-top:14px; border-top:1px dashed #bbf7d0;">
                        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                            <button type="button" class="btn btn-primary" style="background:#16a34a; border-color:#15803d; padding:8px 18px; font-size:13px; font-weight:700;" id="btn_argo_connect" onclick="triggerArgoAction('start')">🚀 立即打通 / 启动隧道</button>
                            <button type="button" class="btn btn-secondary" style="padding:8px 14px; font-size:13px; color:#475569;" id="btn_argo_refresh" onclick="fetchHealthProbes(true); fetchStatus();">🔄 刷新连通状态</button>
                            <button type="button" class="btn btn-secondary" style="padding:8px 14px; font-size:13px; color:#dc2626; border-color:#fecaca;" id="btn_argo_stop" onclick="triggerArgoAction('stop')">🛑 停止/断开</button>
                        </div>
                        <span style="font-size:12px; color:#15803d; font-weight:600;" id="argoActionHint">💡 填入上方 Token 后点击「立即打通」，即可全自动握手 Cloudflare 边缘网络！</span>
                    </div>
                </div>

                <!-- 注册与默认配额 -->
                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:16px; margin-bottom:18px;">
                    <div class="form-row">
                        <label>前台用户自主注册总开关</label>
                        <select id="cfg_allowRegister">
                            <option value="true">🟢 开启前台注册 (允许新用户自建)</option>
                            <option value="false">🔴 关闭注册 (仅限后台已有老用户)</option>
                        </select>
                    </div>
                    <div class="form-row">
                        <label>新注册账号默认体验天数</label>
                        <input type="number" id="cfg_defaultDays" value="365" />
                    </div>
                    <div class="form-row">
                        <label>新注册账号默认配额流量 (GB)</label>
                        <input type="number" id="cfg_defaultTrafficGB" value="100" />
                    </div>
                    <div class="form-row">
                        <label style="display:flex; justify-content:space-between; align-items:center;">
                            <span>主公网域名或外网 IP (SUB_DOMAIN)</span>
                            <span id="detectedGeoBadge" style="font-size:11px; color:#2563eb; font-weight:600; cursor:pointer;" onclick="fillDetectedIp()" title="点击自动填入探测到的本机公网 IP">🌐 探测中...</span>
                        </label>
                        <input type="text" id="cfg_subDomain" placeholder="留空则自动默认使用服务器公网 IP" />
                        <span id="detectedIpHint" style="font-size:11px; color:#64748b; margin-top:3px; display:block;">正在自动探测服务器公网身份...</span>
                    </div>
                    <div class="form-row">
                        <label>🛡️ 单 IP 注册冷却时间 (秒)</label>
                        <input type="number" id="cfg_ipRegisterCooldownSec" value="60" min="0" />
                        <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">防刷冷却期，默认 60 秒 (填 0 则关闭冷却)。</span>
                    </div>
                    <div class="form-row">
                        <label>🛡️ 单 IP 24小时注册上限 (个)</label>
                        <input type="number" id="cfg_ipDailyRegisterLimit" value="3" min="0" />
                        <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">单 IP 每日配额，默认 3 个 (填 0 不限制，防止挂机脚本薅号)。</span>
                    </div>
                </div>

                <!-- 订阅转换与规则模板配置 -->
                <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:16px; margin-bottom:18px;">
                    <div style="font-weight:700; color:#2563eb; font-size:13px; margin-bottom:10px;">🔄 全能订阅转换与零信任安全脱敏配置</div>
                    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:16px;">
                        <div class="form-row" style="margin-bottom:0;">
                            <label>订阅转换后端 (SUBAPI)</label>
                            <input type="text" id="cfg_subApi" placeholder="填 local (本地原生零外传引擎) 或外部地址" />
                            <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">推荐填 local (物理级内网闭环，绝无任何外传风险) 或 https://subapi.cmliussss.net 等。</span>
                        </div>
                        <div class="form-row" style="margin-bottom:0;">
                            <label>Clash 分流规则模板 (SUBCONFIG)</label>
                            <input type="text" id="cfg_subConfig" placeholder="留空使用默认 ACL4SSR 经典模板" />
                            <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">仅在调用外部 Subconverter 时生效，支持自定义分流规则集。</span>
                        </div>
                    </div>
                </div>

                <!-- 🛡️ ECH (Encrypted Client Hello) 强安全混淆模块 -->
                <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:8px; padding:16px; margin-bottom:18px;">
                    <div style="font-weight:700; color:#16a34a; font-size:13px; margin-bottom:10px; display:flex; justify-content:space-between; align-items:center;">
                        <span>🛡️ ECH (Encrypted Client Hello) 全局防探测与指纹混淆</span>
                        <span style="font-size:11px; color:#15803d; font-weight:600;">RFC 1035/8484 Type 65 权威解析</span>
                    </div>
                    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:16px;">
                        <div class="form-row" style="margin-bottom:0;">
                            <label>ECH 全局加密开关</label>
                            <select id="cfg_enableECH">
                                <option value="true">🟢 开启 ECH 防探测 (全客户端矩阵适配)</option>
                                <option value="false">⚪ 关闭 ECH (仅标准 TLS)</option>
                            </select>
                            <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">自动为 Clash Meta、Sing-box、v2rayN、Shadowrocket 注入 ECH 配置。</span>
                        </div>
                        <div class="form-row" style="margin-bottom:0;">
                            <label>ECH SNI 探测域名 (ECH_SNI)</label>
                            <input type="text" id="cfg_echSni" placeholder="默认: cloudflare-ech.com" />
                            <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">用于请求 DNS Type 65 HTTPS 记录提取 ECH PEM 证书的公网权威 SNI。</span>
                        </div>
                        <div class="form-row" style="margin-bottom:0;">
                            <label>ECH DoH 解析服务器 (ECH_DNS)</label>
                            <input type="text" id="cfg_echDns" placeholder="默认: https://dns.alidns.com/dns-query" />
                            <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">支持阿里 DoH、腾讯 DNSPod 或 Cloudflare DoH。</span>
                        </div>
                        <div class="form-row" style="margin-bottom:0;">
                            <label>客户端 uTLS 指纹混淆 (CLIENT_FINGERPRINT)</label>
                            <input type="text" id="cfg_clientFingerprint" placeholder="默认: chrome" />
                            <span style="font-size:11px; color:#64748b; margin-top:3px; display:block;">推荐 chrome、firefox、safari、ios 或 randomized。</span>
                        </div>
                    </div>
                </div>

                <!-- 管理员密码修改 -->
                <div style="border-top:1px dashed var(--border-color); padding-top:16px; margin-top:16px;">
                    <div style="font-weight:700; color:#dc2626; font-size:13px; margin-bottom:10px;">🔐 后台管理员密码热修改 (直接原子落盘 .env)</div>
                    <div class="form-row" style="max-width:400px;">
                        <label>新管理员密码 (留空则保持当前不变)</label>
                        <input type="password" id="cfg_newAdminPassword" placeholder="输入新密码 (至少5位)" />
                        <span style="font-size:11px; color:#64748b; margin-top:4px; display:block;">保存后立即更新内存并原子写入 .env，下次登录生效。</span>
                    </div>
                </div>

                <button class="btn btn-primary" style="padding:8px 20px;" onclick="saveSystemSettings()">💾 保存系统参数与新密码</button>
            </div>

            <!-- PANEL 4: 容器探针监控与微秒级环回握手探针 -->
            <div class="card-panel" id="panel_status" style="display:none;">
                <div class="panel-header">
                    <div>
                        <div class="panel-title">📊 系统深度探针与微秒级环回握手诊断</div>
                        <div class="panel-subtitle">实时掌控主服务端口、Argo 8001 桥接与系统网络栈握手 RTT，支持一键自愈恢复。</div>
                    </div>
                    <div style="display:flex; gap:8px; align-items:center;">
                        <button class="btn btn-danger" onclick="triggerSelfHeal(this)" style="background:#f56c6c; border-color:#f56c6c; color:#fff;">🚑 一键自愈 (清除冲突/复位隧道)</button>
                        <button class="btn btn-primary" onclick="fetchHealthProbes(true)">⚡ 实时环回测速</button>
                    </div>
                </div>

                <!-- 🚀 微秒级本地端口环回握手探针矩阵 -->
                <div style="margin-bottom:18px;">
                    <div style="font-weight:600; font-size:13px; margin-bottom:10px; color:#334155; display:flex; align-items:center; gap:6px;">
                        <span>🩺</span> <span>核心本地回环与桥接端口探针 (Loopback Health Probes)</span>
                    </div>
                    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px;">
                        <!-- 主端口探针 -->
                        <div style="background:#ffffff; border:1px solid var(--border-color); border-radius:6px; padding:12px; box-shadow:0 1px 2px rgba(0,0,0,0.02);">
                            <div style="display:flex; justify-content:space-between; align-items:center;">
                                <span style="font-size:11px; color:#64748b; font-weight:600;">主入口端口 (PORT)</span>
                                <span id="probe_badge_main" class="tag tag-ok">检测中...</span>
                            </div>
                            <div style="font-size:18px; font-weight:700; color:#0f172a; margin-top:4px;" id="probe_rtt_main">-- ms</div>
                            <div style="font-size:11px; color:#94a3b8; margin-top:2px;" id="probe_desc_main">监听 0.0.0.0:${PORT}</div>
                        </div>

                        <!-- 8001 桥接探针 (Argo 转发目标) -->
                        <div style="background:#ffffff; border:1px solid var(--border-color); border-radius:6px; padding:12px; box-shadow:0 1px 2px rgba(0,0,0,0.02);">
                            <div style="display:flex; justify-content:space-between; align-items:center;">
                                <span style="font-size:11px; color:#64748b; font-weight:600;">Argo 桥接端口 (8001)</span>
                                <span id="probe_badge_8001" class="tag tag-ok">检测中...</span>
                            </div>
                            <div style="font-size:18px; font-weight:700; color:#2563eb; margin-top:4px;" id="probe_rtt_8001">-- ms</div>
                            <div style="font-size:11px; color:#94a3b8; margin-top:2px;" id="probe_desc_8001">Cloudflare 隧道目标服务</div>
                        </div>

                        <!-- 8080 备用桥接探针 -->
                        <div style="background:#ffffff; border:1px solid var(--border-color); border-radius:6px; padding:12px; box-shadow:0 1px 2px rgba(0,0,0,0.02);">
                            <div style="display:flex; justify-content:space-between; align-items:center;">
                                <span style="font-size:11px; color:#64748b; font-weight:600;">备用桥接端口 (8080)</span>
                                <span id="probe_badge_8080" class="tag tag-ok">检测中...</span>
                            </div>
                            <div style="font-size:18px; font-weight:700; color:#0f172a; margin-top:4px;" id="probe_rtt_8080">-- ms</div>
                            <div style="font-size:11px; color:#94a3b8; margin-top:2px;">本地反代备用回环</div>
                        </div>

                        <!-- 180s 空闲连接自毁回收计数 -->
                        <div style="background:#ffffff; border:1px solid var(--border-color); border-radius:6px; padding:12px; box-shadow:0 1px 2px rgba(0,0,0,0.02);">
                            <div style="display:flex; justify-content:space-between; align-items:center;">
                                <span style="font-size:11px; color:#64748b; font-weight:600;">180s 空闲自毁回收</span>
                                <span class="tag tag-ok" style="background:#f0fdf4; color:#16a34a;">已激活</span>
                            </div>
                            <div style="font-size:18px; font-weight:700; color:#16a34a; margin-top:4px;" id="stat_zombie_count">0 个</div>
                            <div style="font-size:11px; color:#94a3b8; margin-top:2px;">已自动回收超时僵尸句柄</div>
                        </div>
                    </div>
                </div>

                <!-- 硬件资源深度指标 -->
                <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px; margin-bottom:18px;">
                    <div style="background:#f8fafc; border:1px solid var(--border-color); border-radius:6px; padding:14px;">
                        <div style="font-size:11px; color:#64748b;">Node 真实物理常驻内存</div>
                        <div id="stat_memRss" style="font-size:20px; font-weight:700; color:#16a34a; margin-top:4px;">--</div>
                        <div style="font-size:11px; color:#94a3b8; margin-top:2px;">极低开销，完全规避 OOM</div>
                    </div>
                    <div style="background:#f8fafc; border:1px solid var(--border-color); border-radius:6px; padding:14px;">
                        <div style="font-size:11px; color:#64748b;">当前在线活跃连接数</div>
                        <div id="stat_conns" style="font-size:20px; font-weight:700; color:#2563eb; margin-top:4px;">0</div>
                        <div style="font-size:11px; color:#94a3b8; margin-top:2px;">单连接内存消耗 < 20KB</div>
                    </div>
                    <div style="background:#f8fafc; border:1px solid var(--border-color); border-radius:6px; padding:14px;">
                        <div style="font-size:11px; color:#64748b;">容器持续运行时长</div>
                        <div id="stat_uptime" style="font-size:20px; font-weight:700; color:#0f172a; margin-top:4px;">--</div>
                        <div style="font-size:11px; color:#94a3b8; margin-top:2px;">进程常驻自愈守护</div>
                    </div>
                </div>

                <div style="margin-top:12px;">
                    <div style="font-weight:600; font-size:12px; margin-bottom:6px; color:#334155;">实时核心运行终端视窗 (Console Log):</div>
                    <div class="terminal-box" id="terminalLogBox">> [Kernel] VPS-Tunnel Pro 核心微服务正在运行...
> [Memory] 规格自适应调控 | 纯原生 0 外部依赖
> [Security] 0 毫秒定向掐断与 180 秒空闲自毁看门狗处于待命状态</div>
                </div>
            </div>
        </div>
    </div>

    <!-- 弹窗 1: 编辑用户账号信息 -->
    <div class="modal-mask" id="editUserModal">
        <div class="modal-card">
            <div class="modal-title-bar">
                <h3>✏️ 编辑用户账号与连接配置</h3>
                <span style="font-size:14px; cursor:pointer; color:#94a3b8;" onclick="closeAdminModal('editUserModal')">✕</span>
            </div>
            <input type="hidden" id="edit_orig_uuid" />
            <div class="form-row">
                <label>用户名 (登录账号名称)</label>
                <input type="text" id="edit_username" placeholder="用户账号名" />
            </div>
            <div class="form-row">
                <label>重设登录密码 (留空则保持原密码不变)</label>
                <input type="password" id="edit_new_pwd" placeholder="留空保持不变；输入新密码则覆盖重设" />
            </div>
            <div class="form-row">
                <label>专属连接 UUID (修改后将定向掐断旧连接，0ms换新)</label>
                <div style="display:flex; gap:6px;">
                    <input type="text" id="edit_uuid" style="font-family:Consolas, monospace; font-size:12px; flex:1;" />
                    <button type="button" class="btn" onclick="copyText(document.getElementById('edit_uuid').value)" style="white-space:nowrap;">📋 复制</button>
                    <button type="button" class="btn" onclick="genNewEditUuid()" style="white-space:nowrap;">🎲 随机UUID</button>
                </div>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <div class="form-row">
                    <label>配额总流量 (GB)</label>
                    <input type="number" id="edit_limit_gb" min="1" />
                </div>
                <div class="form-row">
                    <label>已用流量</label>
                    <div style="display:flex; align-items:center; gap:6px; height:34px;">
                        <span id="disp_edit_used" style="font-size:12px; font-weight:600; color:#475569;">--</span>
                        <label style="font-size:12px; color:#2563eb; cursor:pointer; margin-left:auto; display:flex; align-items:center; gap:3px;">
                            <input type="checkbox" id="edit_reset_traffic" /> <span>清零</span>
                        </label>
                    </div>
                </div>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <div class="form-row">
                    <label>到期日期</label>
                    <input type="date" id="edit_expire_date" />
                </div>
                <div class="form-row">
                    <label>账号状态</label>
                    <select id="edit_enabled">
                        <option value="true">🟢 正常启用</option>
                        <option value="false">🔴 封禁 (即时断连)</option>
                    </select>
                </div>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:20px; flex-wrap:wrap;">
                <div style="display:flex; gap:6px;">
                    <button type="button" class="btn btn-sm" style="background:#eff6ff; color:#2563eb; border:1px solid #bfdbfe; font-weight:600;" onclick="copyUserSubLink(document.getElementById('edit_orig_uuid').value, document.getElementById('edit_username').value)">🔗 复制订阅链接</button>
                    <button type="button" class="btn btn-sm" onclick="renewUserFromModal()">⏳ +30天</button>
                    <button type="button" class="btn btn-sm btn-danger" onclick="deleteUserFromModal()">🗑️ 删除</button>
                </div>
                <div style="display:flex; gap:8px; margin-left:auto;">
                    <button type="button" class="btn" onclick="closeAdminModal('editUserModal')">取消</button>
                    <button type="button" class="btn btn-primary" onclick="submitEditUser()">💾 保存设置</button>
                </div>
            </div>
        </div>
    </div>

    <!-- 弹窗 2: 添加新用户 -->
    <div class="modal-mask" id="addUserModal">
        <div class="modal-card">
            <div class="modal-title-bar">
                <h3>➕ 添加新接入用户</h3>
                <span style="font-size:14px; cursor:pointer; color:#94a3b8;" onclick="closeAdminModal('addUserModal')">✕</span>
            </div>
            <div class="form-row">
                <label>用户名 (至少3位)</label>
                <input type="text" id="add_username" placeholder="例如: testuser" />
            </div>
            <div class="form-row">
                <label>初始登录密码 (留空默认 123456)</label>
                <input type="password" id="add_password" placeholder="默认 123456" />
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <div class="form-row">
                    <label>分配配额流量 (GB)</label>
                    <input type="number" id="add_traffic_gb" value="100" />
                </div>
                <div class="form-row">
                    <label>体验有效天数</label>
                    <input type="number" id="add_days" value="365" />
                </div>
            </div>
            <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:20px;">
                <button class="btn" onclick="closeAdminModal('addUserModal')">取消</button>
                <button class="btn btn-success" onclick="submitAddUser()">立即创建 (0ms可用)</button>
            </div>
        </div>
    </div>

    <script>
        let currentSettings = {};
        let cachedUsersList = [];
        let cachedUsersMap = new Map();

        const navTitles = {
            users: '用户风控中心',
            cdn: '三网优选调度',
            sys: '隧道与系统变量',
            status: '容器探针监控'
        };

        function switchNav(key) {
            ['users', 'cdn', 'sys', 'status'].forEach(k => {
                const menuItem = document.getElementById('menu_' + k);
                const panel = document.getElementById('panel_' + k);
                if (k === key) {
                    menuItem.classList.add('active');
                    panel.style.display = 'block';
                } else {
                    menuItem.classList.remove('active');
                    panel.style.display = 'none';
                }
            });
            document.getElementById('curNavTitle').innerText = navTitles[key] || '管理控制台';
            if (key === 'users') fetchUsers();
            if (key === 'sys' || key === 'cdn' || key === 'status') fetchStatus();
        }

        function fillDetectedIp() {
            if (window.latestDetectedIp) {
                document.getElementById('cfg_subDomain').value = window.latestDetectedIp;
            }
        }

        async function fetchStatus() {
            try {
                const res = await fetch('/admin/api/status?_t=' + Date.now());
                if (res.status === 401) {
                    window.location.href = '/admin/logout';
                    return;
                }
                const data = await res.json();
                if (res.ok) {
                    currentSettings = data.settings || {};
                    document.getElementById('kpi_rss').innerText = data.memoryRss || '--';
                    document.getElementById('kpi_conns').innerText = data.onlineConnections || '0';
                    document.getElementById('stat_memRss').innerText = data.memoryRss;
                    document.getElementById('stat_conns').innerText = data.onlineConnections;
                    if (document.getElementById('stat_zombie_count')) {
                        document.getElementById('stat_zombie_count').innerText = (data.zombieReclaimed || 0) + ' 个';
                    }

                    const hours = Math.floor(data.uptime / 3600);
                    const mins = Math.floor((data.uptime % 3600) / 60);
                    document.getElementById('stat_uptime').innerText = hours + '小时 ' + mins + '分';

                    // 自动触发健康探针检查并更新告警状态
                    fetchHealthProbes();

                    const wetestTime = currentSettings.wetestSyncTime || '未同步';
                    document.getElementById('kpi_wetest_time').innerText = '最近同步: ' + wetestTime;
                    document.getElementById('kpi_wetest_status').innerText = wetestTime !== '未同步' ? '正常运行' : '等待初次同步';

                    const geo = data.serverGeo || {};
                    if (geo.ip) {
                        window.latestDetectedIp = geo.ip;
                        const hintEl = document.getElementById('detectedIpHint');
                        if (hintEl) hintEl.innerText = '当前探测公网: ' + (geo.flag || '🌐') + ' ' + (geo.country || '') + (geo.city ? '·' + geo.city : '') + ' (' + geo.ip + ')';
                        const badgeEl = document.getElementById('detectedGeoBadge');
                        if (badgeEl) badgeEl.innerText = (geo.flag || '🌐') + ' 填入探测IP (' + geo.ip + ')';
                        if (!currentSettings.subDomain) {
                            document.getElementById('cfg_subDomain').placeholder = '留空默认使用探测 IP: ' + geo.ip;
                        }
                    }
                    if (geo.country || geo.city) {
                        let parts = [];
                        if (geo.country) parts.push(geo.country);
                        if (geo.city && geo.city !== geo.country) {
                            const cleanCity = geo.city.replace(/特别市|直辖市|市$/g, '') || geo.city;
                            parts.push(cleanCity);
                        }
                        const loc = parts.join('·');
                        const flag = (geo.flag && geo.flag !== '🌐') ? geo.flag + ' ' : '';
                        const dynTitle = (flag + loc).trim() || '节点';
                        document.title = dynTitle + ' 运维管理中枢 (Pro Admin)';
                        const brandEl = document.getElementById('adminBrandName');
                        if (brandEl) brandEl.innerText = dynTitle;
                    }

                    // 终端日志更新
                    const term = document.getElementById('terminalLogBox');
                    const logLines = [
                        '> [Kernel] VPS-Tunnel 核心微服务正在平稳运行...',
                        '> [Memory] 常驻 RSS: ' + (data.memoryRss || '--') + ' | 纯原生异步高并发',
                        '> [Connections] 当前在线长连接: ' + (data.onlineConnections || 0),
                        '> [GeoIP] 服务器公网归属: ' + (geo.flag || '🌐') + ' ' + (geo.country || '海外') + (geo.city ? '·' + geo.city : '') + ' (' + (geo.ip || '--') + ')',
                        '> [Wetest] 微测网最近更新: ' + wetestTime,
                        '> [Argo] 隧道穿透域名: ' + (currentSettings.argoDomain || '未绑定'),
                        '> [Governor] 硬件感知: 内存配额 ' + (data.totalMemory || '--') + ' | 有效CPU: ' + (data.effectiveCpu || '--') + '核 | 实时CPU: ' + (data.cpuUsage || '0%'),
                        '> [Governor] 堆安全配额: ' + (data.safeHeapLimit || '--') + ' | 自适应长连接容量: ' + (data.maxConnections || '--') + ' | 反压保护: ' + (data.isUnderPressure ? '⚠️激活中' : '🟢正常'),
                        '> [Ready] 所有模块状态良好，0ms即刻响应'
                    ];
                    term.innerText = logLines.join(String.fromCharCode(10));

                    // 🚀 核心防覆盖机制：表单数据仅在页面初次载入或用户主动保存时回显，轮询时坚决不重置输入框！
                    if (!isFormInitialized) {
                        populateSettingsForm(currentSettings, geo, false);
                        isFormInitialized = true;
                    }

                    // Argo 隧道状态徽标与适配 CF 新规智能引导框 (只读状态更新，不触碰任何输入框)
                    const argoStatus = data.argoStatus || 'stopped';
                    const argoBadge = document.getElementById('argoRuntimeStatusBadge');
                    const guideBox = document.getElementById('argoStepGuideBox');
                    if (argoBadge) {
                        if (argoStatus === 'connected') {
                            argoBadge.style.background = '#dcfce7';
                            argoBadge.style.color = '#15803d';
                            argoBadge.innerText = '🟢 隧道已连通 (Connected)';
                        } else if (argoStatus === 'starting' || argoStatus === 'downloading') {
                            argoBadge.style.background = '#fef9c3';
                            argoBadge.style.color = '#854d0e';
                            argoBadge.innerText = '⏳ 启动握手中 (' + argoStatus + ')';
                        } else if (argoStatus === 'reconnecting') {
                            argoBadge.style.background = '#ffedd5';
                            argoBadge.style.color = '#c2410c';
                            argoBadge.innerText = '🔄 重连自愈中...';
                        } else if (argoStatus === 'error') {
                            argoBadge.style.background = '#fee2e2';
                            argoBadge.style.color = '#b91c1c';
                            argoBadge.innerText = '🔴 连接异常';
                        } else {
                            argoBadge.style.background = '#f1f5f9';
                            argoBadge.style.color = '#64748b';
                            argoBadge.innerText = '⚪ 未运行';
                        }
                    }

                    if (guideBox) {
                        const hasToken = !!(currentSettings.argoTokenConfigured || (document.getElementById('cfg_argoToken') && document.getElementById('cfg_argoToken').value.trim()));
                        const hasDomain = !!(currentSettings.argoDomain || (document.getElementById('cfg_argoDomain') && document.getElementById('cfg_argoDomain').value.trim()));
                        if (hasToken && argoStatus === 'connected' && !hasDomain) {
                            guideBox.style.display = 'block';
                            guideBox.style.background = '#ecfdf5';
                            guideBox.style.border = '1px solid #6ee7b7';
                            guideBox.style.color = '#065f46';
                            guideBox.innerHTML = '🎉 <b>Cloudflare 隧道已成功握手连通！</b><br>适配 CF 新规：现在 Cloudflare 零信任网页端的<b>「继续 / Next」</b>按钮已点亮！请前往网页端完成下一步，添加公共主机名 (Public Hostname：<b>Type 务必选 HTTP，切勿选 HTTPS！URL 填 <code>localhost:8001</code></b>)，绑定完成后将域名回填到下方保存，即可全自动生成 443 节点！';
                        } else if (hasToken && argoStatus === 'connected' && hasDomain) {
                            guideBox.style.display = 'block';
                            guideBox.style.background = '#f0fdf4';
                            guideBox.style.border = '1px solid #bbf7d0';
                            guideBox.style.color = '#166534';
                            guideBox.innerHTML = '🟢 <b>Cloudflare Argo 443 直通与三网优选已全部就绪！</b> 客户端订阅中已注入 443 端口直连与移动/联通/电信各运营商优选节点。';
                        } else if (hasToken && (argoStatus === 'starting' || argoStatus === 'downloading')) {
                            guideBox.style.display = 'block';
                            guideBox.style.background = '#fffbeb';
                            guideBox.style.border = '1px solid #fde68a';
                            guideBox.style.color = '#92400e';
                            guideBox.innerHTML = '⏳ <b>正在启动 Cloudflare 隧道并握手边缘网络...</b> 预计耗时 3~10 秒，握手成功后即可前往 CF 网页端点击「继续 / Next」。';
                        } else if (hasToken && argoStatus === 'error') {
                            guideBox.style.display = 'block';
                            guideBox.style.background = '#fef2f2';
                            guideBox.style.border = '1px solid #fecaca';
                            guideBox.style.color = '#991b1b';
                            guideBox.innerHTML = '⚠️ <b>Argo 隧道连接遇到异常</b>: ' + esc(data.argoLastLog || '请检查 Token 是否有效或点击顶部「一键自愈」重新拉起') + '。';
                        } else {
                            guideBox.style.display = 'none';
                        }
                    }

                    if (document.getElementById('cm_sync_time_text')) {
                        document.getElementById('cm_sync_time_text').innerText = currentSettings.cmApiSyncTime || '未同步';
                    }
                }
            } catch (err) {
                console.error(err);
            }
        }

        // 🛡️ 独立安全的表单填充函数：只在初次加载或主动点击保存后执行，若用户正在编辑则绝对不吞噬输入
        var isFormInitialized = false;
        function populateSettingsForm(s, geo, force = false) {
            if (!s) return;
            function safeSetVal(id, val) {
                var el = document.getElementById(id);
                if (!el) return;
                // 若用户当前正聚焦在此输入框打字，坚决不覆盖
                if (document.activeElement === el) return;
                el.value = val;
            }
            function safeSetChecked(id, checked) {
                var el = document.getElementById(id);
                if (!el) return;
                if (document.activeElement === el) return;
                el.checked = checked;
            }

            safeSetVal('cfg_allowRegister', String(s.allowRegister !== false));
            safeSetVal('cfg_defaultDays', s.defaultDays || 365);
            safeSetVal('cfg_defaultTrafficGB', s.defaultTrafficGB || 100);
            safeSetVal('cfg_ipRegisterCooldownSec', s.ipRegisterCooldownSec !== undefined ? s.ipRegisterCooldownSec : 60);
            safeSetVal('cfg_ipDailyRegisterLimit', s.ipDailyRegisterLimit !== undefined ? s.ipDailyRegisterLimit : 3);
            const isPlaceholder = !s.subDomain || s.subDomain.includes('example.com') || s.subDomain.includes('example.org');
            safeSetVal('cfg_subDomain', isPlaceholder ? ((geo && geo.ip) || '') : s.subDomain);
            safeSetVal('cfg_subApi', s.subApi || 'local');
            safeSetVal('cfg_subConfig', s.subConfig || '');
            safeSetVal('cfg_enableECH', String(s.enableECH !== false));
            safeSetVal('cfg_echSni', s.echSni || 'cloudflare-ech.com');
            safeSetVal('cfg_echDns', s.echDns || 'https://dns.alidns.com/dns-query');
            safeSetVal('cfg_clientFingerprint', s.clientFingerprint || 'chrome');
            const tokenField = document.getElementById('cfg_argoToken');
            if (tokenField) tokenField.placeholder = s.argoTokenConfigured ? '已配置，留空保持不变' : '输入隧道 Token';
            safeSetVal('cfg_argoDomain', s.argoDomain || '');

            safeSetChecked('cfg_enableDirectNode', s.enableDirectNode === true);
            safeSetChecked('cfg_autoSyncWetest', s.autoSyncWetest !== false);
            safeSetChecked('cfg_enableOptOfficial', s.enableOptOfficial !== false);
            safeSetChecked('cfg_enableOptCT', s.enableOptCT !== false);
            safeSetChecked('cfg_enableOptCU', s.enableOptCU !== false);
            safeSetChecked('cfg_enableOptCM', s.enableOptCM !== false);

            safeSetVal('cfg_optOfficialIp', s.optOfficialIp || '');
            safeSetVal('cfg_optCTIp', s.optCTIp || '');
            safeSetVal('cfg_optCUIp', s.optCUIp || '');
            safeSetVal('cfg_optCMIp', s.optCMIp || '');

            safeSetChecked('cfg_enableCustomDomains', s.enableCustomDomains === true);
            safeSetVal('cfg_customDomainsText', s.customDomainsText || '');
            if (typeof updateCustomDomainsCount === 'function') updateCustomDomainsCount();

            safeSetChecked('cfg_enableOptCMApi', s.enableOptCMApi !== false);
            safeSetVal('cfg_cmApiCountCT', s.cmApiCountCT || 6);
            safeSetVal('cfg_cmApiCountCU', s.cmApiCountCU || 8);
            safeSetVal('cfg_cmApiCountCM', s.cmApiCountCM || 8);
        }

        // 🚀 微秒级健康心跳与桥接探针检测器
        let lastProbeResult = null;
        async function fetchHealthProbes(manual = false) {
            try {
                const res = await fetch('/admin/api/health-check?_t=' + Date.now());
                if (!res.ok) return;
                const data = await res.json();
                lastProbeResult = data;

                // 1. 主端口探针
                const probeMain = data.mainPort || {};
                const rttMainEl = document.getElementById('probe_rtt_main');
                const badgeMainEl = document.getElementById('probe_badge_main');
                if (rttMainEl && badgeMainEl) {
                    if (probeMain.ok) {
                        rttMainEl.innerText = (probeMain.rttMs >= 0 ? probeMain.rttMs + ' ms' : '< 1 ms');
                        rttMainEl.style.color = '#16a34a';
                        badgeMainEl.className = 'tag tag-ok';
                        badgeMainEl.innerText = '🟢 正常监听';
                    } else {
                        rttMainEl.innerText = '连接异常';
                        rttMainEl.style.color = '#dc2626';
                        badgeMainEl.className = 'tag tag-ban';
                        badgeMainEl.innerText = '🔴 端口阻塞';
                    }
                }

                // 2. 8001 Argo 桥接端口探针
                const probe8001 = data.bridge8001 || {};
                const rtt8001El = document.getElementById('probe_rtt_8001');
                const badge8001El = document.getElementById('probe_badge_8001');
                if (rtt8001El && badge8001El) {
                    if (probe8001.ok) {
                        rtt8001El.innerText = (probe8001.rttMs >= 0 ? probe8001.rttMs + ' ms' : '< 1 ms');
                        rtt8001El.style.color = '#2563eb';
                        badge8001El.className = 'tag tag-ok';
                        badge8001El.innerText = '🟢 极速畅通';
                    } else {
                        rtt8001El.innerText = '未响应 (-1)';
                        rtt8001El.style.color = '#dc2626';
                        badge8001El.className = 'tag tag-ban';
                        badge8001El.innerText = '🔴 桥接阻断';
                    }
                }

                // 3. 8080 备用端口探针
                const probe8080 = data.bridge8080 || {};
                const rtt8080El = document.getElementById('probe_rtt_8080');
                const badge8080El = document.getElementById('probe_badge_8080');
                if (rtt8080El && badge8080El) {
                    if (probe8080.ok) {
                        rtt8080El.innerText = (probe8080.rttMs >= 0 ? probe8080.rttMs + ' ms' : '< 1 ms');
                        badge8080El.className = 'tag tag-ok';
                        badge8080El.innerText = '🟢 正常就绪';
                    } else {
                        rtt8080El.innerText = '未启用';
                        badge8080El.className = 'tag tag-warn';
                        badge8080El.innerText = '🟡 备用空闲';
                    }
                }

                // 4. 异常自动告警横幅联动
                const alertBanner = document.getElementById('selfHealAlertBanner');
                const alertMsg = document.getElementById('selfHealAlertMsg');
                if (alertBanner && alertMsg) {
                    let hasIssue = false;
                    let issueText = '';
                    if (!probeMain.ok) {
                        hasIssue = true;
                        issueText = '⚠️ 主服务端口未正常监听，外部直连与管理入口受阻！';
                    } else if (data.argo && data.argo.hasToken && !probe8001.ok) {
                        hasIssue = true;
                        issueText = '⚠️ 本地 8001 桥接未响应，Argo 隧道转发受阻（导致客户端所有优选节点测速全部显示 -1）！';
                    } else if (data.argo && data.argo.hasToken && data.argo.status === 'error') {
                        hasIssue = true;
                        issueText = '⚠️ Argo 隧道守护进程出现异常，请立即执行一键自愈！';
                    }
                    if (hasIssue) {
                        alertMsg.innerText = issueText;
                        alertBanner.style.display = 'flex';
                    } else {
                        alertBanner.style.display = 'none';
                    }
                }

                if (manual) {
                    alert('⚡ 探针回环测速完成！主端口 RTT: ' + (probeMain.rttMs || '--') + 'ms | 8001桥接 RTT: ' + (probe8001.rttMs || '--') + 'ms');
                }
            } catch (e) {
                console.warn('探针检测异常:', e);
            }
        }

        // 🚑 一键自愈前端调用控制器
        async function triggerSelfHeal(btn) {
            if (!confirm('确定执行一键自愈？系统将彻底查杀系统孤儿进程、重启 Argo 隧道、复位 8001 桥接并释放超时僵尸连接。')) return;
            const origText = btn ? btn.innerText : '';
            if (btn) { btn.innerText = '⏳ 正在自愈修复中...'; btn.disabled = true; }
            try {
                const res = await fetch('/admin/api/self-heal', { method: 'POST' });
                const data = await res.json();
                if (res.ok) {
                    alert('✅ ' + (data.message || '自愈完成，服务状态已恢复最佳！'));
                    fetchStatus();
                } else {
                    alert('❌ 自愈执行遇到提示: ' + (data.error || '请检查系统日志'));
                }
            } catch (err) {
                alert('自愈调用网络异常: ' + err.message);
            } finally {
                if (btn) { btn.innerText = origText; btn.disabled = false; }
            }
        }

        async function fetchUsers() {
            try {
                const res = await fetch('/admin/api/users?_t=' + Date.now());
                if (res.status === 401) {
                    window.location.href = '/admin/logout';
                    return;
                }
                const data = await res.json();
                if (res.ok) {
                    cachedUsersList = data.users || [];
                    cachedUsersMap.clear();
                    cachedUsersList.forEach(u => cachedUsersMap.set(u.uuid, u));
                    document.getElementById('kpi_user_count').innerText = cachedUsersList.length;
                    filterUsers();
                } else {
                    document.getElementById('usersTbody').innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:var(--text-muted);">暂无用户数据</td></tr>';
                }
            } catch (err) {
                console.error(err);
                document.getElementById('usersTbody').innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:var(--text-muted);">获取数据失败，请刷新重试</td></tr>';
            }
        }

        // ── 用户列表分页与多维排序搜索控制器 (每页固定 5 条) ──
        let userCurrentPage = 1;
        const userPageSize = 5;
        let filteredUsersList = [];
        let userSortKey = 'default';
        let userSortOrder = 'desc';

        function toggleUserSort(field) {
            if (userSortKey === field) {
                if (userSortOrder === 'desc') {
                    userSortOrder = 'asc';
                } else {
                    userSortKey = 'default';
                    userSortOrder = 'desc';
                }
            } else {
                userSortKey = field;
                userSortOrder = 'desc';
            }
            syncUserSortUI();
            filterUsers();
        }

        function changeUserSortSelect(val) {
            if (!val || val === 'default') {
                userSortKey = 'default';
                userSortOrder = 'desc';
            } else {
                const parts = val.split('_');
                userSortKey = parts[0];
                userSortOrder = parts[1] || 'desc';
            }
            syncUserSortUI();
            filterUsers();
        }

        function syncUserSortUI() {
            const selectEl = document.getElementById('userSortSelect');
            if (selectEl) {
                selectEl.value = (userSortKey === 'default') ? 'default' : (userSortKey + '_' + userSortOrder);
            }
            const fields = ['trafficUsed', 'createdTime', 'onlineConns'];
            fields.forEach(function(f) {
                const th = document.getElementById('th_sort_' + f);
                const icon = document.getElementById('icon_sort_' + f);
                if (th && icon) {
                    if (userSortKey === f) {
                        th.style.color = '#2563eb';
                        icon.innerHTML = (userSortOrder === 'asc') ? '▲' : '▼';
                    } else {
                        th.style.color = '';
                        icon.innerHTML = '⇅';
                    }
                }
            });
        }

        function clearUserSearch() {
            document.getElementById('userSearchInput').value = '';
            filterUsers();
        }

        function filterUsers() {
            const kw = (document.getElementById('userSearchInput').value || '').trim().toLowerCase();
            const clearBtn = document.getElementById('clearUserSearchBtn');
            if (clearBtn) clearBtn.style.display = kw ? 'inline' : 'none';

            let list = [];
            if (!kw) {
                list = cachedUsersList ? [...cachedUsersList] : [];
            } else {
                list = (cachedUsersList || []).filter(function(u) {
                    return (u.username && u.username.toLowerCase().indexOf(kw) !== -1) ||
                           (u.uuid && u.uuid.toLowerCase().indexOf(kw) !== -1);
                });
            }

            if (userSortKey !== 'default') {
                list.sort(function(a, b) {
                    let valA = a[userSortKey];
                    let valB = b[userSortKey];
                    if (valA === undefined || valA === null) valA = 0;
                    if (valB === undefined || valB === null) valB = 0;
                    if (userSortOrder === 'asc') {
                        return valA > valB ? 1 : (valA < valB ? -1 : 0);
                    } else {
                        return valA < valB ? 1 : (valA > valB ? -1 : 0);
                    }
                });
            }

            filteredUsersList = list;
            userCurrentPage = 1;
            renderPaginatedUsers();
        }

        function renderPaginatedUsers() {
            const total = filteredUsersList.length;
            const totalPages = Math.max(1, Math.ceil(total / userPageSize));
            if (userCurrentPage > totalPages) userCurrentPage = totalPages;
            if (userCurrentPage < 1) userCurrentPage = 1;

            const startIndex = (userCurrentPage - 1) * userPageSize;
            const endIndex = Math.min(startIndex + userPageSize, total);
            const currentPageUsers = filteredUsersList.slice(startIndex, endIndex);

            // 1. 渲染表格主体行
            renderUsersTableRows(currentPageUsers);

            // 2. 渲染分页底部统计信息
            const infoEl = document.getElementById('usersPaginationInfo');
            if (infoEl) {
                const currentDisplay = total === 0 ? 0 : userCurrentPage;
                infoEl.innerHTML = '共 <b style="color:var(--text-main);">' + total + '</b> 条用户 · 每页 <b>' + userPageSize + '</b> 条 · 第 <b style="color:var(--primary);">' + currentDisplay + '</b> / <span>' + totalPages + '</span> 页';
            }

            // 3. 上一页 / 下一页禁用状态切换
            const btnPrev = document.getElementById('btnUserPrevPage');
            const btnNext = document.getElementById('btnUserNextPage');
            if (btnPrev) btnPrev.disabled = userCurrentPage <= 1;
            if (btnNext) btnNext.disabled = userCurrentPage >= totalPages || total === 0;

            // 4. 渲染页码按钮组
            renderUserPageButtons(totalPages, userCurrentPage);
        }

        function renderUserPageButtons(totalPages, current) {
            const container = document.getElementById('userPageNumbers');
            if (!container) return;
            if (totalPages <= 1) {
                container.innerHTML = filteredUsersList.length > 0 ? '<button class="page-btn active" onclick="goToUserPage(1)">1</button>' : '';
                return;
            }

            let pages = [];
            if (totalPages <= 7) {
                for (let i = 1; i <= totalPages; i++) pages.push(i);
            } else {
                if (current <= 4) {
                    pages = [1, 2, 3, 4, 5, '...', totalPages];
                } else if (current >= totalPages - 3) {
                    pages = [1, '...', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
                } else {
                    pages = [1, '...', current - 1, current, current + 1, '...', totalPages];
                }
            }

            let btnsHtml = '';
            for (let i = 0; i < pages.length; i++) {
                const p = pages[i];
                if (p === '...') {
                    btnsHtml += '<span class="page-ellipsis">...</span>';
                } else {
                    const isActive = p === current ? 'active' : '';
                    btnsHtml += '<button class="page-btn ' + isActive + '" onclick="goToUserPage(' + p + ')">' + p + '</button>';
                }
            }
            container.innerHTML = btnsHtml;
        }

        function goToUserPage(page) {
            const totalPages = Math.max(1, Math.ceil(filteredUsersList.length / userPageSize));
            if (page < 1 || page > totalPages) return;
            userCurrentPage = page;
            renderPaginatedUsers();
        }

        function prevUserPage() {
            if (userCurrentPage > 1) {
                userCurrentPage--;
                renderPaginatedUsers();
            }
        }

        function nextUserPage() {
            const totalPages = Math.max(1, Math.ceil(filteredUsersList.length / userPageSize));
            if (userCurrentPage < totalPages) {
                userCurrentPage++;
                renderPaginatedUsers();
            }
        }

        // HTML 转义：所有动态字段插入 innerHTML 前必须转义，防存储型 XSS
        function esc(value) {
            return String(value ?? '').replace(/[&<>"']/g, function (c) {
                return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
            });
        }

        function renderUsersTableRows(list) {
            const tbody = document.getElementById('usersTbody');
            if (!list || list.length === 0) {
                tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:24px; color:#94a3b8;">未找到匹配的用户数据</td></tr>';
                return;
            }
            tbody.innerHTML = list.map(function(u) {
                // 所有来自服务端的动态字段先转义，防用户名等字段注入 HTML/脚本
                const safeUuid = esc(u.uuid);
                const safeName = esc(u.username || '');
                let statusDot = u.enabled ? (u.isExpired ? '⏰到期' : (u.isExhausted ? '⚠️超额' : '🟢正常')) : '🔴封禁';
                let statusHtml = '<span class="tag tag-ok">🟢 正常</span>';
                if (!u.enabled) statusHtml = '<span class="tag tag-ban">🔴 已封禁</span>';
                else if (u.isExpired) statusHtml = '<span class="tag tag-warn">⏰ 已到期</span>';
                else if (u.isExhausted) statusHtml = '<span class="tag tag-warn">⚠️ 流量超额</span>';

                const pct = Math.min(100, Math.round(((u.trafficUsed || 0) / (u.trafficLimit || 1)) * 100));
                const barColor = pct > 90 ? '#dc2626' : (pct > 70 ? '#d97706' : '#2563eb');
                const connBadge = (u.onlineConns > 0)
                    ? ('<span style="display:inline-block; padding:2px 7px; border-radius:10px; background:#dcfce7; color:#15803d; font-size:12px; font-weight:700;">🟢 ' + u.onlineConns + '</span>')
                    : '<span style="color:#94a3b8; font-size:12px;">0</span>';
                const banBtnText = u.enabled ? '🚫 封禁' : '🔓 解封';

                return '<tr>' +
                    // 1. 账号名称（点击直接打开弹窗编辑，手机/PC通用，极致顺手）
                    '<td class="col-mobile-user">' +
                        '<div class="mobile-clickable-cell" data-uuid="' + safeUuid + '" onclick="openEditUserModal(this.dataset.uuid)" title="点击直接编辑该账号">' +
                            '<div style="font-weight:700; color:#2563eb; display:flex; align-items:center; justify-content:space-between;">' +
                                '<span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' + safeName + '</span>' +
                                '<span style="font-size:11px; opacity:0.75; margin-left:2px;">✏️</span>' +
                            '</div>' +
                            '<div class="mobile-sub-tag">' + statusDot + '</div>' +
                        '</div>' +
                    '</td>' +
                    // 2. UUID（手机端隐藏）
                    '<td class="col-desktop"><span class="uuid-badge" onclick="copyText(this.innerText)" title="点击复制 UUID">' + safeUuid + '</span></td>' +
                    // 3. 已用流量
                    '<td class="col-mobile-traffic">' +
                        '<div style="font-size:11px; color:#475569; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">' + esc(u.trafficUsedStr || '0 B') + ' / ' + esc(u.trafficLimitGB ? (u.trafficLimitGB + 'G') : (u.trafficLimitStr || '0 B')) + '</div>' +
                        '<div class="progress-bar-wrap" style="margin-top:3px;"><div class="progress-bar-inner" style="width:' + pct + '%; background:' + barColor + ';"></div></div>' +
                    '</td>' +
                    // 4. 注册时间（手机端隐藏）
                    '<td class="col-desktop" style="color:#475569; font-size:12px; white-space:nowrap;">' + esc(u.createdDateStr || '-') + '</td>' +
                    // 5. 到期时间（手机端隐藏）
                    '<td class="col-desktop" style="color:#475569; font-size:12px; white-space:nowrap;">' + esc(u.expireDateStr || '-') + '</td>' +
                    // 6. 状态（手机端隐藏）
                    '<td class="col-desktop">' + statusHtml + '</td>' +
                    // 7. 在线
                    '<td class="col-mobile-online" style="text-align:center;">' + connBadge + '</td>' +
                    // 8. 运维按钮（手机端隐藏）
                    '<td class="col-desktop"><div style="display:flex; gap:4px; flex-wrap:nowrap;">' +
                        '<button class="btn btn-sm" style="background:#eff6ff; color:#2563eb; border:1px solid #bfdbfe; font-weight:600;" data-uuid="' + safeUuid + '" data-name="' + safeName + '" onclick="copyUserSubLink(this.dataset.uuid, this.dataset.name)" title="一键复制该用户的专属订阅链接">🔗 订阅</button>' +
                        '<button class="btn btn-sm btn-primary" data-uuid="' + safeUuid + '" onclick="openEditUserModal(this.dataset.uuid)">✏️ 设置</button>' +
                        '<button class="btn btn-sm" data-uuid="' + safeUuid + '" onclick="toggleBan(this.dataset.uuid)">' + banBtnText + '</button>' +
                        '<button class="btn btn-sm" data-uuid="' + safeUuid + '" onclick="renewUser(this.dataset.uuid)">⏳ +30天</button>' +
                        '<button class="btn btn-sm btn-danger" data-uuid="' + safeUuid + '" data-name="' + safeName + '" onclick="deleteUser(this.dataset.uuid, this.dataset.name)">🗑️ 删除</button>' +
                    '</div></td>' +
                '</tr>';
            }).join('');
        }

        async function restartCoreService() {
            if (!confirm('确认平滑重启 Node.js 核心微服务？平台守护进程将在 1 秒内自动拉起最新代码！')) return;
            try {
                const res = await fetch('/admin/api/restart', { method: 'POST' });
                const d = await res.json();
                alert(d.message || '服务正在重启...');
            } catch (e) {}
            setTimeout(function() { window.location.reload(); }, 1500);
        }

        function openAdminModal(id) { document.getElementById(id).style.display = 'flex'; }
        function closeAdminModal(id) { document.getElementById(id).style.display = 'none'; }

        function renewUserFromModal() {
            const uuid = document.getElementById('edit_orig_uuid').value;
            if (uuid) renewUser(uuid);
        }

        function deleteUserFromModal() {
            const uuid = document.getElementById('edit_orig_uuid').value;
            const name = document.getElementById('edit_username').value;
            if (uuid) {
                closeAdminModal('editUserModal');
                deleteUser(uuid, name);
            }
        }

        function openEditUserModal(uuid) {
            const u = cachedUsersMap.get(uuid);
            if (!u) return alert('未找到该用户数据');
            document.getElementById('edit_orig_uuid').value = u.uuid;
            document.getElementById('edit_username').value = u.username;
            document.getElementById('edit_new_pwd').value = '';
            document.getElementById('edit_uuid').value = u.uuid;
            document.getElementById('edit_limit_gb').value = u.trafficLimitGB || 100;
            document.getElementById('disp_edit_used').innerText = u.trafficUsedStr;
            document.getElementById('edit_reset_traffic').checked = false;
            document.getElementById('edit_expire_date').value = u.expireDateISO || '';
            document.getElementById('edit_enabled').value = String(u.enabled !== false);
            openAdminModal('editUserModal');
        }

        function genNewEditUuid() {
            if (window.crypto && window.crypto.randomUUID) {
                document.getElementById('edit_uuid').value = window.crypto.randomUUID();
            } else {
                document.getElementById('edit_uuid').value = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
                    const r = Math.random() * 16 | 0;
                    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
                });
            }
        }

        async function submitEditUser() {
            const origUuid = document.getElementById('edit_orig_uuid').value;
            const newUuid = document.getElementById('edit_uuid').value.trim();
            const username = document.getElementById('edit_username').value.trim();
            const newPassword = document.getElementById('edit_new_pwd').value.trim();
            const trafficLimitGB = parseInt(document.getElementById('edit_limit_gb').value, 10);
            const resetTraffic = document.getElementById('edit_reset_traffic').checked;
            const expireDate = document.getElementById('edit_expire_date').value;
            const enabled = document.getElementById('edit_enabled').value === 'true';

            if (!username) return alert('用户名不能为空');
            if (!newUuid) return alert('UUID 不能为空');

            const payload = {
                originalUuid: origUuid,
                newUuid,
                username,
                newPassword,
                trafficLimitGB,
                resetTraffic,
                expireDate,
                enabled
            };

            const res = await fetch('/admin/api/user/update', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const d = await res.json();
            if (res.ok) {
                alert('✅ 用户账号信息与连接配置已成功更新并落盘！');
                closeAdminModal('editUserModal');
                fetchUsers();
            } else {
                alert('保存失败: ' + (d.error || '未知错误'));
            }
        }

        function openAddUserModal() {
            document.getElementById('add_username').value = '';
            document.getElementById('add_password').value = '';
            document.getElementById('add_traffic_gb').value = currentSettings.defaultTrafficGB || 100;
            document.getElementById('add_days').value = currentSettings.defaultDays || 365;
            openAdminModal('addUserModal');
            document.getElementById('add_username').focus();
        }

        async function submitAddUser() {
            const username = document.getElementById('add_username').value.trim();
            const password = document.getElementById('add_password').value.trim();
            const trafficGB = parseInt(document.getElementById('add_traffic_gb').value, 10);
            const days = parseInt(document.getElementById('add_days').value, 10);

            if (!username || username.length < 3) return alert('用户名至少3位');

            const res = await fetch('/admin/api/user/add', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, password, trafficGB, days })
            });
            const d = await res.json();
            if (res.ok) {
                alert('✅ 用户添加成功，0毫秒即刻连通可用！');
                closeAdminModal('addUserModal');
                fetchUsers();
            } else {
                alert('添加失败: ' + (d.error || '未知错误'));
            }
        }

        function copyText(txt) {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(txt).then(() => alert('✅ UUID 已复制！')).catch(() => prompt('按 Ctrl+C 复制:', txt));
            } else {
                prompt('按 Ctrl+C 复制:', txt);
            }
        }

        // 🔗 一键复制任意用户的专属订阅链接
        function copyUserSubLink(uuid, username) {
            if (!uuid) return alert('无效用户 UUID');
            const subUrl = window.location.origin + '/sub?token=' + encodeURIComponent(uuid);
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(subUrl).then(function() {
                    alert('✅ 用户 [' + (username || uuid.substring(0, 8)) + '] 的专属订阅链接已成功复制到剪贴板！\\n\\n' + subUrl);
                }).catch(function() {
                    prompt('请按 Ctrl+C 复制该用户的专属订阅链接:', subUrl);
                });
            } else {
                prompt('请按 Ctrl+C 复制该用户的专属订阅链接:', subUrl);
            }
        }

        // ⚡ 前端 Argo Token 智能清洗提取器：自动剥离 cloudflared.exe service install 命令前缀
        function cleanArgoToken(val) {
            if (!val || typeof val !== 'string') return '';
            val = val.trim();
            const match = val.match(/eyJh[A-Za-z0-9_-]+/);
            if (match) return match[0];
            val = val.replace(/^(?:sudo[ \t]+)?cloudflared(?:\.exe)?[ \t]+(?:service[ \t]+install|tunnel[ \t]+run[ \t]+--token)[ \t]+["']?/i, '');
            val = val.replace(/["']?[ \t]*$/, '');
            return val.trim();
        }

        function handleArgoTokenInput(el) {
            if (!el) return;
            const cleaned = cleanArgoToken(el.value);
            if (cleaned && cleaned !== el.value.trim()) {
                el.value = cleaned;
            }
        }

        function handleArgoTokenPaste(e, el) {
            setTimeout(function() { handleArgoTokenInput(el); }, 10);
        }

        // 🌐 前端 Argo 域名智能清洗提取器：自动剔除协议前缀、斜杠路径与端口 (纯字符串操作，杜绝模板字符串转义异常)
        function cleanArgoDomain(val) {
            if (!val || typeof val !== 'string') return '';
            var d = val.trim();
            if (d.toLowerCase().indexOf('https://') === 0) d = d.substring(8);
            if (d.toLowerCase().indexOf('http://') === 0) d = d.substring(7);
            var slashIdx = d.indexOf('/');
            if (slashIdx !== -1) d = d.substring(0, slashIdx);
            var colonIdx = d.indexOf(':');
            if (colonIdx !== -1) d = d.substring(0, colonIdx);
            return d.trim();
        }

        function handleArgoDomainBlur(el) {
            if (!el) return;
            const cleaned = cleanArgoDomain(el.value);
            if (cleaned !== el.value) {
                el.value = cleaned;
            }
        }

        async function triggerArgoAction(action) {
            if (action === 'stop' && !confirm('清除已保存的 Token 并停止此隧道？')) return;
            var rawToken = document.getElementById('cfg_argoToken').value;
            var token = cleanArgoToken(rawToken);
            var domain = cleanArgoDomain(document.getElementById('cfg_argoDomain').value);
            document.getElementById('cfg_argoDomain').value = domain;

            if (action === 'start' && !token && !currentSettings.argoTokenConfigured) {
                return alert('请先在上方输入框粘贴 Cloudflare 零信任面板生成的 Token！');
            }

            var btn = document.getElementById('btn_argo_connect');
            var hint = document.getElementById('argoActionHint');
            var origText = btn ? btn.innerText : '';
            if (btn && action === 'start') {
                btn.disabled = true;
                btn.innerText = '⏳ 正在打通握手中...';
            }
            if (hint) hint.innerText = action === 'start' ? '⏳ 正在与 Cloudflare 边缘节点握手...' : '🛑 正在断开隧道...';

            try {
                var res = await fetch('/admin/api/argo/action', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: action, token: token, domain: domain })
                });
                var d = await res.json();
                if (!res.ok) {
                    alert('操作失败: ' + (d.error || '未知错误'));
                    if (btn) { btn.disabled = false; btn.innerText = origText; }
                    return;
                }

                if (action === 'stop') {
                    alert('🛑 Argo 隧道已安全停止！');
                    if (btn) { btn.disabled = false; btn.innerText = '🚀 立即打通 / 启动隧道'; }
                    if (hint) hint.innerText = '⚪ 隧道已停止';
                    fetchStatus();
                    return;
                }

                // 启动极速轮询探测检查 (每 800ms 一次，最长 15 次共 12 秒)
                var attempts = 0;
                var pollInterval = setInterval(async function() {
                    attempts++;
                    try {
                        var statusRes = await fetch('/admin/api/status?_t=' + Date.now());
                        if (statusRes.ok) {
                            var statusData = await statusRes.json();
                            if (statusData.argoStatus === 'connected') {
                                clearInterval(pollInterval);
                                if (btn) { btn.disabled = false; btn.innerText = '🚀 重新打通 / 重启隧道'; }
                                if (hint) hint.innerText = '🟢 隧道已成功握手连通！';
                                fetchStatus();
                                alert('🎉 Cloudflare 隧道已成功握手连通！\\n\\n⚡ 适配 CF 新规提示：\\n现在 Cloudflare 零信任网页端的「继续 (Next)」按钮已点亮！\\n请前往网页端添加公共主机名 (Public Hostname)：\\n👉 Type 务必选 HTTP (切勿选 HTTPS，否则报 502！)\\n👉 URL 填 localhost:8001\\n绑定完成后回填域名并保存，即可全自动生成 443 节点！');
                                return;
                            } else if (statusData.argoStatus === 'error') {
                                clearInterval(pollInterval);
                                if (btn) { btn.disabled = false; btn.innerText = origText; }
                                if (hint) hint.innerText = '⚠️ 握手遇到异常: ' + (statusData.argoLastLog || '');
                                fetchStatus();
                                alert('⚠️ 隧道启动异常: ' + (statusData.argoLastLog || '请检查 Token 是否有效'));
                                return;
                            } else if (statusData.argoStatus === 'downloading') {
                                if (hint) hint.innerText = '⏳ 正在极速匹配下载 cloudflared 组件...';
                            } else if (statusData.argoStatus === 'starting') {
                                if (hint) hint.innerText = '⏳ 正在与 Cloudflare 边缘节点握手 (' + attempts + ')...';
                            }
                        }
                    } catch (_) {}
                    if (attempts >= 15) {
                        clearInterval(pollInterval);
                        if (btn) { btn.disabled = false; btn.innerText = origText; }
                        if (hint) hint.innerText = '⚠️ 握手仍在建立中，请稍候观察徽标';
                        fetchStatus();
                    }
                }, 800);

            } catch (err) {
                alert('网络请求异常: ' + err.message);
                if (btn) { btn.disabled = false; btn.innerText = origText; }
            }
        }

        async function toggleBan(uuid) {
            const res = await fetch('/admin/api/user/toggle-ban', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uuid })
            });
            const d = await res.json();
            if (res.ok) {
                if (!d.enabled && d.disconnectedCount > 0) {
                    alert('⚡ 用户已封禁，并已0毫秒定向掐断当前正在通信的 ' + d.disconnectedCount + ' 个活跃连接！');
                }
                fetchUsers();
            }
        }

        async function deleteUser(uuid, name) {
            if (!confirm('确认删除用户 "' + name + '"？执行后将立即掐断该用户的所有现有连接，且对其他用户完全0影响！')) return;
            const res = await fetch('/admin/api/user/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uuid })
            });
            const d = await res.json();
            if (res.ok) {
                alert(d.message || '用户已删除');
                fetchUsers();
            }
        }

        async function renewUser(uuid) {
            const res = await fetch('/admin/api/user/renew', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ uuid, days: 30 })
            });
            if (res.ok) fetchUsers();
        }

        async function manualSyncWetest() {
            const btn = document.getElementById('btnSyncWetest');
            btn.disabled = true;
            btn.innerText = '拉取中...';
            try {
                const res = await fetch('/admin/api/sync-wetest', { method: 'POST' });
                const d = await res.json();
                if (res.ok) {
                    alert('✅ 微测网三网 IP 动态库已全量拉取更新！');
                    fetchStatus();
                } else {
                    alert('同步失败: ' + d.error);
                }
            } finally {
                btn.disabled = false;
                btn.innerText = '🔄 立即全量拉取微测网';
            }
        }

        function updateCustomDomainsCount() {
            const el = document.getElementById('cfg_customDomainsText');
            const badge = document.getElementById('custom_domains_count_badge');
            if (!el || !badge) return;
            const lines = (el.value || '').split(String.fromCharCode(10)).map(s => s.trim()).filter(s => s && !s.startsWith('//') && !s.startsWith(';'));
            badge.innerText = '共 ' + lines.length + ' 个有效域名';
        }

        async function saveCdnSettings() {
            const payload = {
                enableDirectNode: document.getElementById('cfg_enableDirectNode').checked,
                autoSyncWetest: document.getElementById('cfg_autoSyncWetest').checked,
                enableOptOfficial: document.getElementById('cfg_enableOptOfficial').checked,
                enableOptCT: document.getElementById('cfg_enableOptCT').checked,
                enableOptCU: document.getElementById('cfg_enableOptCU').checked,
                enableOptCM: document.getElementById('cfg_enableOptCM').checked,
                optOfficialIp: document.getElementById('cfg_optOfficialIp').value.trim(),
                optCTIp: document.getElementById('cfg_optCTIp').value.trim(),
                optCUIp: document.getElementById('cfg_optCUIp').value.trim(),
                optCMIp: document.getElementById('cfg_optCMIp').value.trim(),
                enableCustomDomains: document.getElementById('cfg_enableCustomDomains').checked,
                customDomainsText: document.getElementById('cfg_customDomainsText').value.trim(),
                enableOptCMApi: document.getElementById('cfg_enableOptCMApi').checked,
                cmApiCountCT: parseInt(document.getElementById('cfg_cmApiCountCT').value, 10) || 6,
                cmApiCountCU: parseInt(document.getElementById('cfg_cmApiCountCU').value, 10) || 8,
                cmApiCountCM: parseInt(document.getElementById('cfg_cmApiCountCM').value, 10) || 8
            };
            const res = await fetch('/admin/api/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (res.ok) alert('✅ 三网优选策略已保存并即时生效！');
        }

        async function syncCmApi() {
            const btn = document.getElementById('btn_sync_cm');
            btn.disabled = true;
            btn.innerText = '⏳ 正在极速拉取 CM佬优选...';
            try {
                const res = await fetch('/admin/api/sync-cm', { method: 'POST' });
                const d = await res.json();
                if (res.ok) {
                    alert('✅ CM佬三网优选 IP 已全量更新成功！');
                    fetchStatus();
                } else {
                    alert('同步失败: ' + d.error);
                }
            } finally {
                btn.disabled = false;
                btn.innerText = '🔄 立即全量拉取 CM佬优选';
            }
        }

        async function saveSystemSettings() {
            const rawToken = document.getElementById('cfg_argoToken').value;
            const token = cleanArgoToken(rawToken);
            const domain = cleanArgoDomain(document.getElementById('cfg_argoDomain').value);
            document.getElementById('cfg_argoDomain').value = domain;

            const payload = {
                allowRegister: document.getElementById('cfg_allowRegister').value === 'true',
                defaultDays: parseInt(document.getElementById('cfg_defaultDays').value, 10),
                defaultTrafficGB: parseInt(document.getElementById('cfg_defaultTrafficGB').value, 10),
                ipRegisterCooldownSec: parseInt(document.getElementById('cfg_ipRegisterCooldownSec').value, 10) || 0,
                ipDailyRegisterLimit: parseInt(document.getElementById('cfg_ipDailyRegisterLimit').value, 10) || 0,
                subDomain: document.getElementById('cfg_subDomain').value.trim(),
                subApi: document.getElementById('cfg_subApi').value.trim(),
                subConfig: document.getElementById('cfg_subConfig').value.trim(),
                enableECH: document.getElementById('cfg_enableECH').value === 'true',
                echSni: document.getElementById('cfg_echSni').value.trim(),
                echDns: document.getElementById('cfg_echDns').value.trim(),
                clientFingerprint: document.getElementById('cfg_clientFingerprint').value.trim(),
                argoToken: token,
                argoDomain: domain,
                newAdminPassword: document.getElementById('cfg_newAdminPassword').value.trim()
            };
            const res = await fetch('/admin/api/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (res.ok) {
                if (token && !domain) {
                    alert('✅ Argo 隧道 Token 已保存并在后台即刻拉起！\\n\\n⚡ 适配 Cloudflare 新规提示：\\n当前系统正在与 Cloudflare 边缘握手。请观察上方隧道状态徽标，显示 🟢 Connected 后，请前往 Cloudflare 零信任网页端，点击已点亮的「继续 (Next)」按钮完成公共主机名绑定：\\n👉 Type 务必选 HTTP (切勿选 HTTPS，否则报 502！)\\n👉 URL 填 localhost:8001\\n绑定完成后回填域名并保存，即可全自动生成 443 节点！');
                } else {
                    alert('✅ 系统变量与 Argo 隧道配置已成功落盘！若修改了管理员密码，请使用新密码重新登录。');
                }
                document.getElementById('cfg_newAdminPassword').value = '';
                fetchStatus();
            }
        }

        // 初始化
        fetchStatus();
        fetchUsers();

        // 🚀 全局前端状态实时保活轮询引擎 (每 3 秒静默自动同步一次，握手状态毫秒级无感更新，无需手动按 F5 刷新)
        setInterval(function() {
            if (!document.hidden) {
                fetchStatus();
                var activePanel = document.querySelector('.card-panel:not([style*="display: none"]):not([style*="display:none"])');
                if (activePanel && (activePanel.id === 'panel_sys' || activePanel.id === 'panel_status')) {
                    fetchHealthProbes();
                }
            }
        }, 3000);
    </script>
</body>
</html>`;
}

// ==========================================
// 13. 启动 HTTP / HTTPS (TLS) 监听
// ==========================================
let tlsServer = null;
if (CERT_PATH && KEY_PATH && fs.existsSync(CERT_PATH) && fs.existsSync(KEY_PATH)) {
    try {
        const tlsOptions = {
            cert: fs.readFileSync(CERT_PATH),
            key: fs.readFileSync(KEY_PATH)
        };
        tlsServer = https.createServer(tlsOptions, (req, res) => server.emit('request', req, res));
        tlsServer.on('upgrade', (req, socket, head) => server.emit('upgrade', req, socket, head));
        tlsServer.listen(TLS_PORT, '0.0.0.0', () => {
            console.log(`🔒 [TLS] 原生 HTTPS / WSS 安全端口已在 0.0.0.0:${TLS_PORT} 成功激活！`);
        });
        tlsServer.on('error', err => {
            console.error('[TLS] 证书监听异常:', err.message);
        });
    } catch (e) {
        console.error('[TLS] 证书加载失败:', e.message);
    }
}

server.on('error', (err) => {
    console.error(`[Server] 💥 主端口 ${PORT} 监听异常:`, err.message);
    if (err.code === 'EADDRINUSE') {
        console.error(`[Server] ⚠️ 端口 ${PORT} 被占用！请检查是否有其他实例在运行。`);
    }
});

server.listen(PORT, '0.0.0.0', () => {
    // 本地多端口桥接兼容引擎 (8001 / 8080)
    [8001, 8080].forEach(altPort => {
        if (PORT !== altPort) {
            try {
                const altServer = http.createServer((req, res) => server.emit('request', req, res));
                altServer.on('upgrade', (req, socket, head) => server.emit('upgrade', req, socket, head));
                altServer.on('error', (err) => {
                    console.warn(`[Bridge] ⚠️ 本地兼容端口 127.0.0.1:${altPort} 监听受阻: ${err.message}`);
                });
                altServer.listen(altPort, '127.0.0.1', () => {
                    console.log(`[Bridge] ⚡ 本地兼容端口 127.0.0.1:${altPort} 已激活，适配反向代理或内部回环`);
                });
            } catch (e) {}
        }
    });

    // 🚀 本地 IPC 极速内存管道 (Unix Domain Socket /tmp/vps-tunnel.sock)
    if (process.platform !== 'win32') {
        const unixSockPath = '/tmp/vps-tunnel.sock';
        try {
            if (fs.existsSync(unixSockPath)) fs.unlinkSync(unixSockPath);
            const sockServer = http.createServer((req, res) => server.emit('request', req, res));
            sockServer.on('upgrade', (req, socket, head) => server.emit('upgrade', req, socket, head));
            sockServer.on('error', () => {});
            sockServer.listen(unixSockPath, () => {
                try { fs.chmodSync(unixSockPath, 0o777); } catch(e){}
                console.log(`[IPC] 🚀 本地零网络栈极速管道已激活: ${unixSockPath} (内存级吞吐)`);
            });
        } catch (e) {}
    }

    console.log(`\n========================================================`);
    console.log(`🚀 VPS-Tunnel 高性能纯原生 Node.js VLESS 隧道核心已成功启动！`);
    console.log(`📡 HTTP 监听地址: http://0.0.0.0:${PORT}`);
    if (tlsServer) {
        console.log(`🔒 HTTPS/WSS 监听: https://0.0.0.0:${TLS_PORT} (原生 TLS 开启)`);
    }
    console.log(`🌐 微测网风格前台: http://127.0.0.1:${PORT}/`);
    console.log(`🛠️ Element UI 后台: http://127.0.0.1:${PORT}/admin`);
    if (siteSettings.argoToken) {
        startArgoTunnel(siteSettings.argoToken);
    }
    console.log(`⚡ 运行时内存常驻: ${formatBytes(process.memoryUsage().rss)}`);
    console.log(`========================================================\n`);
});

// 优雅捕获异常防止崩溃 (严格过滤 EPIPE/write 错误，彻底斩断无限递归死循环)
process.on('uncaughtException', err => {
    if (err && (err.code === 'EPIPE' || err.syscall === 'write')) {
        return;
    }
    try {
        console.error('[System] 未捕获异常拦截 (防崩溃):', err ? (err.message || err) : '未知异常');
    } catch (_) {}
});
process.on('unhandledRejection', (reason) => {
    try {
        console.error('[System] 未处理 Promise 异常拦截 (防崩溃):', reason);
    } catch (_) {}
});

// 退出信号拦截，干净销毁子进程
let shuttingDown = false;
const cleanupBeforeExit = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    argoSupervisor.shutdown();
    if (isUsersDirty) saveUsers();
    server.close();
    if (tlsServer) tlsServer.close();
    setTimeout(() => process.exit(0), 4000).unref();
};
process.on('SIGTERM', cleanupBeforeExit);
process.on('SIGINT', cleanupBeforeExit);
