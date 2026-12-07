// 把 main 分支上的贡献数据同步到本地构建输入。
//
// 为什么需要这一步：首页的贡献图是构建期渲染出来的静态 HTML。GitHub Actions
// 每天把新数据提交到 main，而线上容器里的 src/data/contributions.json 是构建
// 镜像那一刻的快照 —— 不重新构建，静态页面就永远停在部署那天。
// 所以任何一次重建（后台保存、手动重建、数据更新触发）都先同步一次构建输入。
//
// 取数顺序：GitHub contents API（无缓存，权威）→ jsDelivr（国内可达，可能滞后）
// → raw.githubusercontent（CDN 大约缓存 5 分钟）。三份都不比本地新，就当作
// 「没有更新」，绝不把数据写旧；来源从 graphql 退化成 public 时也拒绝写入
// （公开接口只统计公开贡献，写进去会把私有贡献抹掉）。
//
// 用法：
//   node scripts/sync-contributions.mjs      # 手动同步，打印结果
//   import { syncContributions } from '../src/lib/contributions-sync.mjs'

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const REPO = 'EdwardXiao-bit/myblog';
const LOCAL_FILE = 'src/data/contributions.json';
const PUBLIC_FILE = 'public/contributions.json';
const TIMEOUT_MS = 8000;

/**
 * @typedef {{ date: string; count: number; level: number }} Day
 * @typedef {{
 *   weeks: Day[][];
 *   generatedAt: string;
 *   total?: number;
 *   from?: string;
 *   to?: string;
 *   source?: string;
 * }} ContributionsPayload
 * @typedef {{
 *   changed: boolean;
 *   reason: 'updated' | 'up-to-date' | 'downgrade' | 'unreachable' | 'invalid-payload';
 *   total?: number;
 *   generatedAt?: string;
 *   from?: string;
 *   to?: string;
 *   source?: string;
 *   written: string[];
 *   attempts: string[];
 * }} SyncResult
 */

const dayOk = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  typeof value.date === 'string' &&
  typeof value.count === 'number' &&
  typeof value.level === 'number';

/**
 * 数据形状校验。只认自己生成的那种结构：weeks 是若干个「7 天」的周。
 * @param {unknown} value
 * @returns {value is ContributionsPayload}
 */
export function isContributionPayload(value) {
  if (!value || typeof value !== 'object') return false;
  const { weeks, generatedAt } = /** @type {Record<string, unknown>} */ (value);
  if (typeof generatedAt !== 'string' || !Number.isFinite(Date.parse(generatedAt))) return false;
  if (!Array.isArray(weeks) || weeks.length === 0) return false;
  return weeks.every((week) => Array.isArray(week) && week.length === 7 && week.every(dayOk));
}

/** @param {string} root */
async function readLocal(root) {
  try {
    const parsed = JSON.parse(await readFile(resolve(root, LOCAL_FILE), 'utf8'));
    return isContributionPayload(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 三份都写：src/data 是构建输入，public 是页面脚本的兜底副本。
 * 先写临时文件再 rename，避免构建进程读到半个 JSON。
 * @param {string} root
 * @param {ContributionsPayload} payload
 * @returns {Promise<string[]>}
 */
async function writeBoth(root, payload) {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const written = [];
  for (const relative of [LOCAL_FILE, PUBLIC_FILE]) {
    const file = resolve(root, relative);
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, text, 'utf8');
    await rename(temp, file);
    written.push(relative);
  }
  return written;
}

/** @param {() => number} now */
function sources(now) {
  const stamp = now();
  return [
    {
      name: 'api',
      url: `https://api.github.com/repos/${REPO}/contents/${LOCAL_FILE}?ref=main`,
      headers: { accept: 'application/vnd.github.raw', 'user-agent': 'myblog-contributions' },
    },
    // 带时间戳：jsDelivr 对 @main 有缓存，不带参数的 URL 可能几小时不更新。
    { name: 'jsdelivr', url: `https://cdn.jsdelivr.net/gh/${REPO}@main/${LOCAL_FILE}?_=${stamp}` },
    { name: 'raw', url: `https://raw.githubusercontent.com/${REPO}/main/${LOCAL_FILE}?_=${stamp}` },
  ];
}

/**
 * 同步一次。payload 是调用方直接给的数据（GitHub Actions 推过来的那份），
 * 给了就不走网络 —— 刚 push 的提交在 CDN 上还没生效，网络取到的可能是旧的。
 *
 * @param {{
 *   root?: string;
 *   payload?: unknown;
 *   fetcher?: typeof fetch;
 *   now?: () => number;
 * }} [options]
 * @returns {Promise<SyncResult>}
 */
export async function syncContributions(options = {}) {
  const { root = process.cwd(), payload = null, fetcher = globalThis.fetch, now = () => Date.now() } = options;

  /** @type {string[]} */
  const attempts = [];
  const local = await readLocal(root);

  /** @type {ContributionsPayload | null} */
  let incoming = null;

  if (payload !== null && payload !== undefined) {
    if (!isContributionPayload(payload)) return { changed: false, reason: 'invalid-payload', written: [], attempts };
    incoming = payload;
  } else {
    for (const source of sources(now)) {
      try {
        const response = await fetcher(source.url, {
          headers: source.headers,
          cache: 'no-store',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) {
          attempts.push(`${source.name} HTTP ${response.status}`);
          continue;
        }
        const parsed = JSON.parse(await response.text());
        if (!isContributionPayload(parsed)) {
          attempts.push(`${source.name} 数据格式不对`);
          continue;
        }
        incoming = parsed;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        attempts.push(`${source.name} ${message.slice(0, 120)}`);
      }
    }
  }

  if (!incoming) return { changed: false, reason: 'unreachable', written: [], attempts };

  const incomingAt = Date.parse(incoming.generatedAt);
  if (local && incomingAt <= Date.parse(local.generatedAt)) {
    return {
      changed: false,
      reason: 'up-to-date',
      total: local.total,
      generatedAt: local.generatedAt,
      from: local.from,
      to: local.to,
      source: local.source,
      written: [],
      attempts,
    };
  }

  if (local?.source === 'graphql' && incoming.source === 'public') {
    return { changed: false, reason: 'downgrade', total: local.total, generatedAt: local.generatedAt, written: [], attempts };
  }

  const written = await writeBoth(root, incoming);
  return {
    changed: true,
    reason: 'updated',
    total: incoming.total,
    generatedAt: incoming.generatedAt,
    from: incoming.from,
    to: incoming.to,
    source: incoming.source,
    written,
    attempts,
  };
}
