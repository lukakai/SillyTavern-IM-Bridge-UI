import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const runnerPath = path.join(scriptDir, "runner.mjs");
const MAX_BODY_BYTES = 1024;
const ACTIONS = new Set(["start", "stop", "restart", "refresh"]);
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 10;
const RESTART_BACKOFF_MS = [3_000, 6_000, 12_000, 20_000];
const ACTION_ONLINE_WAIT_MS = 7_500;
const IDLE_MEMORY_CHECK_INTERVAL_MS = 120_000;
const MIN_RECYCLE_UPTIME_MS = 600_000;
const DEFAULT_MAX_IDLE_MEMORY_MB = 1600;

function logInfo(message) {
  console.log(`[${new Date().toISOString()}] [IM Bridge Relay Supervisor] ${message}`);
}

function logError(message) {
  console.error(`[${new Date().toISOString()}] [IM Bridge Relay Supervisor] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPrivateOrLocalAddress(rawAddress) {
  const addr = String(rawAddress ?? "").replace(/^::ffff:/i, "").trim();
  if (!addr || addr === "127.0.0.1" || addr === "::1") return true;
  if (/^10\./.test(addr) || /^192\.168\./.test(addr) || /^127\./.test(addr)) return true;
  const m172 = addr.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = addr.match(/^100\.(\d+)\./);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  if (/^(fc|fd|fe80:)/i.test(addr)) return true;
  return false;
}

function verifyBearerHeader(authorization, expectedToken) {
  const expected = crypto.createHash("sha256").update(`Bearer ${expectedToken}`, "utf8").digest();
  const actual = crypto.createHash("sha256").update(String(authorization ?? ""), "utf8").digest();
  return crypto.timingSafeEqual(expected, actual);
}

function reply(res, statusCode, payload) {
  res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error("请求不是有效 JSON")); }
    });
    req.on("error", reject);
  });
}

function readCgroupWorkingSetBytes() {
  // cgroup v2 (Linux / Docker / Unraid 6.12+): exact formula used by `docker stats`
  try {
    if (fs.existsSync("/sys/fs/cgroup/memory.current")) {
      const current = Number(fs.readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim());
      if (Number.isFinite(current) && current > 0) {
        let inactiveFile = 0;
        try {
          const statRaw = fs.readFileSync("/sys/fs/cgroup/memory.stat", "utf8");
          const match = statRaw.match(/^inactive_file\s+(\d+)$/m);
          if (match) inactiveFile = Number(match[1]);
        } catch {
          // Optional stat file.
        }
        return Math.max(1, current - inactiveFile);
      }
    }
    // cgroup v1 fallback
    if (fs.existsSync("/sys/fs/cgroup/memory/memory.usage_in_bytes")) {
      const current = Number(fs.readFileSync("/sys/fs/cgroup/memory/memory.usage_in_bytes", "utf8").trim());
      if (Number.isFinite(current) && current > 0) {
        let totalInactiveFile = 0;
        try {
          const statRaw = fs.readFileSync("/sys/fs/cgroup/memory/memory.stat", "utf8");
          const match = statRaw.match(/^total_inactive_file\s+(\d+)$/m);
          if (match) totalInactiveFile = Number(match[1]);
        } catch {
          // Optional stat file.
        }
        return Math.max(1, current - totalInactiveFile);
      }
    }
  } catch {
    // Fall back to /proc scan.
  }
  return null;
}

function readLinuxProcessTreePrivateBytes(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return null;
  }
  const childrenByPpid = new Map();
  const privateKbByPid = new Map();

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const statRaw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = statRaw.lastIndexOf(")");
      if (closeParen > 0) {
        const rest = statRaw.slice(closeParen + 2).trim().split(/\s+/);
        const ppid = Number(rest[1]);
        if (Number.isInteger(ppid) && ppid > 0) {
          let list = childrenByPpid.get(ppid);
          if (!list) {
            list = [];
            childrenByPpid.set(ppid, list);
          }
          list.push(pid);
        }
      }
      const statusRaw = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      // Prefer RssAnon + VmSwap/RssShmem without counting shared Chromium .so binary text pages N times
      const anonMatch = statusRaw.match(/^RssAnon:\s+(\d+)\s+kB$/m);
      const rssMatch = statusRaw.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      if (anonMatch) {
        privateKbByPid.set(pid, Number(anonMatch[1]));
      } else if (rssMatch) {
        privateKbByPid.set(pid, Number(rssMatch[1]));
      }
    } catch {
      // Process may have exited mid-scan.
    }
  }

  if (!privateKbByPid.has(rootPid) && !childrenByPpid.has(rootPid)) return null;
  let totalKb = 0;
  const visited = new Set();
  const stack = [rootPid];
  while (stack.length > 0) {
    const current = stack.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    totalKb += privateKbByPid.get(current) ?? 0;
    for (const childPid of childrenByPpid.get(current) ?? []) {
      if (!visited.has(childPid)) stack.push(childPid);
    }
  }
  return totalKb > 0 ? totalKb * 1024 : null;
}

function readPosixPsTreeRssBytes(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  try {
    const out = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss="], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const childrenByPpid = new Map();
    const rssKbByPid = new Map();
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const rssKb = Number(parts[2]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isFinite(rssKb)) continue;
      rssKbByPid.set(pid, rssKb);
      let list = childrenByPpid.get(ppid);
      if (!list) {
        list = [];
        childrenByPpid.set(ppid, list);
      }
      list.push(pid);
    }
    if (!rssKbByPid.has(rootPid)) return null;
    let totalKb = 0;
    const visited = new Set();
    const stack = [rootPid];
    while (stack.length > 0) {
      const current = stack.pop();
      if (visited.has(current)) continue;
      visited.add(current);
      totalKb += rssKbByPid.get(current) ?? 0;
      for (const childPid of childrenByPpid.get(current) ?? []) {
        if (!visited.has(childPid)) stack.push(childPid);
      }
    }
    return totalKb > 0 ? totalKb * 1024 : null;
  } catch {
    return null;
  }
}

function readProcessTreeRssBytes(rootPid) {
  if (process.platform === "linux") {
    const cgroupBytes = readCgroupWorkingSetBytes();
    if (cgroupBytes !== null) return cgroupBytes;
    const linuxBytes = readLinuxProcessTreePrivateBytes(rootPid);
    if (linuxBytes !== null) return linuxBytes;
  }
  return readPosixPsTreeRssBytes(rootPid);
}

function resolveRelayProbeTarget() {
  let rawUrl = String(process.env.ST_RELAY_URL ?? "").trim();
  let username = String(process.env.ST_BASIC_AUTH_USERNAME ?? "").trim();
  const password = String(process.env.ST_BASIC_AUTH_PASSWORD ?? "");

  if (!rawUrl) {
    const configPath = process.argv[2] || process.env.ST_RELAY_CONFIG || path.join(scriptDir, "config.json");
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
        rawUrl = String(parsed.url ?? "").trim();
        if (!username) username = String(parsed.basicAuthUsername ?? "").trim();
      }
    } catch {
      // Ignore malformed optional config here; runner.mjs reports it explicitly.
    }
  }
  if (!rawUrl) return null;
  try {
    const statusUrl = new URL("/api/plugins/st-im-bridge/web-relay/status", rawUrl).href;
    const authHeader = username
      ? `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`
      : null;
    return { statusUrl, authHeader };
  } catch {
    return null;
  }
}

function loadSupervisorConfig() {
  const host = String(process.env.ST_SUPERVISOR_HOST ?? "0.0.0.0").trim() || "0.0.0.0";
  const port = Number(process.env.ST_SUPERVISOR_PORT ?? 38712);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("ST_SUPERVISOR_PORT 必须是 1–65535 的端口号");
  }
  const token = String(process.env.ST_SUPERVISOR_TOKEN ?? "").trim();
  if (token && token.length < 24) {
    throw new Error("ST_SUPERVISOR_TOKEN 长度不能少于 24 位");
  }
  const label = String(process.env.ST_SUPERVISOR_LABEL ?? "sillytavern-relay").trim() || "sillytavern-relay";
  const allowPublic = ["1", "true", "yes", "on"].includes(
    String(process.env.ST_SUPERVISOR_ALLOW_PUBLIC ?? "").trim().toLowerCase(),
  );
  const rawMaxMb = process.env.ST_MAX_IDLE_MEMORY_MB;
  const parsedMaxMb = rawMaxMb !== undefined && String(rawMaxMb).trim() !== ""
    ? Number(rawMaxMb)
    : DEFAULT_MAX_IDLE_MEMORY_MB;
  const maxIdleMemoryBytes = Number.isFinite(parsedMaxMb) && parsedMaxMb > 0
    ? Math.max(256, Math.floor(parsedMaxMb)) * 1024 * 1024
    : 0;
  return { host, port, token, label, allowPublic, maxIdleMemoryBytes };
}

class RunnerProcessManager {
  constructor(label, options = {}) {
    this.label = label;
    this.maxIdleMemoryBytes = options.maxIdleMemoryBytes ?? 0;
    this.probeTarget = resolveRelayProbeTarget();
    this.desiredRunning = true;
    this.shuttingDown = false;
    this.child = null;
    this.childOnline = false;
    this.startedAt = 0;
    this.restartAttempt = 0;
    this.restartTimer = null;
    this.memoryMonitorTimer = null;
    this.memoryChecking = false;
    this.lastExitMessage = null;
    this.onlineWaiters = new Set();
    this.stoppingChildren = new WeakSet();
    this.actionChain = Promise.resolve();
  }

  getStatus() {
    const running = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    const pid = running ? (this.child.pid ?? null) : null;
    const memoryBytes = pid ? readProcessTreeRssBytes(pid) : null;
    const uptimeSeconds = running && this.startedAt > 0
      ? Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000))
      : null;
    return {
      reachable: true,
      loaded: this.desiredRunning,
      state: running ? "running" : "stopped",
      label: this.label,
      pid,
      memoryBytes,
      uptimeSeconds,
      message: running
        ? (this.childOnline ? null : "正在连接酒馆页面")
        : (this.desiredRunning ? (this.lastExitMessage ?? "等待自动重连") : "已手动停止"),
    };
  }

  async isRelayCompletelyIdle() {
    if (!this.probeTarget) return false;
    try {
      const headers = this.probeTarget.authHeader
        ? { authorization: this.probeTarget.authHeader }
        : {};
      const res = await fetch(this.probeTarget.statusUrl, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return false;
      const status = await res.json();
      return (
        status?.online === true
        && Number(status?.pendingJobs ?? 0) === 0
        && Number(status?.activeJobs ?? 0) === 0
        && Number(status?.cancellingJobs ?? 0) === 0
      );
    } catch {
      return false;
    }
  }

  startMemoryMonitor() {
    if (this.memoryMonitorTimer || this.maxIdleMemoryBytes <= 0) return;
    this.memoryMonitorTimer = setInterval(async () => {
      if (this.shuttingDown || this.memoryChecking || !this.desiredRunning || !this.child || !this.childOnline) {
        return;
      }
      if (Date.now() - this.startedAt < MIN_RECYCLE_UPTIME_MS) return;
      const pid = this.child.pid;
      if (!pid) return;

      this.memoryChecking = true;
      try {
        const rssBytes = readProcessTreeRssBytes(pid);
        if (!rssBytes || rssBytes < this.maxIdleMemoryBytes) return;

        // Require two consecutive idle probes 4 seconds apart so we never race a newly arriving job.
        if (!(await this.isRelayCompletelyIdle())) return;
        await sleep(4_000);
        if (this.shuttingDown || !this.desiredRunning || !this.child || this.child.pid !== pid || !this.childOnline) {
          return;
        }
        if (!(await this.isRelayCompletelyIdle())) return;

        const currentMb = Math.round(rssBytes / (1024 * 1024));
        const limitMb = Math.round(this.maxIdleMemoryBytes / (1024 * 1024));
        logInfo(`空闲内存自愈触发：当前进程树占用 ${currentMb} MB >= 阈值 ${limitMb} MB，正在静默重载无头浏览器释放内存…`);
        const after = await this.execute("restart");
        const afterMb = after.memoryBytes ? Math.round(after.memoryBytes / (1024 * 1024)) : null;
        logInfo(`空闲内存自愈完成${afterMb !== null ? `：当前内存已降至 ${afterMb} MB` : ""}`);
      } catch (error) {
        logError(`空闲内存自愈检查异常: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.memoryChecking = false;
      }
    }, IDLE_MEMORY_CHECK_INTERVAL_MS);
    this.memoryMonitorTimer.unref?.();
  }

  notifyOnlineWaiters() {
    for (const resolve of this.onlineWaiters) {
      try { resolve(); } catch { /* noop */ }
    }
    this.onlineWaiters.clear();
  }

  waitForOnlineOrExit(timeoutMs = ACTION_ONLINE_WAIT_MS) {
    if (this.childOnline || !this.child) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.onlineWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.onlineWaiters.add(done);
    });
  }

  clearRestartTimer() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  spawnRunner() {
    if (this.shuttingDown || !this.desiredRunning || this.child) return;
    this.clearRestartTimer();
    this.childOnline = false;
    this.startedAt = Date.now();

    const args = [runnerPath];
    if (process.argv[2]) args.push(process.argv[2]);
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    this.child = child;
    logInfo(`已启动 runner 子进程 (PID ${child.pid ?? "unknown"})`);

    let stdoutBuffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      process.stdout.write(chunk);
      stdoutBuffer = `${stdoutBuffer}${chunk}`.slice(-4096);
      if (!this.childOnline && stdoutBuffer.includes("网页中继已在线")) {
        this.childOnline = true;
        this.restartAttempt = 0;
        this.lastExitMessage = null;
        this.notifyOnlineWaiters();
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      process.stderr.write(chunk);
    });

    child.once("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.childOnline = false;
      }
      this.notifyOnlineWaiters();
      if (this.shuttingDown || !this.desiredRunning || this.stoppingChildren.has(child)) {
        logInfo(`runner 子进程已停止 (code=${code ?? "null"}, signal=${signal ?? "null"})`);
        return;
      }
      const uptimeMs = Date.now() - this.startedAt;
      if (uptimeMs >= 60_000) this.restartAttempt = 0;
      const delayMs = RESTART_BACKOFF_MS[Math.min(this.restartAttempt, RESTART_BACKOFF_MS.length - 1)];
      this.restartAttempt += 1;
      this.lastExitMessage = `上次退出 code=${code ?? "null"} signal=${signal ?? "null"}，${Math.round(delayMs / 1000)}s 后重连`;
      logError(`runner 异常退出 (code=${code ?? "null"}, signal=${signal ?? "null"})，将在 ${Math.round(delayMs / 1000)}s 后自动拉起`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.spawnRunner();
      }, delayMs);
      this.restartTimer.unref?.();
    });
  }

  async stopChild(timeoutMs = 5_000) {
    this.clearRestartTimer();
    const child = this.child;
    if (!child) return;
    this.stoppingChildren.add(child);
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", finish);
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already dead */ }
        setTimeout(finish, 500).unref?.();
      }, timeoutMs);
      killTimer.unref?.();
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
    if (this.child === child) {
      this.child = null;
      this.childOnline = false;
    }
  }

  execute(action) {
    const next = this.actionChain.then(async () => {
      if (action === "stop") {
        this.desiredRunning = false;
        this.lastExitMessage = "已手动停止";
        await this.stopChild();
        return this.getStatus();
      }
      if (action === "start") {
        this.desiredRunning = true;
        this.restartAttempt = 0;
        if (!this.child) {
          this.spawnRunner();
          await this.waitForOnlineOrExit();
        }
        return this.getStatus();
      }
      // restart / refresh
      this.desiredRunning = true;
      this.restartAttempt = 0;
      await this.stopChild();
      this.spawnRunner();
      await this.waitForOnlineOrExit();
      return this.getStatus();
    });
    this.actionChain = next.catch(() => {});
    return next;
  }

  async shutdown() {
    this.shuttingDown = true;
    this.desiredRunning = false;
    if (this.memoryMonitorTimer) {
      clearInterval(this.memoryMonitorTimer);
      this.memoryMonitorTimer = null;
    }
    await this.stopChild();
  }
}

