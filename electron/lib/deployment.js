// ============================================================
// 运行时部署目录（外壳 / 业务分离）
//
// 为什么需要它：
//   macOS 上没有代码签名时，Squirrel.Mac（electron-updater 在 mac 上的实现）
//   无法安装更新；而打包后的业务代码又锁在 App 内的 app.asar 里（只读），
//   没法像服务器版那样「解压 zip 覆盖文件」。
//
// 所以把业务代码（backend/ + public/ + package.json）从 App 包里搬出来，
// 放到用户目录下可写的 deployments/ 里：
//
//   <userData>/deployments/
//     app-1.0.6-1/         ← 当前运行的一份（含 backend/ public/ package.json）
//     app-1.0.7-1/         ← 更新后的新版本
//     .current             ← 文本文件，内容是当前使用的目录名
//     .destroy             ← JSON 数组，记录待删除的旧目录
//
// 更新流程：解压到 app-<新版本>-<n> → 校验 → 改写 .current → 重启 App。
// 旧目录不会立刻删除（Windows 上可能还被占用），下次启动时统一清理。
//
// App 包内的 app/ 目录退化为「种子」：首次启动（或 .current 失效）时复制一份。
// ============================================================
const fs = require('fs');
const path = require('path');

const CURRENT_FILE = '.current';
const DESTROY_FILE = '.destroy';
// 业务目录必须含有的文件，用于判断一份部署是否完整
const REQUIRED_FILES = [
  'package.json',
  'backend/server.js',
  'public/index.html'
];

/** 部署根目录（位于 userData 下） */
function rootDir(userDataDir) {
  return path.join(userDataDir, 'deployments');
}

/** 读取当前使用的目录名（无有效记录时返回 null） */
function readCurrent(userDataDir) {
  try {
    const name = fs.readFileSync(path.join(rootDir(userDataDir), CURRENT_FILE), 'utf-8').trim();
    if (!name) return null;
    if (!isDeploymentDir(userDataDir, name)) return null;
    return name;
  } catch {
    return null;
  }
}

/** 写入当前使用的目录名 */
function writeCurrent(userDataDir, name) {
  fs.mkdirSync(rootDir(userDataDir), { recursive: true });
  fs.writeFileSync(path.join(rootDir(userDataDir), CURRENT_FILE), name + '\n', 'utf-8');
}

/** 部署目录是否结构完整（含必要文件） */
function isDeploymentDir(userDataDir, name) {
  const dir = path.join(rootDir(userDataDir), name);
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return REQUIRED_FILES.every(rel => fs.existsSync(path.join(dir, rel)));
}

/** 列出所有部署目录（按名称排序） */
function listDeployments(userDataDir) {
  try {
    return fs.readdirSync(rootDir(userDataDir), { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
      .sort();
  } catch {
    return [];
  }
}

// ---------------- 待删除列表 ----------------

function readDestroyList(userDataDir) {
  try {
    const raw = fs.readFileSync(path.join(rootDir(userDataDir), DESTROY_FILE), 'utf-8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeDestroyList(userDataDir, names) {
  fs.mkdirSync(rootDir(userDataDir), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir(userDataDir), DESTROY_FILE),
    JSON.stringify(Array.from(new Set(names)), null, 2) + '\n',
    'utf-8'
  );
}

/** 标记某个部署目录待删除 */
function markForDestruction(userDataDir, name) {
  const list = readDestroyList(userDataDir);
  list.push(name);
  writeDestroyList(userDataDir, list);
}

/**
 * 删除所有待删目录（失败则保留记录，下次再试）
 * @returns {{ removed: string[], kept: string[] }}
 */
function cleanup(userDataDir) {
  const names = readDestroyList(userDataDir);
  const current = readCurrent(userDataDir);
  const root = rootDir(userDataDir);
  const removed = [];
  const kept = [];

  for (const name of names) {
    if (name === current) { kept.push(name); continue; }
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      kept.push(name);
    }
  }

  // 顺手清理安装中断留下的 .staging-* 临时目录
  try {
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith('.staging-')) {
        try { fs.rmSync(path.join(root, entry), { recursive: true, force: true }); } catch { /* 忽略 */ }
      }
    }
  } catch { /* 忽略 */ }

  writeDestroyList(userDataDir, kept);
  return { removed, kept };
}

