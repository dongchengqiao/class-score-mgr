// ============================================================
// 桌面版自动更新（跨平台，不依赖 electron-updater）
//
// 为什么不直接用 electron-updater：
//   · macOS 未签名时 Squirrel.Mac 拒绝安装，更新永远停在「下载完成」；
//   · Windows 需要 NSIS 安装包替换整个 App，体积 80MB+；
//   · 业务代码锁在 app.asar（只读），无法像服务器版那样"解压即更新"。
//
// 两条更新路线：
//   ① macOS 整包更新（推荐，默认）
//        · .dmg：下载 → hdiutil 挂载 → ditto 复制 .app → 改名替换当前 App → 重启
//        · .pkg：下载 → 交给系统 Installer（shell.openPath），由它申请管理员权限
//        外壳（Electron / 图标 / 菜单 / preload）与业务代码一起换新，
//        不依赖代码签名（Squirrel 的限制因此被绕过）。
//   ② 通用增量更新（Windows，以及 macOS 无 dmg 时的回退）
//        · 下载服务器版 zip（约 1.3MB）→ 解压到 userData/deployments/app-<版本>-<n>
//        · 切换 .current 指针 → 重启 App 即生效
//
// macOS 整包更新成功后，新 App 内已带最新业务代码，因此会清掉部署指针
// （deployment.reset），让它下次启动从新 App 的种子目录重建。
// ============================================================
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const REPO = process.env.GITHUB_REPO || 'dongchengqiao/class-score-mgr';
const GH_PROXY = 'https://gh-proxy.org/';
const API_BASE = 'https://api.github.com';
const TIMEOUT = 15000;
const DOWNLOAD_TIMEOUT = 120000;

// 与 backend/routes/update.js 保持一致：桌面包名里带架构/平台标记
const DESKTOP_TAG = /(?:^|[-_.])(x64|arm64|ia32|universal|win|win32|mac|macos|darwin|linux|desktop)(?:[-_.]|$)/i;

// macOS 整包安装包：class-score-mgr-mac-<版本>-<架构>.dmg / .pkg
const MAC_ASSET_RE = /^class-score-mgr-mac-[\w.-]+-(x64|arm64|universal)\.(dmg|pkg)$/i;

/** 把 "v1.2.3" 规范化为 "1.2.3" */
function normalizeVersion(tag) {
  return String(tag || '').trim().replace(/^v/i, '');
}

