import { join } from 'node:path';
import { getConfig } from './config';

/**
 * 领域（project）在磁盘上的分区目录。
 *
 * wiki 与 raw 都按领域 id（UUID）分目录，而不是按领域名：领域名可以改，id 永不变化，
 * 改名就不必搬动已落盘的文件。
 *
 * 分目录是必需的：wiki_pages 的唯一键是 (project_id, path)，两个领域各自生成
 * `concepts/概述.md` 是合法的；若平铺在同一个目录里，后写入的会覆盖先写入的。
 * 插图同理（assets/<sourceId>/），不过 source_id 本身全局唯一，不分区也不会撞。
 */
export function projectWikiRoot(projectId: string): string {
  return join(getConfig().storage.wikiRoot, projectId);
}

export function projectRawRoot(projectId: string): string {
  return join(getConfig().storage.rawRoot, projectId);
}