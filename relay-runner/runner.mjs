import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const RELAY_STORAGE_KEY = "st-im-bridge.web-relay.enabled";
const DEFAULT_KEYCHAIN_SERVICE = "SillyTavern IM Bridge Basic Auth";
const WATCHDOG_INTERVAL_MS = 45_000;
const STARTUP_RETRY_DELAYS_MS = [4_000, 8_000, 15_000, 25_000];
const ERROR_DEDUPE_WINDOW_MS = 300_000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function logInfo(message) {
  console.log(`[${new Date().toISOString()}] [IM Bridge Relay] ${message}`);
}

function logError(message) {
  console.error(`[${new Date().toISOString()}] [IM Bridge Relay] ${message}`);
}

function rotateLogsIfNeeded(customLogDir = null) {
  const logsDir = customLogDir
    ? expandHome(customLogDir)
    : process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Logs", "SillyTavern-IM-Bridge-Relay")
      : null;
  if (!logsDir) return;
  for (const fileName of ["relay.log", "relay.error.log"]) {
    const filePath = path.join(logsDir, fileName);
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_LOG_BYTES) {
        fs.copyFileSync(filePath, `${filePath}.1`);
        fs.truncateSync(filePath, 0);
      }
    } catch {
      // Log file may not exist yet when running interactively.
    }
  }
}

function expandHome(value) {
  const text = String(value ?? "").trim();
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  return path.resolve(text);
}

