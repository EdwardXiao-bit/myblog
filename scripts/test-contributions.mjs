// 贡献数据同步 + 重建入口的测试。
//
// 不碰网络：同步逻辑用注入的 fetch 假实现和临时目录，入口用假的 sync / rebuild。
// 入口逻辑在 src/lib/contributions-webhook.ts —— Node 24 直接跑 .ts，不需要构建产物，
// 所以这台机器上 astro build 起不来也能验证。
//
// 用法：node scripts/test-contributions.mjs

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isContributionPayload, syncContributions } from '../src/lib/contributions-sync.mjs';
import { handleContributionsWebhook } from '../src/lib/contributions-webhook.ts';

// ---------- 断言 ----------
let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}${detail ? '  — ' + detail : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? '  — ' + detail : ''}`);
  }
}

const section = (title) => console.log(`\n${title}`);

// ---------- 测试数据 ----------
const DAYS = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];

/** 造一份形状合法的数据：一周 7 天，按 count 算 level */
function payload({ generatedAt, total, source = 'graphql', counts = [1, 0, 2, 3, 0, 0, 4] } = {}) {
  return {
    login: 'EdwardXiao-bit',
    generatedAt,
    source,
    from: DAYS[0],
    to: DAYS.at(-1),
    total: total ?? counts.reduce((sum, n) => sum + n, 0),
    longestStreak: 2,
    weeks: [DAYS.map((date, i) => ({ date, count: counts[i], level: Math.min(4, counts[i]) }))],
  };
}

const NEWER = '2026-12-06T11:54:52.980Z';
const OLDER = '2026-11-12T11:11:51.000Z';

const root = resolve('data', `test-contributions-${process.pid}`);
const localFile = resolve(root, 'src/data/contributions.json');
const publicFile = resolve(root, 'public/contributions.json');

function seed(data) {
  mkdirSync(resolve(root, 'src/data'), { recursive: true });
  mkdirSync(resolve(root, 'public'), { recursive: true });
  writeFileSync(localFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
  writeFileSync(publicFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

rmSync(root, { recursive: true, force: true });

// ---------- 1) 形状校验 ----------
section('1) 数据形状校验');
check('合法数据通过', isContributionPayload(payload({ generatedAt: NEWER })));
check('缺 weeks 拒绝', !isContributionPayload({ generatedAt: NEWER }));
check('周不是 7 天拒绝', !isContributionPayload({ generatedAt: NEWER, weeks: [[{ date: '2026-12-01', count: 1, level: 1 }]] }));
check('generatedAt 不是时间拒绝', !isContributionPayload({ generatedAt: '昨天', weeks: [DAYS.map((d) => ({ date: d, count: 0, level: 0 }))] }));

// ---------- 2) 有更新：两边都写 ----------
section('2) 有更新时写入构建输入');
seed(payload({ generatedAt: OLDER, total: 10 }));
{
  const result = await syncContributions({ root, payload: payload({ generatedAt: NEWER, total: 11 }) });
  check('changed = true', result.changed === true, result.reason);
  check('写了 src/data 与 public', result.written.length === 2 && result.written.includes('src/data/contributions.json'));
  check('src/data 是新数据', readJson(localFile).generatedAt === NEWER, readJson(localFile).generatedAt);
  check('public 同步更新', readJson(publicFile).generatedAt === NEWER);
  check('total 跟着变', readJson(localFile).total === 11);
}

// ---------- 3) 没有更新 / 数据比本地旧：一个字都不改 ----------
section('3) 没更新时不动文件');
{
  const before = readFileSync(localFile, 'utf8');
  const same = await syncContributions({ root, payload: payload({ generatedAt: NEWER, total: 99 }) });
  check('generatedAt 相同 → up-to-date', same.reason === 'up-to-date', same.reason);
  check('同时间不覆盖（total 没被改成 99）', readJson(localFile).total === 11);

  const older = await syncContributions({ root, payload: payload({ generatedAt: OLDER, total: 5 }) });
  check('数据更旧 → up-to-date', older.reason === 'up-to-date', older.reason);
  check('文件内容完全没变', readFileSync(localFile, 'utf8') === before);
}

// ---------- 4) 降级保护：含私有贡献的数据不被公开数据覆盖 ----------
section('4) 不把 graphql 数据降级成 public');
{
  seed(payload({ generatedAt: NEWER, total: 431, source: 'graphql' }));
  const result = await syncContributions({
    root,
    payload: payload({ generatedAt: '2026-12-07T11:54:52.980Z', total: 12, source: 'public' }),
  });
  check('reason = downgrade', result.reason === 'downgrade', result.reason);
  check('没有写入', result.written.length === 0);
  check('本地仍是 graphql 数据', readJson(localFile).source === 'graphql');
}

// ---------- 5) 网络取数：第一源挂了退到第二个 ----------
section('5) 网络取数顺序与缓存穿透');
{
  seed(payload({ generatedAt: OLDER, total: 10 }));
  const calls = [];
  const fetcher = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith('https://api.github.com/')) throw new Error('connect timeout');
    return new Response(JSON.stringify(payload({ generatedAt: NEWER, total: 13 })), { status: 200 });
  };
  const result = await syncContributions({ root, fetcher, now: () => 1765000000000 });
  check('api 失败后改用 jsDelivr', result.changed === true && calls.length === 2, calls.map((u) => u.split('?')[0]).join(' → '));
  check('jsDelivr 请求带时间戳（绕缓存）', calls[1].includes('?_=1765000000000'), calls[1]);
  check('失败原因被记下来', result.attempts[0]?.startsWith('api'), result.attempts[0]);
  check('取到的新数据已写入', readJson(localFile).total === 13);
}

// ---------- 6) 网络全挂：不报错，也不写 ----------
section('6) 网络全挂时保持原样');
{
  const before = readFileSync(localFile, 'utf8');
  const fetcher = async () => {
    throw new Error('offline');
  };
  const result = await syncContributions({ root, fetcher });
  check('reason = unreachable', result.reason === 'unreachable', result.reason);
  check('尝试了三个源', result.attempts.length === 3, String(result.attempts.length));
  check('文件没被改动', readFileSync(localFile, 'utf8') === before);
}

// ---------- 7) 重建入口 ----------
section('7) /api/contributions 入口');
const TOKEN = 'r'.repeat(24);

function deps(overrides = {}) {
  return {
    readToken: () => TOKEN,
    sync: async () => ({ changed: false, reason: 'up-to-date', total: 1, written: [], attempts: [] }),
    requestRebuild: () => {},
    ...overrides,
  };
}

const url = 'https://edwardxiao.space/api/contributions';
const request = (options = {}) => new Request(url, { method: 'POST', ...options });

{
  const response = await handleContributionsWebhook(new Request(url), deps());
  check('GET → 405', response.status === 405, String(response.status));
}

{
  const response = await handleContributionsWebhook(request(), deps({ readToken: () => '' }));
  check('没配令牌 → 503（入口关闭）', response.status === 503, String(response.status));
  const short = await handleContributionsWebhook(request(), deps({ readToken: () => 'short' }));
  check('令牌太短同样关闭', short.status === 503, String(short.status));
}

{
  const response = await handleContributionsWebhook(request(), deps());
  check('没带令牌 → 401', response.status === 401, String(response.status));
  const wrong = await handleContributionsWebhook(request({ headers: { 'x-rebuild-token': 'w'.repeat(24) } }), deps());
  check('令牌不对 → 401', wrong.status === 401, String(wrong.status));
}

{
  let rebuilt = 0;
  const response = await handleContributionsWebhook(
    request({ headers: { 'x-rebuild-token': TOKEN }, body: JSON.stringify({ weeks: [] }) }),
    deps({ requestRebuild: () => { rebuilt += 1; } }),
  );
  check('数据没更新 → 200 up-to-date', response.status === 200, String(response.status));
  check('没触发重建', rebuilt === 0);
}

{
  let rebuilt = 0;
  const response = await handleContributionsWebhook(
    request({ headers: { 'x-rebuild-token': TOKEN }, body: '{ bad json' }),
    deps({ requestRebuild: () => { rebuilt += 1; } }),
  );
  check('坏 JSON → 400', response.status === 400, String(response.status));
  check('没触发重建', rebuilt === 0);
}

{
  let rebuilt = 0;
  const response = await handleContributionsWebhook(
    request({ headers: { 'x-rebuild-token': TOKEN }, body: 'x'.repeat(1024 * 1024 + 1) }),
    deps({ requestRebuild: () => { rebuilt += 1; } }),
  );
  check('请求体过大 → 413', response.status === 413, String(response.status));
  check('没触发重建', rebuilt === 0);
}

// ---------- 8) 端到端：真同步 + 假重建 ----------
section('8) 端到端：推数据 → 落盘 → 触发重建');
{
  seed(payload({ generatedAt: OLDER, total: 10 }));
  let rebuilt = 0;
  const response = await handleContributionsWebhook(
    request({
      headers: { 'x-rebuild-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(payload({ generatedAt: NEWER, total: 431 })),
    }),
    {
      readToken: () => TOKEN,
      sync: (input) => syncContributions({ root, ...input }),
      requestRebuild: () => { rebuilt += 1; },
    },
  );
  const body = await response.json();
  check('202 building', response.status === 202, String(response.status));
  check('返回里带 total', body.total === 431, String(body.total));
  check('数据已写进构建输入', readJson(localFile).total === 431);
  check('触发了一次重建', rebuilt === 1, String(rebuilt));

  const again = await handleContributionsWebhook(
    request({
      headers: { 'x-rebuild-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(payload({ generatedAt: NEWER, total: 431 })),
    }),
    {
      readToken: () => TOKEN,
      sync: (input) => syncContributions({ root, ...input }),
      requestRebuild: () => { rebuilt += 1; },
    },
  );
  check('同一份数据再推一次 → 200 且不重复重建', again.status === 200 && rebuilt === 1, String(again.status));
}

// ---------- 9) 非法数据不落盘 ----------
section('9) 非法数据拒绝写入');
{
  const before = readFileSync(localFile, 'utf8');
  const result = await syncContributions({ root, payload: { generatedAt: NEWER, weeks: [DAYS] } });
  check('reason = invalid-payload', result.reason === 'invalid-payload', result.reason);
  check('文件没被改', readFileSync(localFile, 'utf8') === before);
  check('目标目录存在（只读不写）', existsSync(resolve(root, 'src/data')));
}

rmSync(root, { recursive: true, force: true });

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