/** 版本比较：a>b → 1，a<b → -1，相等 → 0 */
function compareVersion(a, b) {
  const pa = normalizeVersion(a).split(/[.\-+]/).map(x => parseInt(x, 10) || 0);
  const pb = normalizeVersion(b).split(/[.\-+]/).map(x => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/** 是否是服务器版 zip（排除桌面包） */
function isServerZipName(name) {
  const base = String(name || '');
  if (!/\.zip$/i.test(base)) return false;
  return !DESKTOP_TAG.test(base.replace(/\.zip$/i, ''));
}

/** 在附件里挑选服务器版 zip（精确名优先，其余取体积最小） */
function pickServerAsset(assets) {
  const zips = (assets || []).filter(a => /\.zip$/i.test(a.name || ''));
  const exact = zips.find(a => /^class-score-mgr-[\d.]+\.zip$/i.test(a.name));
  if (exact) return exact;
  return zips
    .filter(a => isServerZipName(a.name))
    .sort((a, b) => (a.size || 0) - (b.size || 0))[0] || null;
}

/** 当前进程架构对应的 electron-builder 架构名 */
function currentArch() {
  if (process.arch === 'arm64') return 'arm64';
  if (process.arch === 'x64') return 'x64';
  return 'universal';
}

/**
 * 在附件里挑选 macOS 整包安装包
 *   class-score-mgr-mac-<版本>-<架构>.dmg / .pkg
 *
 * @param {Array} assets
 * @param {object} [opts]
 * @param {string} [opts.arch]  目标架构（默认本机架构）
 * @param {'dmg'|'pkg'} [opts.prefer] 优先扩展名；不传则 dmg 优先
 * @param {boolean} [opts.exactKind] true 时只接受 prefer 指定的扩展名（另一种返回 null）
 * @returns {{name:string,size:number,browser_download_url:string,kind:'dmg'|'pkg',arch:string}|null}
 */
function pickMacAsset(assets, opts = {}) {
  const list = (assets || []).filter(a => MAC_ASSET_RE.test(a.name || ''));
  if (!list.length) return null;

  const arch = opts.arch || currentArch();
  const archOrder = [arch, 'universal', arch === 'arm64' ? 'x64' : 'arm64'];
  // 默认 prefer dmg；显式要求 pkg 时把 pkg 提到前面
  // exactKind 时只试一种扩展名（用于分别取出 dmg 与 pkg 各自的条目）
  const extOrder = opts.exactKind
    ? [opts.prefer === 'pkg' ? 'pkg' : 'dmg']
    : (opts.prefer === 'pkg' ? ['pkg', 'dmg'] : ['dmg', 'pkg']);

  for (const want of extOrder) {
    for (const wantArch of archOrder) {
      const hit = list.find(a => {
        const m = MAC_ASSET_RE.exec(a.name);
        return m && m[1].toLowerCase() === wantArch && m[2].toLowerCase() === want;
      });
      if (hit) {
        const m = MAC_ASSET_RE.exec(hit.name);
        return {
          name: hit.name,
          size: hit.size,
          browser_download_url: hit.browser_download_url,
          kind: m[2].toLowerCase(),
          arch: m[1].toLowerCase()
        };
      }
    }
  }
  return null;
}

/**
 * 收集可用的 macOS 安装包
 * @returns {{ dmg: object|null, pkg: object|null, preferred: object|null }}
 */
function collectMacAssets(assets, arch) {
  const toItem = a => {
    if (!a) return null;
    return {
      name: a.name,
      size: a.size,
      kind: a.kind,
      arch: a.arch,
      downloadUrl: a.browser_download_url,
      proxyUrl: GH_PROXY + a.browser_download_url
    };
  };
  // exactKind：分别精确取出 dmg / pkg，避免只有一种时另一种误指向同一文件
  const dmg = toItem(pickMacAsset(assets, { arch, prefer: 'dmg', exactKind: true }));
  const pkg = toItem(pickMacAsset(assets, { arch, prefer: 'pkg', exactKind: true }));
  return { dmg, pkg, preferred: dmg || pkg };
}

/** GET JSON（证书链异常时跳过校验重试一次） */
function fetchJson(url, insecure) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = https.request({
      hostname: target.hostname,
      path: target.pathname + target.search,
      method: 'GET',
      timeout: TIMEOUT,
      rejectUnauthorized: !insecure,
      headers: {
        'User-Agent': 'class-score-mgr-desktop-updater',
        Accept: 'application/vnd.github+json'
      }
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = body ? JSON.parse(body) : null; } catch { json = null; }
        if (res.statusCode >= 200 && res.statusCode < 300 && json) resolve({ json });
        else reject(Object.assign(new Error(`GitHub 接口异常（HTTP ${res.statusCode}）`), { status: res.statusCode }));
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', err => {
      const code = err.code || '';
      if (!insecure && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/i.test(code + err.message)) {
        return fetchJson(url, true).then(resolve, reject);
      }
      reject(err);
    });
    req.end();
  });
}

/** 下载到本地（跟随重定向，证书异常时降级重试） */
function downloadFile(url, destPath, onProgress, insecure, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向次数过多'));
    const target = new URL(url);
    const req = https.request({
      hostname: target.hostname,
      path: target.pathname + target.search,
      method: 'GET',
      timeout: DOWNLOAD_TIMEOUT,
      rejectUnauthorized: !insecure,
      headers: { 'User-Agent': 'class-score-mgr-desktop-updater' }
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(downloadFile(next, destPath, onProgress, insecure, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`下载失败（HTTP ${res.statusCode}）`));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let received = 0;
      const out = fs.createWriteStream(destPath);
      res.on('data', chunk => {
        received += chunk.length;
        if (typeof onProgress === 'function' && total) onProgress(received / total);
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(destPath)));
      out.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', err => {
      const code = err.code || '';
      if (!insecure && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/i.test(code + err.message)) {
        return downloadFile(url, destPath, onProgress, true, redirects).then(resolve, reject);
      }
      reject(err);
    });
    req.end();
  });
}

