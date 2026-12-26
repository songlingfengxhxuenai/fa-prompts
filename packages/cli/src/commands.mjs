import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRepo, render, templateSpecs } from '../../core/src/index.mjs';
import { detectAgents } from './agents.mjs';
import { expandHome, validatePrefix, writeConfig } from './config.mjs';
import { CLI_EXIT_CODES, failureError, formatError, inputError, usageError } from './contracts.mjs';
import { parsePromptMarkdown, parseRef } from './markdown.mjs';
import { parseArgs } from './options.mjs';
import { ensureDirChainSafe, findUnsafeChainComponent, lstatOrNull } from './paths.mjs';
import {
  formatSyncEntry,
  loadSyncModule,
  parseSyncTargets,
  readStatusCompat,
  runSyncTarget,
  runWatchLoop,
  syncCountsLine,
  syncResultFailed,
  SYNC_TARGET_NAMES,
} from './sync-runner.mjs';

const MCP_CLIENTS_HINT = 'claude、codex、cursor、windsurf、cline、zed、opencode、cindy';
const DEFAULT_NEW_BODY = '在这里写提示词。\n';

function printJson(io, value) {
  io.writeStdout(`${JSON.stringify(value, null, 2)}\n`);
}

function norm(value) {
  return String(value ?? '').normalize('NFC').toLowerCase();
}

function filterRecords(records, options) {
  let out = records;
  if (options.category !== undefined) {
    const category = norm(options.category);
    out = out.filter((record) => norm(record.ref.category) === category);
  }
  if (Array.isArray(options.tag) && options.tag.length > 0) {
    const wanted = options.tag.map(norm);
    out = out.filter((record) => {
      const tags = (record.frontmatter?.tags ?? []).map(norm);
      return wanted.some((tag) => tags.includes(tag));
    });
  }
  if (options.pinned === true) {
    out = out.filter((record) => record.frontmatter?.pinned === true);
  }
  return out;
}

async function readTextFile(filePath, label) {
  try {
    return await readFileSync(filePath, 'utf8');
  } catch (error) {
    throw failureError('IO_ERROR', `无法读取${label}: ${filePath}（${error instanceof Error ? error.message : String(error)}）`);
  }
}

function refLabel(ref) {
  return `${ref.category}/${ref.slug}`;
}

function formatSummaryLine(summary) {
  const pin = summary.pinned ? '★ ' : '  ';
  const tags = Array.isArray(summary.tags) && summary.tags.length > 0 ? `  [${summary.tags.join(', ')}]` : '';
  const desc = summary.description ? ` — ${summary.description}` : '';
  return `${pin}${refLabel(summary.ref)}  ${summary.title ?? ''}${desc}${tags}`;
}

function formatRecordLine(record) {
  const fm = record.frontmatter ?? {};
  const pin = fm.pinned ? '★ ' : '  ';
  const tags = Array.isArray(fm.tags) && fm.tags.length > 0 ? `  [${fm.tags.join(', ')}]` : '';
  const desc = fm.description ? ` — ${fm.description}` : '';
  return `${pin}${record.ref.category}/${record.ref.slug}  ${fm.title ?? ''}${desc}${tags}`;
}

async function readRecord(repo, ref) {
  try {
    return await repo.read(ref);
  } catch (error) {
    if (error?.code === 'NOT_FOUND') {
      throw failureError('NOT_FOUND', `未找到提示词: ${refLabel(ref)}`);
    }
    throw error;
  }
}

