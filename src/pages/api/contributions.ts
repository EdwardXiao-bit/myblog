import type { APIRoute } from 'astro';
import { syncContributions } from '../../lib/contributions-sync.mjs';
import { handleContributionsWebhook } from '../../lib/contributions-webhook';
import { loadEnvOnce } from '../../lib/env';
import { requestRebuild } from '../../lib/rebuild';

export const prerender = false;

/**
 * 贡献数据更新后通知站点重建。
 *
 * GitHub Actions 每天把新数据提交到 main 之后调用这里（带 X-Rebuild-Token），
 * 数据被写进构建输入并触发一次重建，静态 HTML 不用等下一次部署。
 * 令牌就是 .env 里的 REBUILD_TOKEN；没配时这个入口返回 503，等于关闭。
 */
export const POST: APIRoute = ({ request }) => {
  loadEnvOnce();
  return handleContributionsWebhook(request, {
    readToken: () => process.env.REBUILD_TOKEN ?? '',
    sync: (input) => syncContributions(input),
    requestRebuild,
  });
};
