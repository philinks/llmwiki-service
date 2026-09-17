import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getConfig } from '../config';
import { closePool, queryOne } from '../db';

/**
 * K8s exec 探针（startup/liveness，见 deploy/k8s/30-worker.yaml）：
 *   1) SELECT 1 校验 DB 连通性；
 *   2) 在 wikiRoot 下写一个临时文件再删除，校验 PV 可写（挂载/权限错误能在此暴露）。
 * 成功 exit 0，失败打印原因 exit 1。
 */

async function check(): Promise<void> {
  await queryOne('SELECT 1 AS ok');

  const wikiRoot = getConfig().storage.wikiRoot;
  await mkdir(wikiRoot, { recursive: true });
  // 文件名自造（不含外部输入），不存在路径穿越问题
  const file = join(wikiRoot, `.probe-${process.pid}-${Date.now()}.tmp`);
  await writeFile(file, 'ok', 'utf8');
  await unlink(file);
}

check()
  .then(async () => {
    process.stdout.write('probe ok: db reachable, storage writable\n');
    await closePool().catch(() => undefined);
    process.exit(0);
  })
  .catch(async (err: unknown) => {
    process.stderr.write(`probe failed: ${String(err)}\n`);
    await closePool().catch(() => undefined);
    process.exit(1);
  });