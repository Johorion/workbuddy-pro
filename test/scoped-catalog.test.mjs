import { test } from "node:test";
import assert from "node:assert/strict";
import { _internal, WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin } from "../lib/provider.mjs";

const { SITES, liveModels, scopedModelsOf, isChatLike } = _internal;
const site = SITES.workbuddy;
const account = { access: "tok", uid: "u1", source: "oauth" };

// /v3/config's shape: the cli agent's ids, the model rows, promotions.
const config = () => ({
  agents: [
    { name: "cli", models: ["a", "shared"] },
    // craft references an image row: it must not slip into the chat list
    { name: "craft", models: ["img-only"] },
  ],
  models: [
    { id: "a", name: "A", maxInputTokens: 1000, credits: "2" },
    { id: "shared", name: "Shared old", maxInputTokens: 2000, credits: "1.5" },
    { id: "img-only", name: "Image", tags: ["text-to-image"] },
  ],
  modelPromotions: [],
});

// the console scoped route's shape: data[], each item nesting the model.
const scoped = () => ({
  data: [
    { model: { id: "shared", name: "Shared new", maxInputTokens: 3000, credits: "0.1" } },
    { model: { id: "b", name: "B", maxInputTokens: 4000, credits: "0" } },
    { model: { id: "auto", name: "Auto" } },
  ],
});

// serve installs a fetch that answers by path and records what was asked.
function serve(t, routes) {
  const calls = [];
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    const answer = routes[path];
    return answer ? answer() : new Response("unexpected", { status: 500 });
  };
  return calls;
}

const ok = (data) => () => Response.json({ code: 0, data });

test("默认只读 /v3/config，不碰 scoped 目录", async (t) => {
  const calls = serve(t, { "/v3/config": ok(config()) });
  const list = await liveModels(site, account);
  assert.deepEqual(calls, ["/v3/config"], "关掉开关时只应请求一次 config");
  assert.deepEqual(
    list.map((m) => m.id),
    ["a", "shared"],
    "默认列表必须还是 cli agent 那一份",
  );
});

test("打开增强目录：默认列表在前且顺序不变，scoped 独有的行补在后面", async (t) => {
  const calls = serve(t, {
    "/v3/config": ok(config()),
    [site.scopedPath]: ok(scoped()),
  });
  const list = await liveModels(site, account, { scoped: true });
  assert.deepEqual([...calls].sort(), ["/v3/config", site.scopedPath].sort(), "两个目录各读一次");
  assert.deepEqual(
    list.map((m) => m.id),
    ["a", "shared", "b"],
    "config 的 cli 列表原样在前，scoped 独有的行补在后面",
  );
  const shared = list.find((m) => m.id === "shared");
  assert.equal(shared.name, "Shared new", "scoped 是主目录，同 id 以它的元数据为准");
  assert.equal(shared.context, 3000);
  assert.equal(shared.rate, 0.1, "倍率也取 scoped 的");
  assert.equal(list.some((m) => m.id === "auto"), false, "auto 别名不能进聊天列表");
  assert.equal(list.some((m) => m.id === "img-only"), false, "craft 引用的图片模型也要过滤");
  assert.equal(list.find((m) => m.id === "b").free, true, "0 倍率就是免费");
});

test("config 没有 cli 模型时，开关关着也读 scoped", async (t) => {
  const empty = {
    agents: [{ name: "craft", models: ["x"] }],
    models: [{ id: "x", name: "X", credits: "1" }],
    modelPromotions: [],
  };
  const calls = serve(t, {
    "/v3/config": ok(empty),
    [site.scopedPath]: ok(scoped()),
  });
  const list = await liveModels(site, account);
  assert.equal(calls.includes(site.scopedPath), true, "config 空了就必须去读 scoped");
  assert.deepEqual(
    list.map((m) => m.id),
    ["shared", "b", "x"],
    "退回 scoped 时列 scoped 的可用行，config 的 craft 行也照旧",
  );
});

