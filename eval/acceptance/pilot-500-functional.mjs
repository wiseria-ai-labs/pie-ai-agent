// PR #501（issue #500）真机验收 — 功能批（纯扩展侧，无 daemon）。
// 环境搭建 / 配方坑见 docs/agents/auto-acceptance.md。
//
// 真实 Chromium + 真实扩展，ctx.route 拦 api.openai.com（需
// PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1），openai provider（/v1/responses
// wire）+ 假 key。route handler = 可编程「脚本化模型」：按请求**内容**分类（标题生成
// 请求含 "session title generator"，恒回 200 短文本，不计入 agent 计数），agent 请求
// 交给当前场景的 handler。错误响应带 Retry-After: 0 把 fetch-retry 退避压到 0。
// 全部从 sidepanel 页 composer 真实发消息、真实点 Retry 按钮。
//
//   S1 断点续跑：第 1 轮 list_tabs 工具调用 → 之后 503 打满 → 横幅/Retry/气泡=1；
//      IDB checkpoint（stepIndex>0、无 lastTaskSynth）；切成功点 Retry → 重试首请求
//      input 含第 1 轮 function_call + function_call_output 各 1 个、用户原文 1 次；
//      工具未重跑；横幅消失；final answer 出现；气泡仍=1
//   S3a 同会话变体：S1 第一次 Retry 仍 503 打满 → 横幅+Retry 再现、checkpoint 仍在 →
//      再点成功（S1 实际按 503→Retry→503→Retry→成功 跑）
//   S2 第一步就失败：503 打满 → Retry 成功，重试请求含原始用户消息、气泡=1
//   S3b 第一步失败起点：Retry 后再 503 → 再点成功
//   S4 错误详情：401 / 429 限流 / 429 配额 / 503 HTML
//   S5 本地错误（删 instance）→ 横幅无 Retry
//
// 同一脚本跑 main 的 dist 做对照（PIE_ACCEPT_DIST + PIE_ACCEPT_TAG=main）。
import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.PIE_ACCEPT_BASE;
if (!BASE) throw new Error('PIE_ACCEPT_BASE 未设置');
if (process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS !== '1')
  throw new Error('需 PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1（否则拦不到 SW fetch）');
const DIST = process.env.PIE_ACCEPT_DIST || `${BASE}/dist-pr`;
const TAG = process.env.PIE_ACCEPT_TAG || 'pr';
const REPORT = `${BASE}/report`;
fs.mkdirSync(REPORT, { recursive: true });
fs.rmSync(`${BASE}/profile-${TAG}`, { recursive: true, force: true });
const results = [];
let shot = 0;

function record(item, status, note = '') {
  results.push({ item, status, note });
  console.log(`[${status}] ${item}${note ? ' — ' + note : ''}`);
}
const check = (item, ok, note) => record(item, ok ? 'PASS' : 'FAIL', note);
async function snap(page, name) {
  shot += 1;
  const p = `${REPORT}/${TAG}-${String(shot).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: p, fullPage: true }).catch(() => {});
  return p;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 20000, step = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(step);
  }
  return false;
}

// ── SSE 构造（Responses API typed events，对照 providers/openai.ts 解析）──
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const COMPLETED = { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } };
const textSSE = (text) => sse([{ type: 'response.output_text.delta', item_id: 'msg_1', delta: text }, COMPLETED]);
const toolSSE = (name, callId, args = '{}') => sse([
  { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: '' } },
  { type: 'response.function_call_arguments.delta', item_id: `fc_${callId}`, delta: args },
  { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name, arguments: args } },
  COMPLETED,
]);
const OK = (text) => ({ status: 200, contentType: 'text/event-stream', body: textSSE(text) });
const ERR = (status, body, contentType = 'application/json') => ({
  status, contentType, headers: { 'retry-after': '0' }, body,
});
const J503 = ERR(503, JSON.stringify({ error: { message: 'upstream overloaded XYZ', type: 'server_error' } }));
const HTML503 = ERR(503, '<html><head><title>503</title><style>body{color:red}</style></head><body><h1>503 Service Temporarily Unavailable</h1><hr><center>nginx-xyz</center></body></html>', 'text/html');
const J401 = ERR(401, JSON.stringify({ error: { message: 'Incorrect API key provided: sk-fake***. You can find your API key at https://platform.openai.com/account/api-keys.', type: 'invalid_request_error', code: 'invalid_api_key' } }));
const J429RATE = ERR(429, JSON.stringify({ error: { message: 'Rate limit reached for requests per min (RPM) on gpt-x', type: 'requests', code: 'rate_limit_exceeded' } }));
const J429QUOTA = ERR(429, JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' } }));

// ── 脚本化模型 ──
const captures = []; // agent 请求 {url, body, resp}
const titleReqs = [];
let handler = () => OK('idle');
const ctx = await chromium.launchPersistentContext(`${BASE}/profile-${TAG}`, {
  headless: false,
  viewport: { width: 420, height: 900 },
  locale: 'en-US',
  args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`, '--lang=en-US'],
});
await ctx.route('**://api.openai.com/**', async (route) => {
  const req = route.request();
  let body = null;
  try { body = JSON.parse(req.postData() ?? 'null'); } catch { /* keep null */ }
  const raw = JSON.stringify(body ?? '');
  if (raw.includes('session title generator')) {
    titleReqs.push({ url: req.url() });
    await route.fulfill(OK('Title'));
    return;
  }
  const entry = { url: req.url(), body, t: Date.now() };
  captures.push(entry);
  const resp = handler(entry, captures.length - 1);
  entry.status = resp.status;
  await route.fulfill(resp);
});

