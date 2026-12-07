// 构建一次，输出到带时间戳的目录，并写交接文件 data/dist-next.txt。
//
// 两种用法：
//   - 后台保存触发（src/lib/rebuild.ts 会 spawn 这个脚本）
//   - 部署后手动补一次（deploy.sh 里 docker compose exec app node scripts/rebuild.mjs）
//
// 不直接输出到 dist：正在运行的服务可能还开着 dist 里的文件（Windows 上尤其），
// 而且 @astrojs/node standalone 启动时就固化了静态资产清单，必须换进程才能看到新页面。
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { syncContributions } from '../src/lib/contributions-sync.mjs';

const root = process.cwd();
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const stage = resolve(root, `dist-build-${stamp}`);
const astroBin = resolve(root, 'node_modules/astro/bin/astro.mjs');
const nextFile = resolve(root, 'data/dist-next.txt');

// 先把构建输入同步到 main 上的最新贡献数据：运行镜像里的 src/data 是构建镜像
// 那一刻的快照，不拉一次，重建出来的静态页还是旧数据。拉不到就用现有数据继续，
// 构建不能被网络卡死。
try {
  const synced = await syncContributions({ root });
  if (synced.changed) {
    console.log(`[rebuild] 贡献数据已同步：${synced.from} → ${synced.to}，共 ${synced.total} 次`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[rebuild] 贡献数据同步失败，沿用现有数据：${message}`);
}

const child = spawn(process.execPath, [astroBin, 'build'], {
  cwd: root,
  env: { ...process.env, ASTRO_OUT_DIR: stage },
  stdio: 'inherit',
});

child.on('exit', (code) => {
  if (code !== 0) {
    console.error(`[rebuild] astro build 退出码 ${code}`);
    process.exit(code ?? 1);
  }
  mkdirSync(resolve(root, 'data'), { recursive: true });
  writeFileSync(nextFile, stage);
  console.log(`[rebuild] 完成：${stage}`);
});
