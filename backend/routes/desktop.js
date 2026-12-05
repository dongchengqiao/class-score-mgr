// ============================================================
// 桌面版运行方式接口（仅桌面版可用）
//
//   GET  /api/desktop/mode     当前运行方式 + 已保存的服务器列表
//   POST /api/desktop/mode     切换运行方式（离线 / 指定服务器）
//   POST /api/desktop/servers  新增或更新一个服务器条目
//   DELETE /api/desktop/servers/:id  删除服务器条目
//
// 说明：
//   - 这些接口由「本机外壳服务」提供，永远不转发到远程服务器
//     （remote-proxy 里对 /api/desktop/ 做了排除）。
//   - 切换运行方式只改变代理目标，不重启服务、不重启 App。
// ============================================================
const express = require('express');
const router = express.Router();
const remoteProxy = require('../lib/remote-proxy');
const desktopConfig = require('../lib/desktop-config');

/** 是否运行在桌面版内 */
function isDesktop() {
  return process.env.CSM_DESKTOP === '1';
}

/** 桌面版专属接口守卫 */
router.use((req, res, next) => {
  if (!isDesktop()) {
    return res.status(404).json({ error: '接口不存在' });
  }
  next();
});

/** 当前运行方式 + 服务器列表 */
router.get('/mode', (req, res) => {
  const cfg = desktopConfig.read();
  const t = remoteProxy.getTarget();
  res.json({
    mode: remoteProxy.isEnabled() ? 'remote' : 'offline',
    // 对外统一用 ws:// 展示（客户端连接方式）
    target: t ? t.wsOrigin : null,
    // 内部接口转发用的 HTTP(S) 地址，便于排查问题
    httpTarget: t ? t.origin : null,
    activeServerId: cfg.activeServerId || null,
    servers: cfg.servers || [],
    version: desktopConfig.getVersion()
  });
});

/** 切换运行方式 */
router.post('/mode', async (req, res) => {
  const body = req.body || {};
  const mode = body.mode === 'remote' ? 'remote' : 'offline';

  if (mode === 'offline') {
    remoteProxy.setTarget(null);
    desktopConfig.setActive({ mode: 'offline', activeServerId: null });
    return res.json({ success: true, mode: 'offline', target: null });
  }

  // 连接模式：优先用 serverId，其次用 serverUrl
  let serverUrl = body.serverUrl;
  let serverId = body.serverId || null;
  if (serverId) {
    const found = (desktopConfig.read().servers || []).find(s => s.id === serverId);
    if (!found) return res.status(404).json({ error: '服务器不存在' });
    serverUrl = found.url;
  }

  // 记住切换前的目标，连接失败时回滚（这里已是 ws:// 形式）
  const previous = remoteProxy.getTarget() ? remoteProxy.getTarget().wsOrigin : null;

  // setTarget 返回规范化的 ws:// 地址
  const wsTarget = remoteProxy.setTarget(serverUrl);
  if (!wsTarget) return res.status(400).json({ error: '服务器地址无效' });

  // 以 ws:// 握手为主做连通性探测（失败自动退回 HTTP 健康检查）
  const result = await remoteProxy.probe(wsTarget);
  if (!result.ok) {
    // 连接失败：恢复原来的目标，避免把正在使用的连接弄断
    remoteProxy.setTarget(previous);
    return res.status(502).json({ error: `无法连接 ${wsTarget}，请检查地址与服务状态` });
  }

  desktopConfig.setActive({ mode: 'remote', activeServerId: serverId, serverUrl: wsTarget });
  res.json({ success: true, mode: 'remote', target: wsTarget, via: result.via });
});

/** 新增 / 更新服务器条目 */
router.post('/servers', (req, res) => {
  const body = req.body || {};
  // 只做地址规范化校验，不改变当前正在使用的代理目标
  const t = remoteProxy.normalize(body.url);
  if (!t) return res.status(400).json({ error: '服务器地址无效' });

  // 统一以 ws:// 形式保存，与连接页、标题栏保持一致
  const entry = desktopConfig.upsertServer({
    id: body.id || null,
    name: body.name || t.wsOrigin,
    url: t.wsOrigin
  });
  res.json({ success: true, server: entry, servers: desktopConfig.read().servers || [] });
});

/** 删除服务器条目 */
router.delete('/servers/:id', (req, res) => {
  const servers = desktopConfig.removeServer(req.params.id);
  res.json({ success: true, servers });
});

module.exports = router;
