// units.test.ts 会在 import 阶段锁定数据库路径；必须先切到临时数据目录，
// 再动态加载测试，避免记忆/会话/worklog 写进真实 ~/.paw/paw.db。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataDir = await mkdtemp(path.join(tmpdir(), 'paw-units-data-'));
process.env.PAW_DATA_DIR = dataDir;

try {
  await import('./units.test.js');
} finally {
  await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}