/** 查询最新发行版，返回 { version, tag, body, asset, macAsset, macDmg, macPkg, htmlUrl } */
async function checkLatest(localVersion) {
  const { json } = await fetchJson(`${API_BASE}/repos/${REPO}/releases/latest`);
  const tag = json.tag_name || json.name || '';
  const version = normalizeVersion(tag);
  const assets = json.assets || [];
  const asset = pickServerAsset(assets);
  const macA = collectMacAssets(assets);
  return {
    tag,
    version,
    body: json.body || '',
    htmlUrl: json.html_url || '',
    publishedAt: json.published_at || null,
    asset: asset ? {
      name: asset.name,
      size: asset.size,
      downloadUrl: asset.browser_download_url,
      proxyUrl: GH_PROXY + asset.browser_download_url
    } : null,
    // macOS 整包安装包：dmg 优先（可自动替换 App），pkg 作为兜底（走系统安装器）
    macAsset: macA.preferred,
    macDmg: macA.dmg,
    macPkg: macA.pkg,
    localVersion,
    hasUpdate: compareVersion(version, localVersion) > 0
  };
}

/**
 * 下载并安装新版本（服务器版 zip → 运行时部署目录，增量更新）
 * @param {object} opts
 * @param {object} opts.release checkLatest() 的返回值
 * @param {string} opts.userDataDir Electron userData 目录
 * @param {string} opts.modulesDir App 包内 node_modules（共享依赖来源）
 * @param {(p:number)=>void} [opts.onProgress]
 * @returns {Promise<{ok:boolean, version?:string, dir?:string, name?:string, error?:string}>}
 */