let sw = ctx.serviceWorkers()[0];
if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
const extId = new URL(sw.url()).host;
for (let i = 0; i < 20; i++) {
  if (await sw.evaluate(() => typeof globalThis.__pieEval !== 'undefined')) break;
  await sleep(250);
}
await sleep(3000); // startup pipeline，防 instances_index lost-update

const MODEL = 'gpt-4o';
const { instanceId } = await sw.evaluate(
  (cfg) => globalThis.__pieEval.seedConfig(cfg),
  { provider: 'openai', model: MODEL, apiKey: 'sk-fake-acceptance' },
);
const idb = (fn, arg) => sw.evaluate(fn, arg);
await idb((args) => new Promise((resolve, reject) => {
  const req = indexedDB.open('pie');
  req.onsuccess = () => {
    const tx = req.result.transaction('config', 'readwrite');
    tx.objectStore('config').put({ key: 'last_model_selection', value: { instanceId: args.instanceId, model: args.model } });
    tx.objectStore('config').put({ key: 'instances_index', value: [args.instanceId] });
    tx.oncomplete = () => resolve(null);
    tx.onerror = () => reject(tx.error);
  };
  req.onerror = () => reject(req.error);
}), { instanceId, model: MODEL });

// 读所有 session 记录，找含 token 的那个
async function findSession(token) {
  return idb((tok) => new Promise((resolve, reject) => {
    const req = indexedDB.open('pie');
    req.onsuccess = () => {
      const g = req.result.transaction('sessions', 'readonly').objectStore('sessions').getAll();
      g.onsuccess = () => {
        const rows = g.result;
        const meta = rows.find((r) => r.id.endsWith(':meta') && JSON.stringify(r.value?.messages ?? []).includes(tok));
        if (!meta) return resolve(null);
        const sid = meta.id.slice(0, -':meta'.length);
        const agent = rows.find((r) => r.id === `${sid}:agent`)?.value ?? null;
        resolve({
          sid,
          userMsgs: (meta.value.messages ?? []).filter((m) => m.role === 'user').length,
          failedRows: (meta.value.messages ?? []).filter((m) => m.role === 'agent-summary' && !m.success).length,
          agent: agent && {
            stepIndex: agent.stepIndex,
            agentMessagesLen: agent.agentMessages?.length ?? 0,
            hasLastTaskSynth: agent.lastTaskSynth != null,
            hasImageContent: !!agent.hasImageContent,
            hasCallS1: JSON.stringify(agent.agentMessages ?? []).includes('call_S1'),
          },
        });
      };
      g.onerror = () => reject(g.error);
    };
    req.onerror = () => reject(req.error);
  }), token);
}

const page = await ctx.newPage();
page.setDefaultTimeout(15000);
await page.goto(`chrome-extension://${extId}/src/sidepanel/index.html`);
await sleep(1500);
for (let i = 0; i < 5; i++) {
  if (await page.getByTestId('chat-composer').count()) break;
  if (await page.getByTestId('topbar-back').count()) await page.getByTestId('topbar-back').click();
  await sleep(400);
}

