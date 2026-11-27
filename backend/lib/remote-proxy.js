// ============================================================
// 远程代理（桌面版「连接已有服务器」模式）
//
// 设计思路：
//   桌面版无论离线还是连接模式，都在本机启动同一个「外壳服务」，
//   由它提供界面文件（public/）。处于连接模式时，把
//     /api/**      → 远程服务器
//     /uploads/**  → 远程服务器
//     /ws          → 远程服务器（WebSocket 桥接，见 realtime.js）
//   转发到远程服务器。
//
//   好处：界面与接口始终同源，前端代码（api.js / realtime.js /
//   localStorage 里的 token）完全不需要改动，也不会遇到 CORS 问题。
//
//   目标地址可在运行时切换（setTarget），因此「离线 ↔ 连接」切换
//   不需要重启 App，也不需要重启内置服务。
// ============================================================
const http = require('http');
const https = require('https');

// 当前远程目标：{ origin, protocol, hostname, port } 或 null（离线模式）
let target = null;

/** 规范化并设置远程目标；传入空值表示回到离线模式 */
function setTarget(input) {
  const t = normalize(input);
  target = t;
  return t ? t.origin : null;
}

/**
 * 仅规范化地址，不改变当前目标
 * （用于「添加服务器」这类只做校验的场景，避免误清空正在使用的目标）
 *
 * 支持用户随手输入的写法：
 *   127.0.0.1:4101 / 127.0.0.1 / dongchengqiao.cn:4000
 *   http://dongchengqiao.cn:4000 / https://example.com
 */
function normalize(input) {
  if (!input) return null;
  let raw = String(input).trim();
  if (!raw) return null;
  // 没写协议时默认 http（局域网/自建服务器场景）
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  try {
    const u = new URL(raw);
    if (!u.hostname) return null;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    // 缺省端口补 4000（系统默认端口）
    if (!u.port) u.port = '4000';
    return {
      origin: `${u.protocol}//${u.hostname}:${u.port}`,
      protocol: u.protocol,
      hostname: u.hostname,
      port: Number(u.port)
    };
  } catch {
    return null;
  }
}

/** 当前远程目标（未启用时为 null） */
function getTarget() {
  return target;
}

/** 是否处于连接模式 */
function isEnabled() {
  return !!target;
}

/** 该路径是否需要转发到远程服务器 */
function shouldProxy(pathname) {
  if (!target) return false;
  // 桌面版本地接口（运行方式信息等）不转发
  if (pathname.startsWith('/api/desktop/')) return false;
  if (pathname === '/api' || pathname.startsWith('/api/')) return true;
  if (pathname.startsWith('/uploads/')) return true;
  return false;
}

/**
 * 连接模式下禁止的操作
 *   修改服务端口会让本机与远程的连接立刻失效，必须到服务器本机操作。
 * @returns {string|null} 拒绝原因（null 表示允许）
 */
function blockedReason(method, pathname) {
  if (!target) return null;
  if (method === 'PUT' && pathname === '/api/admin/port') {
    return '连接模式下不能修改服务器端口，请在服务器本机（离线模式）操作';
  }
  return null;
}

/**
 * Express 中间件：把匹配的请求原样转发到远程服务器。
 * 必须挂在 express.json() 之前，否则请求体已被消费，转发会丢 body。
 */
function middleware() {
  return function remoteProxyMiddleware(req, res, next) {
    const pathname = (req.originalUrl || req.url || '').split('?')[0];
    if (!shouldProxy(pathname)) return next();

    // 连接模式下禁止的操作（如修改服务器端口）
    const blocked = blockedReason(req.method, pathname);
    if (blocked) return res.status(403).json({ error: blocked });

    const t = target;
    const lib = t.protocol === 'https:' ? https : http;

    const headers = { ...req.headers };
    // Host 必须改成目标主机，否则部分服务端会拒绝
    headers.host = `${t.hostname}:${t.port}`;
    // 去掉本机来源信息，避免远程服务做同源校验时误判
    delete headers.origin;
    delete headers.referer;

    const upstream = lib.request({
      protocol: t.protocol,
      hostname: t.hostname,
      port: t.port,
      method: req.method,
      path: req.originalUrl || req.url,
      headers
    }, upRes => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });

    upstream.setTimeout(60000, () => {
      upstream.destroy(new Error('远程服务器响应超时'));
    });

    upstream.on('error', err => {
      if (res.headersSent) {
        try { res.end(); } catch { /* 忽略 */ }
        return;
      }
      res.status(502).json({
        error: `无法连接远程服务器（${t.origin}）：${err.message}`
      });
    });

    // 请求体直接管道转发（支持 JSON / 表单 / 文件上传）
    req.pipe(upstream);
  };
}

/** 探测远程服务器是否可用 */
function checkHealth(origin, timeout = 2500) {
  return new Promise(resolve => {
    let u;
    try {
      u = new URL(String(origin).replace(/\/+$/, '') + '/api/health');
    } catch {
      resolve(false);
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname,
      timeout
    }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

module.exports = {
  setTarget,
  normalize,
  getTarget,
  isEnabled,
  shouldProxy,
  blockedReason,
  middleware,
  checkHealth
};
