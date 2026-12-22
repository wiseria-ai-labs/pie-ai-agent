// Capsule lifecycle where it legitimately exists: navigation mid-run (run →
// done → View restores the conversation) and Esc mid-run (Stop, Expand).
import fs from "node:fs";
import http from "node:http";
import { chromium } from "playwright";

const REPO = process.argv[2];
const BASE = process.env.PIE_ACCEPT_BASE || "/tmp/pieovl-capsule";
const DIST = `${REPO}/dist-eval`;
const PROVIDER = process.env.PIE_EVAL_PROVIDER;
const MODEL = process.env.PIE_EVAL_MODEL;
const API_KEY = process.env.PIE_EVAL_API_KEY;
if (!PROVIDER || !MODEL || !API_KEY) throw new Error("PIE_EVAL_* 未配置（source ~/.pie/acceptance.env）");
if (!fs.existsSync(`${DIST}/manifest.json`)) throw new Error("先 pnpm build:eval");

fs.mkdirSync(`${BASE}/report`, { recursive: true });
fs.rmSync(`${BASE}/profile`, { recursive: true, force: true });
fs.mkdirSync(`${BASE}/profile`, { recursive: true });

const results = [];
const rec = (id, status, note = "") => {
  results.push({ id, status, note });
  console.log(`[${status}] ${id}${note ? " — " + note : ""}`);
};

