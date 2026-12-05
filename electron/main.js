// ============================================================
// 班级积分管理 · 桌面版主进程（Electron）
//
// 两种运行方式：
//   1. 离线模式：App 内部启动后端服务，数据保存在本机 App 数据目录
//   2. 连接模式：同样启动本机「外壳服务」提供界面，但把
//      /api、/uploads、/ws 转发到教室里已有的服务器
//
// 两种模式都加载本机地址，因此界面始终与 App 版本一致，
// 且切换运行方式无需重启 App（只切换代理目标）。
//
// 首次启动会展示运行方式选择页（connect.html），选择后记住配置，
// 以后可直接进入，也可通过菜单「运行方式 → 切换运行方式」重新选择。
// ============================================================
const { app, BrowserWindow, Menu, dialog, shell, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');

// 单实例：重复启动时聚焦已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Windows 任务栏/通知使用的应用标识
  app.setAppUserModelId('com.dongchengqiao.classscore');
}

// App 包内的业务「种子」目录（含 backend/ 与 public/，打包后在只读的 asar 里）
// 首次启动会复制一份到 userData/deployments 下，之后所有读写都发生在那里，
// 这样 macOS 即使没有代码签名也能增量更新（详见 lib/deployment.js）。
const SEED_APP_DIR = path.join(__dirname, 'app');
const SEED_MODULES_DIR = path.join(__dirname, 'node_modules');
// 实际运行使用的业务目录：initDeployment() 之后指向可写的部署目录
let appDir = SEED_APP_DIR;
// 配置保存在用户目录，卸载/升级都不会丢
const CONFIG_FILE = path.join(app.getPath('userData'), 'desktop-config.json');

let mainWindow = null;
let localPort = null;
let serverStarted = false;
let showingChooser = false;
// 当前模式：'offline' | 'remote'
let currentMode = null;

/** 读取桌面版配置 */
function readConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object') return null;
    if (!Array.isArray(cfg.servers)) cfg.servers = [];
    if (cfg.mode === 'offline' || cfg.mode === 'remote') return cfg;
  } catch { /* 首次启动没有配置文件 */ }
  return null;
}

/** 保存桌面版配置 */
function writeConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
  } catch (err) {
    console.error('保存桌面版配置失败:', err.message);
  }
}

/** 生成一个不重复的服务器 id */
function nextServerId(servers) {
  let n = 1;
  const used = new Set((servers || []).map(s => s.id));
  while (used.has(`s${n}`)) n++;
  return `s${n}`;
}

/** 新增或更新服务器条目（规范化后同 url 视为同一条） */
function upsertServer({ id, name, url }) {
  const cfg = readConfig() || { servers: [] };
  const servers = cfg.servers || [];
  const target = normalizeServerUrl(url);   // 统一为 ws:// 形式
  if (!target) return null;
  // 旧配置里可能存在 http:// 写法的同一条目，按规范化结果比对
  const same = s => normalizeServerUrl(s.url) === target;
  let entry = id ? servers.find(s => s.id === id) : servers.find(same);
  if (entry) {
    entry.name = name || entry.name;
    entry.url = target;
  } else {
    entry = { id: nextServerId(servers), name: name || target, url: target };
    servers.push(entry);
  }
  cfg.servers = servers;
  writeConfig(cfg);
  return entry;
}

/** 删除服务器条目 */
function removeServer(id) {
  const cfg = readConfig() || { servers: [] };
  cfg.servers = (cfg.servers || []).filter(s => s.id !== id);
  if (cfg.activeServerId === id) cfg.activeServerId = null;
  writeConfig(cfg);
  return cfg.servers;
}

/** 检查端口是否可用 */
function isPortFree(port) {
  return new Promise(resolve => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, '127.0.0.1');
  });
}

/** 从起始端口开始找一个可用端口 */
async function findFreePort(start) {
  for (let port = start; port < start + 30; port++) {
    if (await isPortFree(port)) return port;
  }
  return start;
}

