/**
 * OpenClaw Skill：禅道工单沉淀（抓取上下文 → LLM 总结 → Word → 飞书）
 * 触发：「沉淀工单 [工单ID]」
 */
require('dotenv').config();

const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const axios = require('axios');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  AlignmentType,
} = require('docx');

/**
 * OpenClaw 宿主通常提供 `@openclaw/sdk`；公共 npm 可能无此包，故提供最小兼容基类便于本地安装依赖与语法检查。
 */
let Skill;
try {
  ({ Skill } = require('@openclaw/sdk'));
} catch (e) {
  console.warn(
    '[zentao-distiller] 未解析到 @openclaw/sdk，使用内置 Skill 占位类。部署到 OpenClaw 时请确保宿主能加载官方 SDK。',
  );
  Skill = class FallbackSkill {
    constructor(opts = {}) {
      this.name = opts.name;
      this.description = opts.description;
      this.triggers = opts.triggers || [];
    }
  };
}

// ---------------------------------------------------------------------------
// 环境变量
// ---------------------------------------------------------------------------

function requireEnv(name) {
  const v = process.env[name];
  if (!v || !String(v).trim()) {
    throw new Error(`缺少环境变量 ${name}`);
  }
  return String(v).trim();
}

function getZentaoBaseUrl() {
  return requireEnv('ZENTAO_API_URL').replace(/\/+$/, '');
}

function getZentaoAuth() {
  return {
    account: requireEnv('ZENTAO_USER'),
    password: requireEnv('ZENTAO_PWD'),
  };
}

function getTokenTtlMs() {
  const raw = process.env.ZENTAO_TOKEN_TTL_MS;
  if (raw && Number.isFinite(Number(raw))) return Number(raw);
  return 20 * 60 * 1000; // 默认 20 分钟，低于常见 24 分钟会话过期窗口
}

function createAxiosHttpsAgent() {
  const reject =
    process.env.ZENTAO_TLS_REJECT_UNAUTHORIZED === undefined
      ? true
      : process.env.ZENTAO_TLS_REJECT_UNAUTHORIZED !== 'false';
  return new https.Agent({ rejectUnauthorized: reject, minVersion: 'TLSv1.2' });
}

function safeJsonPreview(value, maxLen = 500) {
  try {
    const str = typeof value === 'string' ? value : JSON.stringify(value);
    if (!str) return '';
    return str.length > maxLen ? `${str.slice(0, maxLen)}...<truncated>` : str;
  } catch {
    return String(value);
  }
}

function resolveTokenFromLoginResponse(data) {
  if (!data) return '';
  return (
    data.token ||
    data.data?.token ||
    data.data?.sessionID ||
    data.data?.sessionId ||
    data.sessionID ||
    data.sessionId ||
    data.authToken ||
    data.jwt ||
    ''
  );
}

// ---------------------------------------------------------------------------
// 禅道：Token 与 HTTP
// ---------------------------------------------------------------------------

class ZentaoHttpClient {
  constructor() {
    this.baseUrl = getZentaoBaseUrl();
    this.auth = getZentaoAuth();
    this.token = null;
    this.tokenExpiresAt = 0;
    this.axios = axios.create({
      baseURL: this.baseUrl,
      timeout: 120000,
      httpsAgent: createAxiosHttpsAgent(),
      validateStatus: () => true,
    });
  }

