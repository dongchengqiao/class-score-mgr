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
//        · .pkg：下载 → 交给系统 Installer（shell.openPath），由它申请管理员权限
//        外壳（Electron / 图标 / 菜单 / preload）与业务代码一起换新。
//        不依赖代码签名（Squirrel 的限制因此被绕过），也不需要 App 所在
//        目录可写——权限由系统安装器统一申请，比自行替换 .app 可靠得多。
//   ② 通用增量更新（Windows）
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

const REPO = process.env.GITHUB_REPO || 'dongchengqiao/class-score-mgr';
const GH_PROXY = 'https://gh-proxy.org/';
const API_BASE = 'https://api.github.com';
const TIMEOUT = 15000;
const DOWNLOAD_TIMEOUT = 120000;

// 与 backend/routes/update.js 保持一致：桌面包名里带架构/平台标记
const DESKTOP_TAG = /(?:^|[-_.])(x64|arm64|ia32|universal|win|win32|mac|macos|darwin|linux|desktop)(?:[-_.]|$)/i;

// macOS 整包安装包：class-score-mgr-mac-<版本>-<架构>.pkg
const MAC_ASSET_RE = /^class-score-mgr-mac-[\w.-]+-(x64|arm64|universal)\.pkg$/i;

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
 *   class-score-mgr-mac-<版本>-<架构>.pkg
 *
 * @param {Array} assets
 * @param {object} [opts]
 * @param {string} [opts.arch] 目标架构（默认本机架构）
 * @returns {{name:string,size:number,browser_download_url:string,kind:'pkg',arch:string}|null}
 */
function pickMacAsset(assets, opts = {}) {
  const list = (assets || []).filter(a => MAC_ASSET_RE.test(a.name || ''));
  if (!list.length) return null;

  const arch = opts.arch || currentArch();
  const archOrder = [arch, 'universal', arch === 'arm64' ? 'x64' : 'arm64'];

  for (const wantArch of archOrder) {
    const hit = list.find(a => {
      const m = MAC_ASSET_RE.exec(a.name);
      return m && m[1].toLowerCase() === wantArch;
    });
    if (hit) {
      const m = MAC_ASSET_RE.exec(hit.name);
      return {
        name: hit.name,
        size: hit.size,
        browser_download_url: hit.browser_download_url,
        kind: 'pkg',
        arch: m[1].toLowerCase()
      };
    }
  }
  return null;
}

/**
 * 收集可用的 macOS 安装包
 * @returns {{ pkg: object|null, preferred: object|null }}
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
  const pkg = toItem(pickMacAsset(assets, { arch }));
  return { pkg, preferred: pkg };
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

/** 查询最新发行版，返回 { version, tag, body, asset, macAsset, macPkg, htmlUrl } */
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
    // macOS 整包安装包（.pkg，由系统安装器安装）
    macAsset: macA.preferred,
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
// macOS 整包更新（.pkg）
//
// zip 增量更新只能换「业务代码」（backend/ + public/），App 外壳（Electron
// 版本、图标、菜单、preload 等）永远停在安装时的版本。要在 Mac 上更新整个
// App 只能整包安装，而 Squirrel.Mac（electron-updater）在无代码签名的构建
// 上会拒绝安装，所以这里自己实现：
//
//   下载 .pkg → 交给系统 Installer（shell.openPath）
//   → 由 Installer 申请管理员权限并安装到 /Applications
//
// 为什么不用 .dmg：自行「挂载 dmg → 替换 .app → 改名交换」要求 App 所在
// 目录可写，装在 /Applications 时经常权限不足；而 .pkg 由系统统一提权，
// 成功率更高，也不需要代码签名。
// ============================================================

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

/**
 * 下载并安装新版本（macOS 整包：.pkg，交给系统安装器）
 * @param {object} opts
 * @param {object} opts.release checkLatest() 的返回值
 * @param {(p:number)=>void} [opts.onProgress]
 * @param {(pkgPath:string)=>Promise<any>} opts.openInstaller 交给系统安装器
 * @returns {Promise<{ok:boolean, mode?:'pkg', needsInstaller?:boolean, pkgPath?:string, error?:string}>}
 */
async function applyMacUpdate(opts) {
  const { release, onProgress, openInstaller } = opts;
  const asset = release && (release.macPkg || (release.macAsset && release.macAsset.kind === 'pkg' ? release.macAsset : null));
  if (!asset) return { ok: false, error: '该发行版没有 macOS 安装器包（.pkg）' };
  if (typeof openInstaller !== 'function') {
    return { ok: false, error: '当前环境无法打开安装器' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-mac-update-'));
  let keepFile = false;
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

    // pkg 必须由系统安装器处理（需要管理员权限，不能静默安装）
    await openInstaller(filePath);
    // 安装器打开后仍要读这个文件，不能立刻删
    keepFile = true;
    return { ok: true, mode: 'pkg', needsInstaller: true, pkgPath: filePath };
  } catch (err) {
    return { ok: false, error: err.message || '整包更新失败' };
  } finally {
    if (!keepFile) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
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
  bundlePathFromExec
};