/** 探测本地服务是否已就绪 */
function checkHealth(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1200 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** 本地服务地址 */
function localUrl(port) {
  return `http://127.0.0.1:${port}/`;
}

/**
 * 启动内嵌后端服务（在当前主进程中运行）
 * 数据目录放在 userData 下，保证打包后依然可写。
 * 连接模式下同样启动本机服务：它只提供界面，接口转发到远程服务器。
 */
async function startLocalServer() {
  if (serverStarted) return localPort;

  const dataDir = path.join(app.getPath('userData'), 'data');
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  localPort = await findFreePort(4000);

  process.env.CSM_DATA_DIR = dataDir;
  process.env.CSM_LOG_DIR = logDir;
  process.env.CSM_UPLOADS_DIR = path.join(dataDir, 'uploads');
  // 业务目录在 userData/deployments 下（可写），更新时整体切换
  process.env.CSM_APP_ROOT = appDir;
  process.env.CSM_DESKTOP = '1';
  process.env.CSM_CONFIG_FILE = CONFIG_FILE;
  process.env.PORT = String(localPort);

  // 连接模式：启动时就把代理目标指向远程服务器
  const cfg = readConfig();
  if (cfg && cfg.mode === 'remote') {
    const url = resolveRemoteUrl(cfg);
    if (url) process.env.CSM_REMOTE_URL = url;
    else delete process.env.CSM_REMOTE_URL;
  } else {
    delete process.env.CSM_REMOTE_URL;
  }

  // 服务原地重启（切换端口）后，把窗口指向新端口
  global.__CSM_DESKTOP_ON_RESTART = port => {
    localPort = port;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(localUrl(port)).catch(() => { /* 忽略瞬时失败 */ });
    }
  };

  try {
    require(path.join(appDir, 'backend', 'server.js'));
    serverStarted = true;
    console.log(`[desktop] 本地服务已启动，端口 ${localPort}，业务目录 ${appDir}，数据目录 ${dataDir}`);
  } catch (err) {
    console.error('[desktop] 启动本地服务失败:', err);
    dialog.showErrorBox('启动失败', `内置服务无法启动：${err.message}\n\n可尝试「切换运行模式」连接已有服务器。`);
    throw err;
  }

  // 等待端口就绪
  for (let i = 0; i < 60; i++) {
    if (await checkHealth(localPort)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  return localPort;
}

/** 加载地址（失败自动重试，等待服务起来） */
async function loadWithRetry(win, url, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try {
      await win.loadURL(url);
      return true;
    } catch (err) {
      await new Promise(r => setTimeout(r, 400));
    }
  }
  return false;
}

/**
 * 规范化用户输入的服务器地址
 *
 * 客户端的连接方式统一用 ws:// 表示（服务器在同一端口上同时提供
 * HTTP 与 WebSocket，`ws://host:4000` 与 `http://host:4000` 是同一台机器）。
 * 无论用户填的是 ws:// / wss:// / http:// / https:// 还是裸的 host:port，
 * 一律规范化为 `ws://host:port` 形式返回，用于标题栏、配置文件与列表展示；
 * 内部的 HTTP 转发地址由 backend/lib/remote-proxy 再派生。
 */
function normalizeServerUrl(input) {
  let url = String(input || '').trim();
  if (!url) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'http://' + url;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) return null;
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:' &&
        protocol !== 'ws:' && protocol !== 'wss:') return null;
    // 缺省端口时补 4000（系统默认端口）
    const port = parsed.port || '4000';
    const secure = protocol === 'https:' || protocol === 'wss:';
    // Node 的 URL.hostname 对 IPv6 已带方括号（如 "[::1]"），不能再包一层
    const host = parsed.hostname;
    return `${secure ? 'wss:' : 'ws:'}//${host}:${port}`;
  } catch {
    return null;
  }
}

/** 创建主窗口 */
function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#f6f7fb',
    title: '班级积分管理',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  win.once('ready-to-show', () => win.show());

  // 外部链接用系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow = win;
  return win;
}

/** 从配置里解析出远程服务器地址（优先 activeServerId，其次 serverUrl） */
function resolveRemoteUrl(cfg) {
  if (!cfg) return null;
  const servers = cfg.servers || [];
  if (cfg.activeServerId) {
    const found = servers.find(s => s.id === cfg.activeServerId);
    if (found) return normalizeServerUrl(found.url);
  }
  if (cfg.serverUrl) return normalizeServerUrl(cfg.serverUrl);
  if (servers.length) return normalizeServerUrl(servers[0].url);
  return null;
}

/** 取得后端进程内的远程代理模块（后端与主进程同进程，可直接 require） */
function getProxy() {
  try {
    return require(path.join(appDir, 'backend', 'lib', 'remote-proxy'));
  } catch (err) {
    console.error('加载远程代理模块失败:', err.message);
    return null;
  }
}

/**
 * 初始化业务部署目录（必须在启动后端之前调用）
 *   1) 清理上次更新遗留的旧版本目录
 *   2) 取当前版本目录；没有则从 App 包内的种子目录复制一份
 * 失败时退回 App 包内目录（只读，无法增量更新，但 App 仍可正常使用）
 */