  buildFullUrl(urlPath) {
    const raw = String(urlPath || '');
    if (/^https?:\/\//i.test(raw)) return raw;
    const base = this.baseUrl.replace(/\/+$/, '');
    const suffix = raw.startsWith('/') ? raw : `/${raw}`;
    return `${base}${suffix}`;
  }

  isTokenValid() {
    return Boolean(this.token) && Date.now() < this.tokenExpiresAt - 5000;
  }

  async refreshToken() {
    console.log('[zentao-distiller] 正在获取禅道 Token…');
    const tryV1 = async () => {
      const full = this.buildFullUrl('/api.php/v1/tokens');
      console.log('[zentao-distiller] HTTP POST', full);
      const r = await this.axios.post(
        '/api.php/v1/tokens',
        { account: this.auth.account, password: this.auth.password },
        { headers: { 'Content-Type': 'application/json' } },
      );
      return r;
    };
    const tryV2 = async () => {
      const full = this.buildFullUrl('/api.php/v2/users/login');
      console.log('[zentao-distiller] HTTP POST', full);
      const r = await this.axios.post(
        '/api.php/v2/users/login',
        { account: this.auth.account, password: this.auth.password },
        { headers: { 'Content-Type': 'application/json' } },
      );
      return r;
    };

    let res = await tryV1();
    console.log(
      '[zentao-distiller] 登录响应(v1/tokens):',
      `status=${res.status}`,
      `data=${safeJsonPreview(res.data)}`,
    );
    if (res.status === 404 || res.status === 405) {
      console.log('[zentao-distiller] v1/tokens 不可用，尝试 v2/users/login …');
      res = await tryV2();
      console.log(
        '[zentao-distiller] 登录响应(v2/users/login):',
        `status=${res.status}`,
        `data=${safeJsonPreview(res.data)}`,
      );
    }
    if (res.status >= 400) {
      throw new Error(
        `禅道登录失败 HTTP ${res.status}: ${typeof res.data === 'string' ? res.data : JSON.stringify(res.data)}`,
      );
    }
    const data = res.data || {};
    const token = resolveTokenFromLoginResponse(data);
    if (!token) {
      const keys = data && typeof data === 'object' ? Object.keys(data).join(',') : '(non-object)';
      throw new Error(`禅道登录响应无 token：keys=[${keys}] body=${safeJsonPreview(data)}`);
    }
    this.token = token;
    this.tokenExpiresAt = Date.now() + getTokenTtlMs();
    console.log('[zentao-distiller] Token 已缓存，过期时间戳（近似）:', this.tokenExpiresAt);
  }

  async ensureToken() {
    if (!this.isTokenValid()) {
      await this.refreshToken();
    }
  }

  authHeaders() {
    return {
      Token: this.token,
      token: this.token,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  /**
   * 带 401/403 时清 token 重试一次
   */
  async request(config) {
    const method = String(config.method || 'GET').toUpperCase();
    const fullUrl = this.buildFullUrl(config.url);
    console.log(`[zentao-distiller] HTTP ${method} ${fullUrl}`);
    await this.ensureToken();
    const exec = async () =>
      this.axios.request({
        ...config,
        headers: { ...this.authHeaders(), ...config.headers },
      });

    let response = await exec();
    if (response.status === 401 || response.status === 403) {
      console.warn('[zentao-distiller] Token 可能过期，正在刷新后重试…');
      this.token = null;
      this.tokenExpiresAt = 0;
      await this.ensureToken();
      console.log(`[zentao-distiller] HTTP ${method} ${fullUrl} (retry)`);
      response = await exec();
    }
    return response;
  }

  async getJson(urlPath, params) {
    const res = await this.request({ method: 'GET', url: urlPath, params });
    if (res.status === 404) {
      const err = new Error('NOT_FOUND');
      err.status = 404;
      throw err;
    }
    if (res.status >= 400) {
      throw new Error(
        `GET ${urlPath} 失败 ${res.status}: ${typeof res.data === 'string' ? res.data : JSON.stringify(res.data)}`,
      );
    }
    return res.data;
  }

  async getArrayBuffer(urlPath, extraHeaders = {}) {
    const res = await this.request({
      method: 'GET',
      url: urlPath,
      responseType: 'arraybuffer',
      headers: { ...extraHeaders },
    });
    if (res.status >= 400) {
      throw new Error(`下载失败 ${urlPath} HTTP ${res.status}`);
    }
    return Buffer.from(res.data);
  }
}

// ---------------------------------------------------------------------------
// 禅道：Bug、历史、附件
// ---------------------------------------------------------------------------

const BUG_TYPE_ZH = {
  codeerror: '代码错误',
  config: '配置相关',
  install: '安装部署',
  security: '安全相关',
  performance: '性能问题',
  standard: '标准规范',
  automation: '测试脚本',
  designdefect: '设计缺陷',
  others: '其他',
};

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\u00a0/g, ' ')
    .trim();
}

function pickUserName(u) {
  if (!u) return '';
  if (typeof u === 'string') return u;
  return u.realname || u.account || u.name || '';
}

async function fetchBugDetail(client, bugId) {
  console.log('[zentao-distiller] 拉取 Bug 详情, id=', bugId);
  try {
    return await client.getJson(`/api.php/v1/bugs/${bugId}`);
  } catch (e) {
    if (e.message === 'NOT_FOUND' || e.status === 404) {
      const err = new Error('工单不存在');
      err.code = 'BUG_NOT_FOUND';
      throw err;
    }
    throw e;
  }
}

function normalizeActionList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const keys = ['actions', 'histories', 'data', 'items'];
  for (const k of keys) {
    if (Array.isArray(raw[k])) return raw[k];
  }
  return [];
}