async function applyUpdate(opts) {
  const { release, userDataDir, modulesDir, onProgress } = opts;
  if (!release || !release.asset) {
    return { ok: false, error: '该发行版没有可用的服务器版安装包' };
  }

  const deployment = require('./deployment');
  // 延迟加载：只在真正安装时才需要（纯查询运行时不受依赖缺失影响）
  let AdmZip;
  try {
    AdmZip = require('adm-zip');
  } catch {
    return { ok: false, error: '缺少解压组件 adm-zip，请重新安装 App' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-app-update-'));
  try {
    const zipPath = path.join(tmpDir, release.asset.name);
    const urls = [release.asset.proxyUrl, release.asset.downloadUrl].filter(Boolean);

    let lastErr = null;
    for (const url of urls) {
      try {
        await downloadFile(url, zipPath, onProgress, false);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;

    // 解压到临时目录后交给部署模块（由它校验结构、复制、挂依赖、切换 .current）
    const extractDir = path.join(tmpDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    new AdmZip(zipPath).extractAllTo(extractDir, true);

    const result = deployment.install(userDataDir, extractDir, release.version, modulesDir);
    // 安装成功后只保留当前版本（旧目录记入待删列表，下次启动清理）
    const gc = deployment.gc(userDataDir);
    return { ok: true, version: release.version, dir: result.dir, name: result.name, previous: result.previous, gc };
  } catch (err) {
    return { ok: false, error: err.message || '更新失败' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// ============================================================
// macOS 整包更新（.dmg / .pkg）
//
// zip 增量更新只能换「业务代码」（backend/ + public/），App 外壳（Electron
// 版本、图标、菜单、preload 等）永远停在安装时的版本。要在 Mac 上更新整个
// App，只能替换 .app 包本身，而 Squirrel.Mac（electron-updater）在无代码
// 签名的构建上会拒绝安装，所以这里自己实现：
//
//   .dmg：hdiutil attach → ditto 复制 .app 到临时目录 → detach
//         → 与原 .app 做「改名交换」→ 重启 App
//   .pkg：交给系统 Installer（shell.openPath）处理，由它申请管理员权限
//
// 都不需要签名：dmg 路线只做文件替换，pkg 路线走系统安装器。
// ============================================================

/** 执行外部命令（不经过 shell，避免注入） */
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 180000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || stdout || err.message || '').toString().trim();
        return reject(new Error(`${cmd} 执行失败${msg ? `：${msg}` : ''}`));
      }
      resolve((stdout || '').toString());
    });
  });
}

/** 从可执行文件路径推出 .app 包路径（打包后才有意义） */
function bundlePathFromExec(execPath) {
  // /Applications/班级积分管理.app/Contents/MacOS/班级积分管理
  const macos = path.dirname(execPath);            // .../Contents/MacOS
  const contents = path.dirname(macos);            // .../Contents
  if (path.basename(contents) !== 'Contents') return null;
  const bundle = path.dirname(contents);           // .../班级积分管理.app
  if (!bundle.endsWith('.app')) return null;
  return bundle;
}

/** 目录是否可写（用于判断能否原地替换 .app） */
function isWritableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在挂载点里找到 .app（优先同名） */
function findAppIn(mountPoint, preferName) {
  try {
    const entries = fs.readdirSync(mountPoint, { withFileTypes: true });
    const apps = entries.filter(e => e.isDirectory() && e.name.endsWith('.app'));
    if (!apps.length) return null;
    if (preferName) {
      const same = apps.find(e => e.name === preferName);
      if (same) return path.join(mountPoint, same.name);
    }
    return path.join(mountPoint, apps[0].name);
  } catch {
    return null;
  }
}

/**
 * 用 dmg 整包替换当前 App
 * @param {object} opts
 * @param {string} opts.dmgPath
 * @param {string} opts.targetBundle 当前 .app 路径
 * @param {(ratio:number)=>void} [opts.onProgress] 0~1（复制阶段）
 * @returns {Promise<{ok:boolean, bundle?:string, backup?:string, error?:string}>}
 */
async function installFromDmg(opts) {
  const { dmgPath, targetBundle, onProgress } = opts;
  if (!dmgPath || !fs.existsSync(dmgPath)) return { ok: false, error: '安装包不存在' };
  if (!targetBundle) return { ok: false, error: '无法定位当前 App 位置' };

  const parent = path.dirname(targetBundle);
  if (!isWritableDir(parent)) {
    return { ok: false, error: `没有写入权限：${parent}（请把 App 放到「应用程序」或用户目录后重试）`, needManual: true };
  }

  let mountPoint = null;
  let stagingApp = null;
  const stamp = Date.now();

  try {
    // 1) 挂载（-mountpoint 指定的目录必须已存在）
    mountPoint = path.join(os.tmpdir(), `csm-dmg-${stamp}`);
    fs.mkdirSync(mountPoint, { recursive: true });
    await run('hdiutil', [
      'attach', '-nobrowse', '-noverify', '-quiet',
      '-mountpoint', mountPoint,
      dmgPath
    ]);
    const srcApp = findAppIn(mountPoint, path.basename(targetBundle));
    if (!srcApp) throw new Error('安装包内未找到 App（可能不是有效的 dmg）');

    // 2) 复制到目标目录旁的临时路径（与目标同卷，便于最后一步改名）
    stagingApp = path.join(parent, `.csm-update-${stamp}.app`);
    try { fs.rmSync(stagingApp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    // ditto 保留资源分支与符号链接，是复制 .app 的标准做法
    await run('ditto', [srcApp, stagingApp]);
    if (typeof onProgress === 'function') onProgress(1);

    // 3) 去掉下载带来的隔离属性，避免替换后首次启动被 Gatekeeper 拦
    await run('xattr', ['-dr', 'com.apple.quarantine', stagingApp]).catch(() => { /* 无该属性可忽略 */ });

    // 4) 卸载 dmg（失败不影响后续）
    await detach(mountPoint);
    mountPoint = null;

    // 5) 改名交换：旧 .app → 备份名，新 .app → 正式名
    const backup = path.join(parent, `${path.basename(targetBundle)}.old-${stamp}`);
    fs.renameSync(targetBundle, backup);
    try {
      fs.renameSync(stagingApp, targetBundle);
    } catch (err) {
      // 换名失败要把旧 App 还原，避免用户失去程序
      try { fs.renameSync(backup, targetBundle); } catch { /* 忽略 */ }
      throw err;
    }
    stagingApp = null;
    return { ok: true, bundle: targetBundle, backup };
  } catch (err) {
    if (mountPoint) await detach(mountPoint);
    if (stagingApp) {
      try { fs.rmSync(stagingApp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
    return { ok: false, error: err.message || '整包更新失败', needManual: true };
  }
}

/** 卸载 dmg 挂载点（尽力而为） */
async function detach(mountPoint) {
  try {
    await run('hdiutil', ['detach', mountPoint, '-quiet', '-force']);
  } catch {
    try { await run('hdiutil', ['detach', mountPoint, '-quiet']); } catch { /* 忽略 */ }
  }
}

/**
 * 下载并安装新版本（macOS 整包：.dmg / .pkg）
 * @param {object} opts
 * @param {object} opts.release checkLatest() 的返回值
 * @param {string} opts.targetBundle 当前 .app 路径
 * @param {(p:number)=>void} [opts.onProgress]
 * @param {(pkgPath:string)=>Promise<any>} [opts.openInstaller] pkg 路线交给系统安装器
 * @param {'dmg'|'pkg'} [opts.force] 强制指定安装包类型
 * @returns {Promise<{ok:boolean, mode?:'dmg'|'pkg', bundle?:string, backup?:string, needsInstaller?:boolean, error?:string}>}
 */
async function applyMacUpdate(opts) {
  const { release, targetBundle, onProgress, openInstaller, force } = opts;
  const dmgAsset = release && (release.macDmg || (release.macAsset && release.macAsset.kind === 'dmg' ? release.macAsset : null));
  const pkgAsset = release && (release.macPkg || (release.macAsset && release.macAsset.kind === 'pkg' ? release.macAsset : null));

  const asset = force === 'pkg' ? pkgAsset : (force === 'dmg' ? dmgAsset : (dmgAsset || pkgAsset));
  if (!asset) return { ok: false, error: '该发行版没有 macOS 安装包（.dmg / .pkg）' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-mac-update-'));
  try {
    const filePath = path.join(tmpDir, asset.name);
    const urls = [asset.proxyUrl, asset.downloadUrl].filter(Boolean);
    let lastErr = null;
    for (const url of urls) {
      try {
        await downloadFile(url, filePath, onProgress, false);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;

    if (asset.kind === 'pkg') {
      // pkg 必须由系统安装器处理（需要管理员权限，不能静默安装）
      if (typeof openInstaller !== 'function') {
        return { ok: false, error: '当前环境无法打开安装器' };
      }
      await openInstaller(filePath);
      return { ok: true, mode: 'pkg', needsInstaller: true };
    }

    const result = await installFromDmg({ dmgPath: filePath, targetBundle, onProgress });
    if (!result.ok) return { ok: false, error: result.error, needManual: result.needManual };
    return { ok: true, mode: 'dmg', bundle: result.bundle, backup: result.backup };
  } catch (err) {
    return { ok: false, error: err.message || '整包更新失败' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

module.exports = {
  REPO,
  GH_PROXY,
  normalizeVersion,
  compareVersion,
  isServerZipName,
  pickServerAsset,
  pickMacAsset,
  currentArch,
  checkLatest,
  applyUpdate,
  applyMacUpdate,
  installFromDmg,
  bundlePathFromExec
};