function initDeployment() {
  const userDataDir = app.getPath('userData');
  try {
    const deployment = require('./lib/deployment');
    const gc = deployment.cleanup(userDataDir);
    if (gc.removed.length) console.log(`[desktop] 已清理旧版本目录：${gc.removed.join('、')}`);
    if (gc.kept.length) console.log(`[desktop] 旧版本目录暂被占用，下次启动再清理：${gc.kept.join('、')}`);

    const active = deployment.ensureActive(userDataDir, SEED_APP_DIR, app.getVersion(), SEED_MODULES_DIR);
    appDir = active.dir;
    console.log(`[desktop] 业务目录：${active.name}${active.created ? '（首次创建）' : ''} → ${appDir}`);
  } catch (err) {
    console.error('[desktop] 初始化业务目录失败，回退到 App 内置目录:', err.message);
    appDir = SEED_APP_DIR;
  }
}

/**
 * 清理整包更新（.dmg）留下的临时文件
 *   替换 .app 时会把旧包改名成 `<App>.app.old-<时间戳>`，
 *   以及可能残留的 `.csm-update-<时间戳>.app`（复制中断）。
 *   这些都在 .app 同级目录，只在启动时清理一次。
 */
function cleanupBundleBackups() {
  if (process.platform !== 'darwin') return;
  const bundle = currentBundlePath();
  if (!bundle) return;
  const parent = path.dirname(bundle);
  const base = path.basename(bundle);
  try {
    for (const name of fs.readdirSync(parent)) {
      const isBackup = name.startsWith(`${base}.old-`);
      const isStaging = name.startsWith('.csm-update-');
      if (!isBackup && !isStaging) continue;
      try {
        fs.rmSync(path.join(parent, name), { recursive: true, force: true });
      } catch { /* 被占用则留到下次 */ }
    }
  } catch { /* 无权限或目录不存在，忽略 */ }
}

/**
 * 取得当前业务版本号（部署目录里的 package.json）
 * 增量更新只换业务代码，App 外壳版本不变，所以对用户显示业务版本。
 */
function getRuntimeVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8'));
    if (pkg && pkg.version) return pkg.version;
  } catch { /* 回退到外壳版本 */ }
  return app.getVersion();
}

/**
 * 应用运行方式（运行时切换，无需重启 App）
 * @param {{mode:'offline'|'remote', serverId?:string, serverUrl?:string}} cfg
 */
async function applyMode(cfg) {
  const win = mainWindow;
  if (!win) return { ok: false, error: '窗口不存在' };

  const port = await startLocalServer();
  const proxy = getProxy();
  if (!proxy) return { ok: false, error: '远程代理模块不可用' };

  if (cfg.mode === 'remote') {
    let url = cfg.serverUrl ? normalizeServerUrl(cfg.serverUrl) : null;
    if (!url && cfg.serverId) {
      const found = (readConfig()?.servers || []).find(s => s.id === cfg.serverId);
      if (found) url = normalizeServerUrl(found.url);
    }
    if (!url) return { ok: false, error: '服务器地址无效' };

    // 以 ws:// 握手为主做连通性探测（失败自动退回 HTTP 健康检查）
    const result = await proxy.probe(url);
    if (!result.ok) return { ok: false, error: `无法连接 ${url}，请检查地址与服务状态` };

    proxy.setTarget(url);
    currentMode = 'remote';
    win.setTitle(`班级积分管理（${url}）`);
  } else {
    proxy.setTarget(null);
    currentMode = 'offline';
    win.setTitle('班级积分管理（离线）');
  }

  // 重新加载页面，让前端按新的数据源重新拉取
  await loadWithRetry(win, localUrl(port));
  return { ok: true, mode: currentMode };
}

/** 展示模式选择页 */
async function showChooser(win) {
  showingChooser = true;
  // 注意：不清空 currentMode，否则菜单里的「运行方式」单选状态会丢失
  try {
    await win.loadFile(path.join(__dirname, 'connect.html'));
  } catch (err) {
    console.error('加载模式选择页失败:', err);
  }
  win.setTitle('班级积分管理 · 选择运行方式');
  showingChooser = false;
}

/**
 * 按配置进入主界面
 * 两种模式都加载本机地址：离线模式数据在本机，连接模式接口转发到远程。
 */
async function enterMode(win, cfg) {
  currentMode = cfg.mode;
  const port = await startLocalServer();

  // 服务可能早已启动（例如从选择页返回），这里再同步一次代理目标
  const proxy = getProxy();
  if (cfg.mode === 'remote') {
    const url = resolveRemoteUrl(cfg);
    if (!url) return { ok: false, error: '服务器地址无效' };
    if (proxy) proxy.setTarget(url);
    win.setTitle(`班级积分管理（${url}）`);
  } else {
    if (proxy) proxy.setTarget(null);
    win.setTitle('班级积分管理（离线）');
  }

  const ok = await loadWithRetry(win, localUrl(port));
  if (!ok) {
    dialog.showErrorBox('无法打开页面', '内置服务未能及时就绪，请尝试切换运行方式或重启 App。');
    return { ok: false, error: '内置服务未就绪' };
  }
  return { ok: true, mode: cfg.mode, url: localUrl(port) };
}