const banner = () => page.locator('div.border-warning-line.bg-warning-tint')
  .filter({ hasText: /API error|API key|rate limit|quota|config|deleted|Network error|\(\d{3}\)/ });
const retryBtn = () => page.getByRole('button', { name: 'Retry failed request', exact: true });
const bannerText = async () => ((await banner().count()) ? (await banner().first().innerText()).trim() : '');
// 气泡计数：消息行包裹层 .bubble-in 内出现 token 的行数（不数顶栏标题/抽屉）
const bubbleCount = (token) => page.evaluate((tok) =>
  [...document.querySelectorAll('.bubble-in')].filter((el) => (el.innerText || '').includes(tok)
    && !el.querySelector('.bubble-in')).length, token);
const stepRows = () => page.evaluate(() => (document.body.innerText.match(/list_tabs|List tabs|Listed|tabs/gi) || []).length);

async function newChat() {
  if (await page.getByTestId('topbar-back').count()) await page.getByTestId('topbar-back').click().catch(() => {});
  await page.getByTestId('topbar-new').click();
  await sleep(600);
}
async function send(text) {
  const box = page.getByTestId('chat-composer');
  await box.click();
  await box.fill(text);
  await page.getByTestId('chat-send').click();
}
const isStreaming = async () => (await page.getByTestId('chat-stop').count()) > 0;
async function waitIdleWithBanner(timeoutMs = 25000) {
  return waitFor(async () => (await banner().count()) > 0 && !(await isStreaming()), timeoutMs);
}
async function waitIdle(timeoutMs = 25000) {
  await sleep(400);
  return waitFor(async () => !(await isStreaming()), timeoutMs);
}
const inputStr = (c) => JSON.stringify(c?.body?.input ?? c?.body?.messages ?? []);
const countOf = (s, sub) => s.split(sub).length - 1;

async function scenario(name, fn) {
  try { await fn(); } catch (e) {
    await snap(page, `${name}-error`);
    record(`${name} (exception)`, 'ERROR', String(e).slice(0, 300));
  }
}

