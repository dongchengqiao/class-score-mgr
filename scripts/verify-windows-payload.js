#!/usr/bin/env node
/**
 * 校验 Windows 打包产物里的 Electron 运行时是否完整。
 *
 * ## 为什么需要这个脚本
 * 用户反馈单文件版（portable.exe）在 Windows 上双击后弹窗：
 *   「班级积分管理.exe - 系统错误
 *     由于找不到 ffmpeg.dll，无法继续执行代码。」
 *
 * 报错窗口的标题是**内层应用名**（班级积分管理.exe），而不是 portable
 * 外壳的文件名，说明自解压外壳已经成功解压并成功启动了内层进程，是内层
 * 进程启动后在其所在目录里找不到 ffmpeg.dll。
 *
 * 而 `app-builder-lib/templates/nsis/portable.nsi` 里写死了 `CRCCheck off`，
 * 即外壳解压时**不校验载荷完整性**。于是只要 payload 本身残缺，外壳也不会
 * 报「解压失败」，而是静默解压出一个缺文件的目录，最终表现为上面的错误。
 *
 * 也就是说，ffmpeg.dll 缺失可能有两处来源：
 *   A. 包内 payload 本就残缺（CI 构建时 Electron 运行时没下载完整）——本脚本拦这一类
 *   B. 用户下载的 exe 被截断 / 被安全软件删文件——本脚本拦不住，需用户侧核对
 *
 * setup.exe 与 portable.exe 打包的是**同一份 win-unpacked 目录**：
 *   - installer.nsi → !insertmacro extractEmbeddedAppPackage → 解压 win-unpacked
 *   - portable.nsi  → File /r "${APP_DIR_x}\*.*"          → 解压 win-unpacked
 * 所以它们的载荷逐字节相同。本脚本校验 win-unpacked，等于同时校验了两种产物。
 *
 * ## 检查内容
 * Electron 在 Windows 上的运行时由一批同目录 DLL / 数据文件构成，缺任何一个
 * 都会在启动期抛「找不到 xxx.dll」。这里只断言**启动必需**的固定集。
 *
 * ## 用法
 *   node scripts/verify-windows-payload.js
 *   CSM_DIST_DIR=/tmp/xxx node scripts/verify-windows-payload.js   # 本地自测
 *
 * 校验失败时以非 0 退出，CI 会在发布步骤之前中断。
 */
const fs = require('fs');
const path = require('path');

const DIST_DIR = process.env.CSM_DIST_DIR
  ? path.resolve(process.env.CSM_DIST_DIR)
  : path.resolve(__dirname, '..', 'electron', 'dist');

// electron-builder 的 Windows 解包目录命名：
//   x64   → win-unpacked
//   arm64 → win-arm64-unpacked
//   ia32  → win-ia32-unpacked
const UNPACKED_DIRS = ['win-unpacked', 'win-arm64-unpacked', 'win-ia32-unpacked'];

/**
 * 必需文件（相对 win-unpacked 根目录）。
 * 这些文件一旦缺失，Electron 在 Windows 上**必然**启动失败并弹出
 * 「由于找不到 xxx.dll，无法继续执行代码」。
 * 清单只保留各架构都稳定存在的核心项，避免因架构差异误报。
 */
const REQUIRED_FILES = [
  // 最关键：这正是用户报错缺失的文件，Electron 用它做媒体解码
  'ffmpeg.dll',
  // 图形栈：缺任何一个都会在创建窗口前崩溃
  'libEGL.dll',
  'libGLESv2.dll',
  'd3dcompiler_47.dll',
  // Chromium 数据：缺 icudtl.dat 会直接白屏/退出
  'icudtl.dat',
  'resources.pak',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  // V8 快照：缺失会报「找不到指定模块」
  'snapshot_blob.bin',
  'v8_context_snapshot.bin',
  // 应用本体
  path.join('resources', 'app.asar'),
];

/**
 * 可选文件：不同架构/版本间存在差异，缺失只告警、不判定失败。
 */
const OPTIONAL_FILES = [
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
];

/** 目录型条目：必须存在且非空 */
const REQUIRED_DIRS = [
  // Chromium 的 i18n 资源，缺失会导致启动崩溃
  'locales',
];

/**
 * 判断某个 win-unpacked 目录属于哪种架构（用于报错时提示更准确）。
 * 依据目录内的 exe 文件名（productName 可能被本地化，故不依赖具体名字）。
 */
function describeArch(dirPath) {
  const name = path.basename(dirPath);
  if (name.includes('arm64')) return 'arm64';
  if (name.includes('ia32')) return 'ia32';
  return 'x64';
}

