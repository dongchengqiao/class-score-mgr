// ============================================================
// 桌面版配置读写（运行方式 + 服务器列表）
//
// 配置文件由 Electron 主进程通过 CSM_CONFIG_FILE 指定
// （userData/desktop-config.json），保证升级/卸载不丢。
//
// 结构：
//   {
//     "mode": "offline" | "remote",
//     "activeServerId": "s1" | null,
//     "serverUrl": "http://192.168.1.10:4000",   // 兼容旧版单服务器配置
//     "servers": [ { "id": "s1", "name": "教室服务器", "url": "http://..." } ]
//   }
// ============================================================
const fs = require('fs');
const path = require('path');

const CONFIG_FILE = process.env.CSM_CONFIG_FILE
  ? path.resolve(process.env.CSM_CONFIG_FILE)
  : path.join(process.env.CSM_DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'desktop-config.json');

/** 读取配置（不存在或损坏时返回空结构） */
function read() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
    if (!cfg || typeof cfg !== 'object') return { servers: [] };
    if (!Array.isArray(cfg.servers)) cfg.servers = [];
    return cfg;
  } catch {
    return { servers: [] };
  }
}

/** 写入配置 */
function write(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
    return true;
  } catch (err) {
    console.error('保存桌面版配置失败:', err.message);
    return false;
  }
}

/** 生成一个不重复的服务器 id */
function nextId(servers) {
  let n = 1;
  const used = new Set((servers || []).map(s => s.id));
  while (used.has(`s${n}`)) n++;
  return `s${n}`;
}

/** 更新当前运行方式 */
function setActive({ mode, activeServerId = null, serverUrl = null }) {
  const cfg = read();
  cfg.mode = mode === 'remote' ? 'remote' : 'offline';
  cfg.activeServerId = activeServerId || null;
  if (serverUrl) cfg.serverUrl = serverUrl;
  write(cfg);
  return cfg;
}

/** 新增或更新服务器条目（同 url 视为同一条） */
function upsertServer({ id, name, url }) {
  const cfg = read();
  const servers = cfg.servers || [];
  let entry = id ? servers.find(s => s.id === id) : servers.find(s => s.url === url);
  if (entry) {
    entry.name = name || entry.name;
    entry.url = url;
  } else {
    entry = { id: nextId(servers), name: name || url, url };
    servers.push(entry);
  }
  cfg.servers = servers;
  write(cfg);
  return entry;
}

/** 删除服务器条目 */
function removeServer(id) {
  const cfg = read();
  cfg.servers = (cfg.servers || []).filter(s => s.id !== id);
  if (cfg.activeServerId === id) cfg.activeServerId = null;
  write(cfg);
  return cfg.servers;
}

/** 读取程序版本号 */
function getVersion() {
  try {
    const root = process.env.CSM_APP_ROOT || path.join(__dirname, '..', '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

module.exports = {
  CONFIG_FILE,
  read,
  write,
  setActive,
  upsertServer,
  removeServer,
  getVersion
};
