import { spawn } from "node:child_process";
import crypto from "node:crypto";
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

function logInfo(message) {
  console.log(`[${new Date().toISOString()}] [IM Bridge Relay Supervisor] ${message}`);
}

function logError(message) {
  console.error(`[${new Date().toISOString()}] [IM Bridge Relay Supervisor] ${message}`);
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
  return { host, port, token, label, allowPublic };
}

class RunnerProcessManager {
  constructor(label) {
    this.label = label;
    this.desiredRunning = true;
    this.shuttingDown = false;
    this.child = null;
    this.childOnline = false;
    this.startedAt = 0;
    this.restartAttempt = 0;
    this.restartTimer = null;
    this.lastExitMessage = null;
    this.onlineWaiters = new Set();
    this.actionChain = Promise.resolve();
  }

  getStatus() {
    const running = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    return {
      reachable: true,
      loaded: this.desiredRunning,
      state: running ? "running" : "stopped",
      label: this.label,
      pid: running ? (this.child.pid ?? null) : null,
      message: running
        ? (this.childOnline ? null : "正在连接酒馆页面")
        : (this.desiredRunning ? (this.lastExitMessage ?? "等待自动重连") : "已手动停止"),
    };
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
      if (this.shuttingDown || !this.desiredRunning) {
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
    await this.stopChild();
  }
}

async function main() {
  const config = loadSupervisorConfig();
  const manager = new RunnerProcessManager(config.label);
  manager.spawnRunner();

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
