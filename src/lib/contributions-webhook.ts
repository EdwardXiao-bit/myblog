import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * 「贡献数据更新了，重建一次」的入口逻辑。
 *
 * GitHub Actions 每天早上把新数据提交到 main，然后带着 X-Rebuild-Token 调
 * POST /api/contributions，把那份 JSON 直接推过来。这里做的事：
 *   1. 验令牌（令牌来自 .env 的 REBUILD_TOKEN；没配就当作功能关闭，503）
 *   2. 把数据写进构建输入，但绝不写旧 / 不把含私有贡献的数据降级成公开数据
 *   3. 数据确实更新了才触发重建（没更新就 200 返回，重复调用是安全的）
 *
 * 逻辑放在这里而不是路由里，是为了能在没有构建产物的环境里直接测。
 */

export interface SyncResult {
  changed: boolean;
  reason: string;
  total?: number;
  generatedAt?: string;
  from?: string;
  to?: string;
  source?: string;
  written?: string[];
  attempts?: string[];
}

export interface WebhookDeps {
  /** 当前配置的令牌；空串表示没配置 */
  readToken(): string;
  sync(input: { payload?: unknown }): Promise<SyncResult>;
  requestRebuild(): unknown;
}

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

/** 太短的令牌等于没设：别人猜几次就进来了 */
const MIN_TOKEN_LENGTH = 16;

/** 真实数据大约 20 KB，给 1 MB 已经很宽松 */
const MAX_BODY_BYTES = 1024 * 1024;

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
}

/** 先取摘要再比较：长度不同也常量时间，且不泄露令牌长度 */
function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sameSecret(presented: string, expected: string): boolean {
  return timingSafeEqual(digest(presented), digest(expected));
}

export async function handleContributionsWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });

  const token = deps.readToken().trim();
  if (token.length < MIN_TOKEN_LENGTH) {
    // 没配置就关掉入口，而不是「谁都能触发重建」
    return json({ error: 'not-configured', hint: '在 .env 里设置 REBUILD_TOKEN（至少 16 位）' }, 503);
  }

  const presented = (request.headers.get('x-rebuild-token') ?? '').trim();
  if (!presented || !sameSecret(presented, token)) return json({ error: 'unauthorized' }, 401);

  const raw = await request.text();
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return json({ error: 'body-too-large' }, 413);

  let payload: unknown;
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      return json({ error: 'invalid-json' }, 400);
    }
  }

  const result = await deps.sync({ payload });
  if (result.reason === 'invalid-payload') return json({ error: 'invalid-payload' }, 400);

  if (!result.changed) return json({ status: 'up-to-date', ...result }, 200);

  deps.requestRebuild();
  return json({ status: 'building', ...result }, 202);
}