// ---------------- 安装 ----------------

/** 递归复制目录（读写字节，兼容 asar 内的只读文件） */
function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === '__MACOSX') continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(from, to);
    } else if (entry.isSymbolicLink()) {
      // 打包后 node_modules/.bin 里常有软链，跳过即可（运行时不需要）
      try {
        const real = fs.realpathSync(from);
        if (fs.statSync(real).isFile()) fs.writeFileSync(to, fs.readFileSync(real));
      } catch { /* 坏链或指向目录，忽略 */ }
    } else if (entry.isFile()) {
      fs.writeFileSync(to, fs.readFileSync(from));
    }
  }
}

/** 处理 zip 解压出来的单层包装目录 */
function unwrap(extractedDir) {
  const entries = fs.readdirSync(extractedDir, { withFileTypes: true })
    .filter(e => !e.name.startsWith('__MACOSX') && e.name !== '.DS_Store');
  if (entries.length === 1 && entries[0].isDirectory()) {
    return path.join(extractedDir, entries[0].name);
  }
  return extractedDir;
}

/**
 * 准备一份共享依赖目录（deployments/.shared/node_modules）
 * 只复制一次，之后每个部署目录用软链指过来，节省磁盘也加快安装。
 * @param {string} userDataDir
 * @param {string} sourceDir 依赖来源（App 包内的 node_modules）
 * @returns {string|null} 共享依赖目录
 */
function ensureSharedModules(userDataDir, sourceDir) {
  const shared = path.join(rootDir(userDataDir), '.shared', 'node_modules');
  if (fs.existsSync(path.join(shared, 'express'))) return shared;
  if (!sourceDir || !fs.existsSync(sourceDir)) return null;

  try {
    if (fs.existsSync(shared)) fs.rmSync(path.join(rootDir(userDataDir), '.shared'), { recursive: true, force: true });
    copyDir(sourceDir, shared);
    return fs.existsSync(path.join(shared, 'express')) ? shared : null;
  } catch {
    return null;
  }
}

/**
 * 在部署目录下挂上 node_modules
 * 优先用软链（Windows 用 junction，无需管理员权限），失败则退化为复制。
 * @param {string} depDir 部署目录
 * @param {string} sharedDir 共享依赖目录
 */
function linkModules(depDir, sharedDir) {
  const dest = path.join(depDir, 'node_modules');
  if (fs.existsSync(path.join(dest, 'express'))) return dest;

  if (fs.existsSync(dest)) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  if (sharedDir) {
    try {
      // Windows 上只支持 junction（绝对路径、目录），mac/linux 用相对软链
      if (process.platform === 'win32') {
        fs.symlinkSync(sharedDir, dest, 'junction');
      } else {
        fs.symlinkSync(path.join('..', '.shared', 'node_modules'), dest, 'dir');
      }
      if (fs.existsSync(path.join(dest, 'express'))) return dest;
    } catch { /* 退化为复制 */ }
    try {
      copyDir(sharedDir, dest);
      return dest;
    } catch { /* 忽略 */ }
  }
  return null;
}