function parseOptionalBool(value) {
  if (typeof value === "boolean") return value;
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return undefined;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function loadConfig() {
  const requested = process.argv[2] || process.env.ST_RELAY_CONFIG || path.join(scriptDir, "config.json");
  const configPath = expandHome(requested);
  let parsed = {};
  if (fs.existsSync(configPath)) {
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (error) {
      throw new Error(`无法读取中继配置 ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (!process.env.ST_RELAY_URL) {
    throw new Error(`无法读取中继配置 ${configPath}: 文件不存在且未设置 ST_RELAY_URL`);
  }
  const rawUrl = process.env.ST_RELAY_URL || parsed.url || "";
  const url = new URL(String(rawUrl));
  if (!new Set(["http:", "https:"]).has(url.protocol)) throw new Error("url 必须使用 http 或 https");
  const envHeadless = parseOptionalBool(process.env.ST_HEADLESS);
  const envIgnoreHttps = parseOptionalBool(process.env.ST_IGNORE_HTTPS_ERRORS);
  const envNoSandbox = parseOptionalBool(process.env.ST_CHROME_NO_SANDBOX);
  const envDisableImages = parseOptionalBool(process.env.ST_DISABLE_IMAGES);
  const headless = envHeadless ?? (parsed.headless !== false);
  return {
    ...parsed,
    url: url.href,
    basicAuthUsername: process.env.ST_BASIC_AUTH_USERNAME ?? parsed.basicAuthUsername ?? "",
    chromeExecutable: process.env.ST_CHROME_EXECUTABLE || parsed.chromeExecutable || "",
    profileDir: process.env.ST_PROFILE_DIR || parsed.profileDir || "",
    logDir: process.env.ST_RELAY_LOG_DIR || parsed.logDir || "",
    headless,
    disableImages: envDisableImages ?? (typeof parsed.disableImages === "boolean" ? parsed.disableImages : headless),
    ignoreHTTPSErrors: envIgnoreHttps ?? (parsed.ignoreHTTPSErrors === true),
    noSandbox: envNoSandbox ?? (parsed.noSandbox === true || process.platform === "linux"),
    configPath,
  };
}

function resolveChromeExecutable(config) {
  if (config.chromeExecutable) {
    return requireFile(expandHome(config.chromeExecutable), "Chrome 可执行文件");
  }
  const candidates = [
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未找到可用的 Chrome / Chromium 可执行文件，请设置 ST_CHROME_EXECUTABLE 或 chromeExecutable");
}

function cleanStaleProfileLocks(profileDir) {
  for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      fs.rmSync(path.join(profileDir, lockName), { force: true });
    } catch {
      // Ignore if absent or read-only.
    }
  }
}

function readBasicAuthPassword(config) {
  if (process.env.ST_BASIC_AUTH_PASSWORD) return process.env.ST_BASIC_AUTH_PASSWORD;
  if (!config.basicAuthUsername) return null;
  const service = config.keychainService || DEFAULT_KEYCHAIN_SERVICE;
  try {
    return execFileSync("/usr/bin/security", [
      "find-generic-password",
      "-a", String(config.basicAuthUsername),
      "-s", String(service),
      "-w",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error([
      `无法从 macOS 钥匙串读取 Basic Auth 密码（账号：${config.basicAuthUsername}，服务：${service}）。`,
      "请先按 README 的 security add-generic-password 命令写入，或临时设置 ST_BASIC_AUTH_PASSWORD。",
    ].join("\n"));
  }
}

function requireFile(filePath, label) {
  if (!fs.existsSync(filePath)) throw new Error(`${label}不存在：${filePath}`);
  return filePath;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeContextSafely(context, timeoutMs = 5_000) {
  if (!context) return;
  await Promise.race([
    context.close().catch(() => {}),
    sleep(timeoutMs),
  ]);
}

async function waitForRelay(page, timeoutMs = 90_000) {
  await page.waitForFunction(async () => {
    try {
      const workerId = sessionStorage.getItem("st-im-bridge.web-relay.worker-id");
      if (!workerId) return false;
      const response = await fetch("/api/plugins/st-im-bridge/web-relay/status", {
        credentials: "same-origin",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) return false;
      const status = await response.json();
      return status?.online === true;
    } catch {
      return false;
    }
  }, null, { timeout: timeoutMs, polling: 1_500 });
}

async function gotoAndWaitRelay(page, url, gotoTimeoutMs = 60_000) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: gotoTimeoutMs });
  await waitForRelay(page, Math.max(90_000, gotoTimeoutMs));
}

async function gotoWithStartupRetries(page, url) {
  let lastError = null;
  for (let attempt = 0; attempt <= STARTUP_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await gotoAndWaitRelay(page, url, 60_000);
      return;
    } catch (error) {
      lastError = error;
      const delayMs = STARTUP_RETRY_DELAYS_MS[attempt];
      if (!delayMs) break;
      const msg = error instanceof Error ? error.message.split("\n")[0] : String(error);
      logError(`首次连接酒馆未成功（第 ${attempt + 1} 次：${msg}），${Math.round(delayMs / 1000)}s 后重试…`);
      await sleep(delayMs);
    }
  }
  throw lastError ?? new Error("startup_failed");
}
async function probeRelayPage(page) {
  return page.evaluate(async () => {
    try {
      const stopBtn = document.querySelector("#mes_stop");
      const stopVisible = Boolean(stopBtn && getComputedStyle(stopBtn).display !== "none" && getComputedStyle(stopBtn).visibility !== "hidden");
      const workerId = sessionStorage.getItem("st-im-bridge.web-relay.worker-id");
      if (!workerId) return { online: false, busy: stopVisible, status: 0 };
      const response = await fetch("/api/plugins/st-im-bridge/web-relay/status", {
        credentials: "same-origin",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) return { online: false, busy: stopVisible, status: response.status };
      const status = await response.json();
      return {
        online: status?.online === true,
        busy: stopVisible || Number(status?.activeJobs ?? 0) > 0,
        status: 200,
      };
    } catch {
      return { online: false, busy: false, status: 0 };
    }
  });
}

async function main() {
  const config = loadConfig();
  rotateLogsIfNeeded(config.logDir);
  const executablePath = resolveChromeExecutable(config);
  const defaultProfileDir = process.platform === "darwin"
    ? "~/Library/Application Support/SillyTavern-IM-Bridge"
    : path.join(os.homedir(), ".local", "share", "sillytavern-im-bridge-relay");
  const profileDir = expandHome(config.profileDir || defaultProfileDir);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(profileDir, 0o700); } catch { /* best effort */ }
  cleanStaleProfileLocks(profileDir);

  const password = readBasicAuthPassword(config);
  const httpCredentials = config.basicAuthUsername
    ? { username: String(config.basicAuthUsername), password: String(password ?? ""), send: "always" }
    : undefined;
  const headless = config.headless !== false;
  logInfo(`启动 ${headless ? "无头" : "可见"} Chrome`);
  logInfo(`酒馆地址：${config.url}`);
  logInfo(`Profile：${profileDir}`);

  const parsedTargetUrl = new URL(config.url);
  const targetHost = parsedTargetUrl.hostname;
  const proxyBypassHosts = [
    "<-loopback>",
    "192.168.0.0/16",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "100.64.0.0/10",
    "*.local",
    targetHost,
  ].join(",");

  const chromeArgs = [
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=user-gesture-required",
    "--disable-smooth-scrolling",
    "--wm-window-animations-disabled",
    `--proxy-bypass-list=${proxyBypassHosts}`,
  ];
  if (parsedTargetUrl.protocol === "http:") {
    chromeArgs.push(`--unsafely-treat-insecure-origin-as-secure=${parsedTargetUrl.origin}`);
  }
  if (config.noSandbox) {
    chromeArgs.push(
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    );
  }
  if (headless) {
    chromeArgs.push(
      "--animation-duration-scale=0",
      "--renderer-process-limit=2",
      "--js-flags=--max-old-space-size=768",
    );
    if (config.disableImages) {
      chromeArgs.push("--blink-settings=imagesEnabled=false");
    }
  }

  let stopping = false;
  let watchdogTimer = null;
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath,
    headless,
    httpCredentials,
    ignoreHTTPSErrors: config.ignoreHTTPSErrors === true,
    acceptDownloads: false,
    args: chromeArgs,
  });

  try {
    await context.addInitScript(({ storageKey, powerSave }) => {
      try { localStorage.setItem(storageKey, "true"); } catch { /* opaque origin */ }
      if (!powerSave) return;
      const injectPowerSaveStyle = () => {
        if (!document.head || document.getElementById("im-bridge-headless-power-save")) return;
        const style = document.createElement("style");
        style.id = "im-bridge-headless-power-save";
        style.textContent = [
          "*, *::before, *::after {",
          "  animation: none !important;",
          "  transition: none !important;",
          "  scroll-behavior: auto !important;",
          "  backdrop-filter: none !important;",
          "  -webkit-backdrop-filter: none !important;",
          "}",
          "#bg1, #bg_custom, #movingDivs {",
          "  background-image: none !important;",
          "  filter: none !important;",
          "}",
        ].join("\n");
        document.head.appendChild(style);
      };
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", injectPowerSaveStyle, { once: true });
      } else {
        injectPowerSaveStyle();
      }
    }, { storageKey: RELAY_STORAGE_KEY, powerSave: headless });

    const page = context.pages()[0] ?? await context.newPage();
    const seenErrors = new Map();
    const logDedupedError = (key, line) => {
      const now = Date.now();
      if (seenErrors.size > 200) {
        for (const [k, entry] of seenErrors) {
          if (now - entry.lastAt > ERROR_DEDUPE_WINDOW_MS) seenErrors.delete(k);
        }
      }
      const existing = seenErrors.get(key);
      if (existing && now - existing.lastAt < ERROR_DEDUPE_WINDOW_MS) {
        existing.suppressed += 1;
        return;
      }
      const suffix = existing?.suppressed ? `（过去 5 分钟已折叠 ${existing.suppressed} 条相同报错）` : "";
      seenErrors.set(key, { lastAt: now, suppressed: 0 });
      console.error(`[${new Date().toISOString()}] ${line}${suffix}`);
    };

    page.on("requestfailed", (request) => {
      const reason = request.failure()?.errorText || "unknown";
      if (reason === "net::ERR_ABORTED") return;
      const url = request.url();
      logDedupedError(`req:${reason}:${url}`, `[SillyTavern] 资源请求失败 (${reason}): ${url}`);
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      if (/^Failed to load resource: net::/i.test(text)) return;
      logDedupedError(`console:${text}`, `[SillyTavern] ${text}`);
    });
    page.on("pageerror", (error) => logDedupedError(`page:${error.message}`, `[SillyTavern] 页面错误：${error.message}`));

    try {
      await gotoWithStartupRetries(page, config.url);
    } catch {
      if (!headless) {
        throw new Error("网页中继未能上线。请确认 server plugin/UI 扩展已更新，并在可见窗口中完成 SillyTavern 登录。");
      }
      throw new Error("网页中继未能上线（酒馆网络不可达或加载超时），退出进程交由 launchd 自动重连。");
    }
    logInfo("网页中继已在线，可以在 Telegram 使用 /prompt web");

    const lifetime = new Promise((resolve, reject) => {
      const stop = () => { stopping = true; resolve(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      page.once("crash", () => reject(new Error("Chrome 页面崩溃")));
      page.once("close", () => { if (!stopping) reject(new Error("Chrome 页面意外关闭")); });
      context.once("close", () => { if (!stopping) reject(new Error("Chrome 上下文意外关闭")); });

      let consecutiveOffline = 0;
      let checking = false;
      watchdogTimer = setInterval(async () => {
        if (stopping || checking) return;
        checking = true;
        try {
          rotateLogsIfNeeded(config.logDir);
          const probe = await probeRelayPage(page);
          if (probe.online || probe.busy) {
            consecutiveOffline = 0;
            return;
          }
          consecutiveOffline += 1;
          logError(`健康检查发现中继离线（第 ${consecutiveOffline} 次，HTTP ${probe.status}）`);
          if (consecutiveOffline === 3 || consecutiveOffline === 4) {
            logInfo(`尝试自动重新加载酒馆页面以恢复中继连接（第 ${consecutiveOffline - 2} 次重载）`);
            await gotoAndWaitRelay(page, config.url, 60_000);
            consecutiveOffline = 0;
            logInfo("页面重载成功，网页中继已恢复在线");
          } else if (consecutiveOffline >= 5) {
            reject(new Error("网页中继连续健康检查离线，退出进程交由 launchd 重启"));
          }
        } catch (error) {
          if (!stopping && consecutiveOffline >= 5) {
            reject(new Error(`网页中继自愈失败：${error instanceof Error ? error.message : String(error)}`));
          }
        } finally {
          checking = false;
        }
      }, WATCHDOG_INTERVAL_MS);
      watchdogTimer.unref?.();
    });

    await lifetime;
  } finally {
    stopping = true;
    if (watchdogTimer) clearInterval(watchdogTimer);
    await closeContextSafely(context);
  }
}

main().catch((error) => {
  logError(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