// ============================================================
// 自动更新（App 版）
//
// 不再整包替换 App（80MB+，且 macOS 无签名时 Squirrel 装不上），
// 改为「增量更新运行时目录」：
//   下载服务器版 zip（约 1.3MB）→ 解压到 userData/deployments/app-<版本>-<n>
//   → 切换 .current → 重启 App。
// Windows / macOS 走同一条路径，详见 lib/app-updater.js 与 lib/deployment.js。
// ============================================================
// 更新进行中（避免重复点击）
let updateBusy = false;

/** 能否做增量更新：业务目录必须是可写的部署目录，而不是 App 包内的只读目录 */
function canIncrementalUpdate() {
  return appDir !== SEED_APP_DIR;
}

/**
 * 检查并更新（交互式，所有提示都用对话框）
 * @param {{silent?: boolean}} [opts] silent=true 时无更新不弹窗
 */
async function checkUpdate(opts = {}) {
  if (!app.isPackaged) {
    dialog.showMessageBox({
      type: 'info',
      title: '检查更新',
      message: '开发模式不检查更新',
      detail: '打包后的 App 才会从 GitHub Releases 获取最新版本。'
    });
    return { ok: false, reason: 'dev' };
  }

  if (updateBusy) {
    dialog.showMessageBox({ type: 'info', title: '检查更新', message: '正在更新中，请稍候' });
    return { ok: false, reason: 'busy' };
  }

  let appUpdater;
  try {
    appUpdater = require('./lib/app-updater');
  } catch (err) {
    dialog.showErrorBox('检查更新失败', `更新组件加载失败：${err.message}`);
    return { ok: false, reason: 'no-updater' };
  }

  const localVersion = getRuntimeVersion();
  let release;
  try {
    release = await appUpdater.checkLatest(localVersion);
  } catch (err) {
    dialog.showMessageBox({
      type: 'error',
      title: '检查更新失败',
      message: '无法连接 GitHub',
      detail: (err && err.message) || '请检查网络后重试'
    });
    return { ok: false, reason: 'network' };
  }

  if (!release.hasUpdate) {
    if (!opts.silent) {
      dialog.showMessageBox({
        type: 'info',
        title: '检查更新',
        message: '已是最新版本',
        detail: `当前版本 v${localVersion}`
      });
    }
    return { ok: true, upToDate: true, version: localVersion };
  }

  // macOS：优先用 .dmg / .pkg 整包更新（外壳 + 业务代码一起换新）
  if (process.platform === 'darwin' && release.macAsset && release.macAsset.kind === 'dmg') {
    return await checkUpdateMacDmg(appUpdater, release, localVersion, opts);
  }
  if (process.platform === 'darwin' && release.macAsset && release.macAsset.kind === 'pkg') {
    return await checkUpdateMacPkg(appUpdater, release, localVersion, opts);
  }

  if (!release.asset) {
    dialog.showMessageBox({
      type: 'warning',
      title: '发现新版本',
      message: `发现新版本 v${release.version}`,
      detail: '该发行版没有可自动更新的安装包，请到项目主页手动下载。',
      buttons: ['打开发布页', '关闭'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response === 0 && release.htmlUrl) shell.openExternal(release.htmlUrl);
    });
    return { ok: false, reason: 'no-asset', release };
  }

  if (!canIncrementalUpdate()) {
    dialog.showMessageBox({
      type: 'info',
      title: '发现新版本',
      message: `发现新版本 v${release.version}`,
      detail:
        '当前 App 仍在用安装包内的只读程序目录，无法增量更新。\n\n' +
        '请到项目主页下载最新的安装包（覆盖安装即可，数据不会丢失）。',
      buttons: ['打开发布页', '关闭'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response === 0) shell.openExternal(release.htmlUrl || `https://github.com/${appUpdater.REPO}/releases/latest`);
    });
    return { ok: false, reason: 'readonly', release };
  }

  const sizeMB = release.asset.size ? (release.asset.size / 1048576).toFixed(1) : '?';
  const confirm = await dialog.showMessageBox({
    type: 'question',
    title: '发现新版本',
    message: `发现新版本 v${release.version}`,
    detail:
      `将下载 ${release.asset.name}（约 ${sizeMB} MB）并安装到本机。\n` +
      '更新只替换程序文件，班级与学生数据不受影响。\n\n是否现在更新？',
    buttons: ['立即更新', '稍后'],
    defaultId: 0,
    cancelId: 1
  });
  if (confirm.response !== 0) return { ok: false, reason: 'cancelled', release };

  updateBusy = true;
  let lastPercent = -10;
  try {
    const result = await appUpdater.applyUpdate({
      release,
      userDataDir: app.getPath('userData'),
      modulesDir: SEED_MODULES_DIR,
      onProgress: ratio => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const percent = Math.round((ratio || 0) * 100);
        mainWindow.setProgressBar(ratio || 0);
        if (percent >= lastPercent + 10 || percent >= 100) {
          lastPercent = percent;
          mainWindow.setTitle(`班级积分管理 · 下载更新 ${percent}%`);
        }
      }
    });

    if (!result.ok) {
      dialog.showMessageBox({
        type: 'error',
        title: '更新失败',
        message: `更新到 v${release.version} 失败`,
        detail: (result.error || '未知错误') + '\n\n可到项目主页手动下载最新安装包。',
        buttons: ['打开发布页', '关闭'],
        defaultId: 0,
        cancelId: 1
      }).then(({ response }) => {
        if (response === 0) shell.openExternal(release.htmlUrl || `https://github.com/${appUpdater.REPO}/releases/latest`);
      });
      return { ok: false, reason: 'apply-failed', error: result.error };
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1);
      mainWindow.setTitle('班级积分管理');
    }

    const restart = await dialog.showMessageBox({
      type: 'question',
      title: '更新完成',
      message: `已更新到 v${release.version}`,
      detail: '重启 App 后新版本才会生效，是否现在重启？',
      buttons: ['立即重启', '稍后手动重启'],
      defaultId: 0,
      cancelId: 1
    });

    if (restart.response === 0) {
      relaunchApp();
    }
    return { ok: true, version: release.version, dir: result.dir, needsRestart: true };
  } catch (err) {
    dialog.showErrorBox('更新失败', (err && err.message) || '未知错误');
    return { ok: false, reason: 'apply-failed', error: err && err.message };
  } finally {
    updateBusy = false;
  }
}

