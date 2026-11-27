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

// 打包后的 app 运行时根目录（含 backend/ 与 public/）
const APP_DIR = path.join(__dirname, 'app');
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

/** 新增或更新服务器条目（同 url 视为同一条） */
function upsertServer({ id, name, url }) {
  const cfg = readConfig() || { servers: [] };
  const servers = cfg.servers || [];
  let entry = id ? servers.find(s => s.id === id) : servers.find(s => s.url === url);
  if (entry) {
    entry.name = name || entry.name;
    entry.url = url;
  } else {
    entry = { id: nextServerId(servers), name: name || url, url };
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
  process.env.CSM_APP_ROOT = APP_DIR;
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
    require(path.join(APP_DIR, 'backend', 'server.js'));
    serverStarted = true;
    console.log(`[desktop] 本地服务已启动，端口 ${localPort}，数据目录 ${dataDir}`);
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

/** 规范化用户输入的服务器地址 */
function normalizeServerUrl(input) {
  let url = String(input || '').trim();
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) return null;
    // 缺省端口时补 4000（系统默认端口）
    if (!parsed.port) parsed.port = '4000';
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port}`;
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
    return require(path.join(APP_DIR, 'backend', 'lib', 'remote-proxy'));
  } catch (err) {
    console.error('加载远程代理模块失败:', err.message);
    return null;
  }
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

    const healthy = await proxy.checkHealth(url);
    if (!healthy) return { ok: false, error: `无法连接 ${url}，请检查地址与服务状态` };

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
//   打包后通过 electron-builder 生成的 latest*.yml 检查新版本
// ============================================================
let updater = null;
let updateReady = false;

function getUpdater() {
  if (updater) return updater;
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('error', err => {
      dialog.showMessageBox({
        type: 'error',
        title: '检查更新失败',
        message: '无法检查更新',
        detail: (err && err.message) || '未知错误'
      });
    });
    autoUpdater.on('update-not-available', () => {
      dialog.showMessageBox({
        type: 'info',
        title: '检查更新',
        message: '已是最新版本',
        detail: `当前版本 v${app.getVersion()}`
      });
    });
    autoUpdater.on('update-available', info => {
      dialog.showMessageBox({
        type: 'question',
        title: '发现新版本',
        message: `发现新版本 v${info.version}`,
        detail: '是否现在下载更新？下载完成后会提示重启安装。',
        buttons: ['立即下载', '稍后'],
        defaultId: 0,
        cancelId: 1
      }).then(({ response }) => {
        if (response === 0) autoUpdater.downloadUpdate().catch(() => { /* 错误已由 error 事件处理 */ });
      });
    });
    autoUpdater.on('download-progress', progress => {
      const percent = Math.round(progress.percent || 0);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setProgressBar(percent / 100);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitle(`班级积分管理 · 下载更新 ${percent}%`);
      }
    });
    autoUpdater.on('update-downloaded', info => {
      updateReady = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setProgressBar(-1);
        mainWindow.setTitle('班级积分管理');
      }
      dialog.showMessageBox({
        type: 'question',
        title: '更新已下载',
        message: `新版本 v${info.version} 已下载完成`,
        detail: '重启 App 即可完成安装，是否现在重启？',
        buttons: ['立即重启', '稍后'],
        defaultId: 0,
        cancelId: 1
      }).then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      });
    });
    updater = autoUpdater;
  } catch (err) {
    console.warn('electron-updater 不可用:', err.message);
    updater = null;
  }
  return updater;
}

/** 检查更新（仅在打包后的 App 中有效） */
async function checkUpdate() {
  if (!app.isPackaged) {
    dialog.showMessageBox({
      type: 'info',
      title: '检查更新',
      message: '开发模式不检查更新',
      detail: '打包后的 App 才会从 GitHub Releases 获取最新版本。'
    });
    return { ok: false, reason: 'dev' };
  }
  const up = getUpdater();
  if (!up) {
    dialog.showMessageBox({
      type: 'warning',
      title: '检查更新',
      message: '更新组件不可用',
      detail: '当前安装包未包含 electron-updater，请手动下载最新安装包。'
    });
    return { ok: false, reason: 'no-updater' };
  }
  try {
    await up.checkForUpdates();
    return { ok: true };
  } catch {
    return { ok: false, reason: 'check-failed' };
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
          dialog.showMessageBox({
            type: 'info',
            title: '关于',
            message: '班级积分管理 · 桌面版',
            detail: `版本 v${app.getVersion()}\n运行方式：${currentMode === 'remote' ? '连接已有服务器' : '离线（内置服务）'}\n数据目录：${path.join(app.getPath('userData'), 'data')}`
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
    version: app.getVersion(),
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
    if (!url) return { ok: false, error: '请填写形如 http://192.168.1.10:4000 的地址' };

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
    if (updateReady && updater) updater.quitAndInstall();
    return { ok: updateReady };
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