/** 生成一个不重复的部署目录名：app-<版本>-<序号> */
function nextDeploymentName(userDataDir, version) {
  const ver = String(version || '0.0.0').replace(/[^\d.]/g, '') || '0.0.0';
  const base = `app-${ver}`;
  let n = 1;
  const used = new Set(listDeployments(userDataDir));
  while (used.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** 清理不再被使用的旧目录（安装完成后调用；失败则留到下次启动） */
function gc(userDataDir) {
  const list = listDeployments(userDataDir);
  const current = readCurrent(userDataDir);
  const stale = list.filter(name => name !== current);
  if (!stale.length) return { removed: [], kept: [] };
  // 只保留当前版本，其余标记待删（Windows 上可能仍被占用，下次启动再删）
  writeDestroyList(userDataDir, stale);
  return cleanup(userDataDir);
}

/** 挂载依赖（内部用） */
function attachModules(userDataDir, depDir, sourceModulesDir) {
  const shared = ensureSharedModules(userDataDir, sourceModulesDir);
  linkModules(depDir, shared);
}

/**
 * 取得当前应该运行的业务目录
 *   1) .current 指向的目录完整 → 直接用
 *   2) 否则从 App 包内的种子目录新建一份
 * @param {string} userDataDir
 * @param {string} seedDir App 包内的 app/ 目录（只读，可能在 asar 内）
 * @param {string} version 当前版本号
 * @param {string} sourceModulesDir App 包内的 node_modules
 * @returns {{ dir: string, name: string, created: boolean }}
 */
function ensureActive(userDataDir, seedDir, version, sourceModulesDir) {
  const current = readCurrent(userDataDir);
  if (current) {
    const dir = path.join(rootDir(userDataDir), current);
    // 老版本迁移上来时可能还没有依赖，补挂一次
    attachModules(userDataDir, dir, sourceModulesDir);
    return { dir, name: current, created: false };
  }

  const name = nextDeploymentName(userDataDir, version);
  const dest = path.join(rootDir(userDataDir), name);
  try {
    copyDir(seedDir, dest);
    attachModules(userDataDir, dest, sourceModulesDir);
    if (!isDeploymentDir(userDataDir, name)) {
      throw new Error(`内置业务目录不完整（缺少 ${REQUIRED_FILES.join('、')}）`);
    }
  } catch (err) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* 忽略 */ }
    throw err;
  }

  writeCurrent(userDataDir, name);
  return { dir: dest, name, created: true };
}

/**
 * 从已解压的目录安装一个新版本并切换为当前版本
 * @param {string} userDataDir
 * @param {string} extractedDir 已解压好的目录（可能是单层包装目录）
 * @param {string} version 新版本号
 * @param {string} sourceModulesDir App 包内的 node_modules（作为共享依赖来源）
 * @returns {{ dir: string, name: string, previous: string|null }}
 */
function install(userDataDir, extractedDir, version, sourceModulesDir) {
  const src = unwrap(extractedDir);
  // 结构校验：必须是服务器版安装包（含后端入口）
  if (!fs.existsSync(path.join(src, 'backend', 'server.js')) &&
      !fs.existsSync(path.join(src, 'server.js'))) {
    throw new Error('安装包结构异常（未找到 backend/server.js，可能不是服务器版安装包）');
  }

  const previous = readCurrent(userDataDir);
  const name = nextDeploymentName(userDataDir, version);
  const dest = path.join(rootDir(userDataDir), name);

  try {
    copyDir(src, dest);
    attachModules(userDataDir, dest, sourceModulesDir);
    if (!isDeploymentDir(userDataDir, name)) {
      throw new Error(`新版本目录不完整（缺少 ${REQUIRED_FILES.join('、')}）`);
    }
  } catch (err) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* 忽略 */ }
    throw err;
  }

  writeCurrent(userDataDir, name);
  if (previous && previous !== name) markForDestruction(userDataDir, previous);
  return { dir: dest, name, previous };
}

/**
 * 重置为「下次启动从 App 包内种子重建」
 * 用于 macOS 整包更新（.pkg 安装器替换了整个 App）：新 App 里带的是最新业务代码，
 * 但 .current 仍指向旧部署目录，必须清掉指针让新种子生效。
 * @param {string} userDataDir
 * @returns {{ cleared: string|null, destroyed: string[] }}
 */
function reset(userDataDir) {
  const current = readCurrent(userDataDir);
  const cleared = current;
  if (current) {
    markForDestruction(userDataDir, current);
    try { fs.unlinkSync(path.join(rootDir(userDataDir), CURRENT_FILE)); } catch { /* 忽略 */ }
  }
  return { cleared, destroyed: readDestroyList(userDataDir) };
}

module.exports = {
  rootDir,
  readCurrent,
  writeCurrent,
  isDeploymentDir,
  listDeployments,
  readDestroyList,
  cleanup,
  gc,
  reset,
  ensureSharedModules,
  ensureActive,
  install,
  nextDeploymentName,
  REQUIRED_FILES
};