/** 找出目录里的应用主 exe（排除 elevate.exe 等辅助程序） */
function findAppExe(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
  const exes = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.exe'))
    .map((e) => e.name)
    .filter((n) => n.toLowerCase() !== 'elevate.exe');
  return exes.length > 0 ? exes[0] : null;
}

/** 格式化为 MB，便于阅读 */
function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function verifyOne(dirPath) {
  const arch = describeArch(dirPath);
  const problems = [];
  const warnings = [];

  const appExe = findAppExe(dirPath);
  if (!appExe) {
    problems.push('未找到应用主程序 .exe（Electron 运行时可能整体缺失）');
  }

  for (const rel of REQUIRED_FILES) {
    const full = path.join(dirPath, rel);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      problems.push(`缺少文件：${rel}`);
      continue;
    }
    if (!stat.isFile()) {
      problems.push(`不是文件：${rel}`);
      continue;
    }
    // 这些运行时文件都不该是 0 字节（下载被截断时常见此症状）
    if (stat.size === 0) {
      problems.push(`文件为空（0 字节，疑似下载不完整）：${rel}`);
    }
  }

  for (const rel of OPTIONAL_FILES) {
    const full = path.join(dirPath, rel);
    let ok = false;
    try {
      ok = fs.statSync(full).isFile() && fs.statSync(full).size > 0;
    } catch {
      ok = false;
    }
    if (!ok) warnings.push(`缺少可选文件：${rel}（通常不影响启动）`);
  }

  for (const rel of REQUIRED_DIRS) {
    const full = path.join(dirPath, rel);
    let ok = false;
    try {
      ok = fs.statSync(full).isDirectory() && fs.readdirSync(full).length > 0;
    } catch {
      ok = false;
    }
    if (!ok) problems.push(`目录缺失或为空：${rel}/`);
  }

  // locales 里的语言包数量做个下限校验（Electron 33 有 50+ 个）
  if (!problems.some((p) => p.includes('locales'))) {
    const localeCount = fs.readdirSync(path.join(dirPath, 'locales')).length;
    if (localeCount < 10) {
      problems.push(`locales/ 里只有 ${localeCount} 个语言包，疑似未完整解压`);
    }
  }

  return { dirPath, arch, appExe, problems, warnings };
}

function main() {
  console.log('=== 校验 Windows 产物完整性 ===');
  console.log(`产物目录：${DIST_DIR}`);

  if (!fs.existsSync(DIST_DIR)) {
    console.error(`\n[失败] 产物目录不存在：${DIST_DIR}`);
    process.exit(1);
  }

  const existing = UNPACKED_DIRS.map((d) => path.join(DIST_DIR, d)).filter((d) =>
    fs.existsSync(d),
  );

  if (existing.length === 0) {
    const entries = fs.readdirSync(DIST_DIR);
    // 如果这次构建只出了安装包（没有保留解包目录），则无法校验，给出提示而不是硬失败。
    // CI 中 win-unpacked 一定会保留，因此不会走到这里；本地部分构建时可能遇到。
    const hasExe = entries.some((e) => e.toLowerCase().endsWith('.exe'));
    if (!hasExe) {
      console.error('\n[失败] 产物目录里既没有 win-unpacked，也没有任何 .exe 产物。');
      process.exit(1);
    }
    console.warn(
      '\n[跳过] 未找到 win-unpacked 目录（可能已被清理），无法校验载荷。\n' +
        '       产物目录内容：' + entries.join(', '),
    );
    return;
  }

  let failed = false;

  for (const dirPath of existing) {
    const { arch, appExe, problems, warnings } = verifyOne(dirPath);
    console.log(`\n--- ${path.basename(dirPath)}（${arch}）---`);
    console.log(`应用主程序：${appExe || '(未找到)'}`);

    for (const w of warnings) console.log(`  ⚠ ${w}`);

    if (problems.length === 0) {
      const ffmpegSize = fs.statSync(path.join(dirPath, 'ffmpeg.dll')).size;
      console.log(`ffmpeg.dll：${mb(ffmpegSize)}  ✓`);
      console.log('结果：通过');
    } else {
      failed = true;
      console.log(`结果：失败（${problems.length} 项问题）`);
      for (const p of problems) console.log(`  ✗ ${p}`);
    }
  }

  if (failed) {
    console.error(
      '\n[失败] Windows 产物里的 Electron 运行时不完整。\n' +
        '       这类包发布后，用户双击会看到「由于找不到 ffmpeg.dll，无法继续执行代码」。\n' +
        '       常见原因：CI 上 Electron 预编译包下载中断，或 node_modules 缓存损坏。\n' +
        '       处理办法：清掉 electron 的安装缓存后重跑构建，或重试整个 CI 任务。',
    );
    process.exit(1);
  }

  console.log('\n[通过] 所有 Windows 产物的运行时文件齐全。');
}

main();