test("scoped 读不到时退回 config，不把账号的列表清空", async (t) => {
  const calls = serve(t, {
    "/v3/config": ok(config()),
    [site.scopedPath]: () => new Response("boom", { status: 500 }),
  });
  const list = await liveModels(site, account, { scoped: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(
    list.map((m) => m.id),
    ["a", "shared"],
    "scoped 挂了也要给出 config 的 cli 列表",
  );
});

test("两个目录都读不到才是失败", async (t) => {
  serve(t, {
    "/v3/config": () => new Response("boom", { status: 500 }),
    [site.scopedPath]: () => new Response("boom", { status: 500 }),
  });
  await assert.rejects(() => liveModels(site, account, { scoped: true }), /HTTP 500; scoped:/);
});

test("scopedModelsOf 认三种形状，认不出的不猜", () => {
  assert.deepEqual(scopedModelsOf({ models: [{ id: "a" }, { name: "no id" }] }).map((m) => m.id), ["a"]);
  assert.deepEqual(
    scopedModelsOf({ data: [{ model: { id: "b" } }, { id: "c" }, null] }).map((m) => m.id),
    ["b", "c"],
  );
  assert.deepEqual(scopedModelsOf([{ id: "d" }]).map((m) => m.id), ["d"]);
  assert.deepEqual(scopedModelsOf({ unexpected: true }), []);
  // 嵌套 model 的字段与外壳合并，外壳上的 id 不作数
  const [nested] = scopedModelsOf({ data: [{ id: "outer", model: { id: "inner", credits: "1" } }] });
  assert.equal(nested.id, "inner");
  assert.equal(nested.credits, "1");
});

test("isChatLike 把别名、补全、过小输出与媒体模型挡在聊天列表外", () => {
  assert.equal(isChatLike({ id: "glm-5.3", maxOutputTokens: 32_000 }), true);
  assert.equal(isChatLike({ id: "auto" }), false);
  assert.equal(isChatLike({ id: "default" }), false);
  assert.equal(isChatLike({ id: "default-1.1" }), false, "default-1.1 也是别名");
  assert.equal(isChatLike({ id: "default-1.2" }), false);
  assert.equal(isChatLike({ id: "nes-fim" }), false);
  assert.equal(isChatLike({ id: "completion-x" }), false);
  assert.equal(isChatLike({ id: "codewise-rewrite" }), false);
  assert.equal(isChatLike({ id: "tiny", maxOutputTokens: 256 }), false);
  assert.equal(isChatLike({ id: "img", tags: ["text-to-image"] }), false);
  // 控制台是按 tag 族打的，不是只给生成图打一种：
  assert.equal(isChatLike({ id: "kling-video-v3", tags: ["text-to-video", "image-to-video"] }), false);
  assert.equal(isChatLike({ id: "minimax-video-h3", tags: ["text-to-video", "image-to-video"] }), false);
  assert.equal(isChatLike({ id: "hunyuan-image-alpha-edit", tags: ["image-to-image"] }), false);
  assert.equal(isChatLike({ id: "media-from", tags: ["video-from-image"] }), false);
  assert.equal(isChatLike({ id: "chat", tags: ["text"] }), true, "普通聊天行照旧留下");
  assert.equal(isChatLike({ id: "extra", supportsExtra: true }), false);
});

test("打开开关不会丢掉默认列表里的任何 id（auto 也在）", async (t) => {
  // 真实 /v3/config 的 cli 列表里有 auto：审计实测开关一开它就消失了
  const withAuto = {
    agents: [{ name: "cli", models: ["auto", "a"] }],
    models: [
      { id: "auto", name: "Auto" },
      { id: "a", name: "A", maxInputTokens: 1000 },
    ],
    modelPromotions: [],
  };
  serve(t, {
    "/v3/config": ok(withAuto),
    [site.scopedPath]: ok(scoped()),
  });
  const off = (await liveModels(site, account)).map((m) => m.id);
  const on = (await liveModels(site, account, { scoped: true })).map((m) => m.id);
  assert.deepEqual(off, ["auto", "a"], "默认列表");
  for (const id of off) assert.ok(on.includes(id), `打开开关后 ${id} 必须还在`);
  assert.deepEqual(on.slice(0, off.length), off, "默认列表的顺序也不变");
});

test("媒体 tag 族一律不进列表：视频、图生图、文生图", async (t) => {
  const withMedia = {
    agents: [{ name: "cli", models: ["a"] }],
    models: [{ id: "a", name: "A" }],
    modelPromotions: [],
  };
  const media = {
    data: [
      { model: { id: "kling-video-v3", tags: ["text-to-video", "image-to-video"] } },
      { model: { id: "minimax-video-h3", tags: ["text-to-video", "image-to-video"] } },
      { model: { id: "hunyuan-image-alpha-edit", tags: ["image-to-image"] } },
    ],
  };
  serve(t, { "/v3/config": ok(withMedia), [site.scopedPath]: ok(media) });
  const list = await liveModels(site, account, { scoped: true });
  assert.deepEqual(list.map((m) => m.id), ["a"], "只有聊天行留下");
});

test("国际版没有 scoped 路由也没有开关，开关打开也只读 config", async (t) => {
  const ai = SITES["workbuddy-ai"];
  assert.equal(ai.scopedPath, undefined, "AI 站的 scoped 路由返回 500，不挂");
  const calls = serve(t, { "/v3/config": ok(config()) });
  const list = await liveModels(ai, account, { scoped: true });
  assert.deepEqual(calls, ["/v3/config"], "AI 站不多打一次必然失败的请求");
  assert.deepEqual(list.map((m) => m.id), ["a", "shared"], "列表仍是它自己的 cli 列表");
});

test("增强目录开关只出现在有 scoped 路由的站点上", async () => {
  const magpie = { option: () => undefined };
  const keys = async (factory) => ((await factory({ client: {}, magpie })).auth?.options ?? []).map((o) => o.key);
  assert.ok((await keys(WorkBuddyAuthPlugin)).includes("extended_catalog"), "国内版提供这个开关");
  assert.equal((await keys(WorkBuddyAIAuthPlugin)).includes("extended_catalog"), false, "国际版不给一个空操作的开关");
});

// magpie draws a plugin's switches under the models unless one says
// placement "top", which puts it under the accounts, above Routing (#5269).
// An account's card is long and its models come last, so a switch down there
// has to be scrolled for. Both of this provider's switches are about the
// plugin's whole list, so both say "top".
test("每个插件开关都声明画在账号列表下面", async () => {
  const magpie = { option: () => undefined };
  for (const [name, factory] of [["workbuddy", WorkBuddyAuthPlugin], ["workbuddy-ai", WorkBuddyAIAuthPlugin]]) {
    const opts = (await factory({ client: {}, magpie })).auth?.options ?? [];
    assert.ok(opts.length, `${name} declares a switch`);
    for (const o of opts) assert.equal(o.placement, "top", `${name}/${o.key} is drawn under the accounts`);
  }
});

// magpie's own limits (optionsOf): a switch it cannot read is dropped without
// a word, so the shape is worth pinning rather than trusting.
test("开关的每个字段都在 magpie 的接受范围内", async () => {
  const magpie = { option: () => undefined };
  const KEY = /^[a-z0-9_-]{1,40}$/;
  for (const factory of [WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin]) {
    const opts = (await factory({ client: {}, magpie })).auth?.options ?? [];
    assert.ok(opts.length <= 16, "at most 16 switches");
    const seen = new Set();
    for (const o of opts) {
      assert.match(o.key, KEY, `${o.key} is a key magpie keeps`);
      assert.equal(seen.has(o.key), false, `${o.key} is declared once`);
      seen.add(o.key);
      assert.ok(typeof o.label === "string" && o.label.trim() && o.label.trim().length <= 60, `${o.key} has a label magpie shows`);
      assert.ok((o.description ?? "").length <= 300, `${o.key}'s description fits`);
      // every language magpie may show, all present and short enough
      for (const [lang, size] of [["label", 60], ["description", 300]]) {
        const words = o[`${lang}s`];
        if (!words) continue;
        for (const [code, text] of Object.entries(words)) {
          assert.ok(code.trim().length <= 16, `${o.key}'s ${lang} language code fits`);
          assert.ok(text.trim() && text.trim().length <= size, `${o.key}'s ${lang} in ${code} fits`);
        }
      }
    }
  }
});
