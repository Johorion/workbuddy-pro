// Protocol sign-in for one rescued account:
//   node scripts/login-exchange.mjs start <uid-prefix|phone>
//   node scripts/login-exchange.mjs complete <uid-prefix> <sms-code>
// Tokens are written to Magpie's provider store and this plugin's own store,
// then the account is probed once.
import { readJSON } from "../lib/store.mjs";
import { listAccounts } from "../lib/accounts.mjs";
import { mirrorOwnAuth, markSynced } from "../lib/own-accounts.mjs";
import { saveMagpieSlot } from "../lib/rescue.mjs";
import { startPhoneLogin, completePhoneLogin, readPending, sendPendingCode } from "../lib/login.mjs";
import { collect } from "../lib/board.mjs";
import { WorkBuddyClient } from "../lib/client.mjs";
import { dataDir } from "../lib/store.mjs";

const [cmd, arg, code] = process.argv.slice(2);
const mask = s => String(s || "").replace(/(\d{3})\d{4,}(\d{2})/, "$1****$2");

function accountBy(key) {
  const config = { ...readJSON(dataDir + "/config.json") };
  const rows = listAccounts(config);
  const hit = rows.find(a => a.id.includes(key) || a.auth.uid.startsWith(key) || a.name === key);
  if (!hit) throw new Error(`没有匹配 ${key} 的账号`);
  return { config, account: hit };
}

try {
  if (cmd === "start") {
    const { account } = accountBy(arg);
    const phone = String(account.name).match(/^\d{11}$/) ? account.name : arg;
    if (!/^\d{11}$/.test(phone)) throw new Error(`需要 11 位手机号（该账号名为 ${mask(account.name)}）`);
    const r = await startPhoneLogin({ phone });
    console.log(`已向 ${mask(phone)} 发送登录验证码；会话已保存。`);
    console.log(`收到短信后运行：node scripts/login-exchange.mjs complete ${account.auth.uid.slice(0, 8)} <验证码>`);
  } else if (cmd === "send") {
    const r = await sendPendingCode();
    console.log("验证码已补发；收到后运行 complete。");
  } else if (cmd === "complete") {
    const { config, account } = accountBy(arg);
    const pending = readPending();
    if (!pending) throw new Error("没有待完成的登录会话，先运行 start");
    const got = await completePhoneLogin({ code, pending });
    if (got.uid && !got.uid.startsWith(account.auth.uid.slice(0, 8)) && got.uid !== account.auth.uid) {
      throw new Error(`登录到的账号 ${got.uid.slice(0, 8)} 与目标 ${account.auth.uid.slice(0, 8)} 不一致，未写入`);
    }
    const uid = got.uid || account.auth.uid;
    const next = { ...got.tokens, uid, domain: got.tokens.domain || account.auth.domain };
    await saveMagpieSlot(config, account.realm, uid, next, { name: account.name });
    await mirrorOwnAuth(account.realm, uid, next);
    await markSynced(account.realm, uid);
    const updated = listAccounts(config).find(a => a.auth.uid === uid);
    const row = await collect(updated, new WorkBuddyClient(updated, config, { gap: 0 }), config, { fresh: true });
    console.log(`已救回 ${account.realm} ${uid.slice(0, 8)}：expires=${new Date(next.expires).toISOString()} health=${row.status?.health || "?"}`);
  } else {
    console.log("用法：start <uid前缀|手机号> | send（补发） | complete <uid前缀> <验证码>");
  }
} catch (e) {
  console.error("失败：", e.message);
  process.exitCode = 1;
}