function collectVarValues(options) {
  const values = {};
  if (options['vars-json'] !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(options['vars-json']);
    } catch {
      throw inputError('--vars-json 不是合法 JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw inputError('--vars-json 必须是 JSON 对象');
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') throw inputError(`--vars-json 中 ${key} 的值必须是字符串`);
      values[key] = value;
    }
  }
  for (const pair of options.var ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw inputError(`--var 必须形如 名称=值，收到: ${pair}`);
    values[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
  }
  return values;
}

async function renderPrompt(ctx, refText, options) {
  const ref = parseRef(refText);
  const record = await readRecord(openRepo(ctx.root), ref);
  const values = collectVarValues(options);
  let text;
  try {
    text = await render(record.body, values, record.frontmatter?.variables ?? []);
  } catch (error) {
    const { code, message } = formatError(error);
    throw failureError(code, message);
  }
  return { record, text: String(text) };
}

function collectStarterFiles(starterDir) {
  const files = [];
  let categories;
  try {
    categories = readdirSync(starterDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return files;
    throw failureError('IO_ERROR', `无法读取示例目录 ${starterDir}: ${error.message}`);
  }
  categories.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const category of categories) {
    if (category.name.startsWith('.')) continue;
    const categoryDir = path.join(starterDir, category.name);
    const categoryStat = lstatOrNull(categoryDir);
    if (categoryStat === null || categoryStat.isSymbolicLink() || !categoryStat.isDirectory()) continue;
    for (const file of readdirSync(categoryDir, { withFileTypes: true })) {
      if (!file.name.toLowerCase().endsWith('.md') || file.name.startsWith('.')) continue;
      const full = path.join(categoryDir, file.name);
      const stat = lstatOrNull(full);
      if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
      files.push({ category: category.name, slug: file.name.slice(0, -3), file: full });
    }
  }
  return files;
}

function agentSteps(detected) {
  const steps = [];
  for (const agent of detected) {
    if (agent.syncTarget) steps.push({ agent: agent.name, kind: 'sync', command: `fa sync ${agent.syncTarget} --apply` });
    if (agent.mcpClient) steps.push({ agent: agent.name, kind: 'mcp', command: `fa mcp-config ${agent.mcpClient}` });
  }
  return steps;
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

const initCommand = {
  name: 'init',
  summary: '初始化提示词仓：写入示例提示词（只增不覆盖）并探测已装 Agent',
  usage: 'fa init [目录] [--no-examples] [--json]',
  details:
    '创建仓库目录并写入 examples/starter 下的示例提示词。已存在的同名提示词保留原文件、只报告跳过；' +
    '不覆盖任何已有内容。完成后只读探测 PATH 与用户目录中已安装的 Agent，并打印一步接入命令。' +
    '不传目录时使用 --root > $FA_PROMPTS_ROOT > 配置 > ~/.fa-prompts/prompts。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { 'no-examples': 'flag', json: 'flag' },
      'init',
    );
    if (positionals.length > 1) throw usageError('fa init 只接受一个目录参数');
    const requestedTarget = positionals.length === 1 ? path.resolve(ctx.cwd, positionals[0]) : ctx.root;
    // Checks every existing ancestor (home parent chain included) with lstat,
    // then creates missing components one level at a time. Never follows links.
    const target = ensureDirChainSafe(requestedTarget, { label: '初始化目标' });
    const repo = openRepo(target);

    const created = [];
    const skipped = [];
    const failed = [];
    if (options['no-examples'] !== true) {
      const starterDir = ctx.starterDir ?? fileURLToPath(new URL('../../../examples/starter/', import.meta.url));
      for (const entry of collectStarterFiles(starterDir)) {
        let document;
        try {
          document = parsePromptMarkdown(readFileSync(entry.file, 'utf8'));
        } catch (error) {
          failed.push({ ref: `${entry.category}/${entry.slug}`, message: error instanceof Error ? error.message : String(error) });
          continue;
        }
        const ref = refLabel(document.ref);
        try {
          const result = await repo.write(document, { mode: 'create' });
          created.push({ ref, relativePath: result.relativePath });
        } catch (error) {
          if (error?.code === 'CONFLICT') {
            skipped.push({ ref, reason: '已存在，保留原文件' });
          } else {
            failed.push({ ref, message: error instanceof Error ? error.message : String(error) });
          }
        }
      }
    }

    const validation = await repo.validate();
    const agents = detectAgents({ env: ctx.env, home: ctx.home, platform: process.platform }).filter((a) => a.detected);
    const steps = agentSteps(agents);

    if (options.json || ctx.json) {
      printJson(ctx.io, {
        root: target,
        created,
        skipped,
        failed,
        validation,
        agents: agents.map(({ id, name, syncTarget, mcpClient }) => ({ id, name, syncTarget, mcpClient })),
        steps,
      });
    } else {
      ctx.io.writeStdout(`已初始化提示词仓: ${target}\n`);
      if (options['no-examples'] !== true) {
        ctx.io.writeStdout(`示例提示词: 新增 ${created.length} 条，已存在跳过 ${skipped.length} 条${failed.length > 0 ? `，失败 ${failed.length} 条` : ''}（只增不覆盖）\n`);
        for (const item of created) ctx.io.writeStdout(`  + ${item.ref}\n`);
        for (const item of skipped) ctx.io.writeStdout(`  = ${item.ref}（${item.reason}）\n`);
        for (const item of failed) ctx.io.writeStdout(`  x ${item.ref}: ${item.message}\n`);
      }
      ctx.io.writeStdout(`校验: ${validation.ok ? '通过' : '未通过'}（${validation.promptCount} 条提示词，${validation.issues.length} 个问题）\n`);

      if (agents.length > 0) {
        ctx.io.writeStdout(`\n已探测到 ${agents.length} 个 Agent：\n`);
        for (const agent of agents) ctx.io.writeStdout(`  · ${agent.name}\n`);
        ctx.io.writeStdout('\n一步接入：\n');
        for (const step of steps) {
          ctx.io.writeStdout(`  ${step.command.padEnd(28)} # ${step.agent}${step.kind === 'mcp' ? ' MCP' : ''}\n`);
        }
      } else {
        ctx.io.writeStdout('\n未在 PATH 或用户目录探测到已安装的 Agent。\n');
        ctx.io.writeStdout('可运行 `fa sync all --apply` 生成全部受管命令，或 `fa mcp-config <client>` 获取 MCP 配置。\n');
      }
      ctx.io.writeStdout('\n接下来：\n');
      ctx.io.writeStdout('  fa list                查看提示词\n');
      ctx.io.writeStdout('  fa doctor              体检仓库、同步与 MCP/Studio 就绪度\n');
      ctx.io.writeStdout('  fa ui                  打开本地 Web Studio\n');
    }
    return validation.ok && failed.length === 0 ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
  },
};

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

function statusLabel(status) {
  if (status === 'ok') return '通过';
  if (status === 'warn') return '警告';
  if (status === 'error') return '错误';
  return '信息';
}