// ═════ S1 断点续跑（+ S3a 同会话重试再失败）═════
await scenario('S1', async () => {
  const TOKEN = 'TOKS1-' + Date.now();
  let toolName = null;
  let phase = 'first';
  handler = (entry) => {
    if (phase === 'first') {
      phase = 'after-tool';
      const names = (entry.body?.tools ?? []).map((t) => t.name);
      toolName = ['list_tabs', 'scratchpad_list', 'list_skills', 'list_schedules'].find((n) => names.includes(n)) ?? names[0];
      entry.toolsOffered = names;
      return { status: 200, contentType: 'text/event-stream', body: toolSSE(toolName, 'call_S1') };
    }
    if (phase === 'after-tool' || phase === 'fail2') return J503;
    return OK('final answer');
  };
  const from = captures.length;
  await newChat();
  await send(`Please list my open tabs. ${TOKEN}`);
  const got = await waitIdleWithBanner(30000);
  const s1Reqs = captures.slice(from);
  await snap(page, 'S1-banner-after-503');
  console.log(`  [S1] tool=${toolName} offered=${(s1Reqs[0]?.toolsOffered ?? []).join(',')}`);
  const btxt = await bannerText();
  const n503 = s1Reqs.filter((c) => c.status === 503).length;
  check('S1a 503 打满后出横幅，含 (503) + upstream overloaded XYZ', got && /503/.test(btxt) && btxt.includes('upstream overloaded XYZ'),
    `banner="${btxt.slice(0, 200)}" agentReqs=${s1Reqs.length} 503s=${n503}`);
  check('S1b 自动重试次数 = 4 次 503（1+3 retry）', n503 === 4, `503s=${n503} statuses=${s1Reqs.map((c) => c.status).join(',')}`);
  check('S1c 横幅不含裸 JSON（{"error"）', btxt && !btxt.includes('{"error"'), `banner="${btxt.slice(0, 120)}"`);
  const rv = await retryBtn().isVisible().catch(() => false);
  const rvText = rv ? (await retryBtn().innerText()).trim() : '';
  check('S1d Retry 按钮可见（aria=Retry failed request, 文案 Retry）', rv && rvText === 'Retry', `visible=${rv} text="${rvText}"`);
  const b1 = await bubbleCount(TOKEN);
  check('S1e 失败后用户气泡 = 1', b1 === 1, `bubbles=${b1}`);
  const ses = await findSession(TOKEN);
  const cp = ses?.agent;
  check('S1f IDB checkpoint 保留（stepIndex>0, agentMessages 非空, 无 lastTaskSynth）',
    !!cp && cp.stepIndex > 0 && cp.agentMessagesLen > 0 && !cp.hasLastTaskSynth && cp.hasCallS1 && !cp.hasImageContent,
    `sid=${ses?.sid} stepIndex=${cp?.stepIndex} agentMsgs=${cp?.agentMessagesLen} synth=${cp?.hasLastTaskSynth} hasCallS1=${cp?.hasCallS1} image=${cp?.hasImageContent}`);
  if (!rv) return;

  // S3a — 第一次 Retry 仍失败
  phase = 'fail2';
  const fromR1 = captures.length;
  await retryBtn().click();
  const got2 = await waitIdleWithBanner(30000);
  const r1 = captures.slice(fromR1);
  await snap(page, 'S3a-retry-fails-again');
  const btxt2 = await bannerText();
  const rv2 = await retryBtn().isVisible().catch(() => false);
  const cp2 = (await findSession(TOKEN))?.agent;
  check('S3a 重试再 503 打满 → 横幅 + Retry 再现，checkpoint 仍在',
    got2 && /503/.test(btxt2) && rv2 && r1.length === 4 && cp2?.stepIndex > 0 && !cp2?.hasLastTaskSynth,
    `reqs=${r1.length} banner="${btxt2.slice(0, 100)}" retryVisible=${rv2} stepIndex=${cp2?.stepIndex}`);
  const r1In = inputStr(r1[0]);
  check('S3a\' 第一次重试请求即携带 checkpoint 历史（function_call/output 各 1，用户原文 1 次）',
    countOf(r1In, '"call_S1"') >= 2 && countOf(r1In, TOKEN) === 1 && r1In.includes('function_call_output'),
    `call_S1 hits=${countOf(r1In, '"call_S1"')} token hits=${countOf(r1In, TOKEN)}`);

  // 切成功
  phase = 'ok';
  const stepsBefore = await stepRows();
  const fromR2 = captures.length;
  if (!rv2) return;
  await retryBtn().click();
  await waitFor(async () => (await page.getByText('final answer', { exact: false }).count()) > 0 && !(await isStreaming()), 30000);
  await sleep(800);
  const r2 = captures.slice(fromR2);
  await snap(page, 'S1-retry-success');
  const first = r2[0];
  const in2 = inputStr(first);
  let fcCount = 0, fcoCount = 0, userTokenCount = 0;
  for (const it of first?.body?.input ?? []) {
    if (it.type === 'function_call' && it.call_id === 'call_S1') fcCount++;
    if (it.type === 'function_call_output' && it.call_id === 'call_S1') fcoCount++;
    if (it.role === 'user' && JSON.stringify(it.content).includes(TOKEN)) userTokenCount++;
  }
  check('S1g 重试首请求 input 含第 1 轮 function_call + function_call_output（各 1），用户原文 user turn 恰 1 个',
    fcCount === 1 && fcoCount === 1 && userTokenCount === 1,
    `fc=${fcCount} fco=${fcoCount} userTurnsWithToken=${userTokenCount} inputItems=${first?.body?.input?.length} tokenHits=${countOf(in2, TOKEN)}`);
  // 工具没重跑：成功阶段只有 1 个请求（直接 final），且没有新的 tool call 产出 → agent 请求只多 1
  const fcoAfter = (r2.at(-1)?.body?.input ?? []).filter((it) => it.type === 'function_call_output').length;
  check('S1h 工具未重跑（成功阶段仅 1 个 agent 请求，function_call_output 总数仍 1）',
    r2.length === 1 && fcoAfter === 1,
    `successReqs=${r2.length} fcoInLast=${fcoAfter} stepTextHits before/after=${stepsBefore}/${await stepRows()}`);
  const b2 = await bubbleCount(TOKEN);
  const bannerGone = (await banner().count()) === 0;
  const finalVisible = (await page.getByText('final answer', { exact: false }).count()) > 0;
  const ses3 = await findSession(TOKEN);
  check('S1i 成功后：横幅消失、final answer 出现、用户气泡仍 = 1（meta user msgs = 1）',
    bannerGone && finalVisible && b2 === 1 && ses3?.userMsgs === 1,
    `bannerGone=${bannerGone} final=${finalVisible} bubbles=${b2} metaUserMsgs=${ses3?.userMsgs}`);
  const failedUi = await page.getByText('LLM stream error', { exact: false }).count();
  check('S1j 重试成功后不残留失败行（UI + 持久化）',
    failedUi === 0 && ses3?.failedRows === 0,
    `uiFailedRows=${failedUi} persistedFailedRows=${ses3?.failedRows}`);
});