const TITLE = `Pie bookmark ${Date.now()}`;
const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>${TITLE} · 季度复盘</title>
<style>body{font:16px/1.7 -apple-system,sans-serif;padding:56px 64px;max-width:720px}
h1{font-size:26px;margin:0 0 10px}p{color:#333}</style></head>
<body><h1>季度复盘 · 草稿</h1>
<p><button id="rev" onclick="document.getElementById('st').textContent='已审阅'">标记为已审阅</button> 状态：<span id="st">未审阅</span></p>
<p>收入侧：本季度新增付费用户 1,284 人，环比增长 18%。主要来源是开发者社区与内容分发的长尾。</p>
<p>成本侧：推理成本随用量线性增长，单用户成本 0.42 元，比预算高 6%。</p>
<p>风险：渠道集中在两个平台，任一政策变化都会影响获客。</p>
</body></html>`;
const P2 = `<!doctype html><html><head><meta charset="utf-8"><title>第二页</title></head><body><h1>第二页</h1>
<p><button id="ok" onclick="document.getElementById('st2').textContent='已确认'">确认收到</button> 状态：<span id="st2">未确认</span></p></body></html>`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url.startsWith("/p2") ? P2 : HTML.replace("</body>", '<p><a id="go" href="/p2">去第二页</a></p></body>'));
});
await new Promise((r) => server.listen(0, r));
const PORT = server.address().port;

const ctx = await chromium.launchPersistentContext(`${BASE}/profile`, {
  headless: false,
  viewport: { width: 1200, height: 900 },
  locale: "en-US",
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, "--lang=en-US"],
});
let sw = ctx.serviceWorkers()[0];
if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 20000 });
const extId = new URL(sw.url()).host;
for (let i = 0; i < 20; i++) {
  if (await sw.evaluate(() => typeof globalThis.__pieEval !== "undefined")) break;
  await new Promise((r) => setTimeout(r, 250));
}
await new Promise((r) => setTimeout(r, 3000)); // startup pipeline
const { instanceId } = await sw.evaluate((cfg) => globalThis.__pieEval.seedConfig(cfg), {
  provider: PROVIDER,
  model: MODEL,
  apiKey: API_KEY,
});
await sw.evaluate(
  (args) =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open("pie");
      req.onsuccess = () => {
        const tx = req.result.transaction("config", "readwrite");
        tx.objectStore("config").put({ key: "last_model_selection", value: { instanceId: args.instanceId, model: args.model } });
        tx.objectStore("config").put({ key: "instances_index", value: [args.instanceId] });
        tx.oncomplete = () => resolve(null);
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    }),
  { instanceId, model: MODEL },
);
console.log(`seeded ${PROVIDER}/${MODEL}`);

const page = await ctx.newPage();
page.setDefaultTimeout(20000);
const sendToTab = (msg) =>
  sw.evaluate(async (m) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.tabs.sendMessage(tab.id, m);
  }, msg);

await page.goto(`http://localhost:${PORT}/`);
await page.waitForTimeout(1500); // content script at document_idle

// Open through the REAL selection-bar path (content script → SW), so the SW
// resolves/creates the tab's session exactly as a user would.
await page.evaluate(() => {
  const p = document.querySelector("p");
  const range = document.createRange();
  range.selectNodeContents(p);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
});
await page.waitForTimeout(400);
await page.evaluate(() => {
  const bar = document.querySelector("[data-pie-quote-bubble]");
  bar.shadowRoot.querySelector('[data-act="ask"]').click();
});
await page.waitForTimeout(1500);
const frame = page.frames().find((f) => f.url().includes("src/overlay/index.html"));
if (!frame) throw new Error("overlay did not mount");
const sessionId = new URL(frame.url()).searchParams.get("sessionId");
console.log("session:", sessionId);

const stateNow = async () =>
  page.evaluate(() => {
    const h = document.querySelector("[data-pie-overlay-host]");
    return {
      display: h ? getComputedStyle(h).display : "absent",
      visibility: h ? getComputedStyle(h).visibility : "absent",
      capsule: Boolean(document.querySelector("[data-pie-capsule]")),
    };
  });

async function snap(name) {
  const path = `${BASE}/report/${name}.png`;
  await page.screenshot({ path });
  return path;
}

const readSession = () =>
  sw.evaluate(
    (sid) =>
      new Promise((resolve) => {
        const req = indexedDB.open("pie");
        req.onsuccess = () => {
          const db = req.result;
          const g = db.transaction("sessions").objectStore("sessions").get(`${sid}:meta`);
          g.onsuccess = () => {
            db.close();
            const msgs = g.result?.value?.messages ?? [];
            resolve({
              tools: msgs.filter((m) => m.role === "agent-step").map((m) => m.tool),
              assistant: msgs.some((m) => m.role === "assistant" && String(m.content ?? "").trim().length > 0),
            });
          };
        };
      }),
    sessionId,
  );



const swLogs = [];
sw.on("console", (m) => swLogs.push(m.text()));
const capsule = () => page.evaluate(() => {
  const c = document.querySelector("[data-pie-capsule]");
  return c ? c.shadowRoot.querySelector(".cap")?.textContent?.replace(/\s+/g, " ").trim() : null;
});
// Real (trusted) clicks: sidePanel.open needs the user gesture.
const clickCapsule = (act) => page.locator(`[data-pie-capsule] [data-act="${act}"]`).click();

// ── A: navigation mid-run ─────────────────────────────────────────────────
let composer = frame.locator("#overlay-root textarea");
await composer.fill("先点击页面上的「去第二页」链接，到第二页后点击「确认收到」按钮，最后用一句话告诉我第二页的状态。");
await composer.press("Enter");
let sawRun = false, endCap = null;
for (let i = 0; i < 240; i++) {
  await page.waitForTimeout(500);
  const c = await capsule().catch(() => null);
  if (c && !/Done|View/.test(c)) sawRun = true;
  if (c && /Done/.test(c)) { endCap = c; break; }
}
await snap("cap-A-done");
rec("A: navigation → capsule reaches Done", endCap ? "PASS" : "FAIL", JSON.stringify({ sawRun, endCap, url: page.url() }));
if (endCap) {
  await clickCapsule("view");
  await page.waitForTimeout(2500);
  const f2 = page.frames().find((f) => f.url().includes("src/overlay/index.html"));
  const sid2 = f2 ? new URL(f2.url()).searchParams.get("sessionId") : null;
  const txt = f2 ? await f2.locator("#overlay-root").innerText().catch(() => "") : "";
  await snap("cap-A-view");
  rec("A: View reopens the same conversation", sid2 === sessionId && /确认/.test(txt) && !(await capsule()) ? "PASS" : "FAIL", JSON.stringify({ sid2, sessionId, hasText: /确认/.test(txt) }));
}

// ── B: Esc mid-run → Stop, then Expand ────────────────────────────────────
const fB = page.frames().find((f) => f.url().includes("src/overlay/index.html"));
if (fB) {
  composer = fB.locator("#overlay-root textarea");
  await composer.fill("把这一页的标题和全部段落各读三遍，逐段详细总结，每段至少写五句话。");
  await composer.press("Enter");
  await page.waitForTimeout(1500);
  await page.mouse.click(5, 5); // user clicks outside (trusted)
  let c = null;
  for (let i = 0; i < 20 && !c; i++) { await page.waitForTimeout(250); c = await capsule(); }
  rec("B: user close mid-run → running capsule", c && /Stop/.test(c) ? "PASS" : "FAIL", JSON.stringify(c));
  if (c && /Stop/.test(c)) {
    await clickCapsule("stop");
    let s = null;
    for (let i = 0; i < 20; i++) { await page.waitForTimeout(250); s = await capsule(); if (s && /Stopped|wrong/.test(s)) break; }
    rec("B: Stop → capsule shows Stopped", s && /Stopped/.test(s) ? "PASS" : "FAIL", JSON.stringify(s));
  }
}
// Expand while running (new run, close, expand)
const fC = page.frames().find((f) => f.url().includes("src/overlay/index.html"));
if (fC) {
  await page.locator("[data-pie-capsule] [data-act]").first().click().catch(() => {});
  await page.waitForTimeout(2000);
  const f3 = page.frames().find((f) => f.url().includes("src/overlay/index.html"));
  if (f3) {
    composer = f3.locator("#overlay-root textarea");
    await composer.fill("把这一页的标题和全部段落各读三遍，逐段详细总结，每段至少写五句话。");
    await composer.press("Enter");
    await page.waitForTimeout(1500);
    await page.mouse.click(5, 5);
    let c = null;
    for (let i = 0; i < 20 && !c; i++) { await page.waitForTimeout(250); c = await capsule(); }
    const pagesBefore = ctx.pages().length;
    if (c) await clickCapsule("expand");
    await page.waitForTimeout(2500);
    const rejected = swLogs.some((l) => /rejected by the browser/.test(l));
    const panelUp = ctx.pages().some((p) => /sidepanel|panel/.test(p.url())) || ctx.pages().length > pagesBefore;
    rec("C: Expand clears capsule, panel open not gesture-rejected", c && !(await capsule()) && !rejected ? "PASS" : "FAIL", JSON.stringify({ c, rejected, panelUp, pages: ctx.pages().map((p) => p.url()) }));
  }
}
console.log("sw warn/err:\n" + swLogs.filter((l) => /warn|fail|reject|error/i.test(l)).join("\n"));
fs.writeFileSync(`${BASE}/report/results.json`, JSON.stringify({ results, sessionId }, null, 2));
console.log("\nSUMMARY", results.every((r) => r.status === "PASS") ? "ALL PASS" : "HAS FAILURES");
await ctx.close();
server.close();
