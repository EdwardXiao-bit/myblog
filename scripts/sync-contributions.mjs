#!/usr/bin/env node
// 手动同步贡献数据：把 main 上最新的 src/data/contributions.json 写进本地构建输入。
//
// 一般不用手跑：后台保存触发的重建、Actions 调 /api/contributions 触发的重建，
// 都会在构建前自动同步一次。这个脚本用于排查「构建是不是拿到了新数据」，
// 以及在容器里单独补一次：
//   docker compose exec -T app node scripts/sync-contributions.mjs

import { syncContributions } from '../src/lib/contributions-sync.mjs';

const result = await syncContributions();

if (result.changed) {
  console.log(`已同步：${result.from} → ${result.to}，共 ${result.total} 次，来源 ${result.source}`);
  console.log(`写入：${result.written.join('、')}`);
} else if (result.reason === 'up-to-date') {
  console.log(`已是最新：${result.from} → ${result.to}，共 ${result.total} 次，来源 ${result.source}`);
} else if (result.reason === 'downgrade') {
  console.log(`远端只有公开贡献，本地是含私有贡献的版本，拒绝覆盖（${result.total} 次）。`);
} else {
  console.log(`没有写入（${result.reason}）。`);
}

for (const attempt of result.attempts) console.log(`  取数失败：${attempt}`);