function buildCommentsTimeline(actions) {
  const lines = [];
  const sorted = [...actions].sort((a, b) => {
    const da = new Date(a.date || a.time || a.actedDate || 0).getTime();
    const db = new Date(b.date || b.time || b.actedDate || 0).getTime();
    return da - db;
  });
  for (const a of sorted) {
    const comment = stripHtml((a.comment || a.extra || '').trim());
    if (!comment) continue; // 仅拼接「备注」正文，还原排查时间线
    const action = a.action || a.actionType || '';
    const date = a.date || a.time || a.actedDate || '';
    const actor = pickUserName(a.actor) || pickUserName(a.actorID) || '';
    const head = `[${date}] ${actor} ${action}`.trim();
    lines.push(`${head}\n${comment}`);
  }
  return lines.join('\n---\n');
}

/**
 * 尝试多种禅道版本常见的「历史 / 动态」接口；失败则返回空串（不阻断主流程）。
 */
async function fetchBugCommentsTimeline(client, bugId) {
  const candidates = [
    `/api.php/v1/bugs/${bugId}/actions`,
    `/api.php/v1/bugs/${bugId}/histories`,
    `/api.php/v1/histories`,
    `/api.php/v1/actions`,
  ];

  for (const p of candidates) {
    try {
      let data;
      if (p.includes('/histories') && !p.includes(`bugs/${bugId}`)) {
        data = await client.getJson(p, { objectType: 'bug', objectID: bugId });
      } else if (p.endsWith('/actions') && !p.includes(`bugs/${bugId}`)) {
        data = await client.getJson(p, { objectType: 'bug', objectID: bugId });
      } else {
        data = await client.getJson(p);
      }
      const list = normalizeActionList(data);
      if (list.length) {
        console.log('[zentao-distiller] 已获取操作记录条数:', list.length, '端点:', p);
        return buildCommentsTimeline(list);
      }
    } catch (e) {
      console.warn('[zentao-distiller] 操作记录端点不可用（将尝试下一项）:', p, e.message);
    }
  }
  console.warn(
    '[zentao-distiller] 未能获取独立的历史接口数据；若服务端支持，请检查禅道 REST 扩展或版本差异。',
  );
  return '';
}

const TEXT_EXTS = new Set(['.txt', '.eml', '.json', '.log']);
const BINARY_HINT_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
]);

function extOf(fileName) {
  return path.extname(fileName || '').toLowerCase();
}