// ═════ S2 第一步就失败（+ S3b）═════
await scenario('S2', async () => {
  const TOKEN = 'TOKS2-' + Date.now();
  let phase = 'fail';
  handler = () => (phase === 'ok' ? OK('final answer two') : J503);
  const from = captures.length;
  await newChat();
  await send(`Say hello. ${TOKEN}`);
  const got = await waitIdleWithBanner(30000);
  const reqs = captures.slice(from);
  await snap(page, 'S2-banner-step1');
  const btxt = await bannerText();
  const rv = await retryBtn().isVisible().catch(() => false);
  const ses = await findSession(TOKEN);
  check('S2a 第一步 503 打满 → 横幅（503 + 原文）+ Retry 按钮，气泡=1',
    got && /503/.test(btxt) && btxt.includes('upstream overloaded XYZ') && !btxt.includes('{"error"') && rv && (await bubbleCount(TOKEN)) === 1,
    `reqs=${reqs.length} banner="${btxt.slice(0, 150)}" retry=${rv} agent.stepIndex=${ses?.agent?.stepIndex}`);
  if (!rv) return;
  // S3b 再失败
  const fromR1 = captures.length;
  await retryBtn().click();
  const got2 = await waitIdleWithBanner(30000);
  const r1 = captures.slice(fromR1);
  await snap(page, 'S3b-step1-retry-fails-again');
  const rv2 = await retryBtn().isVisible().catch(() => false);
  const r1In = inputStr(r1[0]);
  check('S3b 第一步失败起点：重试再失败 → 横幅 + Retry 再现，重试请求含原始用户消息 1 次',
    got2 && rv2 && r1.length === 4 && countOf(r1In, TOKEN) === 1,
    `reqs=${r1.length} retry=${rv2} tokenHits=${countOf(r1In, TOKEN)} banner="${(await bannerText()).slice(0, 80)}"`);
  if (!rv2) return;
  phase = 'ok';
  const fromR2 = captures.length;
  await retryBtn().click();
  await waitFor(async () => (await page.getByText('final answer two').count()) > 0 && !(await isStreaming()), 30000);
  await sleep(800);
  const r2 = captures.slice(fromR2);
  await snap(page, 'S2-retry-success');
  const in2 = inputStr(r2[0]);
  const userTurns = (r2[0]?.body?.input ?? []).filter((it) => it.role === 'user' && JSON.stringify(it.content).includes(TOKEN)).length;
  const ses2 = await findSession(TOKEN);
  check('S2b 切成功点 Retry → 请求含原始用户消息（恰 1 个 user turn）、输出成功、气泡=1、横幅消失',
    r2.length === 1 && userTurns === 1 && (await page.getByText('final answer two').count()) > 0
      && (await bubbleCount(TOKEN)) === 1 && (await banner().count()) === 0 && ses2?.userMsgs === 1,
    `reqs=${r2.length} userTurnsWithToken=${userTurns} tokenHits=${countOf(in2, TOKEN)} bubbles=${await bubbleCount(TOKEN)} metaUserMsgs=${ses2?.userMsgs}`);
  const failedUi2 = await page.getByText('LLM stream error', { exact: false }).count();
  check('S2c 重试成功后不残留失败行（UI + 持久化）',
    failedUi2 === 0 && ses2?.failedRows === 0,
    `uiFailedRows=${failedUi2} persistedFailedRows=${ses2?.failedRows}`);
});