const doctorCommand = {
  name: 'doctor',
  summary: '体检：配置、仓库校验、同步状态与 MCP / Studio 就绪度',
  usage: 'fa doctor [--json]',
  details: '只读检查，不写任何文件。存在 error 级问题时退出码为 1。',
  async run(ctx) {
    const { options } = parseArgs(ctx.args, { json: 'flag' }, 'doctor');
    const checks = [];
    const add = (id, status, message, detail) => {
      const check = { id, status, message };
      if (detail !== undefined) check.detail = detail;
      checks.push(check);
    };

    const major = Number(String(process.versions.node).split('.')[0]);
    add('node', Number.isFinite(major) && major >= 20 ? 'ok' : 'error', `Node.js ${process.versions.node}${major >= 20 ? '' : '（需要 20 或更高版本）'}`);

    if (ctx.configError) {
      add('config', 'error', `配置文件无效: ${ctx.configPath} — ${ctx.configError}`, { path: ctx.configPath });
    } else if (ctx.configExists) {
      add('config', 'ok', `已读取配置: ${ctx.configPath}`, { path: ctx.configPath, exists: true, root: ctx.config.root, prefix: ctx.config.prefix });
    } else {
      add('config', 'ok', `未找到配置文件，使用默认值: ${ctx.configPath}`, { path: ctx.configPath, exists: false });
    }
    add('settings', ctx.rootError || ctx.prefixError ? 'error' : 'ok', `提示词仓: ${ctx.root}（来源 ${ctx.rootSource}）· 前缀: ${ctx.prefix}（来源 ${ctx.prefixSource}）`, {
      root: ctx.root,
      rootSource: ctx.rootSource,
      prefix: ctx.prefix,
      prefixSource: ctx.prefixSource,
    });

    let repository = { root: ctx.root, exists: false, promptCount: 0, issues: [] };
    const rootStat = lstatOrNull(ctx.root);
    if (rootStat === null) {
      add('repository', 'error', `提示词仓不存在: ${ctx.root}（运行 fa init 初始化）`);
    } else if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      add('repository', 'error', `提示词仓路径不是普通目录（或是链接）: ${ctx.root}`);
      repository.exists = true;
    } else {
      repository.exists = true;
      try {
        const repo = openRepo(ctx.root);
        const report = await repo.validate();
        repository = {
          root: ctx.root,
          exists: true,
          promptCount: report.promptCount,
          issues: report.issues,
        };
        const errors = report.issues.filter((issue) => issue.severity === 'error');
        if (report.ok) {
          add('repository', 'ok', `仓库可用: ${report.promptCount} 条提示词`, { promptCount: report.promptCount });
        } else {
          add('repository', 'error', `仓库校验未通过: ${report.promptCount} 条提示词，${errors.length} 个错误`, { issues: report.issues });
        }
        const warnings = report.issues.filter((issue) => issue.severity !== 'error');
        if (warnings.length > 0) add('warnings', 'warn', `${warnings.length} 个警告`, { issues: warnings });
      } catch (error) {
        add('repository', 'error', `无法打开仓库: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const syncReport = {};
    let syncStatus = null;
    let syncModule = null;
    try {
      syncModule = await loadSyncModule(ctx);
    } catch {
      syncModule = null;
    }
    if (repository.exists && repository.promptCount >= 0) {
      try {
        syncStatus = rootStat !== null && rootStat.isDirectory() && !rootStat.isSymbolicLink()
          ? await readStatusCompat(ctx, syncModule)
          : null;
      } catch (error) {
        add('sync', 'warn', `无法读取同步状态: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const targetsState = syncStatus && typeof syncStatus.targets === 'object' && syncStatus.targets !== null
      ? syncStatus.targets
      : {};
    for (const target of SYNC_TARGET_NAMES) {
      const state = targetsState[target];
      const files = state && typeof state.files === 'object' && state.files !== null ? Object.keys(state.files) : [];
      if (files.length > 0) {
        syncReport[target] = {
          synced: true,
          count: files.length,
          destinationRoot: state.destinationRoot ?? '',
          updatedAt: state.updatedAt ?? null,
        };
        add(`sync:${target}`, 'ok', `${target}: 已同步 ${files.length} 个文件 -> ${state.destinationRoot ?? '(未知目录)'}`);
      } else {
        syncReport[target] = { synced: false, count: 0 };
        add(`sync:${target}`, 'info', `${target}: 尚未同步（运行 fa sync ${target} --apply）`);
      }
    }
    if (syncStatus && syncStatus.lastRun) {
      const last = syncStatus.lastRun;
      add(
        'sync:lastRun',
        last.status === 'ok' ? 'ok' : 'warn',
        `最近同步: ${last.finishedAt ?? '(未知时间)'} · ${last.target ?? '?'} · ${last.mode ?? (last.dryRun ? 'dry-run' : 'apply')} · 状态 ${last.status ?? '?'}`,
        last,
      );
    }

    const mcpBridge = fileURLToPath(new URL('../../mcp/src/bridge.mjs', import.meta.url));
    if (existsSync(mcpBridge)) add('mcp', 'ok', 'MCP 就绪: fa mcp / fa mcp-config <client>');
    else add('mcp', 'warn', 'MCP 桥接模块缺失: 未找到 packages/mcp/src/bridge.mjs');

    const studioServer = fileURLToPath(new URL('../../studio/server.mjs', import.meta.url));
    if (existsSync(studioServer)) add('studio', 'ok', 'Web Studio 就绪: fa ui');
    else add('studio', 'warn', 'Web Studio 模块缺失: 未找到 packages/studio/server.mjs');

    const ok = !checks.some((check) => check.status === 'error');
    if (options.json || ctx.json) {
      printJson(ctx.io, {
        ok,
        checks,
        root: ctx.root,
        prefix: ctx.prefix,
        config: { path: ctx.configPath, exists: ctx.configExists, error: ctx.configError },
        repository,
        sync: syncReport,
      });
    } else {
      for (const check of checks) {
        ctx.io.writeStdout(`[${statusLabel(check.status)}] ${check.id}: ${check.message}\n`);
      }
      ctx.io.writeStdout(`体检${ok ? '通过' : '未通过'}：${checks.length} 项检查，${checks.filter((c) => c.status === 'error').length} 个错误，${checks.filter((c) => c.status === 'warn').length} 个警告\n`);
    }
    return ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
  },
};

// ---------------------------------------------------------------------------
// new / copy / render
// ---------------------------------------------------------------------------

const newCommand = {
  name: 'new',
  summary: '快捷新建一条提示词（独占创建，不覆盖）',
  usage: 'fa new <分类>/<slug> [--title <标题>] [--description <描述>] [--tags a,b] [--pinned] [--body <正文> | --from <文件>] [--json]',
  details:
    '正文可用 --body 或 --from 指定；都省略时写入占位正文。正文支持 {{变量:默认值}} 与 {{DATE}}。' +
    '同名提示词已存在时返回冲突，绝不覆盖。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { title: 'string', description: 'string', tags: 'string', pinned: 'flag', body: 'string', from: 'string', json: 'flag' },
      'new',
    );
    if (positionals.length !== 1) throw usageError('用法: fa new <分类>/<slug> [选项]');
    if (options.body !== undefined && options.from !== undefined) throw inputError('--body 与 --from 不能同时使用');
    const ref = parseRef(positionals[0]);
    let body;
    if (options.from !== undefined) body = await readTextFile(path.resolve(ctx.cwd, options.from), '正文文件');
    else if (options.body !== undefined) body = options.body;
    else body = DEFAULT_NEW_BODY;
    const tags = options.tags === undefined
      ? []
      : [...new Set(String(options.tags).split(/[,，\s]+/).map((tag) => tag.trim()).filter(Boolean))];
    const title = options.title !== undefined && String(options.title).trim() !== '' ? String(options.title).trim() : ref.slug;
    const document = {
      ref,
      frontmatter: {
        title,
        slug: ref.slug,
        category: ref.category,
        tags,
        description: options.description ?? '',
        pinned: options.pinned === true,
        variables: [],
      },
      body,
      relativePath: `${ref.category}/${ref.slug}.md`,
    };
    const result = await openRepo(ctx.root).write(document, { mode: 'create' });
    if (options.json || ctx.json) {
      printJson(ctx.io, { ...result, document: { ...document, ref: result.ref } });
    } else {
      ctx.io.writeStdout(`已新建 ${refLabel(result.ref)}（${result.relativePath}）\n`);
      ctx.io.writeStdout(`文件: ${path.join(ctx.root, result.relativePath)}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const copyCommand = {
  name: 'copy',
  summary: '渲染提示词并复制到系统剪贴板',
  usage: 'fa copy <分类>/<slug> [--var 名称=值]... [--vars-json <JSON>] [--print] [--json]',
  details:
    '先用核心渲染（行内默认值、DATE、frontmatter 声明与 --var/--vars-json），再把结果复制到剪贴板。' +
    '剪贴板工具不可用时把渲染结果写到标准输出并在 stderr 提示。--print 在复制成功后也打印正文。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { var: 'multi', 'vars-json': 'string', print: 'flag', json: 'flag' },
      'copy',
    );
    if (positionals.length !== 1) throw usageError('用法: fa copy <分类>/<slug> [--var 名称=值]...');
    const { record, text } = await renderPrompt(ctx, positionals[0], options);
    let copied = false;
    let reason = '';
    try {
      const outcome = await ctx.clipboard(text);
      if (typeof outcome === 'boolean') copied = outcome;
      else if (outcome && typeof outcome === 'object') {
        copied = outcome.copied === true;
        reason = outcome.error ?? '';
      }
      if (!copied && reason === '') reason = '剪贴板不可用';
    } catch (error) {
      copied = false;
      reason = error instanceof Error ? error.message : String(error);
    }
    if (options.json || ctx.json) {
      printJson(ctx.io, { ref: record.ref, copied, text, ...(copied ? {} : { warning: reason }) });
    } else if (copied) {
      ctx.io.writeStdout(`已复制 ${refLabel(record.ref)} 到剪贴板（${text.length} 字）\n`);
      if (options.print) ctx.io.writeStdout(text.endsWith('\n') ? text : `${text}\n`);
    } else {
      ctx.io.writeStderr(`fa: 剪贴板不可用（${reason}），已把渲染结果输出到标准输出\n`);
      ctx.io.writeStdout(text.endsWith('\n') ? text : `${text}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const renderCommand = {
  name: 'render',
  summary: '渲染提示词模板（支持行内默认值与 DATE）',
  usage: 'fa render <分类>/<slug> [--var 名称=值]... [--vars-json <JSON>] [--json]',
  details:
    '只生成文本，不执行任何命令。{{变量:默认值}} 与 {{DATE}}（UTC 当天日期）由核心处理；' +
    '值中的模板符号、美元符号与换行按普通文本处理；必填变量缺失或为空白时报错。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { var: 'multi', 'vars-json': 'string', json: 'flag' },
      'render',
    );
    if (positionals.length !== 1) throw usageError('用法: fa render <分类>/<slug> [--var 名称=值]...');
    const { record, text } = await renderPrompt(ctx, positionals[0], options);
    if (options.json || ctx.json) {
      printJson(ctx.io, { ref: record.ref, text });
    } else {
      ctx.io.writeStdout(text.endsWith('\n') ? text : `${text}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------

function printSyncResult(io, result, options) {
  const header = result.dryRun
    ? `同步预览（dry-run，未写入）: ${result.target} -> ${result.destinationRoot}`
    : `同步${result.applied && !result.blocked ? '完成' : '被阻止'}: ${result.target} -> ${result.destinationRoot}`;
  io.writeStdout(`${header}\n`);
  for (const entry of result.entries) io.writeStdout(`${formatSyncEntry(entry)}\n`);
  io.writeStdout(`  ${syncCountsLine(result.counts)}\n`);
  if (result.dryRun) io.writeStdout('  dry-run 未写入任何文件（含 .fa-sync.json）；加 --apply 执行。\n');
  if (result.blocked) io.writeStdout('  目标映射发生碰撞，本次未写入或删除任何文件。\n');
  if (result.error) io.writeStdout(`  错误: ${result.error}\n`);
  void options;
}

const syncCommand = {
  name: 'sync',
  summary: '同步提示词到编程 Agent 命令目录（默认 dry-run，支持 --watch / --clean / --project）',
  usage: 'fa sync [目标...|all] [--apply|--dry-run] [--clean [--all-managed]] [--project] [--watch] [--json]',
  details:
    `目标: ${SYNC_TARGET_NAMES.join('、')}；省略或 all 表示全部。\n` +
    '默认只预览（dry-run），不写任何文件；--apply 才写入并记录到仓库根 .fa-sync.json。\n' +
    '--clean 允许清理源提示词已移除的受管文件（只删除带 FA 标记且摘要一致的受管文件，绝不碰手写文件；预览模式下只报告）。\n' +
    '--clean --all-managed 完整回滚：移除该目标下全部受管文件（仍只限带 FA 标记且摘要一致的文件，透传 allManaged:true 给 runSync；默认仍为预览，--apply 才删除）。\n' +
    '--all-managed 单独使用或与 --watch 同时使用会被拒绝（退出码 2）。\n' +
    '--project 同步到当前目录的项目级命令目录（projectRoot = 当前工作目录）；省略时使用 --home / $HOME / %USERPROFILE% 推导。\n' +
    '--watch 首次执行后监听仓库变化并自动重复同步（--apply 时保持目标目录同步），Ctrl+C 停止。\n' +
    '--json 输出 { dryRun, clean, allManaged, prefix, project, ok, results }；--watch --json 每次运行输出一行 JSON。\n' +
    '存在冲突、被阻止或错误时退出码为 1；未知目标或互斥选项退出码为 2。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { apply: 'flag', 'dry-run': 'flag', clean: 'flag', 'all-managed': 'flag', project: 'flag', watch: 'flag', json: 'flag' },
      'sync',
    );
    if (options.apply && options['dry-run']) throw inputError('--apply 与 --dry-run 不能同时使用');
    const allManaged = options['all-managed'] === true;
    if (allManaged && options.clean !== true) throw inputError('--all-managed 必须与 --clean 一起使用（例: fa sync <目标> --clean --all-managed --apply）');
    if (allManaged && options.watch === true) throw inputError('--all-managed 不能与 --watch 同时使用');
    const dryRun = options.apply !== true;
    const clean = options.clean === true;
    const project = options.project === true;
    const targets = parseSyncTargets(positionals, inputError);
    const sync = await loadSyncModule(ctx);

    const runAll = async () => {
      const results = [];
      for (const target of targets) {
        try {
          const result = await runSyncTarget(ctx, sync, target, { dryRun, clean, project, allManaged });
          results.push(result);
        } catch (error) {
          const { code, message } = formatError(error);
          results.push({
            target,
            destinationRoot: '',
            dryRun,
            applied: false,
            blocked: false,
            entries: [],
            counts: { create: 0, update: 0, unchanged: 0, remove: 0, conflict: 0 },
            error: `${code}: ${message}`,
          });
        }
      }
      return results;
    };

    const emit = (results, at) => {
      const ok = !results.some(syncResultFailed);
      if (options.json || ctx.json) {
        if (options.watch) {
          ctx.io.writeStdout(`${JSON.stringify({ at, dryRun, clean, allManaged, project, prefix: ctx.prefix, ok, results })}\n`);
        } else {
          printJson(ctx.io, { dryRun, clean, allManaged, project, prefix: ctx.prefix, ok, results });
        }
        return ok;
      }
      if (options.watch) ctx.io.writeStdout(`── 同步 ${at} ──\n`);
      for (const result of results) {
        if (result.error && result.entries.length === 0) {
          ctx.io.writeStdout(`同步失败: ${result.target} — ${result.error}\n`);
        } else {
          printSyncResult(ctx.io, result, options);
        }
      }
      return ok;
    };

    if (options.watch) {
      const jsonMode = options.json === true || ctx.json === true;
      // In --json mode stdout is reserved for NDJSON run records; banners go to stderr.
      const banner = (text) => (jsonMode ? ctx.io.writeStderr(text) : ctx.io.writeStdout(text));
      banner(`监听模式已启动: ${ctx.root}（${dryRun ? 'dry-run 预览' : '--apply 写入'}，目标 ${targets.join('、')}，Ctrl+C 停止）\n`);
      await runWatchLoop(ctx, async () => {
        const results = await runAll();
        emit(results, new Date().toISOString());
        banner('等待仓库变化…\n');
      });
      banner('\n监听已停止。\n');
      return CLI_EXIT_CODES.OK;
    }

    const results = await runAll();
    const ok = emit(results, new Date().toISOString());
    return ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
  },
};

// ---------------------------------------------------------------------------
// ui / mcp / mcp-config / config
// ---------------------------------------------------------------------------

async function waitForStop(server, signal) {
  await new Promise((resolve) => {
    let finished = false;
    const onSignal = () => finish();
    const finish = () => {
      if (finished) return;
      finished = true;
      if (signal) signal.removeEventListener('abort', onSignal);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      resolve();
    };
    if (signal?.aborted) {
      finish();
      return;
    }
    if (signal) signal.addEventListener('abort', onSignal, { once: true });
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
  if (server && typeof server.close === 'function') {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(done);
      } catch {
        done();
      }
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch {
          // ignore
        }
      }
      setTimeout(done, 1500).unref?.();
    });
  }
}

async function loadStudio(ctx) {
  if (ctx.modules && typeof ctx.modules.startStudio === 'function') return ctx.modules.startStudio;
  let mod;
  try {
    mod = await import('../../studio/server.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw failureError('MODULE_UNAVAILABLE', 'Web Studio 模块不存在: packages/studio/server.mjs');
    }
    throw error;
  }
  if (typeof mod.startStudio !== 'function') {
    throw failureError('MODULE_UNAVAILABLE', 'packages/studio/server.mjs 缺少 startStudio 导出');
  }
  return mod.startStudio;
}

const uiCommand = {
  name: 'ui',
  summary: '启动本地 Web Studio（只监听本机）',
  usage: 'fa ui [--port <端口>] [--json]',
  details: '调用 packages/studio/server.mjs 的 startStudio({root,prefix,home,projectRoot,port})，打印访问地址；Ctrl+C 停止。',
  async run(ctx) {
    const { options } = parseArgs(ctx.args, { port: 'string', json: 'flag' }, 'ui');
    let port;
    if (options.port !== undefined) {
      if (!/^\d+$/.test(options.port)) throw inputError('--port 必须是 0-65535 的整数');
      port = Number(options.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw inputError('--port 必须是 0-65535 的整数');
    }
    const startStudio = await loadStudio(ctx);
    const studio = await startStudio({
      root: ctx.root,
      prefix: ctx.prefix,
      home: ctx.home,
      projectRoot: ctx.cwd,
      ...(port !== undefined ? { port } : {}),
    });
    const url = studio?.url;
    if (typeof url !== 'string' || url === '') throw failureError('UI_FAILED', 'startStudio 未返回访问地址');
    if (options.json || ctx.json) {
      printJson(ctx.io, { url, root: ctx.root, prefix: ctx.prefix });
    } else {
      ctx.io.writeStdout(`FA 提示词仓 Studio 已启动: ${url}\n`);
      ctx.io.writeStdout(`提示词仓: ${ctx.root} · 前缀: /${ctx.prefix}\n`);
      ctx.io.writeStdout('按 Ctrl+C 停止。\n');
    }
    await waitForStop(studio?.server, ctx.signal);
    return CLI_EXIT_CODES.OK;
  },
};

async function loadMcpBridge(ctx) {
  if (ctx.modules && (typeof ctx.modules.runMcp === 'function' || typeof ctx.modules.mcpConfig === 'function')) {
    return ctx.modules;
  }
  try {
    return await import('../../mcp/src/bridge.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw failureError('MODULE_UNAVAILABLE', 'MCP 桥接模块不存在: packages/mcp/src/bridge.mjs');
    }
    throw error;
  }
}

const mcpCommand = {
  name: 'mcp',
  summary: '启动 MCP 服务（stdio / --http；全局选项命令前后等价，其余参数透传）',
  usage: 'fa mcp [--http] [--allow-write] [--root <目录>] [--prefix <前缀>]',
  details:
    '调用 packages/mcp/src/bridge.mjs 的 runMcp({root,prefix,args})。' +
    'mcp 之后的 --root/--prefix/--home/--json 由 CLI 统一解析（与写在命令前等价，重复且取值不一致按用法错误拒绝），' +
    '不会被透传或静默忽略；其余参数（--http、--allow-write 等）原样透传给 runMcp，stdout 留给 MCP 协议。',
  passthrough: true,
  async run(ctx) {
    const bridge = await loadMcpBridge(ctx);
    if (typeof bridge.runMcp !== 'function') throw failureError('MODULE_UNAVAILABLE', 'MCP 桥接模块缺少 runMcp 导出');
    const code = await bridge.runMcp({ root: ctx.root, prefix: ctx.prefix, args: [...(ctx.rawArgs ?? [])] });
    return typeof code === 'number' ? code : CLI_EXIT_CODES.OK;
  },
};

function formatMcpConfigOutput(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    for (const key of ['text', 'markdown', 'snippet', 'content']) {
      if (typeof result[key] === 'string') return result[key];
    }
  }
  return JSON.stringify(result, null, 2);
}

const mcpConfigCommand = {
  name: 'mcp-config',
  summary: '生成各客户端的 MCP 配置片段',
  usage: 'fa mcp-config <client> [--json]',
  details:
    `调用 packages/mcp/src/bridge.mjs 的 mcpConfig(client,{root,prefix})。\n客户端: ${MCP_CLIENTS_HINT}。` +
    '只打印配置，不写入任何客户端配置文件；--json 输出原始返回值包装。',
  async run(ctx) {
    const { options, positionals } = parseArgs(ctx.args, { json: 'flag' }, 'mcp-config');
    if (positionals.length !== 1) throw usageError(`用法: fa mcp-config <client>（客户端: ${MCP_CLIENTS_HINT}）`);
    const client = positionals[0];
    const bridge = await loadMcpBridge(ctx);
    if (typeof bridge.mcpConfig !== 'function') throw failureError('MODULE_UNAVAILABLE', 'MCP 桥接模块缺少 mcpConfig 导出');
    let result;
    try {
      result = await bridge.mcpConfig(client, { root: ctx.root, prefix: ctx.prefix });
    } catch (error) {
      const code = error?.code;
      if (
        error?.exitCode === 2
        || code === 'USAGE'
        || code === 'INVALID_INPUT'
        || code === 'UNSUPPORTED_CLIENT'
        || code === 'UNKNOWN_CLIENT'
      ) {
        throw usageError(error.message);
      }
      throw error;
    }
    if (options.json || ctx.json) {
      printJson(ctx.io, typeof result === 'object' && result !== null && !Array.isArray(result)
        ? { client, ...result }
        : { client, config: result });
    } else {
      const text = formatMcpConfigOutput(result);
      ctx.io.writeStdout(text.endsWith('\n') ? text : `${text}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const configCommand = {
  name: 'config',
  summary: '查看或修改全局配置 ~/.fa-prompts/config.json {root,prefix}',
  usage: 'fa config [--json] | fa config set <root|prefix> <值>',
  details:
    '优先级：root 为 --root > $FA_PROMPTS_ROOT > config.root > ~/.fa-prompts/prompts；' +
    'prefix 为 --prefix > $FA_PROMPTS_PREFIX > config.prefix > fa。set 只更新指定键并保留其他键。',
  async run(ctx) {
    const { options, positionals } = parseArgs(ctx.args, { json: 'flag' }, 'config');
    if (positionals.length === 0) {
      const payload = {
        configPath: ctx.configPath,
        exists: ctx.configExists,
        error: ctx.configError,
        root: ctx.root,
        rootSource: ctx.rootSource,
        prefix: ctx.prefix,
        prefixSource: ctx.prefixSource,
        config: ctx.config,
      };
      if (options.json || ctx.json) {
        printJson(ctx.io, payload);
      } else {
        ctx.io.writeStdout(`配置文件: ${ctx.configPath}（${ctx.configExists ? '存在' : '不存在'}）\n`);
        if (ctx.configError) ctx.io.writeStdout(`  配置错误: ${ctx.configError}\n`);
        ctx.io.writeStdout(`提示词仓: ${ctx.root}（来源: ${ctx.rootSource}）\n`);
        ctx.io.writeStdout(`命令前缀: ${ctx.prefix}（来源: ${ctx.prefixSource}）\n`);
      }
      return CLI_EXIT_CODES.OK;
    }
    if (positionals[0] !== 'set' || positionals.length !== 3) {
      throw usageError('用法: fa config [--json] | fa config set <root|prefix> <值>');
    }
    const key = positionals[1];
    const value = positionals[2];
    let patch;
    if (key === 'root') {
      if (value.trim() === '') throw inputError('root 不能为空');
      patch = { root: path.resolve(ctx.cwd, expandHome(value.trim(), ctx.home)) };
    } else if (key === 'prefix') {
      patch = { prefix: validatePrefix(value) };
    } else {
      throw usageError('fa config set 只支持 root 或 prefix');
    }
    const written = writeConfig(ctx.home, patch);
    if (options.json || ctx.json) {
      printJson(ctx.io, { configPath: written.path, config: written.config });
    } else {
      ctx.io.writeStdout(`已写入配置: ${written.path}\n`);
      if (written.config.root !== undefined) ctx.io.writeStdout(`  root = ${written.config.root}\n`);
      if (written.config.prefix !== undefined) ctx.io.writeStdout(`  prefix = ${written.config.prefix}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

// ---------------------------------------------------------------------------
// Existing repository commands (list / show / search / validate / add / update / remove / export / import / status)
// ---------------------------------------------------------------------------

const listCommand = {
  name: 'list',
  summary: '列出提示词（按分类 / 置顶 / 标签）',
  usage: 'fa list [--category <分类>] [--tag <标签>]... [--pinned] [--json]',
  details: '读取仓库快照并列出提示词。--json 输出完整记录（含 revision，可用于 update/remove）。',
  async run(ctx) {
    const { options } = parseArgs(ctx.args, { category: 'string', tag: 'multi', pinned: 'flag', json: 'flag' }, 'list');
    const repo = openRepo(ctx.root);
    const records = filterRecords(await repo.list(), options);
    if (options.json || ctx.json) {
      printJson(ctx.io, records);
    } else if (records.length === 0) {
      ctx.io.writeStdout('（没有匹配的提示词）\n');
    } else {
      for (const record of records) ctx.io.writeStdout(`${formatRecordLine(record)}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const showCommand = {
  name: 'show',
  summary: '查看单条提示词与变量',
  usage: 'fa show <分类>/<slug> [--json]',
  details: '显示 frontmatter、变量表（含默认值与 DATE）、修订号与正文。',
  async run(ctx) {
    const { options, positionals } = parseArgs(ctx.args, { json: 'flag' }, 'show');
    if (positionals.length !== 1) throw usageError('用法: fa show <分类>/<slug>');
    const ref = parseRef(positionals[0]);
    const record = await readRecord(openRepo(ctx.root), ref);
    if (options.json || ctx.json) {
      printJson(ctx.io, record);
      return CLI_EXIT_CODES.OK;
    }
    const fm = record.frontmatter;
    let specs = [];
    try {
      specs = templateSpecs(record.body, fm.variables ?? []);
    } catch {
      specs = [];
    }
    const vars = specs
      .map((spec) => `${spec.name}（${spec.required ? '必填' : `可选，默认: ${spec.defaultValue}`}）`)
      .join('、');
    const lines = [
      `分类: ${fm.category}`,
      `短名: ${fm.slug}`,
      `标题: ${fm.title}`,
      `描述: ${fm.description}`,
      `标签: ${(fm.tags ?? []).join(', ')}`,
      `置顶: ${fm.pinned ? '是' : '否'}`,
      `变量: ${vars || '无'}`,
      `路径: ${record.relativePath}`,
      `修订: ${record.revision}`,
      '---',
      record.body,
    ];
    ctx.io.writeStdout(`${lines.join('\n')}${String(record.body).endsWith('\n') ? '' : '\n'}`);
    return CLI_EXIT_CODES.OK;
  },
};

const searchCommand = {
  name: 'search',
  summary: '检索提示词（核心检索：中英、拼音首字母、标签、置顶/常用加权）',
  usage: 'fa search <关键词...> [--category <分类>] [--tag <标签>] [--pinned] [--json]',
  details:
    '直接使用核心 repo.search({text,prefix,...})。支持 /fa:rs 或 /<前缀>:首字母 形式（如 rs 命中 写作/润色），' +
    '标签「常用」或 frequent 与置顶提升排名。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { category: 'string', tag: 'multi', pinned: 'flag', json: 'flag' },
      'search',
    );
    const query = positionals.join(' ').trim();
    if (query === '') throw usageError('用法: fa search <关键词...>');
    const repo = openRepo(ctx.root);
    const searchQuery = { text: query, prefix: ctx.prefix };
    if (options.category !== undefined) searchQuery.category = options.category;
    if (Array.isArray(options.tag) && options.tag.length > 0) searchQuery.tags = options.tag;
    if (options.pinned === true) searchQuery.pinnedOnly = true;
    const { items, total } = await repo.search(searchQuery);
    if (options.json || ctx.json) {
      printJson(ctx.io, { query, prefix: ctx.prefix, total, items });
    } else if (items.length === 0) {
      ctx.io.writeStdout('（没有匹配的提示词）\n');
    } else {
      for (const item of items) ctx.io.writeStdout(`${formatSummaryLine(item)}\n`);
      ctx.io.writeStdout(`共 ${total} 条${total > items.length ? `，显示 ${items.length} 条` : ''}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const validateCommand = {
  name: 'validate',
  summary: '校验仓库结构与 frontmatter',
  usage: 'fa validate [--json]',
  details: '输出机器可读诊断；存在 error 级问题时退出码为 1。',
  async run(ctx) {
    const { options } = parseArgs(ctx.args, { json: 'flag' }, 'validate');
    const report = await openRepo(ctx.root).validate();
    if (options.json || ctx.json) {
      printJson(ctx.io, report);
    } else {
      for (const issue of report.issues ?? []) {
        const where = [issue.path, issue.field].filter(Boolean).join(' ');
        ctx.io.writeStdout(
          `${issue.severity === 'error' ? '错误' : '警告'} [${issue.code}]${where ? ` ${where}` : ''}: ${issue.message}\n`,
        );
      }
      ctx.io.writeStdout(
        `${report.ok ? '校验通过' : '校验未通过'}：${report.promptCount} 条提示词，${(report.issues ?? []).length} 个问题\n`,
      );
    }
    return report.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.ERROR;
  },
};

const addCommand = {
  name: 'add',
  summary: '新建一条提示词（独占创建）',
  usage: 'fa add <提示词.md> [--json]',
  details: '从带 frontmatter 的 Markdown 文件读取提示词，路径由 category/slug 重新计算；同名已存在时失败。',
  async run(ctx) {
    const { options, positionals } = parseArgs(ctx.args, { json: 'flag' }, 'add');
    if (positionals.length !== 1) throw usageError('用法: fa add <提示词.md>');
    const raw = await readTextFile(path.resolve(ctx.cwd, positionals[0]), '输入文件');
    const document = parsePromptMarkdown(raw);
    const result = await openRepo(ctx.root).write(document, { mode: 'create' });
    if (options.json || ctx.json) {
      printJson(ctx.io, result);
    } else {
      ctx.io.writeStdout(`已新建 ${refLabel(result.ref)}（${result.relativePath}，修订 ${result.revision}）\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const updateCommand = {
  name: 'update',
  summary: '更新一条提示词（匹配所读修订）',
  usage: 'fa update <提示词.md> [--expected-revision <修订>] [--json]',
  details: '未传 --expected-revision 时自动读取当前修订；文件被外部修改导致修订不一致时拒绝写入。',
  async run(ctx) {
    const { options, positionals } = parseArgs(ctx.args, { 'expected-revision': 'string', json: 'flag' }, 'update');
    if (positionals.length !== 1) throw usageError('用法: fa update <提示词.md> [--expected-revision <修订>]');
    const raw = await readTextFile(path.resolve(ctx.cwd, positionals[0]), '输入文件');
    const document = parsePromptMarkdown(raw);
    const repo = openRepo(ctx.root);
    const current = await readRecord(repo, document.ref);
    const expectedRevision = options['expected-revision'] ?? current.revision;
    const result = await repo.write(document, { mode: 'update', expectedRevision });
    if (options.json || ctx.json) {
      printJson(ctx.io, result);
    } else {
      ctx.io.writeStdout(`已更新 ${refLabel(result.ref)}（${result.relativePath}，修订 ${result.revision}）\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const removeCommand = {
  name: 'remove',
  summary: '删除一条提示词（匹配所读修订）',
  usage: 'fa remove <分类>/<slug> [--expected-revision <修订>] [--json]',
  details: '未传 --expected-revision 时自动读取当前修订；修订不一致时拒绝删除。',
  async run(ctx) {
    const { options, positionals } = parseArgs(ctx.args, { 'expected-revision': 'string', json: 'flag' }, 'remove');
    if (positionals.length !== 1) throw usageError('用法: fa remove <分类>/<slug> [--expected-revision <修订>]');
    const ref = parseRef(positionals[0]);
    const repo = openRepo(ctx.root);
    const current = await readRecord(repo, ref);
    const expectedRevision = options['expected-revision'] ?? current.revision;
    await repo.remove(ref, { expectedRevision });
    if (options.json || ctx.json) {
      printJson(ctx.io, { removed: ref });
    } else {
      ctx.io.writeStdout(`已删除 ${refLabel(ref)}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

const exportCommand = {
  name: 'export',
  summary: '导出带版本的 JSON 交换包',
  usage: 'fa export [--out <文件>] [--json]',
  details: '未传 --out 时把 fa-prompts-export v1 JSON 写到标准输出。',
  async run(ctx) {
    const { options } = parseArgs(ctx.args, { out: 'string', json: 'flag' }, 'export');
    const bundle = await openRepo(ctx.root).exportAll();
    if (options.out === undefined) {
      ctx.io.writeStdout(`${JSON.stringify(bundle, null, 2)}\n`);
      return CLI_EXIT_CODES.OK;
    }
    const outPath = path.resolve(ctx.cwd, options.out);
    const outIssue = findUnsafeChainComponent(outPath, { finalKind: 'file' });
    if (outIssue !== null) {
      const reason = outIssue.reason === 'link' ? '是符号链接或目录联接' : '不是普通文件';
      throw failureError('UNSAFE_PATH', `导出路径中存在不安全的组件（${reason}）: ${outIssue.component}`);
    }
    ensureDirChainSafe(path.dirname(outPath), { label: '导出目录' });
    const existed = lstatOrNull(outPath);
    if (existed !== null && (existed.isSymbolicLink() || !existed.isFile())) {
      throw failureError('UNSAFE_PATH', `导出目标不是普通文件（或是链接）: ${outPath}`);
    }
    try {
      await writeFile(outPath, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: 'utf8', flag: existed === null ? 'wx' : 'w' });
    } catch (error) {
      throw failureError('IO_ERROR', `无法写入导出文件 ${outPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (options.json || ctx.json) {
      printJson(ctx.io, { out: outPath, count: bundle.prompts?.length ?? 0 });
    } else {
      ctx.io.writeStdout(`已导出 ${bundle.prompts?.length ?? 0} 条提示词到 ${outPath}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

function formatPreviewLines(preview) {
  const lines = [
    `导入预览（格式 ${preview.bundleFormat} v${preview.bundleVersion}，快照 ${preview.snapshotRevision}）`,
    `  新增: ${preview.additions?.length ?? 0}`,
    `  重复: ${preview.duplicates?.length ?? 0}`,
    `  冲突: ${preview.conflicts?.length ?? 0}`,
    `  错误: ${preview.invalid?.length ?? 0}`,
  ];
  for (const ref of preview.additions ?? []) lines.push(`  + 新增 ${refLabel(ref)}`);
  for (const ref of preview.duplicates ?? []) lines.push(`  = 重复 ${refLabel(ref)}`);
  for (const conflict of preview.conflicts ?? []) {
    lines.push(`  ! 冲突 ${refLabel(conflict.ref)}（现有 ${conflict.existingPath} / 来包 ${conflict.incomingPath}，处理 ${conflict.resolution}）`);
  }
  for (const issue of preview.invalid ?? []) {
    const where = [issue.path, issue.field].filter(Boolean).join(' ');
    lines.push(`  x 错误 [${issue.code}]${where ? ` ${where}` : ''}: ${issue.message}`);
  }
  return lines;
}

const importCommand = {
  name: 'import',
  summary: '预览并导入 JSON 交换包（冲突默认跳过）',
  usage: 'fa import <交换包.json> [--apply] [--conflict skip|overwrite|error] [--json]',
  details: '默认只预览不写盘。加 --apply 才导入；包内存在错误时不写入。',
  async run(ctx) {
    const { options, positionals } = parseArgs(
      ctx.args,
      { apply: 'flag', conflict: 'string', json: 'flag' },
      'import',
    );
    if (positionals.length !== 1) throw usageError('用法: fa import <交换包.json> [--apply] [--conflict skip|overwrite|error]');
    const policy = options.conflict;
    if (policy !== undefined && !['skip', 'overwrite', 'error'].includes(policy)) {
      throw inputError('--conflict 只接受 skip、overwrite 或 error');
    }
    const raw = await readTextFile(path.resolve(ctx.cwd, positionals[0]), '交换包');
    let bundle;
    try {
      bundle = JSON.parse(raw);
    } catch (error) {
      throw failureError('INVALID_INPUT', `交换包不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const repo = openRepo(ctx.root);
    const preview = await repo.previewImport(bundle);
    if (!options.apply) {
      if (options.json || ctx.json) printJson(ctx.io, { applied: false, preview });
      else ctx.io.writeStdout(`${formatPreviewLines(preview).join('\n')}\n（预览模式，未写入；加 --apply 执行导入）\n`);
      return CLI_EXIT_CODES.OK;
    }
    if (Array.isArray(preview.invalid) && preview.invalid.length > 0) {
      if (options.json || ctx.json) printJson(ctx.io, { applied: false, preview, error: '导入包包含错误，未写入' });
      else {
        ctx.io.writeStdout(`${formatPreviewLines(preview).join('\n')}\n`);
        ctx.io.writeStderr('fa: VALIDATION_FAILED 导入包包含错误，未写入任何提示词\n');
      }
      return CLI_EXIT_CODES.ERROR;
    }
    const result =
      policy === undefined
        ? await repo.applyImport(bundle, preview)
        : await repo.applyImport(bundle, preview, { conflictPolicy: policy });
    if (options.json || ctx.json) {
      printJson(ctx.io, { applied: true, preview, result });
    } else {
      ctx.io.writeStdout(`${formatPreviewLines(preview).join('\n')}\n`);
      ctx.io.writeStdout(
        `导入完成：新增 ${result.imported?.length ?? 0}，跳过 ${result.skipped?.length ?? 0}，覆盖 ${result.overwritten?.length ?? 0}，冲突 ${result.conflicts?.length ?? 0}\n`,
      );
    }
    return CLI_EXIT_CODES.OK;
  },
};

const statusCommand = {
  name: 'status',
  summary: '查看最近同步状态（只读）',
  usage: 'fa status [--json]',
  details: '读取仓库根 .fa-sync.json（不跟随链接），展示最近一次同步与各目标受管文件数。',
  async run(ctx) {
    const { options } = parseArgs(ctx.args, { json: 'flag' }, 'status');
    let syncModule = null;
    try {
      syncModule = await loadSyncModule(ctx);
    } catch {
      syncModule = null;
    }
    const status = await readStatusCompat(ctx, syncModule);
    if (options.json || ctx.json) {
      printJson(ctx.io, status);
      return CLI_EXIT_CODES.OK;
    }
    if (status === null) {
      ctx.io.writeStdout('尚无同步记录\n');
      return CLI_EXIT_CODES.OK;
    }
    const last = status.lastRun;
    if (last) {
      ctx.io.writeStdout(
        `最近同步: ${last.finishedAt} · ${last.target} · ${last.mode ?? (last.dryRun ? 'dry-run' : 'apply')} · 状态 ${last.status} · ${syncCountsLine({
          create: last.counts?.create ?? 0,
          update: last.counts?.update ?? 0,
          unchanged: last.counts?.unchanged ?? 0,
          remove: last.counts?.remove ?? 0,
          conflict: last.counts?.conflict ?? 0,
        })}\n`,
      );
      if (last.error) ctx.io.writeStdout(`  错误: ${last.error}\n`);
    } else {
      ctx.io.writeStdout('尚无同步记录\n');
    }
    const targets = status.targets && typeof status.targets === 'object' ? Object.entries(status.targets) : [];
    for (const [target, state] of targets) {
      const count = state?.files && typeof state.files === 'object' ? Object.keys(state.files).length : 0;
      ctx.io.writeStdout(`  ${target}: ${state?.destinationRoot ?? '(未知目录)'} · ${count} 个受管文件 · 更新于 ${state?.updatedAt ?? '(未知)'}\n`);
    }
    return CLI_EXIT_CODES.OK;
  },
};

export const COMMANDS = Object.freeze([
  initCommand,
  doctorCommand,
  newCommand,
  copyCommand,
  renderCommand,
  syncCommand,
  uiCommand,
  mcpCommand,
  mcpConfigCommand,
  configCommand,
  listCommand,
  showCommand,
  searchCommand,
  validateCommand,
  addCommand,
  updateCommand,
  removeCommand,
  exportCommand,
  importCommand,
  statusCommand,
]);

export const COMMANDS_BY_NAME = new Map(COMMANDS.map((command) => [command.name, command]));