async function parseAttachmentBuffer(fileName, buffer) {
  const ext = extOf(fileName);
  if (BINARY_HINT_EXTS.has(ext) || ext === '') {
    return { kind: 'hint', text: `[二进制/图片/压缩包，未解析内容] 文件名：${fileName}` };
  }
  try {
    if (ext === '.docx') {
      const { value } = await mammoth.extractRawText({ buffer });
      return { kind: 'text', text: value || '' };
    }
    if (ext === '.pdf') {
      const data = await pdfParse(buffer);
      return { kind: 'text', text: (data && data.text) || '' };
    }
    if (TEXT_EXTS.has(ext)) {
      let text = buffer.toString('utf8');
      if (text.includes('\u0000')) {
        text = buffer.toString('latin1');
      }
      return { kind: 'text', text };
    }
    return {
      kind: 'hint',
      text: `[未支持的扩展名 ${ext || '无'}，跳过内容解析] 文件名：${fileName}`,
    };
  } catch (e) {
    console.warn('[zentao-distiller] 附件解析失败（已记录警告并跳过内容）:', fileName, e.message);
    return { kind: 'hint', text: `[解析失败] ${fileName}: ${e.message}` };
  }
}

/**
 * 下载禅道附件：依次尝试常见 URL 形态（不同版本路径略有差异）。
 */