// ═════ S4 错误详情 ═════
async function errCase(label, resp, expect) {
  await scenario(`S4-${label}`, async () => {
    const TOKEN = `TOKS4${label}-` + Date.now();
    handler = () => resp;
    const from = captures.length;
    await newChat();
    await send(`Say hi. ${TOKEN}`);
    const got = await waitIdleWithBanner(30000);
    await sleep(300);
    const reqs = captures.slice(from);
    await snap(page, `S4-${label}`);
    const btxt = await bannerText();
    const rv = await retryBtn().isVisible().catch(() => false);
    const problems = [];
    if (!got) problems.push('no banner');
    if (!btxt.includes(`(${expect.status})`)) problems.push(`missing (${expect.status})`);
    if (!btxt.includes(expect.text)) problems.push(`missing "${expect.text}"`);
    if (/<html|<body|<h1|<center|<style/i.test(btxt)) problems.push('has html tags');
    if (btxt.includes('{"error"')) problems.push('raw json');
    if (expect.reqs != null && reqs.length !== expect.reqs) problems.push(`reqs=${reqs.length}≠${expect.reqs}`);
    if (!rv) problems.push('no Retry button');
    check(`S4 ${label}: 横幅含 (${expect.status}) + 原文${expect.reqs != null ? `，请求数=${expect.reqs}` : ''}，有 Retry`,
      problems.length === 0, `${problems.join('; ') || 'ok'} | reqs=${reqs.length} banner="${btxt.slice(0, 220)}"`);
  });
}
await errCase('401', J401, { status: 401, text: 'Incorrect API key provided', reqs: 1 });
await errCase('429-rate', J429RATE, { status: 429, text: 'Rate limit reached for requests per min', reqs: 4 });
await errCase('429-quota', J429QUOTA, { status: 429, text: 'You exceeded your current quota', reqs: 1 });
await errCase('503-html', HTML503, { status: 503, text: '503 Service Temporarily Unavailable', reqs: 4 });

// ═════ S5 本地错误不出按钮 ═════
await scenario('S5', async () => {
  const TOKEN = 'TOKS5-' + Date.now();
  handler = () => OK('should not be called');
  await newChat();
  // 裸 IDB 把 instance 的 provider 改成不存在的 custom provider（不走 store-bus、不 reload）：
  // panel listInstances 仍非空（hasConfig=true，可发送），SW resolveModelConfig →
  // resolveProviderMeta=null → 本地 chat-error "Selected config was deleted"。
  // （直接删 instance 记录会让 panel 回到 NO API KEY 空态，发不出消息。）
  await idb((id) => new Promise((resolve, reject) => {
    const req = indexedDB.open('pie');
    req.onsuccess = () => {
      const tx = req.result.transaction('instances', 'readwrite');
      const st = tx.objectStore('instances');
      const g = st.get(id);
      g.onsuccess = () => {
        const rec = g.result;
        if (rec.provider) rec.provider = 'custom:ghost-provider';
        else if (rec.value?.provider) rec.value.provider = 'custom:ghost-provider';
        st.put(rec);
      };
      tx.oncomplete = () => resolve(null);
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }), instanceId);
  const from = captures.length;
  await send(`Say hi. ${TOKEN}`);
  const got = await waitIdleWithBanner(15000);
  await sleep(500);
  await snap(page, 'S5-local-error');
  const btxt = await bannerText();
  const rv = await retryBtn().count();
  check('S5 本地错误（instance 的 provider 失效 → Selected config was deleted）→ 横幅无 Retry 按钮',
    got && /config/i.test(btxt) && rv === 0 && captures.length === from,
    `banner="${btxt.slice(0, 150)}" retryCount=${rv} agentReqs=${captures.length - from}`);
});

fs.writeFileSync(`${REPORT}/results-${TAG}.json`, JSON.stringify({
  tag: TAG, dist: DIST, results, titleReqs: titleReqs.length,
  captures: captures.map((c) => ({ url: c.url, status: c.status, input: c.body?.input, toolsOffered: c.toolsOffered })),
}, null, 2));
await ctx.close();
const fails = results.filter((r) => r.status !== 'PASS').length;
console.log(`\n== ${TAG}: ${results.length - fails}/${results.length} PASS ==`);