async function main() {
  const config = loadSupervisorConfig();
  const manager = new RunnerProcessManager(config.label, {
    maxIdleMemoryBytes: config.maxIdleMemoryBytes,
  });
  manager.spawnRunner();
  manager.startMemoryMonitor();

  let server = null;
  if (config.token) {
    const authFailures = new Map();
    server = createServer(async (req, res) => {
      const remoteIp = String(req.socket?.remoteAddress ?? "unknown");
      if (!config.allowPublic && !isPrivateOrLocalAddress(remoteIp)) {
        reply(res, 403, { error: "forbidden_network" });
        return;
      }
      const now = Date.now();
      if (authFailures.size > 200) {
        for (const [ip, bucket] of authFailures) {
          if (bucket.resetAt <= now) authFailures.delete(ip);
        }
      }
      const bucket = authFailures.get(remoteIp);
      if (bucket && bucket.resetAt > now && bucket.count >= AUTH_MAX_FAILURES) {
        reply(res, 429, { error: "rate_limited" });
        return;
      }
      const authorization = String(req.headers.authorization ?? "");
      if (!verifyBearerHeader(authorization, config.token)) {
        const nextBucket = !bucket || bucket.resetAt <= now
          ? { count: 1, resetAt: now + AUTH_WINDOW_MS }
          : { count: bucket.count + 1, resetAt: bucket.resetAt };
        authFailures.set(remoteIp, nextBucket);
        reply(res, 401, { error: "unauthorized" });
        return;
      }
      authFailures.delete(remoteIp);

      try {
        if (req.method === "GET" && req.url === "/v1/status") {
          reply(res, 200, manager.getStatus());
          return;
        }
        if (req.method === "POST" && req.url === "/v1/relay") {
          const body = await readJson(req);
          const action = String(body?.action ?? "");
          if (!ACTIONS.has(action)) {
            reply(res, 400, { error: "unsupported_action" });
            return;
          }
          reply(res, 200, await manager.execute(action));
          return;
        }
        reply(res, 404, { error: "not_found" });
      } catch (error) {
        logError(`控制请求处理失败: ${error instanceof Error ? error.message : String(error)}`);
        reply(res, 502, { error: error instanceof Error ? error.message.slice(0, 500) : "controller_failed" });
      }
    });

    server.listen(config.port, config.host, () => {
      logInfo(`控制接口监听于 http://${config.host}:${config.port}`);
    });
  } else {
    logInfo("未设置 ST_SUPERVISOR_TOKEN，仅运行本地守护模式（不暴露 HTTP 控制端口）");
  }

  let exiting = false;
  const shutdown = async () => {
    if (exiting) return;
    exiting = true;
    await manager.shutdown();
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error) => {
  logError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