async function downloadAttachmentBuffer(client, fileMeta) {
  const id = fileMeta.id || fileMeta.fileID || fileMeta.fileId;
  if (!id) throw new Error('附件缺少 id');

  const pathname =
    fileMeta.pathname ||
    fileMeta.path ||
    fileMeta.realPath ||
    fileMeta.filepath ||
    '';

  const urls = [
    `/index.php?m=file&f=read&fileID=${encodeURIComponent(id)}`,
    `/index.php?m=file&f=read&fileID=${encodeURIComponent(id)}&read=download`,
    `/file-read-${id}`,
    `/file-download-${id}-${encodeURIComponent(pathname || 'file')}`,
    `/api.php/v2/files/${id}/download`,
    `/api.php/v1/files/${id}/download`,
  ];

  let lastErr;
  for (const u of urls) {
    try {
      console.log('[zentao-distiller] 尝试下载附件:', u);
      const buf = await client.getArrayBuffer(u);
      if (buf && buf.length) return buf;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('全部下载路径均失败');
}

async function collectAttachmentsText(client, files) {
  if (!Array.isArray(files) || !files.length) {
    console.log('[zentao-distiller] 无附件或附件列表为空');
    return '';
  }
  const parts = [];
  for (const f of files) {
    const title = f.title || f.name || `file-${f.id}`;
    try {
      const buf = await downloadAttachmentBuffer(client, f);
      const parsed = await parseAttachmentBuffer(title, buf);
      const label = `【来源文件名】${title}`;
      parts.push(`${label}\n${parsed.text}`);
    } catch (e) {
      console.warn('[zentao-distiller] 附件下载/处理失败（已跳过该附件）:', title, e.message);
    }
  }
  return parts.filter(Boolean).join('\n\n');
}

function formatBugMainContext(bug) {
  const typeZh = BUG_TYPE_ZH[bug.type] || bug.type || '';
  const sev = bug.severity != null ? String(bug.severity) : '';
  const productLine = [
    bug.productName ? `所属产品：${bug.productName}` : `产品ID：${bug.product}`,
    bug.projectName ? `所属项目：${bug.projectName}` : '',
    bug.executionName ? `所属执行：${bug.executionName}` : '',
  ]
    .filter(Boolean)
    .join('；');

  const moduleLine =
    bug.moduleTitle ||
    bug.moduleName ||
    (bug.module != null ? `模块ID：${bug.module}` : '');

  const deployHint = [
    bug.openedBuild ? `构建/版本：${bug.openedBuild}` : '',
    bug.found ? `发现阶段：${bug.found}` : '',
    bug.hardware ? `硬件环境：${bug.hardware}` : '',
  ]
    .filter(Boolean)
    .join('；');

  const steps = stripHtml(bug.steps || '');

  return [
    `标题：${bug.title || ''}`,
    `Bug 类型：${typeZh}`,
    productLine,
    moduleLine ? `所属模块：${moduleLine}` : '',
    `严重程度：${sev}`,
    deployHint ? `部署/环境信息：${deployHint}` : '',
    `重现步骤：\n${steps}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------------------
// LLM（OpenAI 兼容 HTTP，或 ctx 上的可选封装）
// ---------------------------------------------------------------------------

const LLM_SYSTEM_PROMPT = `你是一个资深的技术支持与架构专家。你的任务是阅读给定的禅道工单流转记录和附件信息，提炼出核心问题和最终解决方案，输出为高密度的标准分析报告。

【强制输出模版】（必须严格按此 Markdown 格式输出）

### 故障现象与场景

（详细描述故障触发的条件、客户/测试的疑问以及具体的报错内容，确保还原真实的业务故障现场。）

### 根因深度剖析

（基于工单备注，详细且精确地描述导致此问题发生的技术原因。如果备注信息不足以得出绝对结论，请根据现有描述给出最符合逻辑的“技术推断”，并标明“推断”。）

### 解决方案与修复动作

（详细列出解决该问题的具体操作步骤、代码修改逻辑或数据订正方案。）

### 知识点总结

（针对此类问题，提炼 1-2 条后续研发或测试在工作中应当注意的排查经验或避坑指南。）

【🚫 绝对禁止的输出红线】

1. 禁止使用任何模糊不清的废话：如“进行了相应的处理”、“需要进一步分析”、“建议查看完整记录”、“工程师修复了该Bug”等。
2. 禁止信息降维：工单中明确提到的环境标识（如“正式环境”）、版本号、特定的参数名、接口路径、报错堆栈片段、数据库表名，必须在报告中原样保留，绝对不可被概括或省略。`;

async function callOpenAICompatibleChat(userPayloadText) {
  const apiKey = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY;
  const base =
    process.env.OPENAI_BASE_URL ||
    process.env.LLM_BASE_URL ||
    'https://api.openai.com/v1';
  const model = process.env.LLM_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  if (!apiKey) {
    throw new Error('缺少 OPENAI_API_KEY（或 LLM_API_KEY）环境变量，无法调用大模型');
  }
  const url = `${base.replace(/\/+$/, '')}/chat/completions`;
  console.log('[zentao-distiller] 调用 LLM:', model, url);

  const res = await axios.post(
    url,
    {
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: LLM_SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            '以下为禅道工单合并上下文（含主单、备注时间线、附件文本）。请严格按系统提示输出 Markdown 报告：\n\n' +
            userPayloadText,
        },
      ],
    },
    {
      timeout: 600000,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    },
  );
  const text = res.data?.choices?.[0]?.message?.content;
  if (!text || !String(text).trim()) {
    throw new Error(`LLM 返回空内容：${JSON.stringify(res.data)}`);
  }
  return String(text).trim();
}

async function invokeLlm(ctx, userPayloadText) {
  if (ctx && typeof ctx.llm?.chat === 'function') {
    console.log('[zentao-distiller] 使用 ctx.llm.chat');
    return ctx.llm.chat({
      system: LLM_SYSTEM_PROMPT,
      user: userPayloadText,
    });
  }
  if (ctx && typeof ctx.openai?.chat === 'function') {
    console.log('[zentao-distiller] 使用 ctx.openai.chat');
    return ctx.openai.chat({
      system: LLM_SYSTEM_PROMPT,
      user: userPayloadText,
    });
  }
  return callOpenAICompatibleChat(userPayloadText);
}

// ---------------------------------------------------------------------------
// Markdown → docx（轻量：按 ### 分段）
// ---------------------------------------------------------------------------

function splitMarkdownSections(md) {
  const lines = String(md).split(/\r?\n/);
  const sections = [];
  let curTitle = '摘要';
  let buf = [];
  const flush = () => {
    sections.push({ title: curTitle, body: buf.join('\n').trim() });
    buf = [];
  };
  for (const line of lines) {
    const m = /^###\s+(.+)$/.exec(line);
    if (m) {
      flush();
      curTitle = m[1].trim();
    } else {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

async function writeDocxFromMarkdown(markdown, outPath) {
  const sections = splitMarkdownSections(markdown);
  const children = [];

  children.push(
    new Paragraph({
      children: [
        new TextRun({ text: '禅道工单经验沉淀', bold: true, size: 32 }),
      ],
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
      spacing: { after: 400 },
    }),
  );

  for (const s of sections) {
    children.push(
      new Paragraph({
        text: s.title,
        heading: HeadingLevel.HEADING_2,
        spacing: { before: 240, after: 120 },
      }),
    );
    const bodyLines = (s.body || '').split(/\r?\n/);
    for (const bl of bodyLines) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: bl || ' ' })],
          spacing: { after: 80 },
        }),
      );
    }
  }

  const doc = new Document({ sections: [{ children }] });
  const buf = await Packer.toBuffer(doc);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, buf);
  console.log('[zentao-distiller] Word 已写入:', outPath);
}

function formatNowCompact() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

function sanitizeModuleForFileName(bug) {
  const raw =
    bug.moduleTitle ||
    bug.moduleName ||
    bug.productName ||
    bug.projectName ||
    '未命名模块';
  return String(raw)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '')
    .slice(0, 80) || '模块';
}

function buildOutputFileName(bug, bugId) {
  const mod = sanitizeModuleForFileName(bug);
  const ts = formatNowCompact();
  return `${mod}-${bugId}-${ts}.docx`;
}

// ---------------------------------------------------------------------------
// 飞书 / OpenClaw：尽量兼容多种 ctx.reply 形态
// ---------------------------------------------------------------------------

async function replyText(ctx, text) {
  if (!ctx || typeof ctx.reply !== 'function') {
    console.log('[zentao-distiller] 无 ctx.reply，文本回退输出:', text);
    return;
  }
  await ctx.reply({
    msg_type: 'text',
    content: { text },
  });
}

async function replyWithLocalDocx(ctx, absPath, displayName) {
  const attempts = [];

  if (typeof ctx.reply === 'function') {
    attempts.push(async () => {
      await ctx.reply({
        msg_type: 'file',
        content: { file_path: absPath, file_name: displayName, path: absPath },
      });
    });
    attempts.push(async () => {
      await ctx.reply({ type: 'file', filePath: absPath, fileName: displayName });
    });
    attempts.push(async () => {
      await ctx.reply({ mediaUrl: absPath, fileName: displayName });
    });
  }
  if (ctx && typeof ctx.sendMedia === 'function') {
    attempts.push(async () => {
      await ctx.sendMedia({ mediaUrl: absPath, fileName: displayName });
    });
  }
  if (ctx && typeof ctx.feishu?.sendMedia === 'function') {
    attempts.push(async () => {
      await ctx.feishu.sendMedia({ mediaUrl: absPath, fileName: displayName });
    });
  }

  for (const fn of attempts) {
    try {
      await fn();
      console.log('[zentao-distiller] 已通过 ctx 发送文件:', displayName);
      return true;
    } catch (e) {
      console.warn('[zentao-distiller] 发送文件尝试失败:', e.message);
    }
  }

  await replyText(
    ctx,
    `文档已生成，但当前运行环境未成功匹配文件发送 API。\n文件名：${displayName}\n绝对路径：${absPath}\n请由宿主或运维参考 OpenClaw 飞书 outbound 的本地文件发送能力进行对接。`,
  );
  return false;
}

// ---------------------------------------------------------------------------
// Skill
// ---------------------------------------------------------------------------

function extractBugIdFromText(text) {
  if (!text) return null;
  const m = String(text).match(/沉淀工单\s*[\[【]?\s*(\d+)\s*[\]】]?/);
  return m ? Number(m[1]) : null;
}

/**
 * 核心流程：抓取工单 -> 调用 LLM -> 生成 Word
 * @param {number|string} bugIdInput 工单 ID
 * @param {object} options
 * @param {object|null} options.ctx OpenClaw 上下文（本地测试可不传）
 * @param {boolean} options.cleanup 是否流程结束后删除文件（默认 false，便于本地验证）
 * @param {string} options.outputDir 输出目录（默认系统临时目录）
 * @returns {Promise<{bugId:number,fileName:string,filePath:string,markdown:string}>}
 */
async function processTicket(bugIdInput, options = {}) {
  const ctx = options.ctx || null;
  const cleanup = options.cleanup === true;
  const bugId = Number(bugIdInput);
  if (!Number.isFinite(bugId) || bugId <= 0) {
    throw new Error(`无效工单ID: ${bugIdInput}`);
  }

  let outPath;
  try {
    const client = new ZentaoHttpClient();
    const bug = await fetchBugDetail(client, bugId);

    const mainCtx = formatBugMainContext(bug);
    let timeline = await fetchBugCommentsTimeline(client, bugId);
    if (!timeline) {
      timeline = '（未获取到独立历史接口；如禅道未开放对应 REST，请依赖主单「重现步骤」与附件。）';
    }

    let attachmentPart = '';
    try {
      attachmentPart = await collectAttachmentsText(client, bug.files || []);
    } catch (e) {
      console.warn('[zentao-distiller] 附件批量处理异常（继续主流程）:', e.message);
    }

    const bundle = [
      '【主单信息】',
      mainCtx,
      '',
      '【备注时间线 / 操作记录】',
      timeline,
      '',
      '【附件解析文本】',
      attachmentPart || '（无可用附件文本）',
    ].join('\n');

    const mdReport = await invokeLlm(ctx, bundle);

    const tmpRoot = options.outputDir || path.join(os.tmpdir(), 'openclaw-zentao-distiller');
    const fname = buildOutputFileName(bug, bugId);
    outPath = path.join(tmpRoot, fname);
    await writeDocxFromMarkdown(mdReport, outPath);

    if (ctx) {
      await replyText(ctx, `工单 ${bugId} 已生成经验总结文档：${fname}`);
      await replyWithLocalDocx(ctx, outPath, fname);
    }

    const result = { bugId, fileName: fname, filePath: outPath, markdown: mdReport };

    if (cleanup) {
      try {
        await fs.unlink(outPath);
        console.log('[zentao-distiller] 已清理临时文件:', outPath);
      } catch (e) {
        console.warn('[zentao-distiller] 清理临时文件失败:', outPath, e.message);
      }
    }

    return result;
  } catch (e) {
    if (ctx) {
      console.error('[zentao-distiller] 处理失败:', e);
      if (e.code === 'BUG_NOT_FOUND' || /工单不存在/.test(e.message)) {
        await replyText(ctx, '工单不存在，请检查 ID 或权限。');
      } else {
        await replyText(
          ctx,
          `处理失败：${e.message || e}\n请查看 OpenClaw 服务端日志中的 [zentao-distiller] 前缀行。`,
        );
      }
    }
    throw e;
  }
}

class ZentaoDistillerSkill extends Skill {
  constructor() {
    super({
      name: 'zentao-distiller',
      description: '沉淀禅道工单为 Word 并发回飞书',
      triggers: [{ type: 'keyword', rule: /沉淀工单/ }],
    });
  }

  async handle(ctx) {
    const text =
      ctx?.message?.content?.text ||
      ctx?.message?.text ||
      ctx?.rawText ||
      '';
    const bugId = extractBugIdFromText(text);
    console.log('[zentao-distiller] 收到指令，解析文本:', text, 'bugId=', bugId);

    if (!bugId) {
      await replyText(ctx, '请使用格式：沉淀工单 [工单ID]，例如：沉淀工单 267017');
      return;
    }
    try {
      await processTicket(bugId, { ctx, cleanup: true });
    } catch (e) {
      console.error('[zentao-distiller] 处理失败:', e);
      if (e.code === 'BUG_NOT_FOUND' || /工单不存在/.test(e.message)) {
        await replyText(ctx, '工单不存在，请检查 ID 或权限。');
        return;
      }
      await replyText(
        ctx,
        `处理失败：${e.message || e}\n请查看 OpenClaw 服务端日志中的 [zentao-distiller] 前缀行。`,
      );
    }
  }
}

module.exports = ZentaoDistillerSkill;
module.exports.processTicket = processTicket;