/** 重启 App（新版本目录在启动时自动生效） */
function relaunchApp() {
  app.relaunch();
  app.exit(0);
}

/** 当前 App 的 .app 包路径（不在 .app 内时返回 null） */
function currentBundlePath() {
  try {
    const { bundlePathFromExec } = require('./lib/app-updater');
    return bundlePathFromExec(process.execPath);
  } catch {
    return null;
  }
}

/** 更新下载进度回调 */
function makeProgressHandler() {
  let lastPercent = -10;
  return {
    onProgress: ratio => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const percent = Math.round((ratio || 0) * 100);
      mainWindow.setProgressBar(ratio || 0);
      if (percent >= lastPercent + 10 || percent >= 100) {
        lastPercent = percent;
        mainWindow.setTitle(`班级积分管理 · 下载更新 ${percent}%`);
      }
    }
  };
}

/** 恢复窗口标题与进度条 */
function clearUpdateProgress() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setProgressBar(-1);
    mainWindow.setTitle('班级积分管理');
  }
}

/**
 * macOS 整包更新（.dmg）
 *   下载 dmg → 挂载 → 用新 .app 替换当前 .app → 重启
 * @returns {Promise<object>}
 */
async function checkUpdateMacDmg(appUpdater, release, localVersion, opts) {
  const asset = release.macAsset;
  const bundle = currentBundlePath();
  if (!bundle) {
    dialog.showMessageBox({
      type: 'info',
      title: '发现新版本',
      message: `发现新版本 v${release.version}`,
      detail: '当前不在 .app 包内运行，无法自动整包更新，请手动下载安装包。',
      buttons: ['打开发布页', '关闭'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response === 0) shell.openExternal(release.htmlUrl || `https://github.com/${appUpdater.REPO}/releases/latest`);
    });
    return { ok: false, reason: 'no-bundle', release };
  }

  const sizeMB = asset.size ? (asset.size / 1048576).toFixed(1) : '?';
  const detail =
    `将通过 ${asset.name}（约 ${sizeMB} MB）整包更新到 v${release.version}。\n` +
    '整个 App（含程序与业务代码）都会替换为新版本，班级与学生数据不受影响。\n' +
    `安装位置：${bundle}\n\n是否现在更新？`;

  const confirm = await dialog.showMessageBox({
    type: 'question',
    title: '发现新版本',
    message: `发现新版本 v${release.version}`,
    detail,
    buttons: ['立即更新', '稍后'],
    defaultId: 0,
    cancelId: 1
  });
  if (confirm.response !== 0) return { ok: false, reason: 'cancelled', release };

  updateBusy = true;
  const progress = makeProgressHandler();
  try {
    const result = await appUpdater.applyMacUpdate({
      release,
      targetBundle: bundle,
      onProgress: progress.onProgress
    });

    if (!result.ok) {
      // dmg 替换失败但有 .pkg 时，自动改用系统安装器兜底
      if (release.macPkg) {
        clearUpdateProgress();
        const fallback = await dialog.showMessageBox({
          type: 'warning',
          title: '整包替换失败',
          message: `用 .dmg 更新到 v${release.version} 失败`,
          detail: (result.error || '未知错误') +
            '\n\n可以改用系统安装器（.pkg）安装，需要输入管理员密码。是否继续？',
          buttons: ['改用安装器', '打开发布页', '取消'],
          defaultId: 0,
          cancelId: 2
        });
        if (fallback.response === 0) {
          return await checkUpdateMacPkg(appUpdater, release, localVersion, opts);
        }
        if (fallback.response === 1) {
          shell.openExternal(release.htmlUrl || `https://github.com/${appUpdater.REPO}/releases/latest`);
        }
        return { ok: false, reason: 'apply-failed', error: result.error };
      }

      dialog.showMessageBox({
        type: 'error',
        title: '更新失败',
        message: `整包更新到 v${release.version} 失败`,
        detail: (result.error || '未知错误') +
          '\n\n可到项目主页手动下载 .dmg 安装包覆盖安装（数据不会丢失）。',
        buttons: ['打开发布页', '关闭'],
        defaultId: 0,
        cancelId: 1
      }).then(({ response }) => {
        if (response === 0) shell.openExternal(release.htmlUrl || `https://github.com/${appUpdater.REPO}/releases/latest`);
      });
      return { ok: false, reason: 'apply-failed', error: result.error };
    }

    clearUpdateProgress();
    // 新 App 内已带最新业务代码，清掉部署指针让下次启动重建
    try {
      require('./lib/deployment').reset(app.getPath('userData'));
    } catch { /* 忽略 */ }

    const restart = await dialog.showMessageBox({
      type: 'question',
      title: '更新完成',
      message: `已更新到 v${release.version}`,
      detail: '重启 App 后新版本才会生效，是否现在重启？',
      buttons: ['立即重启', '稍后手动重启'],
      defaultId: 0,
      cancelId: 1
    });
    if (restart.response === 0) relaunchApp();
    return { ok: true, version: release.version, mode: 'dmg', bundle: result.bundle, needsRestart: true };
  } catch (err) {
    dialog.showErrorBox('更新失败', (err && err.message) || '未知错误');
    return { ok: false, reason: 'apply-failed', error: err && err.message };
  } finally {
    updateBusy = false;
    clearUpdateProgress();
  }
}

