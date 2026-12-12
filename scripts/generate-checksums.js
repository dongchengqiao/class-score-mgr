#!/usr/bin/env node
/**
 * 生成发布产物的 SHA256 校验清单（SHA256SUMS.txt）。
 *
 * ## 为什么需要
 * Windows 单文件版（portable.exe）的外壳脚本
 * （app-builder-lib/templates/nsis/portable.nsi）里写死了：
 *
 *     CRCCheck off
 *
 * 也就是自解压外壳**不校验**内嵌载荷的完整性。后果是：用户下载 79MB 的
 * exe 时若被网络截断（或安全软件删掉了其中一部分），双击不会有任何
 * 「文件已损坏」提示；外壳照样解压出一个残缺目录，然后启动内层 exe，
 * 内层 exe 因同目录缺少 ffmpeg.dll 而弹：
 *
 *     班级积分管理.exe - 系统错误
 *     由于找不到 ffmpeg.dll，无法继续执行代码。
 *
 * 用户几乎无法自行判断「是包坏了还是我下载坏了」。发布一份逐字节的
 * SHA256 清单，用户一条命令即可自查，能把这类问题从"玄学"变成"确证"。
 *
 * ## 跨平台
 * Windows runner 上没有 shasum，macOS 上有，所以统一用 Node 自己算，
 * 保证两个平台产出的清单格式一致。
 *
 * ## 用法
 *   node scripts/generate-checksums.js
 *   CSM_DIST_DIR=/tmp/xxx node scripts/generate-checksums.js   # 本地自测
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIST_DIR = process.env.CSM_DIST_DIR
  ? path.resolve(process.env.CSM_DIST_DIR)
  : path.resolve(__dirname, '..', 'electron', 'dist');

const OUT_NAME = 'SHA256SUMS.txt';

/** 只对我们真正发布的产物算校验和 */
const INCLUDE = /\.(exe|pkg|zip)$/i;

/**
 * 期望覆盖的产物类别（仅在 CI 汇总任务中启用，本地自测不检查）。
 * 缺任何一类都说明「有构建任务的产物没被收集到」，清单会不完整，
 * 与其发布一份有遗漏的清单让用户误判，不如直接失败。
 * （v1.0.7 就踩过：清单只含 Windows exe，漏了 .pkg 与服务器版 .zip。）
 */
const EXPECT_CI = process.env.CSM_EXPECT_KINDS === '1';
const REQUIRED_KINDS = [
  { label: 'Windows 安装包/单文件版（.exe）', re: /-portable\.exe$/i },
  { label: 'macOS 安装器（.pkg）', re: /-mac-[\w.-]+-[\w]+\.pkg$/i },
  { label: '服务器版（.zip）', re: /class-score-mgr-[\d.]+\.zip$/i }
];

function main() {
  if (!fs.existsSync(DIST_DIR)) {
    console.error(`[失败] 产物目录不存在：${DIST_DIR}`);
    process.exit(1);
  }

  const entries = [];
  for (const name of fs.readdirSync(DIST_DIR).sort()) {
    if (!INCLUDE.test(name)) continue;
    const full = path.join(DIST_DIR, name);
    const stat = fs.statSync(full);
    if (!stat.isFile()) continue;

    const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    entries.push({ name, hash, size: stat.size });
  }

  if (entries.length === 0) {
    console.warn(`[跳过] ${DIST_DIR} 里没有可生成校验和的产物。`);
    return;
  }

  if (EXPECT_CI) {
    const missing = REQUIRED_KINDS.filter(k => !entries.some(e => k.re.test(e.name)));
    if (missing.length !== 0) {
      console.error('[失败] 校验清单不完整，缺少以下类别的产物：');
      for (const k of missing) console.error(`  ✗ ${k.label}`);
      console.error(`  产物目录：${DIST_DIR}`);
      console.error('  说明：各构建任务的产物没有被全部收集到，检查 download-artifact 的路径。');
      process.exit(1);
    }
  }

  const lines = [
    'SHA256 校验清单（用于确认下载的安装包是否完整）',
    '',
    '本清单由 CI 在发布前自动生成，哈希值对应服务器上的原始文件。',
    '若下载到的文件哈希与此不一致，说明下载过程被中断或被安全软件篡改，',
    '请重新下载后再试。',
    '',
    '比对方法：',
    '  macOS / Linux : shasum -a 256 <文件名>',
    '  Windows       : certutil -hashfile <文件名> SHA256',
    '',
    '---',
    '',
  ];

  for (const e of entries) {
    const sizeMB = (e.size / 1024 / 1024).toFixed(1);
    lines.push(`${e.hash}  ${e.name}    # ${sizeMB} MB`);
    console.log(`${e.hash}  ${e.name}  (${sizeMB} MB)`);
  }

  const outPath = path.join(DIST_DIR, OUT_NAME);
  fs.writeFileSync(outPath, lines.join('\n') + '\n', 'utf8');
  console.log(`\n已写入：${outPath}`);
}

main();
