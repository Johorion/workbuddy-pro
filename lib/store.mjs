import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { open, stat, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const dataDir = process.env.WORKBUDDY_PRO_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "workbuddy-pro");
export const magpieDir = process.env.WORKBUDDY_PRO_MAGPIE_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
export const dshFile = process.env.WORKBUDDY_PRO_DSH_FILE || join(homedir(), ".dsh", ".credentials.yaml");

// Magpie 的页面只能看本插件自己的文件，服务会把快照写到这个文件。
export const defaults = {
  enabled: false,
  timezone: "Asia/Shanghai",
  magpieDir,
  proxy: "",
  // Magpie owns the sign-ins (its provider logs in, renews and lists them).
  // The other two readers are opt-in only.
  sources: { magpie: true, dsh: false, desktop: false },
  // 续期会花掉 refresh token：magpie 的由 magpie 自己续，dsh 的默认只读，
  // 桌面登录态永远只读（由客户端自己维护）。
  renew: { magpie: true, dsh: false, desktop: false },
  schedules: { checkin: ["08:50"], daily: ["09:00", "21:00"], tasks: ["09:10", "21:10"], night: ["01:00"], keepalive: ["22:00"] },
  disabledAccounts: [],
  // Magpie's own check-in hook fires once a Beijing day per account, which is
  // the same rhythm these activities have. Off by default: turning it on means
  // "claim the day's growth rewards the moment the daily check-in runs", which
  // is earlier than the 09:00 slot but also a run the schedules did not plan.
  onCheckin: false
};

export function readJSON(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function tryJSON(file, fallback = null) {
  try { return readJSON(file); } catch { return fallback; }
}

export function writeJSON(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const text = JSON.stringify(value, null, 2) + "\n";
  const fd = openSync(temporary, "w", 0o600);
  try { writeSync(fd, text); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(temporary, file);
}

export function initialize(dir = dataDir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const configFile = join(dir, "config.json");
  if (!existsSync(configFile)) writeJSON(configFile, defaults);
  else {
    // A config written by an older version is brought up to the current shape:
    // a schedule group added since then gets its default times (off would lose
    // the day's check-in), and unknown keys are kept for a later version.
    try {
      const saved = readJSON(configFile);
      const merged = {
        ...defaults, ...saved,
        schedules: { ...defaults.schedules, ...(saved.schedules || {}) },
        // Sources are merged key by key: a config written before this version
        // says dsh:true, and taking it wholesale would keep reading another
        // tool's files. The switch is the user's, but the default is off.
        sources: { ...defaults.sources, ...(saved.sources || {}) }
      };
      if (JSON.stringify(saved) !== JSON.stringify(merged)) writeJSON(configFile, merged);
    } catch (e) { console.error("[workbuddy-pro] config.json 无效，沿用默认值:", e.message); }
  }
  const stateFile = join(dir, "state.json");
  if (!existsSync(stateFile)) writeJSON(stateFile, { daily: {}, reports: {}, slots: {}, jobs: [] });
}

// 使用 Magpie 自己的锁文件名。一次续期与随后的合并不能和它的网关/CLI 抢同一个
// refresh token —— 两边都会转，先用的那个会让另一个掉线。
export async function withLock(file, staleMs, run) {
  const started = Date.now();
  for (;;) {
    let handle;
    try {
      handle = await open(file, "wx", 0o600);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // Take over an abandoned lock only when its owner is gone or it is old
      // enough that nobody could still be inside: a live process's lock is left
      // alone even past the age, so two writers never hold it at once.
      try {
        const info = await stat(file);
        let owner = 0;
        try { owner = Number(JSON.parse(readFileSync(file, "utf8")).pid) || 0; } catch {}
        const alive = owner ? isAlive(owner) : undefined;
        const abandoned = alive === false || (alive === undefined && Date.now() - info.mtimeMs > staleMs) || (alive === true && Date.now() - info.mtimeMs > staleMs * 30);
        if (abandoned) await unlink(file);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      if (Date.now() - started > staleMs * 2) throw new Error(`等待账号锁超时：${file}`);
      await delay(50);
      continue;
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await handle.close();
      return await run();
    } finally {
      // Only the lock this call created is removed; another process may have
      // taken over the name after an unlink, and that one is not ours to delete.
      try { await unlink(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; }
}

export function calendar(now, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, hour: Number(parts.hour) };
}

export function pruneFile(file, keepDays = 7, now = Date.now()) {
  if (!existsSync(file)) return;
  try { if (now - statSync(file).mtimeMs > keepDays * 86400_000) unlinkSync(file); } catch {}
}