/**
 * macOS 整包更新（.pkg 兜底）
 *   dmg 不可用时（例如只发布了 pkg，或替换 .app 失败）改走系统安装器，
 *   由 Installer 申请管理员权限完成安装。
 */
async function checkUpdateMacPkg(appUpdater, release, localVersion, opts) {
  const asset = release.macPkg || release.macAsset;
  if (!asset) {
    return { ok: false, reason: 'no-asset', release };
  }
  const sizeMB = asset.size ? (asset.size / 1048576).toFixed(1) : '?';
  const confirm = await dialog.showMessageBox({
    type: 'question',
    title: '发现新版本',
    message: `发现新版本 v${release.version}`,
    detail:
      `将通过安装器包 ${asset.name}（约 ${sizeMB} MB）更新。\n` +
      '点击「下载并安装」后会打开系统安装器，按提示输入管理员密码即可完成更新。\n' +
      '班级与学生数据不受影响。\n\n是否现在更新？',
    buttons: ['下载并安装', '稍后'],
    defaultId: 0,
    cancelId: 1
  });
  if (confirm.response !== 0) return { ok: false, reason: 'cancelled', release };

  updateBusy = true;
  const progress = makeProgressHandler();
  try {
    const result = await appUpdater.applyMacUpdate({
      release,
      targetBundle: currentBundlePath(),
      onProgress: progress.onProgress,
      force: 'pkg',                                 // 明确走安装器包，不会又选回 dmg
      openInstaller: async pkgPath => shell.openPath(pkgPath)
    });

    if (!result.ok) {
      dialog.showErrorBox('更新失败', (result.error || '未知错误') +
        '\n\n可到项目主页手动下载 .pkg 安装包。');
      return { ok: false, reason: 'apply-failed', error: result.error };
    }

    clearUpdateProgress();
    // pkg 由系统安装器接管，这里只提示用户稍后重启
    // 先把部署指针清掉：新 App 安装后自带最新业务代码，下次启动会从新种子重建
    try {
      require('./lib/deployment').reset(app.getPath('userData'));
    } catch { /* 忽略 */ }

    dialog.showMessageBox({
      type: 'info',
      title: '安装包已打开',
      message: `已下载 v${release.version} 的安装包`,
      detail: '请在打开的安装器窗口里按提示完成安装，安装完成后重新打开 App 即可。'
    }).then(({ response }) => { /* 仅提示 */ });

    return { ok: true, version: release.version, mode: 'pkg', needsInstaller: true };
  } catch (err) {
    dialog.showErrorBox('更新失败', (err && err.message) || '未知错误');
    return { ok: false, reason: 'apply-failed', error: err && err.message };
  } finally {
    updateBusy = false;
    clearUpdateProgress();
  }
}

// ============================================================
// 菜单
// ============================================================

/** 生成「运行方式」菜单里的服务器条目 */
function buildServerItems() {
  const cfg = readConfig() || { servers: [] };
  const servers = cfg.servers || [];
  if (!servers.length) {
    return [{ label: '（还没有添加服务器）', enabled: false }];
  }
  return servers.map(s => ({
    label: `${s.name || s.url}${s.url && s.name && s.name !== s.url ? `（${s.url}）` : ''}`,
    type: 'radio',
    checked: currentMode === 'remote' && cfg.activeServerId === s.id,
    click: async () => {
      const win = mainWindow;
      if (!win) return;
      const next = readConfig() || { servers: [] };
      next.mode = 'remote';
      next.activeServerId = s.id;
      next.serverUrl = s.url;
      writeConfig(next);
      const res = await applyMode({ mode: 'remote', serverId: s.id });
      if (!res.ok) dialog.showErrorBox('切换失败', res.error || '未知错误');
      buildMenu();
    }
  }));
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [];

  if (isMac) {
    template.push({
      label: app.getName(),
      submenu: [
        { role: 'about', label: '关于 班级积分管理' },
        { type: 'separator' },
        { label: '检查更新…', click: () => checkUpdate() },
        { type: 'separator' },
        { role: 'hide', label: '隐藏' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '显示全部' },
        { type: 'separator' },
        { role: 'quit', label: '退出' }
      ]
    });
  }

  template.push({
    label: '运行方式',
    submenu: [
      {
        label: '离线模式（本机数据）',
        type: 'radio',
        checked: currentMode !== 'remote',
        click: async () => {
          const win = mainWindow;
          if (!win) return;
          const cfg = readConfig() || { servers: [] };
          cfg.mode = 'offline';
          cfg.activeServerId = null;
          writeConfig(cfg);
          const res = await applyMode({ mode: 'offline' });
          if (!res.ok) dialog.showErrorBox('切换失败', res.error || '未知错误');
          buildMenu();
        }
      },
      { type: 'separator' },
      ...buildServerItems(),
      { type: 'separator' },
      {
        label: '添加服务器…',
        click: async () => {
          const win = mainWindow;
          if (!win) return;
          const { response, checkboxChecked } = await dialog.showMessageBox(win, {
            type: 'question',
            title: '添加服务器',
            message: '要添加一个服务器地址吗？',
            detail: '添加后可在「运行方式」菜单里一键切换。',
            buttons: ['添加', '取消'],
            defaultId: 0,
            cancelId: 1
          });
          if (response !== 0) return;
          await showChooser(win);
        }
      },
      {
        label: '管理服务器…',
        click: () => showChooser(mainWindow)
      },
      { type: 'separator' },
      {
        label: '切换运行方式…',
        accelerator: 'CmdOrCtrl+Shift+M',
        click: () => showChooser(mainWindow)
      }
    ]
  });

  template.push({
    label: '视图',
    submenu: [
      { role: 'reload', label: '重新加载' },
      { role: 'forceReload', label: '强制重新加载' },
      { role: 'toggleDevTools', label: '开发者工具' },
      { type: 'separator' },
      { role: 'resetZoom', label: '实际大小' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '全屏' }
    ]
  });

  template.push({
    label: '帮助',
    submenu: [
      ...(isMac ? [] : [{ label: '检查更新…', click: () => checkUpdate() }, { type: 'separator' }]),
      {
        label: '项目主页',
        click: () => shell.openExternal('https://github.com/dongchengqiao/class-score-mgr')
      },
      {
        label: '查看本地日志目录',
        click: async () => {
          const dir = path.join(app.getPath('userData'), 'logs');
          fs.mkdirSync(dir, { recursive: true });
          shell.openPath(dir);
        }
      },
      {
        label: '关于',
        click: () => {
          const shellVersion = app.getVersion();
          const bundle = currentBundlePath();
          dialog.showMessageBox({
            type: 'info',
            title: '关于',
            message: '班级积分管理 · 桌面版',
            detail:
              `业务版本：v${getRuntimeVersion()}\n` +
              `App 外壳版本：v${shellVersion}\n` +
              `业务目录：${appDir}\n` +
              `运行方式：${currentMode === 'remote' ? '连接已有服务器' : '离线（内置服务）'}\n` +
              (bundle ? `App 位置：${bundle}\n` : '') +
              `数据目录：${path.join(app.getPath('userData'), 'data')}`
          });
        }
      }
    ]
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ============================================================
// IPC（供模式选择页与页面内调用）
// ============================================================
function registerIpc() {
  ipcMain.handle('desktop:get-config', () => ({
    config: readConfig(),
    version: getRuntimeVersion(),
    platform: process.platform,
    packaged: app.isPackaged,
    dataDir: path.join(app.getPath('userData'), 'data'),
    mode: currentMode
  }));

  ipcMain.handle('desktop:start-offline', async () => {
    if (!mainWindow) return { ok: false, error: '窗口不存在' };
    const cfg = readConfig() || { servers: [] };
    cfg.mode = 'offline';
    cfg.activeServerId = null;
    writeConfig(cfg);
    const res = await applyMode({ mode: 'offline' });
    buildMenu();
    return res;
  });

  ipcMain.handle('desktop:connect-remote', async (_e, payload) => {
    if (!mainWindow) return { ok: false, error: '窗口不存在' };
    // 兼容旧调用：直接传地址字符串
    const input = typeof payload === 'string' ? { serverUrl: payload } : (payload || {});
    const url = normalizeServerUrl(input.serverUrl);
    if (!url) return { ok: false, error: '请填写形如 ws://192.168.1.10:4000 的地址' };

    // 记住这个服务器，方便下次一键切换
    const entry = upsertServer({ id: input.serverId || null, name: input.name || url, url });
    const cfg = readConfig() || { servers: [] };
    cfg.mode = 'remote';
    cfg.activeServerId = entry.id;
    cfg.serverUrl = url;
    writeConfig(cfg);

    const res = await applyMode({ mode: 'remote', serverUrl: url });
    buildMenu();
    return res;
  });

  ipcMain.handle('desktop:list-servers', () => {
    const cfg = readConfig() || { servers: [] };
    return { servers: cfg.servers || [], activeServerId: cfg.activeServerId || null, mode: currentMode };
  });

  ipcMain.handle('desktop:add-server', (_e, payload) => {
    const input = payload || {};
    const url = normalizeServerUrl(input.url);
    if (!url) return { ok: false, error: '服务器地址无效' };
    const entry = upsertServer({ id: input.id || null, name: input.name || url, url });
    buildMenu();
    return { ok: true, server: entry, servers: (readConfig() || {}).servers || [] };
  });

  ipcMain.handle('desktop:remove-server', (_e, id) => {
    const servers = removeServer(id);
    buildMenu();
    return { ok: true, servers };
  });

  ipcMain.handle('desktop:switch-mode', async () => {
    if (!mainWindow) return { ok: false };
    await showChooser(mainWindow);
    return { ok: true };
  });

  ipcMain.handle('desktop:check-update', () => checkUpdate());
  ipcMain.handle('desktop:install-update', () => {
    relaunchApp();
    return { ok: true };
  });
}

// ============================================================
// 启动流程
// ============================================================
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  // 清理上次整包更新残留的旧 App 备份（仅 macOS）
  cleanupBundleBackups();

  // 必须在启动后端之前：确定本次运行使用的业务目录（可写部署目录）
  initDeployment();

  registerIpc();
  buildMenu();
  const win = createWindow();

  const cfg = readConfig();
  if (cfg) {
    const result = await enterMode(win, cfg).catch(err => ({ ok: false, error: err.message }));
    if (!result || !result.ok) await showChooser(win);
  } else {
    await showChooser(win);
  }

  // 启动后静默检查一次更新（无更新不打扰；有更新才提示）
  if (app.isPackaged) {
    setTimeout(() => { checkUpdate({ silent: true }).catch(() => { /* 忽略 */ }); }, 4000);
  }

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const next = createWindow();
      const nextCfg = readConfig();
      if (nextCfg) await enterMode(next, nextCfg).catch(() => showChooser(next));
      else await showChooser(next);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 退出前把进度条/标题复位，避免残留
app.on('before-quit', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(-1);
});
