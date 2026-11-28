'use strict';

/* 单文件/绿色桌面版把 .env / data 放在启动目录；源码与 Docker 仍用项目目录 */
const DESKTOP = process.pkg || process.env.ROS_DESKTOP === '1';
/* 本次进程启动时刻：用来区分「本次更新中」与「上次容器/进程遗留」的进度状态 */
const BOOT_AT = Date.now();
const APP_DIR = process.env.ROS_BASE_DIR ? require('path').resolve(process.env.ROS_BASE_DIR)
  : (process.pkg ? require('path').dirname(process.execPath) : __dirname);

/* 读取同目录 .env（零依赖），已存在的环境变量优先 */
try {
  const envPath = require('path').join(APP_DIR, '.env');
  if (require('fs').existsSync(envPath)) {
    for (const line of require('fs').readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch (e) { /* ignore */ }

const http = require('http');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { GROUPS, SECTIONS, SECTION_MAP, seed, makeLog } = require('./catalog');
const updates = require('./updates');
const quicksetup = require('./quicksetup');
const selfupdate = require('./selfupdate');

const HOST = process.env.HOST || (DESKTOP ? '127.0.0.1' : '0.0.0.0');
const INTERVAL = Math.max(500, Number(process.env.POLL_INTERVAL_MS || 1000));
/* 连接表计数较重：独立低频采集（默认 5 秒），不跟随每秒的流量轮询 */
const CONN_INTERVAL = Math.max(3000, Number(envNum('CONN_POLL_INTERVAL_MS', 5000)));
const HISTORY = Math.max(30, Number(envNum('HISTORY_POINTS', 180)));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(APP_DIR, 'data');
const APP_RUNTIME_FILE = path.join(DATA_DIR, 'app-runtime.json');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const TOPOLOGY_FILE = path.join(DATA_DIR, 'topology.json');
const TOPO_ICON_DIR = path.join(DATA_DIR, 'topology-icons');
const BACKUP_STATUS_FILE = path.join(DATA_DIR, 'backup-status.json');
const QUALITY_NW_FILE = path.join(DATA_DIR, 'quality-netwatch.json');
const DATA_POLICY_FILE = path.join(DATA_DIR, 'data-policy.json');
const BACKUP_CONFIG_FILE = path.join(DATA_DIR, 'backup-config.json');
const AVATAR_DIR = path.join(DATA_DIR, 'user', 'avatar');
/* 采集数据保留策略：单份最大容量（MB，超过自动分片）、最大保存份数（超过覆盖最旧）。
   给一个月的建议：单份 5 MB / 最多 30 份（≈30 天日分片）。 */
const DEFAULT_DATA_POLICY = { chunkMB: 5, maxFiles: 30, keepDays: 30 };
const DATA_POLICY_LIMITS = { chunkMB: [1, 100], maxFiles: [2, 120], keepDays: [1, 365] };
/* 速率趋势分钟桶：按设备落盘（按天分片），重启后 1h/24h/7d/30d 曲线仍有真实数据。
   Docker 部署已将宿主机 /data 映射到容器内 /app/data，目录随镜像持久化。 */
const TREND_DIR = path.join(DATA_DIR, 'trend');
const LEGACY_SETTINGS = path.join(DATA_DIR, 'settings.json');
let PORT = envNum('PORT', 10086);
function envNum(key, d) { const n = Number(process.env[key]); return Number.isFinite(n) && n > 0 ? n : d; }

/* ================= 设备凭据加密（AES-256-GCM） =================
   落盘的 devices.json 只保存密文；密钥来自 ROS_CENTER_KEY（环境变量，推荐在容器部署时设置），
   否则使用 data/secret.key（首次启动随机生成，权限 0600）。
   内存中的 Device.cfg 保留明文供 RouterOS 登录使用，不写磁盘、不通过任何 API 返回。 */
const SECRET_KEY_FILE = path.join(DATA_DIR, 'secret.key');
const CRED_AAD = Buffer.from('ros-center-device-credentials-v1', 'utf8');
let CRED_KEY = null;
function credentialKey() {
  if (CRED_KEY) return CRED_KEY;
  const env = String(process.env.ROS_CENTER_KEY || '').trim();
  if (env) {
    CRED_KEY = /^[0-9a-fA-F]{64}$/.test(env) ? Buffer.from(env, 'hex')
      : crypto.scryptSync(env, 'ros-center-credential-key-v1', 32);
  } else {
    let raw = '';
    try { raw = fs.readFileSync(SECRET_KEY_FILE, 'utf8').trim(); } catch (e) { /* 首次启动 */ }
    if (/^[0-9a-fA-F]{64}$/.test(raw)) CRED_KEY = Buffer.from(raw, 'hex');
    else {
      CRED_KEY = crypto.randomBytes(32);
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(SECRET_KEY_FILE, CRED_KEY.toString('hex') + '\n', { mode: 0o600 });
      } catch (e) { console.warn('[credentials] cannot persist key file - set ROS_CENTER_KEY to keep credentials decryptable after a volume reset'); }
    }
  }
  return CRED_KEY;
}
function encryptCredential(text) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', credentialKey(), iv);
  c.setAAD(CRED_AAD);
  const enc = Buffer.concat([c.update(s, 'utf8'), c.final()]);
  return 'enc:v1:' + iv.toString('base64url') + ':' + c.getAuthTag().toString('base64url') + ':' + enc.toString('base64url');
}
function decryptCredential(value) {
  if (typeof value !== 'string' || !value) return '';
  if (!value.startsWith('enc:v1:')) return value;   // 兼容旧版明文，启动时自动迁移为密文
  try {
    const parts = value.split(':');
    const iv = parts[2], tag = parts[3], data = parts[4];
    const d = crypto.createDecipheriv('aes-256-gcm', credentialKey(), Buffer.from(iv, 'base64url'));
    d.setAAD(CRED_AAD); d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch (e) { console.warn('[credentials] failed to decrypt a device field - please re-enter the password in the UI'); return ''; }
}
function scrubLegacySettings() {
  try {
    const s = JSON.parse(fs.readFileSync(LEGACY_SETTINGS, 'utf8'));
    if (s && typeof s === 'object' && 'password' in s && s.password) {
      delete s.password;
      fs.writeFileSync(LEGACY_SETTINGS, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
      console.log('[credentials] removed plaintext password from legacy settings.json');
    }
  } catch (e) { /* 文件不存在或格式错误 */ }
}

/* ================= RouterOS binary API ================= */
function encodeLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) { const b = Buffer.alloc(2); b.writeUInt16BE(n | 0x8000); return b; }
  if (n < 0x200000) { const b = Buffer.alloc(3); b[0] = 0xC0 | ((n >> 16) & 0x1F); b.writeUInt16BE(n & 0xFFFF, 1); return b; }
  if (n < 0x10000000) { const b = Buffer.from([0xE0 | ((n >> 24) & 0x0F)]); const b2 = Buffer.alloc(3); b2.writeUIntBE(n & 0xFFFFFF, 0, 3); return Buffer.concat([b, b2]); }
  const b = Buffer.alloc(5); b[0] = 0xF0; b.writeUInt32BE(n, 1); return b;
}
function sentence(words) {
  const parts = words.map((w) => { const b = Buffer.from(String(w), 'utf8'); return Buffer.concat([encodeLength(b.length), b]); });
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}
function parseWords(sw) {
  const out = {};
  for (const raw of sw) {
    if (!raw || raw[0] !== '=') continue;
    const body = raw.slice(1); const i = body.indexOf('=');
    out[i < 0 ? body : body.slice(0, i)] = i < 0 ? '' : body.slice(i + 1);
  }
  return out;
}
class RouterOSAPI {
  constructor(cfg) {
    this.cfg = cfg; this.socket = null; this.buffer = Buffer.alloc(0);
    this.queue = []; this.current = null; this.connected = false; this.sentences = [];
  }
  connect() {
    return new Promise((resolve, reject) => {
      const opts = { host: this.cfg.host, port: this.cfg.port };
      const sock = this.cfg.tls ? tls.connect(opts, { rejectUnauthorized: false }) : net.connect(opts);
      this.socket = sock;
      let settled = false;
      const onErr = (e) => { if (!settled) { settled = true; reject(e); } this._failAll(e); };
      sock.once('error', onErr);
      sock.on('data', (c) => this._onData(c));
      sock.on('close', () => { this.connected = false; this._failAll(new Error('RouterOS connection closed')); });
      const ready = () => {
        if (settled) return;
        settled = true;
        sock.removeListener('error', onErr);
        sock.on('error', (e) => this._failAll(e));
        this.login().then(resolve, reject);
      };
      if (this.cfg.tls) sock.once('secureConnect', ready); else sock.once('connect', ready);
    });
  }
  _failAll(err) {
    if (this.current) { const c = this.current; this.current = null; c.reject(err); }
    while (this.queue.length) this.queue.shift().reject(err);
  }
  async login() {
    const { user, password } = this.cfg;
    let r = await this.exec(['/login', `=name=${user}`, `=password=${password}`]);
    if (r.status.type === 'done' && !r.status.ret) { this.connected = true; return; }
    let ret = r.status.ret;
    if (!ret) { r = await this.exec(['/login', `=name=${user}`]); ret = r.status.ret; }
    if (!ret) throw new Error('RouterOS login failed: no challenge');
    const hash = crypto.createHash('md5').update(Buffer.concat([
      Buffer.from([0]), Buffer.from(password, 'utf8'), Buffer.from(ret, 'hex'),
    ])).digest('hex');
    const r2 = await this.exec(['/login', `=name=${user}`, `=response=00${hash}`]);
    if (r2.status.type === 'trap') throw new Error('RouterOS login failed: ' + (r2.status.message || 'rejected'));
    this.connected = true;
  }
  exec(words, opts = {}) {
    return new Promise((resolve, reject) => { this.queue.push({ words, resolve, reject, onRecord: opts.onRecord || null }); this._pump(); });
  }
  _pump() {
    if (this.current || !this.queue.length || !this.socket || this.socket.destroyed) return;
    this.current = this.queue.shift(); this.sentences = [];
    this.socket.write(sentence(this.current.words));
  }
  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let off = 0;
    while (off < this.buffer.length) {
      const first = this.buffer[off]; let len, lb;
      if ((first & 0x80) === 0) { len = first; lb = 1; }
      else if ((first & 0xC0) === 0x80) { if (this.buffer.length - off < 2) break; len = ((first & 0x3F) << 8) | this.buffer[off + 1]; lb = 2; }
      else if ((first & 0xE0) === 0xC0) { if (this.buffer.length - off < 3) break; len = ((first & 0x1F) << 16) | this.buffer.readUInt16BE(off + 1); lb = 3; }
      else if ((first & 0xF0) === 0xE0) { if (this.buffer.length - off < 4) break; len = ((first & 0x0F) << 24) | this.buffer.readUIntBE(off + 1, 3); lb = 4; }
      else { if (this.buffer.length - off < 5) break; len = this.buffer.readUInt32BE(off + 1); lb = 5; }
      if (len === 0) { off += lb; this._endSentence(); continue; }
      if (this.buffer.length - off - lb < len) break;
      this.sentences.push(this.buffer.toString('utf8', off + lb, off + lb + len)); off += lb + len;
    }
    if (off > 0) this.buffer = this.buffer.slice(off);
  }
  _endSentence() {
    const words = this.sentences; this.sentences = [];
    if (!this.current || !words.length) return;
    if (words[0] === '!re') {
      const rec = parseWords(words);
      if (this.current.onRecord) { try { this.current.onRecord(rec); } catch (e) { /* ignore */ } return; }
      (this.current.re = this.current.re || []).push(rec); return;
    }
    const status = { type: words[0].replace('!', ''), ...parseWords(words.slice(1)) };
    const task = this.current; this.current = null;
    task.resolve({ re: task.re || [], status });
    setImmediate(() => this._pump());
  }
  close() {
    this.connected = false;
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    this._failAll(new Error('client closed'));
  }
}

/* ================= 极简 FTP 客户端（零依赖，仅用于读取 RouterOS 导出的 .rsc） =================
   RouterOS v7 的 /export 经 API 只回空 !done，内容不进 !re；/file/print 对 >4KB 文件
   也不返回 contents。标准做法是 /export file=xxx 写文件，再用 FTP RETR 读回。
   RouterOS FTP 服务与 API 共用同一套用户凭据。这里只实现登录 + PASV + RETR + DELE。 */
/* ftpRetrieveBuffer：返回原始 Buffer（可下载 .backup 二进制）；
   opts.keepRemote=true 时不删除路由器上的文件（下载已有备份必须保留）。 */
function ftpRetrieveBuffer(cfg, remoteName, opts = {}) {
  const timeoutMs = opts.timeoutMs || 30000;
  return new Promise((resolve, reject) => {
    const port = Number(cfg.ftpPort || 21);
    const ctrl = net.connect({ host: cfg.host, port }, () => { /* 等 220 */ });
    let done = false, step = 0, pendingData = '';
    const timer = setTimeout(() => finish(new Error('FTP 读取超时 / FTP timeout')), timeoutMs);
    const finish = (err, buf) => {
      if (done) return; done = true; clearTimeout(timer);
      try { ctrl.destroy(); } catch (e) { /* ignore */ }
      if (err) reject(err); else resolve(buf);
    };
    const send = (cmd) => { try { ctrl.write(cmd + '\r\n'); } catch (e) { finish(e); } };
    ctrl.on('error', (e) => finish(e));
    ctrl.on('data', (chunk) => {
      pendingData += chunk.toString('utf8');
      const lines = pendingData.split('\r\n');
      while (lines.length && lines[lines.length - 1] === '') lines.pop();
      const last = lines[lines.length - 1];
      if (!last || !/^\d{3}( |$)/.test(last)) return;   // 还没收到完整响应行
      pendingData = '';
      const code = parseInt(last.slice(0, 3), 10);
      if (code >= 400 && step !== 5) return finish(new Error('FTP ' + code + ': ' + last.slice(4)));
      if (step === 0) { step = 1; send('USER ' + String(cfg.user || '')); }
      else if (step === 1) { step = 2; send('PASS ' + String(cfg.password || '')); }
      else if (step === 2) { step = 3; send('TYPE I'); }
      else if (step === 3) { step = 4; send('PASV'); }
      else if (step === 4) {
        const m = last.match(/(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/);
        if (!m) return finish(new Error('FTP PASV 响应无法解析'));
        const host = m[1] + '.' + m[2] + '.' + m[3] + '.' + m[4];
        const dport = (parseInt(m[5], 10) << 8) | parseInt(m[6], 10);
        step = 5;
        const dataSock = net.connect({ host, port: dport }, () => { step = 6; send('RETR ' + remoteName); });
        let buffers = [];
        dataSock.on('data', (b) => buffers.push(b));
        dataSock.on('error', (e) => finish(e));
        dataSock.on('end', () => {
          const buf = Buffer.concat(buffers);
          /* 临时导出文件读完后删除，避免堆积；下载已有备份(keepRemote) 必须保留 */
          if (!opts.keepRemote) { step = 7; try { send('DELE ' + remoteName); } catch (e) { /* ignore */ } }
          finish(null, buf);
        });
      }
    });
  });
}
function ftpRetrieve(cfg, remoteName, timeoutMs = 20000) {
  return ftpRetrieveBuffer(cfg, remoteName, { timeoutMs }).then((buf) => buf.toString('utf8'));
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
const bool = (v) => v === 'true' || v === true || v === 'yes' || v === 1 || v === '1';
const rosBool = (v) => (bool(v) ? 'true' : 'false');
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const validHost = (h) => typeof h === 'string' && h.length > 0 && h.length <= 253 && /^[A-Za-z0-9._:\-\[\]]+$/.test(h.trim());
const validPort = (p) => { const n = Number(p); return Number.isInteger(n) && n >= 1 && n <= 65535; };
const validName = (n) => typeof n === 'string' && n.trim().length > 0 && n.trim().length <= 60;
function fmtDuration(s) {
  s = Math.floor(s); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  return (d ? d + 'd' : '') + (h ? h + 'h' : '') + (m ? m + 'm' : '') + sec + 's';
}
/* 把 RouterOS 的 uptime 字符串（如 "1d00:00:00" / "2w3d4h" / "00:05:13"）解析成秒 */
function parseRouterUptime(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0, matched = false;
  const w = s.match(/(\d+)\s*w/i); if (w) { total += Number(w[1]) * 604800; matched = true; }
  const d = s.match(/(\d+)\s*d/i); if (d) { total += Number(d[1]) * 86400; matched = true; }
  const colon = s.match(/(\d{1,3}):(\d{1,2}):(\d{1,2})/);
  if (colon) { total += Number(colon[1]) * 3600 + Number(colon[2]) * 60 + Number(colon[3]); matched = true; }
  else {
    const h = s.match(/(\d+)\s*h/i); if (h) { total += Number(h[1]) * 3600; matched = true; }
    const m = s.match(/(\d+)\s*m(?!s)/i); if (m) { total += Number(m[1]) * 60; matched = true; }
    const sec = s.match(/(\d+)\s*s/i); if (sec) { total += Number(sec[1]); matched = true; }
  }
  return matched ? total : null;
}

/* ================= 流量统计 =================
   唯一数据源：RouterOS /interface/print 的 rx-byte / tx-byte 真实累计字节计数器。
   每秒采样一次，对「每个接口分别」求差分（本次值 - 上次值），同时写入
     · hours[YYYY-MM-DDTHH][接口]  —— 今日按小时的明细 / 趋势
     · days[YYYY-MM-DD][接口]      —— 每日每网口真实用量（日/周/月/累计的唯一依据）
   PPPoE 重拨、接口重建、路由器重启都会把计数器清零：计数器下降时不再丢弃采样，
   而是把「清零后的计数器值」作为自清零以来的真实字节计入（并记一次 reset），
   这样重拨后当天/当月的流量继续累计，不会归零也不会停记。
   32 位计数器回绕单独识别（仅在该设备从未出现 64 位数值时启用）。
   服务长时间停机的断档：差分仍是真实字节，计入当天日合计，但不虚构到某个小时。
   演示模式 / 离线 / 采不到计数器时绝不写历史；无速率积分、无估算、无假数据。 */
const USAGE_VERSION = 3;
const USAGE_KEEP_HOURS = 24 * 400;
const USAGE_KEEP_DAYS = 400;
const USAGE_GAP_MS = 10 * 60 * 1000;
let usageResetNotice = false;
let usageMigrated = false;
let usageDirty = false;
let usageStore = loadUsage();

/* ---- 采集数据保留策略（/data/data-policy.json）---- */
function clampPolicyNum(v, key) {
  const [lo, hi] = DATA_POLICY_LIMITS[key];
  const n = Math.round(num(v, DEFAULT_DATA_POLICY[key]));
  return Math.min(hi, Math.max(lo, n));
}
function loadDataPolicy() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(DATA_POLICY_FILE, 'utf8')); } catch (e) { return { ...DEFAULT_DATA_POLICY, devices: {} }; }
  const policy = {
    chunkMB: clampPolicyNum(raw && raw.chunkMB, 'chunkMB'),
    maxFiles: clampPolicyNum(raw && raw.maxFiles, 'maxFiles'),
    keepDays: clampPolicyNum(raw && raw.keepDays, 'keepDays'),
    devices: {},
  };
  /* 设备级覆盖：只保存真正的覆盖项，未列出的设备继续继承全局策略 */
  if (raw && raw.devices && typeof raw.devices === 'object') {
    for (const [id, p] of Object.entries(raw.devices)) {
      if (!p || typeof p !== 'object' || !/^[a-zA-Z0-9_\-]+$/.test(id)) continue;
      policy.devices[id] = {
        chunkMB: clampPolicyNum(p.chunkMB, 'chunkMB'),
        maxFiles: clampPolicyNum(p.maxFiles, 'maxFiles'),
        keepDays: clampPolicyNum(p.keepDays, 'keepDays'),
      };
    }
  }
  return policy;
}
let dataPolicy = loadDataPolicy();
function policyFor(devId) {
  const o = devId && dataPolicy.devices && dataPolicy.devices[devId];
  return o ? { ...dataPolicy, ...o } : dataPolicy;
}
function saveDataPolicy() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DATA_POLICY_FILE, JSON.stringify(dataPolicy, null, 2) + '\n', { mode: 0o600 }); return true; }
  catch (e) { return false; }
}
/* 备份配置：用户设定的备份名称，最终文件名 = 设备名 + '-' + 备份名称 */
function safeNameStem(v) {
  return String(v == null ? '' : v).replace(/[^\p{L}\p{N}_\-]/gu, '').slice(0, 64);
}
function safeRouterFileName(v, exts) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 128 || s.indexOf('..') >= 0) return '';
  if (!new RegExp('^[\\p{L}\\p{N}_.+\\-]+\\.(' + exts + ')$', 'iu').test(s)) return '';
  return s;
}
function loadBackupConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(BACKUP_CONFIG_FILE, 'utf8'));
    const name = safeNameStem(raw && raw.name).slice(0, 48);
    return { name };
  } catch (e) { return { name: '' }; }
}
let backupConfig = loadBackupConfig();
function saveBackupConfig() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(BACKUP_CONFIG_FILE, JSON.stringify(backupConfig, null, 2) + '\n', { mode: 0o600 }); return true; }
  catch (e) { return false; }
}

function emptyUsageStore() { return { version: USAGE_VERSION, devices: {} }; }
function loadUsage() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')); } catch (e) { return emptyUsageStore(); }
  if (!raw || typeof raw !== 'object' || !raw.devices || typeof raw.devices !== 'object') return emptyUsageStore();
  if (raw.version === USAGE_VERSION) return raw;
  if (raw.version === 2) {
    /* v2 已有「接口 × 小时」桶：沿用并补出每日桶，不清零、不丢历史 */
    usageMigrated = true;
    for (const d of Object.values(raw.devices)) {
      if (!d || typeof d !== 'object') continue;
      d.days = d.days || {};
      for (const [hk, slots] of Object.entries(d.hours || {})) {
        const dk = String(hk).slice(0, 10), day = d.days[dk] || (d.days[dk] = {});
        for (const [name, v] of Object.entries(slots || {})) {
          const s = day[name] || (day[name] = { rx: 0, tx: 0 });
          s.rx += num(v.rx); s.tx += num(v.tx);
        }
      }
      for (const [name, v] of Object.entries(d.perIface || {})) {
        d.perIface[name] = { rx: num(v.rx), tx: num(v.tx), ts: num(d.lastTs) };
      }
      delete d.minutes;
      d.bit64 = false; d.gaps = 0; d.resetLog = []; d.resets = num(d.resets);
    }
    raw.version = USAGE_VERSION;
    usageDirty = true;
    console.log('[usage] v2 history migrated into per-day buckets without data loss');
    return raw;
  }
  usageResetNotice = true;
  console.warn('[usage] legacy mixed-interface history cleared; new history is exact per interface');
  return emptyUsageStore();
}
function saveUsage(force) {
  if (!usageDirty && !force) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USAGE_FILE, JSON.stringify(usageStore) + '\n', { mode: 0o600 });
    usageDirty = false;
    usageResetNotice = false;
  } catch (e) { /* ignore */ }
}

/* ================= 网络拓扑：用户自定义节点（按设备隔离） =================
   自动发现的节点不落盘，每次实时从 RouterOS 邻居表 / DHCP 租约读取；
   这里只保存用户手工添加的节点，避免把可能过期的发现结果固化。 */
let topoStore = loadTopology();
function emptyTopology() { return { v: 1, devices: {} }; }
function loadTopology() {
  try {
    const raw = JSON.parse(fs.readFileSync(TOPOLOGY_FILE, 'utf8'));
    if (raw && raw.v === 1 && raw.devices && typeof raw.devices === 'object') return raw;
  } catch (e) { /* 首次启动 */ }
  return emptyTopology();
}
function saveTopology() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TOPOLOGY_FILE, JSON.stringify(topoStore, null, 2) + '\n', { mode: 0o600 });
    return true;
  } catch (e) { console.warn('[topology] cannot save topology.json:', e.message); return false; }
}
function customTopology(dev) {
  if (!dev || !topoStore.devices[dev.id]) return [];
  const v = topoStore.devices[dev.id].nodes;
  return Array.isArray(v) ? v : [];
}

/* ================= 拓扑按 IP 实时测速 =================
   仅在拓扑节点显式开启 ipRate 且填了 IP 时采集：读连接表 orig-bytes / repl-bytes，
   按 IP 聚合后与上一秒快照求差得到上下行 bps。默认全部关闭，零路由器改动。 */
/* 采样间隔 600ms（下限 400ms）：更快捕捉速率变化，降低显示延迟。
   逐连接差分 + 短窗口平滑仍保留，抖动可控。 */
const IP_RATE_INTERVAL = Math.max(400, envNum('IP_RATE_INTERVAL_MS', 600));
let ipRateTimer = null;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
function ipOf(addr) {
  const s = String(addr || '').trim();
  /* v4: 10.0.0.1:1234 → 10.0.0.1；v6 带端口: [2001:db8::1]:443 → 2001:db8::1；
     v6 裸地址: 2408:826a:... → 原样返回（RouterOS v7 连接表就是裸 IPv6，无方括号）。
     早期版本对裸 IPv6 只取 split(':')[0]（得到 "2408"），导致所有 IPv6 连接匹配不到目标，
     BT 双栈上传被整段漏掉 —— 必须区分。 */
  if (s.startsWith('[')) return s.slice(1, s.indexOf(']') > 0 ? s.indexOf(']') : undefined);
  if (s.includes(':')) {
    /* 多个冒号 = IPv6 裸地址；单个冒号 = IPv4:port */
    if ((s.match(/:/g) || []).length >= 2) return s.split('%')[0].toLowerCase();
    return s.split(':')[0];
  }
  return s;
}
/* IPv6：允许完整地址，去掉 %zone；连接表里的地址形如 [2001:db8::1]:443 */
const IPV6_RE = /^[0-9a-fA-F:]+$/;
const macKey = (v) => String(v == null ? '' : v).trim().toLowerCase().replace(/[^0-9a-f]/g, '');
function validIp(v) {
  const s = String(v || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  return IPV4_RE.test(s) ? s : (IPV6_RE.test(s) && s.includes(':') && s.length >= 3 ? s.toLowerCase() : '');
}
/* 建立 MAC -> [IPv4, IPv6...] 映射：DHCP 租约给 v4，IPv6 邻居表(ND)给 v6。
   SLAAC 的 IPv6 地址会变，按 MAC 动态发现才能持续跟上；读失败就只用节点自填地址。 */
async function macIpMap(dev) {
  const map = new Map();
  const add = (mac, ip) => {
    const k = macKey(mac), v = validIp(ip);
    if (!k || !v) return;
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(v);
  };
  try {
    const leases = await rosPrint(dev, SECTION_MAP.dhcpLeases);
    for (const r of leases || []) if (r && r['mac-address']) add(r['mac-address'], r.address);
  } catch (e) { /* DHCP 租约不可用不影响 IPv6 采集 */ }
  try {
    const r = await dev.api.exec(['/ipv6/neighbor/print']);
    if (!r || !r.status || r.status.type !== 'trap') {
      for (const row of r.re || []) {
        if (!row || !row['mac-address']) continue;
        add(row['mac-address'], row.address);
        if (row.ip) add(row['mac-address'], row.ip);
      }
    }
  } catch (e) { /* IPv6 邻居表不可用（部分 v6 无此路径）时忽略 */ }
  return map;
}
/* 测速目标：每个节点带 id/name/ips[]/mac。有 MAC 时展开该 MAC 在 DHCP + IPv6
   邻居表登记的所有地址，实现双栈聚合；同时保留节点自填 ip（手填 IPv6 也能用）。 */
async function ipRateTargets(dev) {
  const out = [];
  const nodes = customTopology(dev).filter((n) => n && n.ipRate === true && !n.deleted);
  if (!nodes.length) return out;
  /* MAC→IP 映射缓存 10 秒：SLAAC 地址变化不会秒级发生，没必要每秒多读两张表（增加延迟与路由负载） */
  let byMac = dev.ipRateMacMap;
  if (!byMac || Date.now() - (dev.ipRateMacAt || 0) > 10000) {
    byMac = dev.api && dev.api.connected ? await macIpMap(dev) : new Map();
    dev.ipRateMacMap = byMac; dev.ipRateMacAt = Date.now();
  }
  for (const n of nodes) {
    const ips = new Set();
    const own = validIp(n.ip);
    if (own) ips.add(own);
    const mk = macKey(n.mac);
    if (mk && byMac.has(mk)) for (const ip of byMac.get(mk)) ips.add(ip);
    if (!ips.size) continue;
    out.push({ id: n.id, name: String(n.name || n.ip || n.mac || n.id), mac: String(n.mac || ''), ips: [...ips] });
  }
  return out;
}
/* 连接表连接的稳定标识：RouterOS 的 .id 会复用，五元组才稳定。
   连续两次 print 之间连接会生灭，用五元组匹配同一条连接做字节差分。 */
function connKey(r) {
  return [r.protocol || '', ipOf(r['src-address']), r['src-port'] || '',
    ipOf(r['dst-address']), r['dst-port'] || ''].join('|');
}
/* 自读流量：ROS Center 自己通过 API(8728/8729) 读连接表，
   在连接表里表现为 <本机IP> -> <路由器IP>:8728，字节全算到"下载"上。
   这是监控自身产生的假流量，必须排除，否则 NAS 永远显示几百 KB/s 下载。 */
function isSelfApi(r) {
  const dp = String(r['dst-port'] || '');
  return dp === '8728' || dp === '8729';
}
function numBytes(v) {
  /* RouterOS 各版本/主题可能返回 "12345"、"12 345"、"1,234" 或 "1.2MiB" */
  return String(v == null ? '' : v).split('/').reduce((sum, part) => {
    const s = String(part).trim().replace(/[,\s]/g, '');
    const m = s.match(/^([\d.]+)\s*([kmgt]?i?b)?$/i);
    if (!m) return sum;
    let n = Number(m[1]) || 0;
    const u = String(m[2] || '').toLowerCase();
    if (u.startsWith('k')) n *= 1024;
    else if (u.startsWith('m')) n *= 1048576;
    else if (u.startsWith('g')) n *= 1073741824;
    else if (u.startsWith('t')) n *= 1099511627776;
    return sum + n;
  }, 0);
}
function numRate(v) {
  /* RouterOS orig-rate/repl-rate：0bps / 298.4kbps / 1.2Mbps，API 也可能返回裸数字（bps） */
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[\s,]/g, '');
  const m = s.match(/^([\d.]+)([kmgt]?)(?:bps|\/s|b)?$/);
  if (!m) return 0;
  let n = Number(m[1]) || 0;
  const u = m[2];
  if (u === 'k') n *= 1000;
  else if (u === 'm') n *= 1e6;
  else if (u === 'g') n *= 1e9;
  else if (u === 't') n *= 1e12;
  return n;
}
async function pollIpRates() {
  const now = Date.now();
  for (const dev of devices.values()) {
    const targets = await ipRateTargets(dev);
    if (!targets.length) { dev.ipRates.clear(); dev.ipRatePrev.clear(); dev.connBytes = new Map(); dev.ipRateHist = new Map(); continue; }
    if (dev.forceDemo) {
      /* 演示模式：按 IP 生成「量级不同 + 相位不同」的速率，避免多台设备看起来一个样。
         用 IP 的稳定哈希决定基准量级（0.3x~2.4x），末段再决定波动相位。 */
      const t = now / 1000;
      for (const tg of targets) {
        const demoIp = tg.ips[0] || '10.0.0.1';
        const parts = demoIp.split('.').map(Number);
        const last = parts[parts.length - 1] || 1;
        /* 稳定哈希：同一 IP 每次启动得到相同基准，不同 IP 量级明显不同 */
        const h = parts.reduce((a, x, i) => (a * 31 + x * (i + 7)) >>> 0, 17);
        const scale = 0.35 + (h % 100) / 100 * 2.1;          // 0.35x ~ 2.45x
        const phase = (last * 2.399 + (h % 17)) % 6.283;      // 相位错开
        /* 基准速率占主导（量级差异），波动只 ±18%，保证不同 IP 一眼可区分 */
        const rx = Math.max(0, Math.round((3.2e6 * scale) * (1 + Math.sin(t / 5 + phase) * 0.18) + (Math.random() - .5) * 1e5));
        const tx = Math.max(0, Math.round((9e5 * scale) * (1 + Math.sin(t / 7 + phase * .6) * 0.18) + (Math.random() - .5) * 4e4));
        dev.ipRates.set(demoIp, { rxBps: rx, txBps: tx, rxBytes: 0, txBytes: 0, ts: now, name: tg.name, id: tg.id });
      }
      continue;
    }
    if (!(dev.api && dev.api.connected)) { dev.ipRates.clear(); dev.ipRatePrev.clear(); dev.connBytes = new Map(); dev.ipRateHist = new Map(); continue; }
    /* 展开所有目标地址（双栈节点会同时含 IPv4 与 IPv6），两张连接表都查 */
    const want = new Set(targets.flatMap((t) => t.ips));
    const need4 = [...want].some((ip) => !ip.includes(':'));
    const need6 = [...want].some((ip) => ip.includes(':'));
    /* 关键：v7 连接表没有 bytes 字段，把它写进 proplist 会让 print trap。
       api.exec 对 trap 仍是 resolve，旧代码直接读空 re，于是所有 IP 速率为 0，
       前端回退到同一个接口的总速率 —— 表现为「所有设备速率一模一样」。
       orig-rate/repl-rate 是 RouterOS 原生实时速率（bps），比字节差分更及时、更准；
       FastTrack 流量不计入 orig-bytes，而是单独记在 *-fasttrack-bytes，必须一起取。 */
    /* 必须显式 proplist 请求 rate 字段：RouterOS 默认 print 不返回 orig-rate/repl-rate，
       全字段读取时 rate 为空（实测上行从 268KB/s 掉到 50KB/s）。 */
    const props = '=.proplist=.id,protocol,src-address,src-port,dst-address,dst-port,orig-bytes,repl-bytes,orig-rate,repl-rate,orig-fasttrack-bytes,repl-fasttrack-bytes';
    async function connectionRows(path) {
      const run = async (words) => {
        const r = await dev.api.exec(words);
        if (r.status && r.status.type === 'trap') return { trap: r.status.message || 'connection print trapped', rows: [] };
        return { trap: '', rows: r.re || [] };
      };
      const a = await run([path, props]);
      if (a.trap || !a.rows.length) {
        const b = await run([path]);
        if (!b.trap) return b.rows;
      }
      /* v6 只有 bytes：proplist 拿不到计数时再取全字段 */
      if (a.rows.length && !a.rows.some((r) => r['orig-bytes'] !== undefined || r['repl-bytes'] !== undefined)) {
        const b = await run([path]);
        if (!b.trap && b.rows.length) return b.rows;
      }
      return a.rows;
    }
    let rows4 = [], rows6 = [], err = '';
    try {
      const jobs = [];
      if (need4) jobs.push(connectionRows('/ip/firewall/connection/print'));
      if (need6) jobs.push(connectionRows('/ipv6/firewall/connection/print'));
      const results = await Promise.all(jobs);
      if (need4) rows4 = results[0] || [];
      if (need6) rows6 = results[(need4 ? 1 : 0)] || [];
      if (!rows4.length && !rows6.length) err = '连接表为空或读取失败，请检查路由权限与 FastTrack/连接计数';
    } catch (e) { err = e.message || String(e); }
    dev.ipRateError = err;
    if (err) {
      for (const tg of targets) for (const ip of tg.ips) dev.ipRates.set(ip,
        { rxBps: 0, txBps: 0, rxBytes: 0, txBytes: 0, ts: now, name: tg.name, id: tg.id, connections: 0 });
      continue;
    }
    /* ===== 逐连接字节差分（唯一能测准 BT/双栈流量的方式）=====
       RouterOS v7 的 orig-rate/repl-rate 在 IPv6 连接上严重低估（实测 25KB/s vs 真实 284KB/s），
       按 IP 求和的字节快照也会因连接生灭而回退。只有按「五元组」逐条匹配同一连接、累加正向
       字节增量，才是真实吞吐 —— 实测与 Transmission 客户端 290KB/s 精确吻合。
       自读 API 连接（-> 路由器 8728/8729）必须排除，否则监控自身流量会被算成设备下载。 */
    const dt = Math.max(0.5, (now - (dev.ipRateAt || now - 1000)) / 1000);
    dev.ipRateAt = now;
    const prevConn = dev.connBytes || (dev.connBytes = new Map());
    const nowConn = new Map();     // 五元组 -> { up, down, owners:[ip] }
    const hitCount = new Map();    // ip -> 命中连接数
    for (const r of [...rows4, ...rows6]) {
      if (isSelfApi(r)) continue;  /* 排除 ROS Center 自读 API 的假流量 */
      const src = ipOf(r['src-address']), dst = ipOf(r['dst-address']);
      const owners = [];
      if (want.has(src)) owners.push(src);
      if (want.has(dst) && dst !== src && !owners.includes(dst)) owners.push(dst);
      if (!owners.length) continue;
      const k = connKey(r);
      /* FastTrack 字节不计入 orig-bytes，必须加回 *-fasttrack-bytes */
      const orig = numBytes(r['orig-bytes']) + numBytes(r['orig-fasttrack-bytes']);
      const repl = numBytes(r['repl-bytes']) + numBytes(r['repl-fasttrack-bytes']);
      const bytes = (orig || repl) ? 0 : numBytes(r.bytes);
      const up = want.has(src) ? (orig || bytes) : repl;   // 设备发出 = 上行
      const down = want.has(src) ? repl : (orig || bytes); // 设备收到 = 下行
      nowConn.set(k, { up, down, owners });
      for (const ip of owners) hitCount.set(ip, (hitCount.get(ip) || 0) + 1);
    }
    /* 逐连接差分：同一五元组的字节增量，归到它所属的每个目标 IP。
       连接消失只丢自己那份，不会因总和回退把其它连接的增量抵消掉。 */
    const delta = new Map();  // ip -> { up, down }
    for (const [k, cur] of nowConn) {
      const prev = prevConn.get(k);
      if (!prev) continue;
      const dUp = Math.max(0, cur.up - prev.up);
      const dDown = Math.max(0, cur.down - prev.down);
      if (!dUp && !dDown) continue;
      for (const ip of cur.owners) {
        const x = delta.get(ip) || { up: 0, down: 0 };
        x.up += dUp; x.down += dDown; delta.set(ip, x);
      }
    }
    dev.connBytes = nowConn;
    if (!nowConn.size) dev.ipRateError = '连接表有 ' + (rows4.length + rows6.length) + ' 条记录，但匹配目标 IP 的连接为 0（可能全是自读 API 流量）';
    const zero = { up: 0, down: 0 };
    for (const tg of targets) {
      /* 双栈：把该 MAC 的所有 IPv4/IPv6 地址速率相加，得到设备总上下行 */
      let upBytes = 0, downBytes = 0, conns = 0;
      for (const ip of tg.ips) {
        const d = delta.get(ip) || zero;
        upBytes += d.up; downBytes += d.down; conns += hitCount.get(ip) || 0;
      }
      /* 1.8 秒滑动窗口（约 3 个采样点）：摊平 BT 连接生灭抖动的同时把延迟压到最低。
         之前 3 秒窗口会带来 1.5~3 秒的滞后感；600ms 采样 + 1.8s 窗口只需 ~1 秒收敛。
         hist 存 { t, up, down }（每次采样的字节增量），窗口内求和而非相减。 */
      const hist = dev.ipRateHist || (dev.ipRateHist = new Map());
      const h = hist.get(tg.id) || [];
      h.push({ t: now, up: upBytes, down: downBytes });
      const cutoff = now - 1800;
      while (h.length > 1 && h[0].t < cutoff) h.shift();
      hist.set(tg.id, h);
      let sumUp = 0, sumDown = 0, span = 0;
      for (let i = 0; i < h.length; i++) {
        /* 首点作为基准不计入（它是窗口左边界之前的增量，已体现在后续采样里） */
        if (i === 0 && h.length > 1) continue;
        sumUp += h[i].up; sumDown += h[i].down;
        if (i > 0) span += (h[i].t - h[i - 1].t) / 1000;
      }
      if (span < 0.4) { sumUp = upBytes; sumDown = downBytes; span = dt; }
      /* 字节差分算出的是 Byte/s，但 API 契约（拓扑/IP监控/仪表盘）统一用 bit/s，
         前端 fmtBytesRate 会再 ÷8 显示字节单位。这里 ×8 转回 bit/s。 */
      const upBps = Math.max(0, sumUp / span * 8), downBps = Math.max(0, sumDown / span * 8);
      const rec = { rxBps: Math.round(downBps), txBps: Math.round(upBps),
        rxBytes: downBytes, txBytes: upBytes, ts: now, name: tg.name, id: tg.id, connections: conns };
      /* 写入主地址（前端与 /api/ip-rates 都按主地址取），同时给每个地址写一份 */
      for (const ip of tg.ips) if (ip !== tg.ips[0]) dev.ipRates.set(ip, rec);
      dev.ipRates.set(tg.ips[0], rec);
    }
    for (const k of [...dev.ipRatePrev.keys()]) if (!want.has(k)) dev.ipRatePrev.delete(k);
  }
}

/* ================= 拓扑图标库 =================
   图标统一放在 data/topology-icons/：WebUI 上传，或直接把图片拷进该目录也会被识别。
   index.json 存显示名与内容哈希；上传按 sha256 去重，多台设备可复用同一个图标文件。 */
const ICON_INDEX_FILE = path.join(TOPO_ICON_DIR, 'index.json');
/* 允许中文/空格等可读文件名（手动拷入即可被识别），但禁止路径分隔符与控制字符，防目录穿越 */
const ICON_NAME_RE = /^[^\\/:*?"<>|\x00-\x1f]{1,120}\.(png|jpe?g|webp|gif|svg)$/i;
function readIconIndex() {
  try {
    const d = JSON.parse(fs.readFileSync(ICON_INDEX_FILE, 'utf8'));
    return d && d.icons && typeof d.icons === 'object' ? d : { icons: {} };
  } catch (e) { return { icons: {} }; }
}
function saveIconIndex(idx) {
  try {
    fs.mkdirSync(TOPO_ICON_DIR, { recursive: true });
    const tmp = ICON_INDEX_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(idx, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, ICON_INDEX_FILE);
    return true;
  } catch (e) { console.warn('[topology] cannot save icon index:', e.message); return false; }
}
function iconLabel(v, fallback) {
  const s = String(v == null ? '' : v).replace(/[\r\n\t\0-\x1f]/g, ' ').trim().slice(0, 40);
  return s || fallback;
}
/* 把用户命名转成安全文件名：保留中文/空格，去掉路径分隔符与控制字符，留出扩展名与冲突后缀空间 */
function iconSafeBase(v, fallback) {
  const s = String(v == null ? '' : v).replace(/\.[^.]*$/, '') // 去扩展名
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+|\.+$/g, '').trim().slice(0, 60);
  return s || fallback;
}
/* SVG 作为 <img>/<image> 加载时浏览器已禁脚本，这里再做一次净化，移除显式脚本与危险属性 */
function sanitizeSvg(buf) {
  let s = buf.toString('utf8');
  s = s.replace(/<\?xml[^>]*\?>/gi, '').replace(/<!DOCTYPE[^>]*>/gi, '');
  s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '');
  s = s.replace(/\son[a-z]+\s*=\s*(['"])[^'"]*\1/gi, '');
  s = s.replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '');
  s = s.replace(/javascript\s*:/gi, '');
  return Buffer.from(s, 'utf8');
}
function iconUsage() {
  const used = {};
  for (const store of Object.values(topoStore.devices || {})) {
    for (const n of (store && store.nodes) || []) {
      const url = String((n && n.icon) || '');
      if (!url) continue;
      const name = url.split('/').pop();
      (used[name] = used[name] || []).push(String((n && n.name) || (n && n.id) || ''));
    }
  }
  return used;
}
function listTopoIcons() {
  const idx = readIconIndex(), used = iconUsage();
  let files = [];
  try { files = fs.readdirSync(TOPO_ICON_DIR).filter((f) => ICON_NAME_RE.test(f)); } catch (e) { /* 目录尚未创建 */ }
  return files.map((name) => {
    let st;
    try { st = fs.statSync(path.join(TOPO_ICON_DIR, name)); } catch (e) { return null; }
    const meta = idx.icons[name] || {};
    return {
      name, url: '/api/topology/icon/' + name,
      label: iconLabel(meta.label, name.replace(/\.[^.]+$/, '')),
      sha256: String(meta.sha256 || ''),
      size: st.size, mtime: st.mtime.toISOString(),
      usedBy: used[name] || [], managed: !!(meta.sha256 || meta.label),
    };
  }).filter(Boolean).sort((a, b) => (b.usedBy.length - a.usedBy.length) || b.mtime.localeCompare(a.mtime));
}

function usageBucket(dev) {
  if (!usageStore.devices[dev.id]) usageStore.devices[dev.id] = {
    interfaces: [], perIface: {}, lastTs: 0, bit64: false,
    hours: {}, days: {}, resets: 0, resetLog: [], gaps: 0,
  };
  const b = usageStore.devices[dev.id];
  if (!Array.isArray(b.interfaces)) b.interfaces = [];
  if (!b.hours || typeof b.hours !== 'object') b.hours = {};
  if (!b.days || typeof b.days !== 'object') b.days = {};
  if (!b.perIface || typeof b.perIface !== 'object') b.perIface = {};
  if (!Array.isArray(b.resetLog)) b.resetLog = [];
  return b;
}
const pad2 = (n) => String(n).padStart(2, '0');
function dayKey(ts) { const d = new Date(ts); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function hourKey(ts) { const d = new Date(ts); return dayKey(ts) + 'T' + pad2(d.getHours()); }
/* 接口名匹配：精确匹配 + * / ? 通配符（RouterOS 接口名如 ether1、vlan-20、pppoe-out1） */
function matchIface(name, pattern) {
  if (name === pattern) return true;
  if (!/[*?]/.test(pattern)) return false;
  const src = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  try { return new RegExp(src, 'i').test(name); } catch (e) { return false; }
}
function ifaceSelected(name, patterns) {
  return !patterns.length || patterns.some((p) => matchIface(name, p));
}
/* 计数器差分：
   - 正常递增：本次 - 上次
   - 32 位回绕（仅在设备从未出现 64 位数值时）：2^32 - 上次 + 本次
   - 清零（PPPoE 重拨 / 接口重建 / 路由重启）：本次值就是清零以来的真实字节，照实计入
   绝不按速率补值、绝不把清零后的流量丢掉。 */
function counterDelta(prev, cur, bit64) {
  if (cur >= prev) return { d: cur - prev, reset: false };
  if (!bit64 && prev > 0xFF000000 && cur < 0x10000000) return { d: 0x100000000 - prev + cur, reset: false };
  return { d: cur, reset: true };
}
/* 记录一次真实采样。real=false（演示模式 / 离线 / 采不到计数器）时绝不写历史 */
function recordUsage(dev, ifaces, real) {
  const b = usageBucket(dev);
  if (!real || !Array.isArray(ifaces) || !ifaces.length) return;
  const now = Date.now(), prevTs = num(b.lastTs), prev = b.perIface || {};
  const cur = {};
  for (const i of ifaces) {
    if (!i || !i.name || i.rxBytes == null || i.txBytes == null) continue;
    const rx = Number(i.rxBytes), tx = Number(i.txBytes);
    if (!Number.isFinite(rx) || !Number.isFinite(tx) || rx < 0 || tx < 0) continue;
    cur[i.name] = { rx, tx };
    if (rx > 0xFFFFFFFF || tx > 0xFFFFFFFF) b.bit64 = true;
  }
  /* 接口短暂消失时保留旧计数器（7 天），重拨后重新出现才能识别清零并继续累计 */
  const nextPer = {};
  for (const [name, p] of Object.entries(prev)) {
    if (now - num(p.ts, prevTs) < 7 * 86400000) nextPer[name] = p;
  }
  for (const [name, c] of Object.entries(cur)) nextPer[name] = { rx: c.rx, tx: c.tx, ts: now };
  b.perIface = nextPer; b.lastTs = now;
  if (!Object.keys(cur).length) { usageDirty = true; return; }
  const longGap = prevTs > 0 && now - prevTs > USAGE_GAP_MS;
  if (longGap) b.gaps = num(b.gaps) + 1;
  const hour = hourKey(now), day = dayKey(now);
  for (const [name, c] of Object.entries(cur)) {
    const p = prev[name];
    if (!p) continue;                                   // 首次见到该接口：只建基线
    const a = counterDelta(num(p.rx), c.rx, b.bit64), z = counterDelta(num(p.tx), c.tx, b.bit64);
    if (a.reset || z.reset) {
      b.resets = num(b.resets) + 1;
      b.resetLog.push({ ts: now, iface: name, rx: c.rx, tx: c.tx });
      if (b.resetLog.length > 30) b.resetLog.shift();
    }
    const drx = a.d, dtx = z.d;
    if (drx < 0 || dtx < 0 || drx > 1e12 || dtx > 1e12) continue;   // 明显异常值：跳过
    if (!drx && !dtx) continue;
    if (!longGap) {                                     // 长时间停机不虚构小时分布
      const slot = b.hours[hour] || (b.hours[hour] = {});
      const hs = slot[name] || (slot[name] = { rx: 0, tx: 0 });
      hs.rx += drx; hs.tx += dtx;
    }
    const daySlot = b.days[day] || (b.days[day] = {});  // 日合计始终是完整真实差分
    const ds = daySlot[name] || (daySlot[name] = { rx: 0, tx: 0 });
    ds.rx += drx; ds.tx += dtx;
  }
  usageDirty = true;
  const hk = Object.keys(b.hours).sort();
  while (hk.length > USAGE_KEEP_HOURS) { delete b.hours[hk.shift()]; }
  const dk = Object.keys(b.days).sort();
  while (dk.length > USAGE_KEEP_DAYS) { delete b.days[dk.shift()]; }
}
/* 可选接口清单：只取真实接口元数据；仅显式演示模式才用演示接口 */
function usageAvailable(dev) {
  let src = dev.lastPacket && dev.lastPacket.ifaces;
  if (!src || !src.length) src = dev.ifaceMeta.size ? ifacesFromCache(dev) : [];
  if ((!src || !src.length) && dev.forceDemo) src = demoSnapshot(dev);
  return (src || []).map((i) => ({ name: i.name, type: i.type || '', comment: i.comment || '', running: i.running === 'true' }));
}
function emptyUsageResponse() {
  return { deviceId: '', ts: Date.now(), mode: 'offline', demo: false, dataReal: false, source: '', interval: INTERVAL,
    sampleTs: 0, resets: 0, resetLog: [], gaps: 0, migrated: false, resetNotice: false,
    today: { rx: 0, tx: 0 }, week: { rx: 0, tx: 0 },
    month: { rx: 0, tx: 0 }, total: { rx: 0, tx: 0 }, rate: { rx: 0, tx: 0, real: false },
    series: { today: [], week: [], month: [], total: [] }, detail: [], detailRange: 'today',
    interfaces: [], scope: 'all', available: [], matched: 0, hours: 0, days: 0 };
}
/* 汇总：按「日 × 网口」真实累计；opts.range 决定明细粒度（今日按小时，其余按天/月） */
function usageSummary(dev, opts = {}) {
  const b = usageStore.devices[dev.id] || { hours: {}, days: {}, interfaces: [] };
  const sel = Array.isArray(b.interfaces) ? b.interfaces.slice() : [];
  const patterns = sel;
  const range = ['today', 'week', 'month', 'total'].includes(opts.range) ? opts.range : 'today';
  const available = usageAvailable(dev);
  const now = new Date(), nowMs = now.getTime(), todayStr = dayKey(nowMs);
  const monday = new Date(now); monday.setHours(0, 0, 0, 0); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1); monthStart.setHours(0, 0, 0, 0);

  /* 每日总量 + 每日每网口明细（唯一日/周/月/累计依据） */
  const dayTotals = new Map(), dayIfaces = new Map();
  for (const [dk, slots] of Object.entries(b.days || {})) {
    const acc = { rx: 0, tx: 0 }, per = new Map();
    for (const [name, v] of Object.entries(slots || {})) {
      if (!ifaceSelected(name, patterns)) continue;
      const rx = num(v.rx), tx = num(v.tx);
      acc.rx += rx; acc.tx += tx;
      const c = per.get(name) || { rx: 0, tx: 0 }; c.rx += rx; c.tx += tx; per.set(name, c);
    }
    dayTotals.set(dk, acc); dayIfaces.set(dk, per);
  }
  const sumDays = (from) => {
    const acc = { rx: 0, tx: 0 };
    for (const [dk, v] of dayTotals) if (dk >= from && dk <= todayStr) { acc.rx += v.rx; acc.tx += v.tx; }
    return { rx: Math.round(acc.rx), tx: Math.round(acc.tx) };
  };
  const today = sumDays(todayStr), week = sumDays(dayKey(monday.getTime()));
  const month = sumDays(dayKey(monthStart.getTime())), total = sumDays('0000-00-00');

  /* 今日每小时总量 + 每小时每网口明细（小时桶只含连续采样区间） */
  const hourTotals = new Map(), hourIfaces = new Map();
  for (const [hk, slots] of Object.entries(b.hours || {})) {
    if (!String(hk).startsWith(todayStr)) continue;
    const hh = String(hk).slice(11), acc = { rx: 0, tx: 0 }, per = new Map();
    for (const [name, v] of Object.entries(slots || {})) {
      if (!ifaceSelected(name, patterns)) continue;
      const rx = num(v.rx), tx = num(v.tx);
      acc.rx += rx; acc.tx += tx;
      const c = per.get(name) || { rx: 0, tx: 0 }; c.rx += rx; c.tx += tx; per.set(name, c);
    }
    hourTotals.set(hh, acc); hourIfaces.set(hh, per);
  }
  /* 图表序列：今日按小时 / 本周按天 / 本月按天 / 累计按月 */
  const series = { today: [], week: [], month: [], total: [] };
  for (let h = 0; h <= now.getHours(); h++) {
    const hh = pad2(h), v = hourTotals.get(hh) || { rx: 0, tx: 0 };
    series.today.push({ label: hh + ':00', rx: Math.round(v.rx), tx: Math.round(v.tx) });
  }
  const daySeries = (from, count) => {
    const out = [], base = new Date(from); base.setHours(0, 0, 0, 0);
    for (let i = 0; i < count; i++) {
      const d = new Date(base); d.setDate(base.getDate() + i);
      if (d.getTime() > nowMs) break;
      const k = dayKey(d.getTime()), v = dayTotals.get(k) || { rx: 0, tx: 0 };
      out.push({ label: k.slice(5), rx: Math.round(v.rx), tx: Math.round(v.tx) });
    }
    return out;
  };
  series.week = daySeries(monday, Math.max(1, Math.min(7, Math.floor((nowMs - monday) / 86400000) + 1)));
  series.month = daySeries(monthStart, Math.max(1, Math.floor((nowMs - monthStart) / 86400000) + 1));
  const perMonth = new Map(), monthIfaces = new Map();
  for (const [dk, per] of dayIfaces) {
    const k = dk.slice(0, 7), c = perMonth.get(k) || { rx: 0, tx: 0 }, v = dayTotals.get(dk);
    c.rx += v.rx; c.tx += v.tx; perMonth.set(k, c);
    const mi = monthIfaces.get(k) || new Map();
    for (const [name, x] of per) {
      const y = mi.get(name) || { rx: 0, tx: 0 }; y.rx += x.rx; y.tx += x.tx; mi.set(name, y);
    }
    monthIfaces.set(k, mi);
  }
  series.total = [...perMonth.entries()].sort().slice(-24)
    .map(([k, v]) => ({ label: k, rx: Math.round(v.rx), tx: Math.round(v.tx) }));

  /* 明细行：每个时间段先一行「全部接口」小计，再逐网口列出真实用量（最新在前） */
  const entries = [];
  if (range === 'today') {
    for (const [hh, per] of [...hourIfaces.entries()].sort()) {
      const t = hourTotals.get(hh) || { rx: 0, tx: 0 };
      if (!t.rx && !t.tx) continue;
      entries.push({ label: todayStr + ' ' + hh + ':00', total: t, per });
    }
  } else if (range === 'total') {
    for (const [k, per] of [...monthIfaces.entries()].sort()) {
      entries.push({ label: k, total: perMonth.get(k) || { rx: 0, tx: 0 }, per });
    }
  } else {
    const from = range === 'week' ? dayKey(monday.getTime()) : dayKey(monthStart.getTime());
    for (const dk of [...dayTotals.keys()].sort()) {
      if (dk < from || dk > todayStr) continue;
      const v = dayTotals.get(dk); if (!v.rx && !v.tx) continue;
      entries.push({ label: dk, total: v, per: dayIfaces.get(dk) || new Map() });
    }
  }
  entries.reverse();
  const detail = [];
  for (const e of entries.slice(0, 400)) {
    detail.push({ label: e.label, iface: '', rx: Math.round(e.total.rx), tx: Math.round(e.total.tx) });
    const per = [...e.per.entries()].sort((a, c) => (c[1].rx + c[1].tx) - (a[1].rx + a[1].tx));
    for (const [name, v] of per) detail.push({ label: e.label, iface: name, rx: Math.round(v.rx), tx: Math.round(v.tx) });
  }
  /* 当前速率：monitor-traffic 的真实 bps，不做任何推算 */
  let rate = { rx: 0, tx: 0, real: false };
  if (!dev.forceDemo && dev.mode === 'live' && dev.lastRates && dev.lastRates.size) {
    const acc = { rx: 0, tx: 0 }; let found = false;
    for (const [name, r] of dev.lastRates) {
      if (!ifaceSelected(name, patterns)) continue;
      acc.rx += num(r.rxBps); acc.tx += num(r.txBps); found = true;
    }
    if (found) rate = { rx: Math.round(acc.rx), tx: Math.round(acc.tx), real: true };
  }
  /* 昨日同期总量（用于「较昨日 +X%」对比） */
  const yesterdayStr = dayKey(nowMs - 86400000);
  const yv = dayTotals.get(yesterdayStr) || { rx: 0, tx: 0 };
  const yesterday = { rx: Math.round(yv.rx), tx: Math.round(yv.tx) };
  /* 峰值速率：取实时趋势分钟桶中的最高瞬时速率（与仪表盘实时流量同源），带时间点 */
  let peak = { rx: 0, tx: 0, total: 0, at: 0 };
  for (const [m, b] of (dev.trendMin || new Map())) {
    const n = num(b.n) || 1, rx = num(b.rx) / n, tx = num(b.tx) / n, t = rx + tx;
    if (t > peak.total) peak = { rx: Math.round(rx), tx: Math.round(tx), total: Math.round(t), at: m * 60000 };
  }
  return {
    deviceId: dev.id, ts: Date.now(), mode: dev.mode, demo: dev.forceDemo,
    dataReal: !dev.forceDemo && dev.mode === 'live',
    source: 'RouterOS /interface/print rx-byte / tx-byte per-interface counter deltas; redial resets counted, no estimation',
    interval: INTERVAL, sampleTs: num(b.lastTs), resets: num(b.resets),
    resetLog: (b.resetLog || []).slice(-5), gaps: num(b.gaps),
    migrated: usageMigrated, resetNotice: usageResetNotice,
    today, week, month, total, yesterday, peak, series, detail, detailRange: range, rate,
    interfaces: sel, scope: sel.length ? 'custom' : 'all', available,
    matched: available.filter((i) => ifaceSelected(i.name, patterns)).length,
    hours: Object.keys(b.hours || {}).length, days: Object.keys(b.days || {}).length,
  };
}

/* 运行时间只取 RouterOS /system/resource/print 的 uptime；取不到就返回 null（显示未知），绝不拿进程时间冒充 */
function packetUptime(dev) {
  return parseRouterUptime(dev.lastResource && dev.lastResource.uptime);
}

/* ================= 设备注册表 ================= */
function freshDemoDB() {
  const db = {};
  for (const [k, v] of Object.entries(seed)) db[k] = v.map((r) => ({ ...r }));
  return db;
}
function newId() { return 'd_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7); }

class Device {
  constructor(cfg) {
    this.cfg = cfg;                 // { id, name, host, port, user, password, tls, demo, enabled }
    this.api = null;
    this.reconnectTimer = null;
    this.monitorApi = null;       // 专用于 /interface/monitor-traffic 流式监听的连接
    this.monitorRetry = null;
    this.streamFlush = null;
    this.streamActive = false;
    this.monitorFails = 0;        // 连续失败次数：退避重试 + 日志去重
    this.lastStreamError = '';
    this.ifaceMeta = new Map();   // name -> { type, comment, running, disabled }
    this.lastRates = new Map();   // name -> { rxBps, txBps, rxPps, txPps }
    this.lastResource = null;
    this.connections = { v4: 0, v6: 0, total: 0, tcp4: 0, udp4: 0, tcp6: 0, udp6: 0, tcp: 0, udp: 0 };
    this.connectionsReal = false; this.connectionsAt = 0;
    this.lastConnPoll = 0;
    this.polling = false;
    this.mode = cfg.enabled === false ? 'disabled' : (cfg.demo ? 'demo' : 'connecting');
    this.lastError = '';
    this.lastPacket = null;
    this.history = [];
    this.resourceHistory = [];
    this.trendMin = new Map();     // 分钟桶：1h/24h 图表，进程内滚动保留 26 小时
    this.ifaceTotals = new Map();
    this.ipRates = new Map();     // IP -> { rxBps, txBps, rxBytes, txBytes, ts }  拓扑按 IP 测速
    this.ipRatePrev = new Map();  // 上次连接表字节快照（用于求差值）
    this.connBytes = new Map();   // 五元组 -> { up, down }  上次连接字节（逐连接差分）
    this.ipRateError = '';        // 连接表采集失败原因（在 IP 监控页提示，避免误以为速率为 0）
    this.demoTotal = new Map();
    this.demoDB = freshDemoDB();
    this.demoIdSeq = 100;
    this.demoLogTick = -1;
    this.logSeq = 1000;
    this.startedAt = Date.now();
  }
  get id() { return this.cfg.id; }
  get name() { return this.cfg.name; }
  get forceDemo() { return !!this.cfg.demo; }
  /* 未显式配置视为启用：老设备升级后不会全部掉线；仅首次播种的默认设备禁用 */
  get enabled() { return this.cfg.enabled !== false; }
  snapshotCfg() {
    return { id: this.cfg.id, name: this.cfg.name, host: this.cfg.host, port: this.cfg.port,
      user: this.cfg.user, tls: !!this.cfg.tls, demo: !!this.cfg.demo, enabled: this.enabled, passwordSet: !!this.cfg.password };
  }
  publicStatus() {
    const res = this.lastResource || {};
    /* 每台设备各自上报固件版本 / 板型，供「设备与固件」清单逐台显示与判定状态；
       只有当前切换设备提供实时采集，其他设备为最近一次连接缓存，不发起额外登录。 */
    const version = String(res.version || '').replace(/\s*\(.*?\)\s*$/, '').trim();
    return { id: this.id, name: this.name, mode: this.mode, host: this.cfg.host, port: this.cfg.port,
      tls: !!this.cfg.tls, user: this.cfg.user, connected: !!(this.api && this.api.connected), enabled: this.enabled,
      error: this.lastError, points: this.history.length, forceDemo: this.forceDemo,
      version, board: String(res['board-name'] || '').trim(),
      uptime: packetUptime(this), interval: INTERVAL, dataReal: this.mode === 'live' && !this.forceDemo };
  }
  /* 禁用：停掉一切连接与重连定时器，防止错误凭据反复登录把账号锁死 */
  setEnabled(on) {
    this.cfg.enabled = !!on;
    if (!on) {
      this.stopTrafficStream();
      if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
      if (this.api) { this.api.close(); this.api = null; }
      this.mode = 'disabled'; this.lastError = '';
    } else {
      this.mode = this.forceDemo ? 'demo' : 'connecting';
      this.lastError = '';
      this.reconnectNow();
    }
  }
  stopTrafficStream() {
    if (this.monitorRetry) { clearTimeout(this.monitorRetry); this.monitorRetry = null; }
    if (this.streamFlush) { clearTimeout(this.streamFlush); this.streamFlush = null; }
    if (this.monitorApi) { this.monitorApi.close(); this.monitorApi = null; }
    this.streamActive = false;
  }
  reconnectNow() {
    if (!this.enabled) { this.setEnabled(false); return; }
    this.stopTrafficStream();
    if (this.api) { this.api.close(); this.api = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.lastError = ''; this.mode = this.forceDemo ? 'demo' : 'connecting';
    this.ifaceTotals.clear(); this.history.length = 0; this.resourceHistory.length = 0;
    this.ifaceMeta.clear(); this.lastRates.clear(); this.lastResource = null;
    this.ipRates.clear(); this.ipRatePrev.clear(); this.connBytes = new Map(); this.ipRateHist = new Map();
    this.monitorFails = 0; this.lastStreamError = '';
    this.ensureConnection();
  }
  ensureConnection() {
    if (!this.enabled) { this.mode = 'disabled'; return; }
    if (this.forceDemo || (this.api && this.api.connected) || this.reconnectTimer) return;
    this.mode = 'connecting';
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.api) { this.api.close(); this.api = null; }
      const client = new RouterOSAPI({ ...this.cfg, reconnectMs: 2000 });
      try {
        await client.connect();
        const check = await client.exec(['/system/resource/print']);
        if (check.status.type === 'trap') throw new Error(check.status.message || '读取系统信息失败');
        this.api = client; this.mode = 'live'; this.lastError = '';
        console.log(`[ros] ${this.name} connected ${this.cfg.host}:${this.cfg.port}`);
        startTrafficStream(this);
      } catch (e) {
        client.close(); this.stopTrafficStream(); this.mode = 'offline'; this.lastError = e.message || String(e);
        console.log(`[ros] ${this.name} connection failed: ${this.lastError}`);
      }
    }, this.api ? Math.max(2000, envNum('ROS_RECONNECT_MS', 10000)) : 300);
  }
}

const devices = new Map();
let activeId = '';

/* 旧版本默认监听 3000，升级到新默认 10086 时不能被持久化值覆盖；
   只有非旧默认值才视为用户显式配置。 */
function savedListenPort(value) {
  const n = Number(value);
  if (n === 3000 || !validPort(n)) return null;
  return n;
}

function loadDeviceRegistry() {
  let reg = null;
  try { reg = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8')); } catch (e) { reg = null; }
  let needsMigration = false;
  if (!reg || !Array.isArray(reg.devices) || !reg.devices.length) {
    /* 迁移旧的单设备 settings.json / 环境变量 */
    let old = {};
    try { old = JSON.parse(fs.readFileSync(LEGACY_SETTINGS, 'utf8')); } catch (e) { old = {}; }
    scrubLegacySettings();
    const seeded = {
      id: newId(),
      name: old.name || '主路由',
      host: old.host || process.env.ROS_HOST || '10.0.0.1',
      port: Number(old.port || process.env.ROS_PORT || (process.env.ROS_TLS === '1' ? 8729 : 8728)),
      user: old.user || process.env.ROS_USER || 'admin',
      password: typeof old.password === 'string' ? old.password : (process.env.ROS_PASSWORD || ''),
      tls: typeof old.tls === 'boolean' ? old.tls : process.env.ROS_TLS === '1',
      demo: typeof old.demo === 'boolean' ? old.demo : process.env.DEMO_MODE === '1',
      /* 首次安装的默认设备禁用：避免错误凭据反复登录导致 RouterOS 封禁 IP */
      enabled: typeof old.enabled === 'boolean' ? old.enabled : (process.env.DEMO_MODE === '1'),
    };
    reg = { devices: [seeded], activeId: seeded.id, webPort: savedListenPort(old.webPort) || PORT, hostPort: Number(process.env.WEB_PORT || 0) || 0 };
    if (validPort(reg.webPort)) PORT = Number(reg.webPort);
    devices.set(seeded.id, new Device({ ...seeded }));
    activeId = seeded.id;
    saveDeviceRegistry();
    return;
  }
  const persistedPort = savedListenPort(reg.webPort);
  const portMigrated = !persistedPort && Number(reg.webPort) !== PORT;
  if (persistedPort) PORT = persistedPort;
  for (const d of reg.devices) {
    if (!d.id || !validHost(d.host) || !validPort(d.port) || !validName(d.name)) continue;
    if (typeof d.password === 'string' && d.password && !d.password.startsWith('enc:v1:')) needsMigration = true;
    if (typeof d.user === 'string' && d.user && !d.user.startsWith('enc:v1:')) needsMigration = true;
    devices.set(String(d.id), new Device({
      id: String(d.id), name: String(d.name).trim(), host: String(d.host).trim(), port: Number(d.port),
      user: decryptCredential(d.user) || 'admin', password: decryptCredential(d.password), tls: !!d.tls, demo: !!d.demo,
    }));
  }
  if (!devices.size) {
    const fallback = { id: newId(), name: '主路由', host: '10.0.0.1', port: 8728, user: 'admin', password: '', tls: false, demo: true, enabled: true };
    devices.set(fallback.id, new Device(fallback));
    activeId = fallback.id;
    saveDeviceRegistry();
  } else activeId = devices.has(reg.activeId) ? reg.activeId : devices.keys().next().value;
  if (portMigrated || needsMigration) saveDeviceRegistry(); // 明文凭据就地升级为密文
  if (needsMigration) console.log('[credentials] migrated plaintext device credentials to AES-256-GCM');
}
function saveDeviceRegistry() {
  const reg = {
    devices: [...devices.values()].map((d) => ({ ...d.cfg,
      user: encryptCredential(d.cfg.user), password: encryptCredential(d.cfg.password) })),
    activeId, webPort: PORT, hostPort: Number(process.env.WEB_PORT || 0) || 0,
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DEVICES_FILE, JSON.stringify(reg, null, 2) + '\n', { mode: 0o600 });
    return true;
  } catch (e) { console.error('[devices] save failed:', e.message); return false; }
}
function activeDevice() { return devices.get(activeId) || devices.values().next().value || null; }
function deviceById(id) { return devices.get(id) || activeDevice(); }

loadDeviceRegistry();
/* 启动加载每台设备的速率趋势分钟桶（1h/24h 曲线重启不丢） */
for (const dev of devices.values()) loadTrend(dev);
/* 启动清理：删除已不存在设备的统计桶，避免残留历史占用并让「删除设备清历史」保持一致 */
for (const id of Object.keys(usageStore.devices)) {
  if (!devices.has(id)) { delete usageStore.devices[id]; usageDirty = true; }
}
if (usageDirty) saveUsage(true);

/* ================= 演示数据（每设备独立） ================= */
/* DEMO 连接表：字节数随实时帧递增，模拟真实连接表的累计流量。
   否则 demoDB 是静态 seed，连接页字节永远不变、仪表盘 TOP10 也不动。 */
function demoConnectionsRows(dev, sectionId) {
  const base = (dev.demoDB[sectionId] || []).map((r) => ({ ...r }));
  const t = Date.now() / 1000;
  return base.map((r, i) => {
    const speed = 1800 + ((i * 3719) % 9000);           // 每条连接一个稳定的伪速率
    const add = Math.round(speed * (t % 3600) + i * 530);
    const orig = num(r['orig-bytes']) + add, repl = num(r['repl-bytes']) + Math.round(add * 0.6);
    if (r['orig-bytes'] !== undefined || r['repl-bytes'] !== undefined) {
      r['orig-bytes'] = String(orig); r['repl-bytes'] = String(repl);
    } else {
      r.bytes = String(num(r.bytes) + add);
    }
    return normalizeConnectionRow(r);
  });
}
function demoPrint(dev, sectionId) {
  if (sectionId === 'connections' || sectionId === 'connections6') return demoConnectionsRows(dev, sectionId);
  return (dev.demoDB[sectionId] || []).map((r) => ({ ...r }));
}
function demoAdd(dev, sectionId, values) {
  const arr = dev.demoDB[sectionId] || (dev.demoDB[sectionId] = []);
  const row = { '.id': '*D' + (++dev.demoIdSeq), ...values };
  if (sectionId === 'interfaces') { row.running = bool(row.disabled) ? 'false' : 'true'; row.type = row.type || 'ether'; }
  arr.push(row); return row;
}
function demoSet(dev, sectionId, id, values) {
  const arr = dev.demoDB[sectionId] || [];
  const row = arr.find((r) => r['.id'] === id);
  if (!row) throw new Error('找不到该条目: ' + id);
  Object.assign(row, values);
  if (sectionId === 'interfaces' && 'disabled' in values) row.running = bool(row.disabled) ? 'false' : 'true';
  return row;
}
function demoToggle(dev, sectionId, ids, enable) {
  const arr = dev.demoDB[sectionId] || []; let n = 0;
  for (const id of ids) {
    const row = arr.find((r) => r['.id'] === id);
    if (row) { row.disabled = enable ? 'false' : 'true'; if (sectionId === 'interfaces') row.running = enable ? 'true' : 'false'; n++; }
  }
  return n;
}
function demoRemove(dev, sectionId, ids) {
  const arr = dev.demoDB[sectionId] || []; let n = 0;
  for (const id of ids) { const i = arr.findIndex((r) => r['.id'] === id); if (i >= 0) { arr.splice(i, 1); n++; } }
  return n;
}

function wordsFromValues(fields, values) {
  const allowed = new Map(fields.map((f) => [f.key, f.type])); const out = [];
  for (const [k, v] of Object.entries(values || {})) {
    if (!allowed.has(k) || k === '.id') continue;
    if (v === null || v === undefined || v === '') continue;
    /* bool-invert：表单页显示「启用」，RouterOS 实际字段是 disabled，写入时取反 */
    if (allowed.get(k) === 'bool-invert') out.push(`=${k}=${rosBool(!bool(v))}`);
    else out.push(typeof v === 'boolean' ? `=${k}=${rosBool(v)}` : `=${k}=${v}`);
  }
  return out;
}
/* RouterOS v7 连接表用 orig-bytes / repl-bytes + tcp-state，v6 用 bytes / connection-state。
   统一成前端表格使用的字段名，避免真实设备里出现「状态 —」「字节 0」。 */
function normalizeConnectionRow(row) {
  const out = { ...row };
  const sum = (v) => String(v == null ? '' : v).split('/')
    .reduce((s, x) => s + (Number(String(x).trim()) || 0), 0);
  const raw = row.bytes;
  out.bytes = String(raw != null && raw !== '' ? sum(raw) : sum(row['orig-bytes']) + sum(row['repl-bytes']));
  if (!out['connection-state']) {
    const tcp = String(row['tcp-state'] || '').trim();
    const flags = String(row.flags || row['.id'] || '').toUpperCase();
    const replied = /^(true|yes|1)$/i.test(String(row['seen-reply'] || ''));
    out['connection-state'] = tcp || (replied || /[SA]/.test(flags) ? 'established'
      : /D/.test(flags) ? 'time-wait' : 'new');
  }
  return out;
}
async function rosPrint(dev, section) {
  if (dev.forceDemo) return demoPrint(dev, section.id);   // 仅用户显式开启的演示模式
  if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，无法读取真实配置 / Router offline - no real data available');
  const r = await dev.api.exec([`${section.path}/print`]);
  if (r.status.type === 'trap') throw new Error(r.status.message || '读取失败');
  const rows = r.re || [];
  return (section.id === 'connections' || section.id === 'connections6')
    ? rows.map(normalizeConnectionRow) : rows;
}
/* 桥接端口的角色 / 状态 / 路径开销只在 monitor 里返回；以太网速率与双工同理。
   仅在读取 bridgePorts 时补一次，失败不影响配置列表本身。 */
async function enrichBridgePorts(dev, rows) {
  if (!(dev.api && dev.api.connected) || !Array.isArray(rows) || !rows.length) return rows;
  try {
    const mon = await dev.api.exec(['/interface/bridge/port/monitor', '=numbers=all', '=once=']);
    const list = mon.re || [];
    const byId = new Map(list.filter((r) => r['.id']).map((r) => [r['.id'], r]));
    const byName = new Map(list.filter((r) => r.interface || r.name).map((r) => [String(r.interface || r.name), r]));
    rows.forEach((row) => {
      const m = byId.get(row['.id']) || byName.get(String(row.interface || '')) || byName.get(String(row.name || ''));
      if (!m) return;
      ['role', 'state', 'path-cost', 'edge', 'priority'].forEach((k) => {
        if (m[k] !== undefined && row[k] === undefined) row[k] = m[k];
      });
    });
  } catch (e) { /* monitor 不可用时保留 print 数据 */ }
  try {
    const eth = await dev.api.exec(['/interface/ethernet/monitor', '=numbers=all', '=once=']);
    const byName = new Map((eth.re || []).filter((r) => r.name).map((r) => [r.name, r]));
    rows.forEach((row) => {
      const m = byName.get(String(row.interface || ''));
      if (!m) return;
      if (m['full-duplex'] !== undefined) row['full-duplex'] = m['full-duplex'];
      if (m.rate !== undefined) row.rate = m.rate;
      if (m.status !== undefined) row.status = m.status;
    });
  } catch (e) { /* 虚拟网卡可能不返回协商速率 */ }
  return rows;
}
/* RouterOS 链与接口匹配的硬约束：input/prerouting(含 nat dstnat) 不能匹配出接口；
   output/postrouting(含 nat srcnat) 不能匹配入接口。写入前剔除非法组合，避免
   "outgoing interface matching not possible in input and prerouting chains" 一类报错。 */
const CHAIN_NO_OUT = new Set(['input', 'prerouting', 'dstnat']);
const CHAIN_NO_IN = new Set(['output', 'postrouting', 'srcnat']);
async function sanitizeChainIfaces(dev, section, action, ids, values) {
  const keys = (section.fields || []).map((f) => f.key);
  if (!keys.includes('chain')) return values;
  const hasIn = keys.includes('in-interface'), hasOut = keys.includes('out-interface');
  if (!hasIn && !hasOut) return values;
  let chain = values.chain;
  if (chain == null && action === 'set' && ids.length && (('in-interface' in values) || ('out-interface' in values))) {
    try { const rows = (await rosPrint(dev, section)) || []; const r = rows.find((x) => x['.id'] === ids[0]); chain = r && r.chain; } catch (e) { /* ignore */ }
  }
  chain = String(chain || '');
  const v = { ...values };
  if (hasOut && CHAIN_NO_OUT.has(chain)) delete v['out-interface'];
  if (hasIn && CHAIN_NO_IN.has(chain)) delete v['in-interface'];
  return v;
}
async function rosWrite(dev, section, action, payload) {
  const { ids = [], values = {} } = payload || {};
  if (dev.forceDemo) {
    switch (action) {
      case 'add': return { changed: 1, row: demoAdd(dev, section.id, values) };
      case 'set': {
        if (section.singleton && !ids.length) {
          const arr = dev.demoDB[section.id] || (dev.demoDB[section.id] = []);
          if (!arr.length) arr.push({ '.id': '*1' });
          return { changed: 1, row: demoSet(dev, section.id, arr[0]['.id'], values) };
        }
        if (!ids[0]) throw new Error('缺少 .id');
        return { changed: 1, row: demoSet(dev, section.id, ids[0], values) };
      }
      case 'enable': return { changed: demoToggle(dev, section.id, ids, true) };
      case 'disable': return { changed: demoToggle(dev, section.id, ids, false) };
      case 'remove': return { changed: demoRemove(dev, section.id, ids) };
      case 'run': throw new Error('演示模式不能运行脚本 / Demo mode cannot run scripts');
      default: throw new Error('不支持的操作');
    }
  }
  if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，未写入任何配置 / Router offline - nothing was changed');
  const cmds = []; const wv = wordsFromValues(section.fields, await sanitizeChainIfaces(dev, section, action, ids, values));
  switch (action) {
    case 'add': cmds.push([`${section.path}/add`, ...wv]); break;
    case 'set':
      if (section.singleton && !ids.length) { cmds.push([`${section.path}/set`, ...wv]); break; }
      if (!ids[0]) throw new Error('缺少 .id');
      cmds.push([`${section.path}/set`, `=.id=${ids[0]}`, ...wv]); break;
    case 'enable': case 'disable': for (const id of ids) cmds.push([`${section.path}/${action}`, `=.id=${id}`]); break;
    case 'remove': for (const id of ids) cmds.push([`${section.path}/remove`, `=.id=${id}`]); break;
    /* /system/script 没有 enabled/disabled 字段，只有 run 命令（官方文档 Scripting → Script repository） */
    case 'run':
      if (!section.runPath) throw new Error('该分类不支持运行');
      for (const id of ids) cmds.push([section.runPath, `=.id=${id}`]);
      break;
    default: throw new Error('不支持的操作');
  }
  let changed = 0;
  for (const cmd of cmds) { const r = await dev.api.exec(cmd); if (r.status.type === 'trap') throw new Error(r.status.message || '操作失败'); changed++; }
  return { changed };
}

/* ================= 拓扑 ↔ DHCP 租约联动 =================
   RouterOS 静态租约的 comment 只写拓扑设备名（纯 ASCII；含中文等 WinBox 可能
   显示异常的字符则留空），不再塞 base64 元数据。拓扑特有的 type / icon / parent
   等字段仍完整保存在 data/topology.json， 「重新发现」通过 MAC 复用拓扑节点 id，
   由前端 custom 覆盖 auto，类型/图标/层级不丢也不重复。 */
const TOPO_COMMENT_PREFIX = 'ROS-TOPO-v1:';
const TOPO_META_KEYS = ['id', 'name', 'type', 'icon', 'parent', 'parentPort', 'iface', 'ports', 'anim', 'note', 'order', 'calcFrom', 'ipRate'];
/* 设备名 → RouterOS comment：仅保留纯 ASCII 可打印字符，含非 ASCII 直接留空。
   WinBox 对部分 UTF-8 字符显示不稳定，宁可留空也不写乱码。 */
function topoCommentName(node) {
  const s = String((node && node.name) || '').trim();
  if (!s || /[^\x20-\x7E]/.test(s)) return '';
  return s.slice(0, 80);
}
/* 兼容历史版本写入的 base64 元数据租约：仍能解析字段，用于「重新发现」平滑过渡。 */
function decodeTopoComment(comment) {
  const s = String(comment || '').trim();
  if (!s.startsWith(TOPO_COMMENT_PREFIX)) return null;
  try {
    const o = JSON.parse(Buffer.from(s.slice(TOPO_COMMENT_PREFIX.length), 'base64url').toString('utf8'));
    return o && typeof o === 'object' ? o : null;
  } catch (e) { return null; }
}
/* 双向联动：拓扑 ↔ DHCP 租约，以 MAC 地址为唯一锚点。
   拓扑 name 是设备名、RouterOS comment 是备注，两者相互独立、互不覆盖；仅 IP 双向同步。 */

/* 方向①：拓扑 → DHCP 租约。仅同步「填了 MAC + IPv4」的自定义节点——
   DHCP 依赖 MAC，没 MAC 的节点不建租约（避免产生无 MAC 的垃圾租约）。 */
async function syncTopologyLeases(dev) {
  const result = { added: 0, updated: 0, skipped: 0, noMac: 0, error: '' };
  if (!dev) { result.error = '没有可用设备'; return result; }
  const nodes = customTopology(dev).filter((n) => n && !n.deleted && n.mac && n.ip);
  if (!nodes.length) return result;
  let leases = [];
  try { leases = await rosPrint(dev, SECTION_MAP.dhcpLeases) || []; }
  catch (e) { result.error = e.message; return result; }
  const byMac = new Map(), byIp = new Map();
  for (const r of leases) {
    const mk = macKey(r['mac-address']); if (mk) byMac.set(mk, r);
    const ip = String(r.address || '').trim(); if (ip) byIp.set(ip, r);
  }
  for (const n of nodes) {
    const mk = macKey(n.mac), ip = String(n.ip || '').trim();
    if (!mk) { result.noMac++; continue; }
    if (!IPV4_RE.test(ip)) { result.noMac++; continue; }  // 静态租约是 /ip（IPv4）路径
    const existing = byMac.get(mk) || byIp.get(ip);
    const comment = topoCommentName(n);
    if (existing) {
      /* 已存在：仅迁移历史 base64 元数据 comment → 设备名；手写的普通备注不动 */
      if (decodeTopoComment(existing.comment)) {
        const plain = topoCommentName(n);
        try { await rosWrite(dev, SECTION_MAP.dhcpLeases, 'set', { ids: [existing['.id']], values: { comment: plain } }); result.updated++; }
        catch (e) { result.skipped++; }
      } else result.skipped++;
      continue;
    }
    const values = { address: ip, 'mac-address': String(n.mac).trim().slice(0, 32) };
    if (comment) values.comment = comment;
    /* 新建租约时 host-name 填拓扑设备名作为初始值（RouterOS 的 host-name 字段）；
       拓扑设备名与 RouterOS comment 备注互不覆盖，各自独立 */
    if (n.name) values['host-name'] = String(n.name).slice(0, 64);
    try {
      await rosWrite(dev, SECTION_MAP.dhcpLeases, 'add', { values });
      result.added++; byMac.set(mk, { address: ip, comment });
    } catch (e) { result.skipped++; }
  }
  return result;
}

/* 方向②：DHCP 租约 → 拓扑。按 MAC 找到拓扑节点，仅同步 IP 地址。
   注意：拓扑的 name 是「设备名」、RouterOS 的 comment 是「备注」，两者各自独立，
   互不覆盖——所以这里不再用 host-name/comment 改拓扑节点名。 */
async function syncLeaseToTopology(dev, leaseRows) {
  const result = { updated: 0, added: 0, skipped: 0, error: '' };
  if (!dev) { result.error = '没有可用设备'; return result; }
  let rows = leaseRows;
  if (!Array.isArray(rows)) {
    try { rows = await rosPrint(dev, SECTION_MAP.dhcpLeases) || []; }
    catch (e) { result.error = e.message; return result; }
  }
  const custom = customTopology(dev).slice();
  const byMac = new Map();
  for (let i = 0; i < custom.length; i++) {
    const mk = macKey(custom[i] && custom[i].mac);
    if (mk) byMac.set(mk, i);
  }
  let changed = false;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const mk = macKey(r['mac-address']); if (!mk) continue;
    const ip = String(r.address || '').trim();
    const idx = byMac.get(mk);
    if (idx == null) continue;  // 拓扑里没有该 MAC 的节点，跳过（不自动新增，避免动态租约污染拓扑）
    const n = custom[idx];
    const patch = {};
    /* 仅同步 IP；设备名（拓扑 name）与备注（RouterOS comment）保持各自独立 */
    if (ip && IPV4_RE.test(ip) && n.ip !== ip) patch.ip = ip;
    if (!Object.keys(patch).length) { result.skipped++; continue; }
    custom[idx] = { ...n, ...patch };
    changed = true;
    result.updated++;
  }
  if (changed) {
    topoStore.devices[dev.id] = { nodes: custom, updatedAt: Date.now() };
    saveTopology();
  }
  return result;
}

const SPECIAL = {
  reboot: async (dev) => {
    if (dev.forceDemo) return { ok: true, demo: true, simulated: true };
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，未执行重启 / Router offline - reboot not executed');
    const r = await dev.api.exec(['/system/reboot']); if (r.status.type === 'trap') throw new Error(r.status.message);
    return { ok: true };
  },
  shutdown: async (dev) => {
    if (dev.forceDemo) return { ok: true, demo: true, simulated: true };
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，未执行关机 / Router offline - shutdown not executed');
    const r = await dev.api.exec(['/system/shutdown']); if (r.status.type === 'trap') throw new Error(r.status.message);
    return { ok: true };
  },
  /* 固件：检查可用更新（只读探测）；install 会下载并重启路由器，谨慎执行。 */
  fwCheck: async (dev) => {
    if (dev.forceDemo) return { ok: true, demo: true, version: '7.25.2', available: false };
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接 / Router offline');
    await dev.api.exec(['/system/package/update/check-for-updates']);
    const rows = await dev.api.exec(['/system/package/update/print']);
    const row = Array.isArray(rows) ? rows[0] : null;
    return { ok: true, installedVersion: (row && row['installed-version']) || '', latestVersion: (row && row['latest-version']) || '', status: (row && row.status) || '', available: !!(row && row['latest-version'] && row['installed-version'] && row['latest-version'] !== row['installed-version']) };
  },
  fwInstall: async (dev) => {
    if (dev.forceDemo) return { ok: true, demo: true, simulated: true };
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接 / Router offline');
    const r = await dev.api.exec(['/system/package/update/install']); if (r.status.type === 'trap') throw new Error(r.status.message);
    return { ok: true, rebooting: true };
  },
  backup: async (dev, p) => {
    const name = String((p && p.name) || ('backup-' + new Date().toISOString().slice(0, 10))).replace(/[^a-zA-Z0-9_\-]/g, '');
    if (dev.forceDemo) { writeBackupStatus(dev, name, true); return { ok: true, name, demo: true, simulated: true }; }
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，未生成备份 / Router offline - backup not created');
    const r = await dev.api.exec(['/system/backup/save', `=name=${name}`]); if (r.status.type === 'trap') throw new Error(r.status.message);
    writeBackupStatus(dev, name, false);
    return { ok: true, name };
  },
  ping: async (dev, p) => {
    const address = String((p && p.address) || dev.cfg.host).trim();
    if (!/^[a-zA-Z0-9_.:-]+$/.test(address)) throw new Error('地址格式不正确');
    if (dev.forceDemo) {
      const rows = [];
      for (let i = 1; i <= 5; i++) rows.push({ seq: String(i), host: address, time: (1 + Math.random() * 3).toFixed(2) + 'ms', ttl: '64', size: '56' });
      return { ok: true, rows, demo: true, simulated: true };
    }
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，无法执行真实 ping / Router offline - ping unavailable');
    const r = await dev.api.exec(['/ping', `=address=${address}`, '=count=5']);
    return { ok: true, rows: r.re };
  },
  'log-clear': async (dev) => {
    if (dev.forceDemo) { dev.demoDB.logs.length = 0; return { ok: true, demo: true, simulated: true }; }
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，未清除日志 / Router offline - logs not cleared');
    const r = await dev.api.exec(['/log/clear']); if (r.status.type === 'trap') throw new Error(r.status.message);
    return { ok: true };
  },
};

/* ================= 采集 ================= */
function demoResource(dev) {
  const cpu = Math.max(3, Math.min(78, 12 + Math.round(Math.sin(Date.now() / 23000 + dev.id.length) * 9 + (Math.random() - 0.5) * 6)));
  return {
    'cpu-load': String(cpu), 'cpu-count': '4', 'cpu-frequency': '1400', 'architecture-name': 'arm64',
    'total-memory': '1073741824',
    'free-memory': String(Math.round(1073741824 * (0.32 + Math.random() * 0.08))),
    'total-hdd-space': '1073741824', 'free-hdd-space': String(Math.round(1073741824 * 0.71)),
    /* 演示路由器的运行时间：用固定基准 + 进程存活时间递增，不随 WebUI 重启从 0 开始
       （原来是 Date.now()-startedAt，WebUI 刚起就显示"运行 4分"，明显不对）。 */
    uptime: fmtDuration(12 * 86400 + 7 * 3600 + 34 * 60 + (Date.now() - dev.startedAt) / 1000), 'board-name': 'RB5009UG+S+',
    version: '7.15.2 (stable)', 'build-time': '2024-06-18 12:34:56',
  };
}
function demoSnapshot(dev) {
  const t = Date.now() / 1000;
  const defs = [
    ['ether1', 'ether', 'WAN 上行', 1], ['ether2', 'ether', 'LAN 主网', 1], ['ether3', 'ether', 'NAS', 1],
    ['ether4', 'ether', 'AP 桥接', 1], ['ether5', 'ether', '备用', 0], ['bridge-lan', 'bridge', 'LAN 桥', 1],
    ['docker-br', 'bridge', '容器网', 1], ['wg1', 'wireguard', 'VPN', 1],
  ];
  return defs.map(([name, type, comment, enabled], idx) => {
    const base = [3.2e6, 1.4e6, 8.5e5, 6.0e5, 0, 4.0e5, 2.2e5, 1.1e5][idx];
    const wave = Math.sin(t / 11 + idx * 1.7) * 0.34 + Math.sin(t / 3.3 + idx) * 0.16;
    const jitter = (Math.random() - 0.5) * 0.12;
    const rxBps = enabled ? Math.round(base * Math.max(0.02, 0.72 + wave + jitter) * 3.4) : 0;
    const txBps = enabled ? Math.round(base * Math.max(0.01, 0.28 + Math.sin(t / 7 + idx * 2.1) * 0.12) * 2.2) : 0;
    const prev = dev.demoTotal.get(name) || { rx: base * 18, tx: base * 9 };
    const next = { rx: prev.rx + rxBps * INTERVAL / 8000, tx: prev.tx + txBps * INTERVAL / 8000 };
    dev.demoTotal.set(name, next);
    return {
      name, type, comment, running: enabled ? 'true' : 'false', disabled: enabled ? 'false' : 'true',
      rxBps, txBps, rxPps: Math.round(rxBps / 8200 + Math.random() * 20), txPps: Math.round(txBps / 9100),
      rxBytes: Math.round(next.rx), txBytes: Math.round(next.tx), rxErrors: 0, txErrors: 0,
      linkBps: type === 'wireguard' ? 1e8 : 1e9,
      rxDrops: idx === 3 && Math.random() > 0.85 ? 1 : 0, txDrops: 0,
    };
  });
}
async function collectLive(dev, client, useStream) {
  const list = await client.exec(['/interface/print', '=.proplist=name,type,comment,disabled,running,speed,mac-address,rx-byte,tx-byte,rx-packet,tx-packet,rx-error,tx-error,rx-drop,tx-drop']);
  if (list.status.type === 'trap') throw new Error('interface print: ' + (list.status.message || 'trap'));
  dev.ifaceMeta.clear();
  for (const row of list.re) {
    if (!row.name) continue;
    dev.ifaceMeta.set(row.name, {
      type: row.type || '', comment: row.comment || '', running: row.running || 'false', disabled: row.disabled || 'false',
      macAddress: row['mac-address'] || '', linkBps: linkSpeedBps(row.speed),
      rxErrors: num(row['rx-error']), txErrors: num(row['tx-error']), rxDrops: num(row['rx-drop']), txDrops: num(row['tx-drop']),
    });
  }
  const out = [];
  for (const row of list.re) {
    if (!row.name || row.disabled === 'true') continue;
    let rxBps = 0, txBps = 0, rxPps = 0, txPps = 0;
    if (useStream) {
      const cached = dev.lastRates.get(row.name) || {};
      rxBps = cached.rxBps || 0; txBps = cached.txBps || 0; rxPps = cached.rxPps || 0; txPps = cached.txPps || 0;
    } else {
      let tr = {};
      try { const r = await client.exec(['/interface/monitor-traffic', `=interface=${row.name}`, '=once=']); if (r.re.length) tr = r.re[0]; } catch (e) { /* ignore */ }
      rxBps = num(tr['rx-bits-per-second']); txBps = num(tr['tx-bits-per-second']);
      rxPps = num(tr['rx-packets-per-second']); txPps = num(tr['tx-packets-per-second']);
    }
    /* 累计字节只使用 RouterOS 的真实计数器；字段缺失时留空，绝不用「速率 × 时间」估算补值 */
    const hasCounters = row['rx-byte'] !== undefined && row['tx-byte'] !== undefined
      && Number.isFinite(Number(row['rx-byte'])) && Number.isFinite(Number(row['tx-byte']));
    if (hasCounters) dev.ifaceTotals.set(row.name, { rx: num(row['rx-byte']), tx: num(row['tx-byte']) });
    if (!useStream) dev.lastRates.set(row.name, { rxBps, txBps, rxPps, txPps }); // 轮询模式同样是 monitor-traffic 真实值
    out.push({
      name: row.name, type: row.type || '', comment: row.comment || '', running: row.running || 'false', disabled: 'false',
      'mac-address': row['mac-address'] || '', linkBps: linkSpeedBps(row.speed),
      rxBps, txBps, rxPps, txPps,
      rxBytes: hasCounters ? num(row['rx-byte']) : null, txBytes: hasCounters ? num(row['tx-byte']) : null,
      countersReal: hasCounters,
      rxErrors: num(row['rx-error']), txErrors: num(row['tx-error']), rxDrops: num(row['rx-drop']), txDrops: num(row['tx-drop']),
    });
  }
  return out;
}
async function collectResource(dev, client) {
  const r = await client.exec(['/system/resource/print']);
  return r.re[0] || {};
}

/* ---- 连接表计数：RouterOS count-only，IPv4/IPv6 分开取 ---- */
async function connCount(client, path, query) {
  const words = [path, '=count-only='];
  if (query) words.push(query);
  try {
    const r = await client.exec(words);
    if (r.status.type === 'trap') return -1;
    const n = Number(r.status.ret);
    return Number.isFinite(n) ? n : -1;
  } catch (e) { return -1; }
}
async function collectConnections(dev, client) {
  const P4 = '/ip/firewall/connection/print', P6 = '/ipv6/firewall/connection/print';
  const [v4, v6, tcp4, udp4, tcp6, udp6] = await Promise.all([
    connCount(client, P4), connCount(client, P6),
    connCount(client, P4, '?protocol=tcp'), connCount(client, P4, '?protocol=udp'),
    connCount(client, P6, '?protocol=tcp'), connCount(client, P6, '?protocol=udp'),
  ]);
  const n = (x) => (x >= 0 ? x : 0);
  return {
    v4: n(v4), v6: n(v6), total: n(v4) + n(v6),
    tcp4: n(tcp4), udp4: n(udp4), tcp6: n(tcp6), udp6: n(udp6),
    tcp: n(tcp4) + n(tcp6), udp: n(udp4) + n(udp6),
  };
}
function demoConnections(dev) {
  const t = Date.now() / 1000;
  const v4 = Math.round(1180 + Math.sin(t / 13) * 260 + Math.sin(t / 4.7) * 70 + (Math.random() - 0.5) * 24);
  const v6 = Math.round(96 + Math.sin(t / 19 + 1) * 34 + (Math.random() - 0.5) * 10);
  const tcp4 = Math.round(v4 * 0.61), udp4 = Math.round(v4 * 0.33);
  const tcp6 = Math.round(v6 * 0.58), udp6 = Math.round(v6 * 0.36);
  return { v4: Math.max(0, v4), v6: Math.max(0, v6), total: Math.max(0, v4) + Math.max(0, v6),
    tcp4, udp4, tcp6, udp6, tcp: tcp4 + tcp6, udp: udp4 + udp6 };
}
async function refreshConnections(dev, live) {
  if (Date.now() - dev.lastConnPoll < CONN_INTERVAL) return;
  dev.lastConnPoll = Date.now();
  if (live && dev.api && dev.api.connected) {
    try {
      const c = await collectConnections(dev, dev.api);
      if (c.v4 > 0 || c.v6 > 0) { dev.connections = c; dev.connectionsReal = true; dev.connectionsAt = Date.now(); return; }
    } catch (e) { /* 采集失败：保留上一次真实值 */ }
    dev.connectionsReal = false;
    return;
  }
  if (dev.forceDemo) { dev.connections = demoConnections(dev); dev.connectionsReal = false; }
  else dev.connectionsReal = false;   // 离线：保留上次真实值，不生成假数据
}

/* ---- 真·实时：RouterOS 原生 monitor-traffic 持续推送（每秒一次 !re） ---- */
function ifacesFromCache(dev) {
  const out = [];
  for (const [name, meta] of dev.ifaceMeta) {
    if (meta.disabled === 'true') continue;
    const rate = dev.lastRates.get(name) || {};
    const total = dev.ifaceTotals.get(name) || null;   // 只缓存真实计数器，没有就是未知
    out.push({
      name, type: meta.type, comment: meta.comment, running: meta.running, disabled: 'false',
      'mac-address': meta.macAddress || '', linkBps: meta.linkBps || 0,
      rxBps: rate.rxBps || 0, txBps: rate.txBps || 0, rxPps: rate.rxPps || 0, txPps: rate.txPps || 0,
      rxBytes: total ? Math.round(total.rx) : null, txBytes: total ? Math.round(total.tx) : null,
      countersReal: !!total,
      rxErrors: meta.rxErrors || 0, txErrors: meta.txErrors || 0, rxDrops: meta.rxDrops || 0, txDrops: meta.txDrops || 0,
    });
  }
  return out;
}
/* 历史点同时保留每个接口的速率，前端切换「仪表盘速率接口」后可重建该接口的趋势 */
function historyPoint(ts, ifaces, totalRx, totalTx) {
  const per = {};
  for (const i of ifaces || []) per[i.name] = { rx: i.rxBps || 0, tx: i.txBps || 0 };
  return { ts, rx: totalRx, tx: totalTx, per };
}

/* ---- 速率趋势持久化：TREND_DIR/<deviceId>/<YYYY-MM-DD>.json（按天分片的分钟桶） ----
   与 usageStore（流量累计）独立；只保存真实在线采样，演示/离线不落盘。
   分片策略：单份超过 chunkMB 自动再切（day.1/day.2…）；目录内文件数超过 maxFiles 覆盖最旧；
   保留天数由 keepDays 控制。旧版单文件 TREND_DIR/<id>.json 会被自动迁移后删除。 */
function TREND_KEEP_MIN(devId) { return Math.max(60, num(policyFor(devId) && policyFor(devId).keepDays, 30) * 24 * 60); }
function trendDevDir(id) { return path.join(TREND_DIR, String(id).replace(/[^a-zA-Z0-9_\-]/g, '')); }
function trendLegacyFile(id) { return path.join(TREND_DIR, String(id).replace(/[^a-zA-Z0-9_\-]/g, '') + '.json'); }
function dayOfMinute(m) { return new Date(m * 60000).toISOString().slice(0, 10); }
function parseTrendBuckets(raw, cutoff, map) {
  if (!raw || !Array.isArray(raw.buckets)) return 0;
  let n = 0;
  for (const b of raw.buckets) {
    if (!b || !Number.isFinite(Number(b.m))) continue;
    const m = Number(b.m);
    if (m < cutoff) continue; // 过期桶不载入
    map.set(m, { rx: num(b.rx), tx: num(b.tx), n: num(b.n), per: b.per && typeof b.per === 'object' ? b.per : {} });
    n++;
  }
  return n;
}
function loadTrend(dev) {
  if (!dev || !dev.id) return;
  const map = new Map();
  const cutoff = Math.floor(Date.now() / 60000) - TREND_KEEP_MIN(dev.id);
  try {
    const dir = trendDevDir(dev.id);
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).sort()) {
        if (!/\.json$/.test(f)) continue;
        try { parseTrendBuckets(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), cutoff, map); } catch (e) { /* 跳过损坏分片 */ }
      }
    }
  } catch (e) { /* 目录读失败：从空开始 */ }
  /* 迁移旧版单文件 */
  try {
    const legacy = trendLegacyFile(dev.id);
    if (fs.existsSync(legacy)) {
      try { parseTrendBuckets(JSON.parse(fs.readFileSync(legacy, 'utf8')), cutoff, map); } catch (e) { /* ignore */ }
      try { fs.unlinkSync(legacy); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  dev.trendMin = map;
}
function saveTrend(dev, force) {
  if (!dev || !dev.id || !dev.trendMin) return;
  if (!dev.trendDirty && !force) return;
  try {
    const pol = policyFor(dev.id);
    const dir = trendDevDir(dev.id);
    fs.mkdirSync(dir, { recursive: true });
    const cutoff = Math.floor(Date.now() / 60000) - TREND_KEEP_MIN(dev.id);
    /* 按天分组 */
    const byDay = new Map();
    for (const [m, b] of dev.trendMin) {
      if (m < cutoff) continue;
      const d = dayOfMinute(m);
      const arr = byDay.get(d) || [];
      arr.push({ m, rx: Math.round(b.rx), tx: Math.round(b.tx), n: b.n, per: b.per || {} });
      byDay.set(d, arr);
    }
    const maxBytes = Math.max(1, pol.chunkMB) * 1024 * 1024;
    const written = [];
    for (const [d, arr] of byDay) {
      arr.sort((a, b) => a.m - b.m);
      /* 单份容量上限：超过就切成 day.1 / day.2 … */
      let parts = [[]], size = 0;
      for (const b of arr) {
        const delta = JSON.stringify(b).length + 1;
        if (size + delta > maxBytes && parts[parts.length - 1].length) { parts.push([]); size = 0; }
        parts[parts.length - 1].push(b); size += delta;
      }
      parts.forEach((buckets, idx) => {
        const name = (idx === 0 ? d : d + '.' + idx) + '.json';
        fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 2, id: dev.id, day: d, part: idx, updatedAt: Date.now(), buckets }) + '\n', { mode: 0o600 });
        written.push(name);
      });
    }
    /* 清理：删除本设备目录中本次未写入的旧分片（含被策略覆盖的旧数据） */
    for (const f of fs.readdirSync(dir)) {
      if (/\.json$/.test(f) && written.indexOf(f) < 0) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* ignore */ } }
    }
    /* 最大保存份数：超过则删除最旧的天（按文件名日期排序，保留最新 maxFiles 个不同天） */
    const days = [...new Set(written.map((f) => f.replace(/\.\d+\.json$/, '').replace(/\.json$/, '')))].sort();
    if (days.length > pol.maxFiles) {
      const drop = new Set(days.slice(0, days.length - pol.maxFiles));
      for (const f of fs.readdirSync(dir)) {
        const d = f.replace(/\.\d+\.json$/, '').replace(/\.json$/, '');
        if (drop.has(d)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* ignore */ } }
      }
    }
    dev.trendDirty = false;
  } catch (e) { /* 落盘失败不影响运行 */ }
}
function saveAllTrends(force) { for (const dev of devices.values()) saveTrend(dev, force); }
/* 分钟滚动桶：保留原始速率样本的均值，供仪表盘 1h/24h、流量统计 7d/30d 图表。 */
function recordTrend(dev, packet) {
  if (!dev.trendMin) dev.trendMin = new Map();
  const ts = num(packet.ts, Date.now());
  const key = Math.floor(ts / 60000);
  const cur = dev.trendMin.get(key) || { rx: 0, tx: 0, n: 0, per: {} };
  cur.rx += num(packet.totalRx);
  cur.tx += num(packet.totalTx);
  cur.n += 1;
  for (const i of packet.ifaces || []) {
    if (!i || !i.name) continue;
    const p = cur.per[i.name] || (cur.per[i.name] = { rx: 0, tx: 0 });
    p.rx += num(i.rxBps); p.tx += num(i.txBps);
  }
  dev.trendMin.set(key, cur);
  dev.trendDirty = true;
  const oldest = key - TREND_KEEP_MIN(dev.id);
  for (const k of dev.trendMin.keys()) if (k < oldest) dev.trendMin.delete(k);
}
function trendSeries(dev, range) {
  const now = Date.now();
  const out = [];
  const bucketAvg = (b) => ({ rx: b.n ? Math.round(b.rx / b.n) : 0, tx: b.n ? Math.round(b.tx / b.n) : 0,
    per: Object.fromEntries(Object.entries(b.per || {}).map(([n, v]) => [n, { rx: b.n ? Math.round(v.rx / b.n) : 0, tx: b.n ? Math.round(v.tx / b.n) : 0 }])) });
  if (range === '1h') {
    const end = Math.floor(now / 60000);
    for (let m = end - 59; m <= end; m++) {
      const b = dev.trendMin && dev.trendMin.get(m);
      const avg = b ? bucketAvg(b) : { rx: 0, tx: 0, per: {} };
      out.push({ ts: m * 60000, rx: avg.rx, tx: avg.tx });
    }
    return out;
  }
  /* 24h 按小时聚合；7d/30d 按天聚合（天均值 = 当天各分钟桶均值） */
  const spanMs = range === '24h' ? 3600000 : range === '7d' ? 7 * 86400000 : 30 * 86400000;
  const slotMs = range === '24h' ? 3600000 : 86400000;
  const slots = range === '24h' ? 24 : range === '7d' ? 7 : 30;
  const agg = new Map();
  for (const [m, b] of (dev.trendMin || new Map())) {
    if (m * 60000 < now - spanMs) continue;
    const sk = Math.floor(m * 60000 / slotMs) * slotMs;
    const cur = agg.get(sk) || { rx: 0, tx: 0, n: 0 };
    cur.rx += num(b.rx); cur.tx += num(b.tx); cur.n += num(b.n);
    agg.set(sk, cur);
  }
  const endSlot = Math.floor(now / slotMs) * slotMs;
  for (let i = slots - 1; i >= 0; i--) {
    const sk = endSlot - i * slotMs;
    const b = agg.get(sk);
    out.push({ ts: sk, rx: b && b.n ? Math.round(b.rx / b.n) : 0, tx: b && b.n ? Math.round(b.tx / b.n) : 0 });
  }
  return out;
}
/* 演示模式的 1h / 24h 曲线：用确定性波形补出与 6 分钟不同的历史形态 */
function demoTrendSeries(dev, range) {
  const basePkt = dev.lastPacket || {};
  const base = Math.max(4e6, num(basePkt.totalRx) || 0, num(basePkt.totalTx) || 0);
  const now = Date.now();
  const phase = (String(dev.id).split('').reduce((s, c) => s + c.charCodeAt(0), 0) % 17) / 3;
  const make = (ts, idx, span) => {
    const u = (ts / span + phase) % (Math.PI * 2);
    const day = ((new Date(ts).getHours() + 24) % 24) / 24 * Math.PI * 2;
    const wave = range === '24h'
      ? 0.46 + 0.30 * Math.sin(day - 1.1) + 0.14 * Math.sin(day * 2 + 0.7) + 0.05 * Math.sin(u * 3)
      : 0.62 + 0.22 * Math.sin(u) + 0.10 * Math.sin(u * 2.7 + 1.3) + 0.04 * Math.sin(u * 7);
    const v = Math.max(1e5, base * Math.max(0.12, wave));
    return { ts, rx: Math.round(v), tx: Math.round(v * (0.16 + 0.07 * Math.sin(u * 1.7 + 0.8))) };
  };
  if (range === '1h') {
    const end = Math.floor(now / 60000);
    return Array.from({ length: 60 }, (_, i) => make((end - 59 + i) * 60000, i, 60000));
  }
  if (range === '24h') {
    const end = Math.floor(now / 3600000);
    return Array.from({ length: 24 }, (_, i) => make((end - 23 + i) * 3600000, i, 3600000));
  }
  if (range === '7d' || range === '30d') {
    const days = range === '7d' ? 7 : 30, span = 86400000;
    const end = Math.floor(now / span) * span;
    return Array.from({ length: days }, (_, i) => make((end - (days - 1 - i) * span) + 43200000, i, span));
  }
  return [];
}
function emitStreamPacket(dev) {
  if (!dev.ifaceMeta.size) return;
  const ifaces = ifacesFromCache(dev);
  const totalRx = ifaces.reduce((s, i) => s + i.rxBps, 0), totalTx = ifaces.reduce((s, i) => s + i.txBps, 0);
  const packet = {
    deviceId: dev.id, deviceName: dev.name, ts: Date.now(), mode: dev.mode, host: dev.cfg.host,
    interval: INTERVAL, streaming: true, uptime: packetUptime(dev), error: dev.lastError,
    dataReal: !dev.forceDemo && dev.mode === 'live',
    totalRx, totalTx, ifaces, resource: dev.lastResource || {}, resourceHistory: dev.resourceHistory,
    connections: dev.connections, connectionsReal: dev.connectionsReal, connectionsAt: dev.connectionsAt,
    /* DEMO 模式随实时帧下发动态连接行，让连接页与仪表盘 TOP10 每秒变化（真实设备仍走 /api/config 拉取） */
    connRows: dev.forceDemo ? { connections: demoConnectionsRows(dev, 'connections'), connections6: demoConnectionsRows(dev, 'connections6') } : null,
    /* 拓扑按 IP 测速：仅开启的节点有数据 */
    ipRates: dev.ipRates && dev.ipRates.size ? Object.fromEntries(dev.ipRates) : null,
  };
  dev.history.push(historyPoint(packet.ts, ifaces, totalRx, totalTx));
  if (dev.history.length > HISTORY) dev.history.shift();
  recordTrend(dev, packet);
  dev.lastPacket = packet;
  broadcast(dev.id, packet);
}
function streamFailed(dev, client, err) {
  if (dev.monitorApi === client) { client.close(); dev.monitorApi = null; }
  dev.streamActive = false;
  const msg = err && err.message ? err.message : String(err);
  dev.monitorFails = (dev.monitorFails || 0) + 1;
  const repeated = msg === dev.lastStreamError;
  dev.lastStreamError = msg;
  /* 同一错误只打印前两次、之后每 10 次打印一次，避免配置性错误每 10 秒刷屏 */
  if (!repeated || dev.monitorFails <= 2 || dev.monitorFails % 10 === 0) {
    console.warn(`[ros] ${dev.name} traffic stream unavailable: ${msg} - using polling${dev.monitorFails > 2 ? ` (${dev.monitorFails} failures)` : ''}`);
  }
  if (!dev.forceDemo && dev.api && dev.api.connected && !dev.monitorRetry) {
    /* 指数退避：10s → 20s → ... → 最长 10 分钟，轮询流量不受影响 */
    const base = envNum('TRAFFIC_STREAM_RETRY_MS', 10000);
    const delay = Math.min(600000, base * Math.pow(2, Math.min(5, dev.monitorFails - 1)));
    dev.monitorRetry = setTimeout(() => { dev.monitorRetry = null; startTrafficStream(dev); }, delay);
  }
}
async function startTrafficStream(dev) {
  if (dev.forceDemo || String(process.env.TRAFFIC_STREAM || '1') === '0' || !dev.api || !dev.api.connected || dev.monitorApi || dev.monitorRetry) return;
  const client = new RouterOSAPI({ ...dev.cfg });
  try {
    await client.connect();
    if (!dev.api || !dev.api.connected || dev.monitorApi) { client.close(); return; }
    dev.monitorApi = client; dev.streamActive = true;
    /* RouterOS 的 monitor-traffic 不接受 interface=all（部分版本报
       「input does not match any value of interface」），必须列出真实接口名。
       首次连接时缓存尚未填充，先用专用连接读取接口列表。 */
    let names = [...dev.ifaceMeta.entries()].filter(([, m]) => m.disabled !== 'true').map(([n]) => n);
    if (!names.length) {
      const ir = await client.exec(['/interface/print', '=.proplist=name,disabled']);
      if (ir.status.type === 'trap') throw new Error(ir.status.message || '读取接口列表失败');
      names = ir.re.filter((r) => r.name && r.disabled !== 'true').map((r) => r.name);
    }
    /* RouterOS 的 interface 参数最多 100 个元素，超过会被拒绝 */
    names = names.slice(0, 100);
    if (!names.length) throw new Error('没有可监控的接口');
    console.log(`[ros] ${dev.name} live traffic stream started (monitor-traffic: ${names.length} interfaces)`);
    const r = await client.exec(['/interface/monitor-traffic', '=interface=' + names.join(',')], {
      onRecord: (rec) => {
        const name = rec.name || rec.interface;
        if (!name) return;
        /* 收到真实推送才确认流可用，重置退避与错误去重状态 */
        if (dev.monitorFails || dev.lastStreamError) { dev.monitorFails = 0; dev.lastStreamError = ''; }
        dev.lastRates.set(name, {
          rxBps: num(rec['rx-bits-per-second']), txBps: num(rec['tx-bits-per-second']),
          rxPps: num(rec['rx-packets-per-second']), txPps: num(rec['tx-packets-per-second']),
        });
        // 同一秒的多接口记录合并成一次完整快照，避免前端看到半更新数据
        if (!dev.streamFlush) dev.streamFlush = setTimeout(() => { dev.streamFlush = null; emitStreamPacket(dev); }, 80);
      },
    });
    if (r.status.type === 'trap') throw new Error(r.status.message || 'monitor-traffic rejected');
    streamFailed(dev, client, new Error('monitor stream ended'));
  } catch (e) { streamFailed(dev, client, e); }
}

async function pollDevice(dev) {
  if (dev.polling) return;
  dev.polling = true;
  try {
    const wasLive = !dev.forceDemo && !!(dev.api && dev.api.connected);
    const useStream = !!(wasLive && dev.streamActive);
    let ifaces = null, resource = null, realSample = false;
    if (wasLive) {
      try {
        [ifaces, resource] = await Promise.all([collectLive(dev, dev.api, useStream), collectResource(dev, dev.api)]);
        dev.lastResource = resource;
        dev.mode = 'live'; dev.lastError = ''; realSample = true;
      } catch (e) {
        dev.lastError = e.message || String(e); dev.stopTrafficStream();
        dev.api.close(); dev.api = null; dev.mode = 'offline'; dev.ensureConnection();
      }
    }
    if (!ifaces) {
      if (dev.forceDemo) { ifaces = demoSnapshot(dev); dev.mode = 'demo'; }
      else {
        /* 未连接 / 断线：沿用最后一次真实接口快照并把速率清零，绝不注入演示数据 */
        ifaces = dev.lastPacket && dev.lastPacket.ifaces
          ? dev.lastPacket.ifaces.map((i) => ({ ...i, rxBps: 0, txBps: 0, rxPps: 0, txPps: 0 })) : [];
        dev.ensureConnection();
        if (dev.mode === 'demo') dev.mode = 'offline';
      }
    }
    if (!resource) {
      if (dev.forceDemo) { resource = demoResource(dev); dev.mode = 'demo'; }
      else resource = dev.lastResource || {};
    }
    /* 演示模式的 resource 也要落到 lastResource，否则 packetUptime 读不到，界面一直显示"运行 —" */
    if (!dev.lastResource || dev.forceDemo) dev.lastResource = resource;
    await refreshConnections(dev, realSample);

    const totalRx = ifaces.reduce((s, i) => s + i.rxBps, 0), totalTx = ifaces.reduce((s, i) => s + i.txBps, 0);
    recordUsage(dev, ifaces, realSample);   // 只有真实在线采样才写入统计历史
    const packet = {
      deviceId: dev.id, deviceName: dev.name, ts: Date.now(), mode: dev.mode, host: dev.cfg.host,
      interval: INTERVAL, uptime: packetUptime(dev), error: dev.lastError, dataReal: realSample,
      totalRx, totalTx, ifaces, resource, connections: dev.connections,
      connectionsReal: dev.connectionsReal, connectionsAt: dev.connectionsAt,
      /* DEMO 连接行随每次轮询动态生成，让连接页与仪表盘 TOP10 实时变化 */
      connRows: dev.forceDemo ? { connections: demoConnectionsRows(dev, 'connections'), connections6: demoConnectionsRows(dev, 'connections6') } : null,
      /* 拓扑按 IP 测速：仅开启的节点有数据 */
      ipRates: dev.ipRates && dev.ipRates.size ? Object.fromEntries(dev.ipRates) : null,
    };
    dev.history.push(historyPoint(packet.ts, ifaces, totalRx, totalTx));
    if (dev.history.length > HISTORY) dev.history.shift();
    recordTrend(dev, packet);
    dev.resourceHistory.push({ ts: packet.ts, cpu: num(resource['cpu-load']), free: num(resource['free-memory']), total: num(resource['total-memory']) });
    if (dev.resourceHistory.length > HISTORY) dev.resourceHistory.shift();
    const logTick = Math.floor(Date.now() / 1000 / 8);
    if (dev.forceDemo && logTick !== dev.demoLogTick) {
      dev.demoLogTick = logTick;
      const row = makeLog(Date.now()); row['.id'] = '*L' + (++dev.logSeq);
      dev.demoDB.logs.unshift(row);
      if (dev.demoDB.logs.length > 200) dev.demoDB.logs.pop();
    }
    if (!useStream) { dev.lastPacket = packet; broadcast(dev.id, packet); }
    // 流式活跃时由 monitor 记录直接推送，轮询只刷新历史与缓存，不覆盖流式快照
  } catch (e) { console.error(`[poll] ${dev.name}:`, e.message); }
  finally { dev.polling = false; }
}
/* ---- 链路带宽：RouterOS speed 字段（1Gbps / 100Mbps / auto）解析为 bit/s ---- */
function linkSpeedBps(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, '');
  const m = s.match(/^(\d+(?:\.\d+)?)([kmgt]?)b?ps$/);
  if (!m) return 0;
  const mul = { '': 1, k: 1e3, m: 1e6, g: 1e9, t: 1e12 }[m[2]] || 1;
  return Math.round(num(m[1]) * mul);
}

/* ---- 备份状态：只记录本机成功落盘/路由器保存的事实，不记录凭据 ---- */
function readBackupStatus() {
  try { return JSON.parse(fs.readFileSync(BACKUP_STATUS_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeBackupStatus(dev, name, demo, location) {
  try {
    const all = readBackupStatus();
    all[dev.id] = { name, at: Date.now(), location: location || ('/flash/' + name + '.backup'), demo: !!demo };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BACKUP_STATUS_FILE, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  } catch (e) { /* 状态写失败不影响备份本身 */ }
}

/* ---- 关键防火墙规则命中计数（只取 drop/reject，避免规则表噪音） ---- */
const SECURITY_TTL = 30000;
async function securitySnapshot(dev) {
  if (dev.forceDemo) {
    const seedRows = [
      ['input', 'drop', '拒绝外网 SSH', 18422, 2147483648],
      ['forward', 'drop', '阻断恶意地址', 9321, 1073741824],
      ['input', 'drop', 'WAN 入站默认丢弃', 5128, 536870912],
      ['forward', 'reject', '拒绝 LAN→访客网', 204, 18874368],
    ];
    return { ok: true, ts: Date.now(), total: seedRows.length,
      rows: seedRows.map((r, i) => ({ id: '*' + (i + 1), chain: r[0], action: r[1], comment: r[2], packets: r[3], bytes: r[4],
        interface: i === 0 ? 'ether1' : '' })) };
  }
  if (dev.securityCache && Date.now() - dev.securityCache.at < SECURITY_TTL) return dev.securityCache.data;
  const rows = await rosPrint(dev, SECTION_MAP.firewallFilter);
  const hits = (rows || []).filter((r) => r && /^(drop|reject)$/i.test(String(r.action || '')) && !bool(r.disabled))
    .map((r) => ({ id: String(r['.id'] || ''), chain: String(r.chain || ''), action: String(r.action || ''),
      comment: String(r.comment || ''), interface: String(r['in-interface'] || ''),
      packets: num(r.packets), bytes: num(r.bytes) }))
    .sort((a, b) => b.packets - a.packets);
  const data = { ok: true, ts: Date.now(), total: hits.length, rows: hits.slice(0, 10) };
  dev.securityCache = { at: Date.now(), data };
  return data;
}

/* ---- 链路质量：RouterOS 原生 Netwatch 探针数据（状态 + RTT + 丢包）为权威来源 ----
   /tool/netwatch/print 自带 rtt-avg / rtt-jitter / loss-percent，无需再补 ping；
   ping 只用于非 Netwatch 目标，或 Netwatch 恰好缺 RTT 字段时的回退。 */
const QUALITY_TTL = 20000;
/* RouterOS 时间值可为复合格式：23ms544us / 1s500ms / 401us，统一换算成 ms */
function rosTimeMs(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return NaN;
  if (/^-?[0-9.]+$/.test(s)) return Number(s);
  let total = 0, found = false;
  const re = /([0-9]+(?:\.[0-9]+)?)\s*(ms|us|µs|h|m|s)/gi;
  let m;
  while ((m = re.exec(s))) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    const u = m[2].toLowerCase();
    total += u === 'h' ? n * 3600000 : u === 'm' ? n * 60000
      : u === 's' ? n * 1000 : u === 'ms' ? n : n / 1000;
    found = true;
  }
  return found ? Number(total.toFixed(3)) : NaN;
}
function qualityState(r) {
  const nw = String(r.nwStatus || '').toLowerCase();
  if (/^(up|ok|reachable|true|yes|enabled)$/.test(nw)) return 'ok';
  if (/^(down|fail|failed|false|no|unreachable|error|timeout|unknown)$/.test(nw)) return 'bad';
  if (r.error || r.loss == null) return 'unknown';
  const loss = num(r.loss), avg = num(r.avg), jit = num(r.jitter);
  if (loss >= 10 || avg >= 100) return 'bad';
  if (loss > 0 || jit >= 10 || avg >= 50) return 'warn';
  return 'ok';
}
function pingOne(dev, host) {
  if (!/^[a-zA-Z0-9_.:-]+$/.test(host)) return Promise.resolve({ avg: null, jitter: null, loss: null, error: '地址格式不正确 / bad host' });
  if (dev.forceDemo) {
    const seed = (host.length * 37) % 17;
    const avg = 2 + seed * 1.7, jitter = 0.4 + (seed % 5) * 0.6, loss = seed === 0 ? 20 : (seed === 3 ? 10 : 0);
    return Promise.resolve({ avg: Number(avg.toFixed(1)), jitter: Number(jitter.toFixed(1)), loss });
  }
  if (!(dev.api && dev.api.connected)) return Promise.resolve({ avg: null, jitter: null, loss: null, error: '路由器未连接 / router offline' });
  /* count=6 + interval=100ms：约 0.6s，避免默认 1s 间隔拖到 10 秒 */
  return dev.api.exec(['/ping', `=address=${host}`, '=count=6', '=interval=100ms']).then((r) => {
    if (r.status && r.status.type === 'trap') {
      const msg = String(r.status.message || '');
      return { avg: null, jitter: null, loss: null,
        error: /permission|not enough/i.test(msg) ? 'API 用户缺少 test 策略，无法 ping / needs "test" policy' : (msg || 'ping 被拒绝 / ping rejected') };
    }
    const recs = r.re || [];
    /* RouterOS time 字段可能是复合格式（23ms544us），统一用 rosTimeMs 换算 */
    const times = recs.map((x) => rosTimeMs(x.time)).filter((n) => Number.isFinite(n) && n > 0);
    if (!times.length) return { avg: null, jitter: null, loss: null, error: '无 ICMP 响应 / no ICMP reply' };
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const jitter = times.reduce((a, b) => a + Math.abs(b - avg), 0) / times.length;
    /* 丢包优先取 RouterOS 的 packet-loss（末包累计值），无该字段再按应答数估算 */
    const lastRec = recs[recs.length - 1] || {};
    const lossRaw = lastRec['packet-loss'];
    const loss = lossRaw != null && Number.isFinite(Number(String(lossRaw).replace('%', '')))
      ? Math.round(Number(String(lossRaw).replace('%', '')))
      : Math.round((1 - times.length / Math.max(recs.length, 6)) * 100);
    return { avg: Number(avg.toFixed(2)), jitter: Number(jitter.toFixed(2)), loss };
  }).catch((e) => ({ avg: null, jitter: null, loss: null, error: e.message }));
}
/* Netwatch 托管条目：只记录由本程序创建/接管的 .id，删除时不会误删用户在 WinBox 手工建的探针 */
function qualityNwManaged() {
  try {
    const o = JSON.parse(fs.readFileSync(QUALITY_NW_FILE, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch (e) { return {}; }
}
function saveQualityNwManaged(o) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(QUALITY_NW_FILE, JSON.stringify(o, null, 2) + '\n', { mode: 0o600 });
  } catch (e) { console.error('[quality-netwatch] save failed:', e.message); }
}
/* 把目标写入 RouterOS /tool/netwatch（v7 与 v6 均支持 host/type/interval/comment）。
   只在 Netwatch 模式下由「目标设置」保存触发；与只读探测互为独立路径。 */
async function syncQualityNetwatch(dev, targets, interval) {
  const list = (Array.isArray(targets) ? targets : [])
    .map((t) => ({ host: String((t && t.host) || '').trim(), label: String((t && t.label) || '').trim() }))
    .filter((t) => /^[a-zA-Z0-9_.:-]+$/.test(t.host)).slice(0, 5);
  const iv = /^\d+\s*(?:ms|s|m|h)$/.test(String(interval || '').trim()) ? String(interval).trim() : '1m';
  let rows = [];
  if (dev.forceDemo) rows = demoPrint(dev, 'netwatch') || [];
  else {
    if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，无法写入 Netwatch / Router offline');
    const r = await dev.api.exec(['/tool/netwatch/print']);
    if (r.status && r.status.type === 'trap') throw new Error(r.status.message || '读取 Netwatch 失败');
    rows = r.re || [];
  }
  const all = qualityNwManaged();
  const owned = Array.isArray(all[dev.id]) ? all[dev.id] : [];
  const wanted = new Set(list.map((t) => t.host));
  const ownedIds = new Set(owned.map((x) => String(x.id || '')).filter(Boolean));
  let added = 0, updated = 0, removed = 0;
  const exec = async (cmd) => {
    if (dev.forceDemo) return null;
    const r = await dev.api.exec(cmd);
    if (r.status && r.status.type === 'trap') throw new Error(r.status.message || 'Netwatch 操作失败');
    return r;
  };
  /* 1) 移除已从列表删除、且由本程序创建的条目 */
  for (const rec of owned) {
    if (wanted.has(rec.host)) continue;
    const row = rows.find((r) => String(r['.id']) === String(rec.id || ''));
    if (!row) continue;
    if (dev.forceDemo) demoRemove(dev, 'netwatch', [row['.id']]);
    else await exec(['/tool/netwatch/remove', `=.id=${row['.id']}`]);
    ownedIds.delete(String(row['.id'])); removed++;
  }
  /* 2) 已存在则更新备注/间隔（仅本程序托管的条目）；不存在则新增 */
  for (const t of list) {
    const row = rows.find((r) => String(r.host || '') === t.host);
    const comment = t.label.slice(0, 100);
    if (row) {
      const id = String(row['.id'] || '');
      if (ownedIds.has(id) && (String(row.comment || '') !== comment || String(row.interval || '') !== iv)) {
        if (dev.forceDemo) demoSet(dev, 'netwatch', id, { comment, interval: iv });
        else await exec(['/tool/netwatch/set', `=.id=${id}`, `=comment=${comment}`, `=interval=${iv}`]);
        updated++;
      }
      if (!ownedIds.has(id)) { ownedIds.add(id); updated++; }
      continue;
    }
    if (dev.forceDemo) demoAdd(dev, 'netwatch', { host: t.host, type: 'icmp', interval: iv, comment, status: 'up', since: '00:00:01' });
    else await exec(['/tool/netwatch/add', `=host=${t.host}`, '=type=icmp', `=interval=${iv}`, `=comment=${comment}`]);
    added++;
  }
  /* 3) 重新读取，按 host 回填新增条目的 .id，供下次精确更新/删除 */
  let fresh = [];
  try {
    fresh = dev.forceDemo ? (demoPrint(dev, 'netwatch') || []) : ((await dev.api.exec(['/tool/netwatch/print'])).re || []);
  } catch (e) { /* 回填失败不影响本次写入结果 */ }
  const next = [];
  for (const t of list) {
    const row = fresh.find((r) => String(r.host || '') === t.host);
    if (row) next.push({ host: t.host, id: String(row['.id'] || '') });
  }
  all[dev.id] = next;
  saveQualityNwManaged(all);
  dev.qualityCache = null;
  return { ok: true, added, updated, removed, total: next.length, interval: iv };
}

async function linkQualitySnapshot(dev, targetParam, mode) {
  const m = mode === 'netwatch' || mode === 'icmp' ? mode : 'legacy';
  const targetKey = String(targetParam || '');
  const key = m + '|' + targetKey;
  if (dev.qualityCache && dev.qualityCache.key === key && Date.now() - dev.qualityCache.at < QUALITY_TTL) return dev.qualityCache.data;
  /* 1) Netwatch 模式：读取路由器上的原生探针状态（权威 up/down） */
  let netwatch = [];
  if (m !== 'icmp') {
    try {
      const rows = await rosPrint(dev, SECTION_MAP.netwatch);
      netwatch = (rows || []).filter((r) => r && r.host).map((r) => ({
        host: String(r.host), label: String(r.comment || r.host),
        nwStatus: String(r.status || '').toLowerCase(), since: String(r.since || ''),
        /* RouterOS 原生 RTT / 丢包：直接读 Netwatch 的累计统计，不再补 ping */
        nwAvg: rosTimeMs(r['rtt-avg']),
        nwJitter: rosTimeMs(r['rtt-jitter']),
        nwLoss: (r['loss-percent'] == null || r['loss-percent'] === '') ? NaN
          : Number(String(r['loss-percent']).replace('%', '')),
      }));
    } catch (e) { /* 未配置 Netwatch 或无读取权限 */ }
  }
  /* 2) 用户自定义目标：host|标签，逗号分隔，最多 5 个 */
  let custom = [];
  if (targetKey) {
    custom = targetKey.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 5).map((x) => {
      const p = x.split('|');
      return { host: String(p[0] || '').trim(), label: String(p[1] || p[0] || '').trim() };
    }).filter((t) => /^[a-zA-Z0-9_.:-]+$/.test(t.host));
  }
  /* 3) 合并目标：ICMP 模式只用自定义目标；Netwatch 模式自定义目标优先，未能同步时也会有提示行 */
  let targets = custom.slice();
  if (m === 'netwatch') {
    for (const n of netwatch) if (!targets.some((t) => t.host === n.host)) targets.push(n);
  } else if (m === 'legacy') {
    for (const n of netwatch) if (!targets.some((t) => t.host === n.host)) targets.push(n);
  }
  if (!targets.length && dev.forceDemo) {
    targets = [{ host: '10.0.0.1', label: '网关' }, { host: '223.5.5.5', label: 'DNS' }, { host: '1.1.1.1', label: '外部网站' }];
  }
  if (!targets.length) targets = [{ host: String(dev.cfg.host || '1.1.1.1'), label: '网关' }, { host: '1.1.1.1', label: '外部网站' }];
  targets = targets.slice(0, 5);
  /* 4) Netwatch 状态直接用；ICMP 模式只 ping（不会被 Netwatch 条目顶掉） */
  const rows = [];
  for (const t of targets) {
    const nw = netwatch.find((n) => n.host === t.host);
    const hasNwState = !!(nw && nw.nwStatus && nw.nwStatus !== 'unknown');
    let probe;
    if (hasNwState) {
      /* Netwatch 自带 RTT/抖动/丢包，直接用原生数据；仅在缺 RTT 时回退 ping */
      if (Number.isFinite(nw.nwAvg)) {
        probe = { avg: nw.nwAvg,
          jitter: Number.isFinite(nw.nwJitter) ? nw.nwJitter : null,
          loss: Number.isFinite(nw.nwLoss) ? nw.nwLoss : null };
      } else {
        probe = await pingOne(dev, t.host);
        if (probe.error) probe = { avg: null, jitter: null, loss: null };
      }
    } else if (m === 'netwatch' && custom.length && !nw) {
      /* 自定义目标尚未写入 Netwatch：明确提示用户去同步，而不是误报 ICMP 结果 */
      probe = { avg: null, jitter: null, loss: null, error: '尚未同步到 Netwatch，请在目标设置中保存 / not synced - save in target settings' };
    } else probe = await pingOne(dev, t.host);
    const row = { ...t, ...probe,
      source: hasNwState ? 'netwatch' : 'ping',
      nwStatus: nw ? nw.nwStatus : '', since: nw ? nw.since : '' };
    row.state = qualityState(row);
    rows.push(row);
  }
  const data = { ok: true, ts: Date.now(), mode: m, rows };
  dev.qualityCache = { at: Date.now(), key, data };
  return data;
}

function snapshotOf(dev) {
  if (!dev) return { ifaces: [], history: [], resourceHistory: [] };
  return { ...(dev.lastPacket || { deviceId: dev.id, deviceName: dev.name, mode: dev.mode, host: dev.cfg.host, ifaces: [] }),
    history: dev.history, resourceHistory: dev.resourceHistory };
}

/* ================= WebSocket ================= */
const clients = new Set();

/* DHCP 租约读取缓存：拓扑页与租约抽屉会同时刷新，避免对路由器重复打印整张租约表 */
const LEASE_CACHE = new Map();
const TOPO_NODE_CACHE = new Map();
function leaseStr(v) { return String(v == null ? '' : v).trim(); }
function leaseBool(v) { return v === true || /^true$/i.test(leaseStr(v)); }
function normalizeDhcpLeases(rows) {
  const seen = new Set();
  const out = [];
  (Array.isArray(rows) ? rows : []).forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    const id = leaseStr(r['.id']) || ('lease-' + i);
    const address = leaseStr(r.address);
    const mac = leaseStr(r['mac-address']);
    if (!address && !mac) return;
    const key = id + '|' + mac.toLowerCase() + '|' + address;
    if (seen.has(key)) return;
    seen.add(key);
    const status = leaseStr(r.status).toLowerCase();
    out.push({
      id, address, mac,
      hostname: leaseStr(r['host-name']),
      status: status || 'unknown',
      server: leaseStr(r.server),
      comment: leaseStr(r.comment),
      dynamic: leaseBool(r.dynamic),
      disabled: leaseBool(r.disabled),
      blocked: leaseBool(r.blocked),
      expires: leaseStr(r['expires-after']),
      lastSeen: leaseStr(r['last-seen']),
      nodeId: '',
    });
  });
  return out;
}
function dhcpLeaseStats(leases) {
  const list = Array.isArray(leases) ? leases : [];
  return {
    total: list.length,
    bound: list.filter((l) => l.status === 'bound').length,
    waiting: list.filter((l) => l.status === 'waiting').length,
    dynamic: list.filter((l) => l.dynamic).length,
    matched: list.filter((l) => l.nodeId).length,
  };
}
async function readDhcpLeaseRows(dev, maxAge = 2500) {
  if (!dev) return [];
  const cached = LEASE_CACHE.get(dev.id);
  if (cached && Date.now() - cached.at < maxAge) return cached.rows;
  const rows = (await rosPrint(dev, SECTION_MAP.dhcpLeases)) || [];
  LEASE_CACHE.set(dev.id, { at: Date.now(), rows });
  return rows;
}
/* 轻量租约接口不重新发现邻居，用最近一次拓扑节点 + 自定义节点回填 nodeId。
   优先级与 autoTopology 一致：自定义 MAC/IP 优先，其次自动节点。 */
function annotateLeaseNodes(dev, leaseList) {
  if (!dev) return leaseList;
  const macKey = (v) => String(v == null ? '' : v).toLowerCase().replace(/[^0-9a-f]/g, '');
  const customList = customTopology(dev).filter((n) => n && !n.deleted);
  const customByMac = new Map(), customByIp = new Map();
  for (const n of customList) {
    const mk = macKey(n.mac); if (mk) customByMac.set(mk, String(n.id));
    const ip = String(n.ip || '').split('/')[0].trim(); if (ip) customByIp.set(ip, String(n.id));
  }
  const byMac = new Map(), byIp = new Map();
  for (const n of TOPO_NODE_CACHE.get(dev.id) || []) {
    if (!n) continue;
    const mk = macKey(n.mac); if (mk) byMac.set(mk, String(n.id));
    const ip = String(n.ip || '').split('/')[0].trim(); if (ip) byIp.set(ip, String(n.id));
  }
  for (const l of leaseList || []) {
    const mk = macKey(l.mac);
    l.nodeId = (mk && customByMac.get(mk)) || (l.address && customByIp.get(l.address))
      || (mk && byMac.get(mk)) || (l.address && byIp.get(l.address)) || '';
  }
  return leaseList;
}

/* 自动发现：路由器本身 + LLDP/MNDP 邻居 + DHCP 租约。
   任一路读取失败只降级提示，不让整张拓扑图不可用。 */
async function autoTopology(dev) {
  if (!dev) return { nodes: [], ok: false, notes: ['没有可用设备'], counts: {} };
  const rootName = (dev.lastResource && dev.lastResource['board-name']) || dev.name || 'RouterOS';
  /* 根节点默认关联当前最忙的接口，使「上级 → 下级」连线能按实时流量变速 */
  const busiest = ((dev.lastPacket && dev.lastPacket.ifaces) || [])
    .slice().sort((a, b) => ((b.rxBps || 0) + (b.txBps || 0)) - ((a.rxBps || 0) + (a.txBps || 0)))[0];
  const rootIface = busiest ? String(busiest.name || '') : '';
  const nodes = [{ id: 'root', name: rootName, type: 'router', ip: String(dev.cfg.host || ''),
    parent: null, parentPort: '', ports: [], auto: true, note: dev.name || '', iface: rootIface }];
  const notes = [];
  let neighbors = [], leases = [], dhcpServers = [];
  try { neighbors = (await rosPrint(dev, SECTION_MAP.neighbors)) || []; }
  catch (e) { notes.push('邻居发现不可用：' + e.message); }
  try { leases = await readDhcpLeaseRows(dev); }
  catch (e) { notes.push('DHCP 租约不可用：' + e.message); }
  /* 租约本身不带接口名，从 DHCP 服务端配置把 server → interface 映射出来，
     让纯 DHCP 终端也能显示所在 LAN 接口的实时速率（与根节点一致的接口级数据） */
  try { dhcpServers = (await rosPrint(dev, SECTION_MAP.dhcpServers)) || []; }
  catch (e) { /* 可选增强，失败不影响拓扑 */ }
  const serverIface = new Map(dhcpServers.filter((s) => s && s.name && s.interface)
    .map((s) => [String(s.name), String(s.interface)]));

  const macKey = (v) => String(v == null ? '' : v).toLowerCase().replace(/[^0-9a-f]/g, '');
  /* 拓扑自定义节点：MAC → id、id → 节点。租约节点复用其 id 以免重复建模。 */
  const customList = customTopology(dev).filter((n) => n && !n.deleted);
  const customById = new Map(customList.map((n) => [String(n.id), n]));
  const customByMac = new Map();
  for (const n of customList) { const mk = macKey(n.mac); if (mk) customByMac.set(mk, String(n.id)); }
  const customByIp = new Map();
  for (const n of customList) { const ip = String(n.ip || '').split('/')[0].trim(); if (ip) customByIp.set(ip, String(n.id)); }
  const byMac = new Map(), byIp = new Map();
  for (const r of neighbors) {
    if (!r || typeof r !== 'object') continue;
    const mac = macKey(r['mac-address']);
    const name = String(r.identity || r.address || mac.slice(0, 8) || '邻居设备');
    const hint = name + ' ' + String(r.platform || '') + ' ' + String(r.interface || '');
    const type = /dns|unbound|bind|adguard|pihole/i.test(hint) ? 'dns'
      : /proxy|squid|clash|mitm/i.test(hint) ? 'proxy'
      : /ap|wifi|wlan|cap|groove/i.test(hint) ? 'ap' : /nas|linux|server|storage/i.test(hint) ? 'nas' : 'switch';
    const node = { id: 'auto_n_' + (mac || encodeURIComponent(name)), name, type,
      ip: String(r.address || ''), mac: String(r['mac-address'] || ''),
      parent: 'root', parentPort: String(r.interface || ''),
      ports: [], auto: true, note: String(r.platform || ''), iface: String(r.interface || '') };
    nodes.push(node);
    if (mac) byMac.set(mac, node.id);
    if (node.ip) byIp.set(node.ip, node.id);
  }
  for (const r of leases) {
    if (!r || typeof r !== 'object') continue;
    const status = String(r.status || '');
    if (status && !/^(bound|waiting)$/i.test(status)) continue;
    const mac = macKey(r['mac-address']);
    if (mac && byMac.has(mac)) continue;
    /* 拓扑同步的静态租约：comment 现在只是设备名，完整字段保存在 topology.json。
       用 MAC 复用拓扑自定义节点的 id，前端 custom 会覆盖同名 auto 节点——
       既避免「重新发现」重复建模，又保留拓扑里的设备名/类型/图标/层级。
       历史 base64 元数据仍兼容解析。 */
    const meta = decodeTopoComment(r.comment);
    const customId = (mac && customByMac.get(mac)) || (meta && meta.id);
    /* 拓扑 name 是设备名、RouterOS comment 是备注，各自独立：
       优先用拓扑元数据/自定义节点的设备名，没有才回退到 host-name / 地址。 */
    const customNode = customId ? customById.get(customId) : null;
    const name = (meta && meta.name) || (customNode && customNode.name) || String(r['host-name'] || r.address || mac.slice(0, 8) || '终端');
    const type = (meta && meta.type) || (customNode && customNode.type) || (/dns|unbound|adguard|pihole/i.test(name) ? 'dns'
      : /proxy|squid|clash/i.test(name) ? 'proxy'
      : /ap|wifi|wlan/i.test(name) ? 'ap' : /nas|server|storage/i.test(name) ? 'nas' : 'client');
    const node = { id: customId || ('auto_l_' + (mac || encodeURIComponent(name))), name, type,
      ip: String(r.address || ''), mac: String(r['mac-address'] || ''),
      parent: (meta && meta.parent) || (customNode && customNode.parent) || (mac && byMac.get(mac)) || 'root',
      parentPort: (meta && meta.parentPort) || (customNode && customNode.parentPort) || '',
      iface: (meta && meta.iface) || (customNode && customNode.iface) || String(r.interface || serverIface.get(String(r.server || '')) || ''),
      ports: (meta && Array.isArray(meta.ports)) ? meta.ports : ((customNode && customNode.ports) || []),
      auto: true, note: (meta && (meta.note || meta.uc)) || (customNode && customNode.note) || (status === 'waiting' ? '等待中' : ''),
      icon: (meta && meta.icon) || (customNode && customNode.icon) || '', anim: (meta && meta.anim) || (customNode && customNode.anim) || 'none',
      order: (meta && Number.isFinite(Number(meta.order))) ? Number(meta.order) : ((customNode && customNode.order) || 0) };
    nodes.push(node);
    if (mac) byMac.set(mac, node.id);
    if (node.ip) byIp.set(node.ip, node.id);
  }
  const leaseList = normalizeDhcpLeases(leases);
  for (const l of leaseList) {
    const mk = macKey(l.mac);
    l.nodeId = (mk && customByMac.get(mk)) || (l.address && customByIp.get(l.address))
      || (mk && byMac.get(mk)) || (l.address && byIp.get(l.address)) || '';
  }
  const stats = dhcpLeaseStats(leaseList);
  TOPO_NODE_CACHE.set(dev.id, nodes);
  return { nodes, ok: neighbors.length > 0 || leases.length > 0, notes, leases: leaseList,
    counts: { neighbors: neighbors.length, leases: leaseList.length, bound: stats.bound, waiting: stats.waiting, matched: stats.matched } };
}

function wsAccept(key) { return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'); }
function sendFrame(socket, text) {
  if (socket.destroyed) return;
  const payload = Buffer.from(text, 'utf8'); const len = payload.length; let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x81; socket.write(Buffer.concat([header, payload]));
}
function broadcast(deviceId, obj) {
  const text = JSON.stringify(obj);
  for (const c of clients) if (c.deviceId === deviceId || c.deviceId === '*') sendFrame(c, text);
}
function handleClientData(socket, buf) {
  let off = 0;
  while (off + 2 <= buf.length) {
    const b0 = buf[off], b1 = buf[off + 1], opcode = b0 & 0x0F;
    let len = b1 & 0x7F; let pos = off + 2;
    if (len === 126) { if (pos + 2 > buf.length) return; len = buf.readUInt16BE(pos); pos += 2; }
    else if (len === 127) { if (pos + 8 > buf.length) return; len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
    const masked = (b1 & 0x80) !== 0;
    if (masked) {
      if (pos + 4 > buf.length) return;
      const mask = buf.slice(pos, pos + 4); pos += 4;
      if (pos + len > buf.length) return;
      const data = Buffer.from(buf.slice(pos, pos + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      if (opcode === 0x8) socket.end();
      else if (opcode === 0x9) socket.write(Buffer.concat([Buffer.from([0x8A, data.length]), data]));
      else if (opcode === 0x1 && len < 2048) {
        try { const msg = JSON.parse(data.toString('utf8')); if (msg.device && devices.has(msg.device)) socket.deviceId = msg.device; } catch (e) { /* ignore */ }
      }
      pos += len;
    } else { if (pos + len > buf.length) return; if (opcode === 0x8) socket.end(); pos += len; }
    off = pos;
  }
}

/* ================= HTTP ================= */
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 128 * 1024) { reject(new Error('请求体过大')); req.destroy(); } });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(new Error('JSON 格式错误')); } });
  });
}
/* 图标上传单独放宽到 1.5MB（base64 膨胀约 1.33 倍），仍拒绝超大请求 */
function readBodyLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > maxBytes) { reject(new Error('图片过大')); req.destroy(); } });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(new Error('JSON 格式错误')); } });
  });
}
/* ================= WebUI 登录：会话 Cookie（兼容原有 Basic Auth） ================= */
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SESSION_SECRET_FILE = path.join(DATA_DIR, 'session.secret');
const SESSION_COOKIE = 'ros_session';
const SESSION_MAX_AGE = 7 * 24 * 3600;

function loadAuthConfig() {
  const roleOf = (x) => (['admin', 'write', 'read'].includes(x.role) ? x.role : 'admin');
  try {
    const a = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (a && a.disabled === true) return null;                    // WebUI 明确关闭登录
    if (a && Array.isArray(a.users) && a.users.length) {
      const users = a.users.filter((x) => x && x.user && x.salt && x.hash)
        .map((x) => ({ user: String(x.user), salt: String(x.salt), hash: String(x.hash), source: 'webui', createdAt: x.createdAt || 0, role: roleOf(x) }));
      if (users.length) return { user: users[0].user, salt: users[0].salt, hash: users[0].hash,
        source: 'webui', users, twoFactor: a.twoFactor || null, defaultPassword: !!a.defaultPassword };
    }
    if (a && a.user && a.salt && a.hash) return { user: String(a.user), salt: String(a.salt), hash: String(a.hash),
      source: 'webui', users: [{ user: String(a.user), salt: String(a.salt), hash: String(a.hash), source: 'webui', createdAt: 0, role: 'admin' }],
      twoFactor: a.twoFactor || null };
  } catch (e) { /* 文件不存在或格式错误，回退到环境变量 */ }
  const u = process.env.WEB_USER || '', p = process.env.WEB_PASSWORD || '';
  if (!u || !p) {
    /* 初次安装：内置默认管理员 admin/admin，登录后提示新增管理员账户 */
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync('admin', salt, 32).toString('hex');
    const entry = { user: 'admin', salt, hash, source: 'webui', role: 'admin', createdAt: Date.now() };
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(AUTH_FILE, JSON.stringify({ users: [entry], defaultPassword: true }, null, 2) + '\n', { mode: 0o600 });
    } catch (e) { /* ignore */ }
    return { user: 'admin', salt, hash, source: 'webui', users: [entry], twoFactor: null, defaultPassword: true };
  }
  const salt = crypto.createHash('sha256').update('env:' + u + ':' + p).digest('hex').slice(0, 32);
  const hash = crypto.scryptSync(p, salt, 32).toString('hex');
  return { user: u, salt, hash, source: 'env', users: [{ user: u, salt, hash, source: 'env', createdAt: 0, role: 'admin' }] };
}
let authCfg = loadAuthConfig();
function authEnabled() { return !!authCfg; }
function authUsers() { return (authCfg && Array.isArray(authCfg.users) && authCfg.users.length) ? authCfg.users : []; }
function userRole(name) {
  const hit = authUsers().find((u) => u.user === name);
  return (hit && hit.role) || 'admin';
}
function sessionRole(req) {
  const u = sessionUser(req);
  return u ? userRole(u) : 'admin';
}
function saveAuthFile() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const out = { users: authUsers().map((u) => ({ user: u.user, salt: u.salt, hash: u.hash, source: u.source, createdAt: u.createdAt || 0, role: u.role || 'admin' })) };
  if (authCfg && authCfg.twoFactor) out.twoFactor = authCfg.twoFactor;
  if (authCfg && authCfg.defaultPassword) out.defaultPassword = true;
  fs.writeFileSync(AUTH_FILE, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
}

/* ---- TOTP 双因素认证（RFC 6238，HMAC-SHA1，30 秒步长，6 位） ---- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function b32decode(str) {
  let bits = '';
  for (const c of String(str || '').toUpperCase().replace(/=+$/, '')) {
    const i = B32.indexOf(c); if (i < 0) continue;
    bits += i.toString(2).padStart(5, '0');
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totpCode(secretB32, atMs) {
  const counter = Math.floor((atMs == null ? Date.now() : atMs) / 30000);
  const buf = Buffer.alloc(8); buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0); buf.writeUInt32BE(counter >>> 0, 4);
  const mac = crypto.createHmac('sha1', b32decode(secretB32)).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const num = ((mac[off] & 0x7f) << 24 | mac[off + 1] << 16 | mac[off + 2] << 8 | mac[off + 3]) % 1000000;
  return String(num).padStart(6, '0');
}
function verifyTotp(secretB32, code) {
  if (!secretB32 || !/^\d{6}$/.test(String(code || ''))) return false;
  const now = Date.now();
  /* ±2 步（±60s）容差：吸收手机与服务器之间的常见时钟漂移，避免「验证码一直不正确」 */
  return [-2, -1, 0, 1, 2].some((d) => totpCode(secretB32, now + d * 30000) === String(code));
}
function twoFactorEnabled() { return !!(authCfg && authCfg.twoFactor && authCfg.twoFactor.enabled && authCfg.twoFactor.secret); }
function checkPassword(cfg, user, pass) {
  if (!cfg || typeof pass !== 'string') return false;
  const hit = authUsers().find((u) => u.user === user) || (cfg.user === user ? cfg : null);
  if (!hit) return false;
  const h = crypto.scryptSync(pass, hit.salt, 32), expect = Buffer.from(hit.hash, 'hex');
  return h.length === expect.length && crypto.timingSafeEqual(h, expect);
}
function saveAuthConfig(user, password, addOnly, role) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  const entry = { user, salt, hash, source: 'webui', createdAt: Date.now(), role: ['admin', 'write', 'read'].includes(role) ? role : 'admin' };
  let users;
  if (addOnly) {
    if (authUsers().some((u) => u.user === user)) throw new Error('账户已存在 / Account already exists');
    users = authUsers().concat(entry);
  } else {
    users = [entry];
  }
  const twoFactor = authCfg && authCfg.twoFactor;
  /* 修改默认管理员密码或新增管理员账户后，不再提示默认密码 */
  const keepDefault = !!(authCfg && authCfg.defaultPassword && addOnly && entry.role !== 'admin');
  authCfg = { user: users[0].user, salt: users[0].salt, hash: users[0].hash, source: 'webui', users, twoFactor: twoFactor || null, defaultPassword: keepDefault };
  saveAuthFile();
}
function clearAuthConfig() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(AUTH_FILE, JSON.stringify({ disabled: true }, null, 2) + '\n', { mode: 0o600 });
  authCfg = null;
}
function loadSessionSecret() {
  try { const s = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim(); if (s) return Buffer.from(s, 'hex'); } catch (e) { /* ignore */ }
  const b = crypto.randomBytes(32);
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SESSION_SECRET_FILE, b.toString('hex') + '\n', { mode: 0o600 }); } catch (e) { /* ignore */ }
  return b;
}
const SESSION_SECRET = loadSessionSecret();
function signSession(user) {
  const body = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + SESSION_MAX_AGE * 1000 })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
}
function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.'); if (parts.length !== 2) return null;
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return p.u && p.exp > Date.now() ? p : null;
  } catch (e) { return null; }
}
function cookieOf(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function sessionUser(req) {
  const p = verifySession(cookieOf(req, SESSION_COOKIE));
  if (!p || !authCfg) return null;
  const valid = authUsers().some((u) => u.user === p.u) || p.u === authCfg.user;
  return valid ? p.u : null;
}
/* 仅在「登录保护已开启且会话无效」时才要求跳转登录；
   auth 关闭时若直接返回 loginRequired，前端会跳登录页，而登录页发现 enabled=false
   又跳回主页，造成无限循环。auth 关闭时的写操作应返回普通 400 业务错误。 */
function needLogin(req) { return authEnabled() && !sessionUser(req); }
function authorized(req) {
  if (!authEnabled()) return true;
  if (sessionUser(req)) return true;
  const header = req.headers.authorization || '';
  if (/^Basic\s+/i.test(header)) {
    try {
      const plain = Buffer.from(header.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
      const i = plain.indexOf(':');
      if (i >= 0 && checkPassword(authCfg, plain.slice(0, i), plain.slice(i + 1))) return true;
    } catch (e) { /* ignore */ }
  }
  return false;
}
function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`);
}
function deny(res, req, pathname) {
  const nav = /text\/html/i.test(req.headers.accept || '') && !/^\/api\//.test(pathname) && !req.headers['x-requested-with'];
  if (nav) {
    res.writeHead(302, { Location: '/login.html?next=' + encodeURIComponent(req.url || '/'), 'Cache-Control': 'no-store' });
    return res.end();
  }
  res.writeHead(401, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'Unauthorized', loginRequired: true }));
}
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
    /* 首页脚本/样式注入版本 query：Docker 更新后版本变化 → URL 变化 → 浏览器必拉新文件，
       避免「自动刷新一次仍是旧 JS，需手动再刷一次」。版本来自镜像内 package.json / version.json。 */
    if (path.extname(filePath).toLowerCase() === '.html') {
      const v = encodeURIComponent(runtimeInfo().version);
      data = Buffer.from(data.toString('utf8')
        .replace(/((?:src|href)=")(\/(?:[a-z0-9._-]+\.(?:js|css)))(")/gi, `$1$2?v=${v}$3`));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}
function reqDevice(req, url, body) {
  const id = url.searchParams.get('device') || (body && body.device) || '';
  return devices.get(id) || activeDevice();
}
/* 写操作必须落在显式指定的设备上：id 无效时返回 null，绝不回退到主路由。
   body.device 优先于 URL 的 ?device=（前端 api() 会自动附加当前设备，设备菜单操作的正文才是真实目标）。 */
function reqDeviceStrict(req, url, body) {
  const bodyId = body && body.device != null ? String(body.device).trim() : '';
  const id = bodyId || String(url.searchParams.get('device') || '').trim();
  return id ? (devices.get(id) || null) : activeDevice();
}
function deviceList() {
  return [...devices.values()].map((d) => ({ ...d.snapshotCfg(), status: d.publicStatus() }));
}

/* ================= 检查更新 / 自动更新 =================
   配置与检查结果落盘 data/update.json，服务端定时检查（不依赖浏览器常开）。
   只做「检查 + 下载」，不替换自身进程或容器：桌面版需手动安装，Docker 版需外部 pull/recreate。 */
const UPDATE_FILE = path.join(DATA_DIR, 'update.json');
const UPDATE_DIR = path.join(DATA_DIR, 'updates');
const updateState = { config: updates.normalizeConfig({}), configSource: 'default', status: null };
try {
  const raw = JSON.parse(fs.readFileSync(UPDATE_FILE, 'utf8'));
  updateState.config = updates.normalizeConfig(raw.config || {});
  /* 只有 WebUI 保存成功才写 configSource=webui；此后环境变量不再覆盖，避免两处配置打架 */
  if (raw.configSource === 'webui') updateState.configSource = 'webui';
  /* 失败状态不落盘：上次网络故障的错误不应在重启后继续常驻 */
  if (raw.status && typeof raw.status === 'object' && raw.status.ok !== false) updateState.status = raw.status;
} catch (e) { /* 首次启动使用默认配置 */ }
/* 环境变量 = 部署预设。仅当 WebUI 从未保存过配置时生效；一旦 WebUI 保存过，以 WebUI 为准。
   这样 NAS compose 里的 ROS_UPDATE_* 与 WebUI 填写的镜像站优先级明确、不再互相覆盖。 */
if (updateState.configSource !== 'webui') {
  try {
    const env = process.env;
    const cfg = { ...updateState.config };
    if (env.ROS_UPDATE_ENABLED !== undefined && env.ROS_UPDATE_ENABLED !== '') cfg.enabled = env.ROS_UPDATE_ENABLED === '1';
    if (env.ROS_UPDATE_SOURCE) cfg.source = String(env.ROS_UPDATE_SOURCE);
    if (env.ROS_UPDATE_PROXY) cfg.proxy = String(env.ROS_UPDATE_PROXY);
    if (env.ROS_UPDATE_ENDPOINT) cfg.endpoint = String(env.ROS_UPDATE_ENDPOINT);
    if (env.ROS_UPDATE_IMAGE) cfg.image = String(env.ROS_UPDATE_IMAGE);
    if (env.ROS_UPDATE_INTERVAL) cfg.intervalHours = Number(env.ROS_UPDATE_INTERVAL) || cfg.intervalHours;
    if (env.ROS_UPDATE_AUTO_APPLY !== undefined && env.ROS_UPDATE_AUTO_APPLY !== '') cfg.autoApply = env.ROS_UPDATE_AUTO_APPLY === '1';
    updateState.config = updates.normalizeConfig(cfg);
    if (updateState.config.endpoint || updateState.config.proxy) updateState.configSource = 'env';
  } catch (e) { /* 环境变量非法时保留默认 */ }
}

function saveUpdateState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    /* 失败状态不落盘，避免上次网络故障的错误在重启后继续常驻 */
    const persist = {
      config: updateState.config,
      configSource: updateState.configSource,
      status: (updateState.status && updateState.status.ok !== false) ? updateState.status : null,
    };
    fs.writeFileSync(UPDATE_FILE, JSON.stringify(persist, null, 2) + '\n', { mode: 0o600 });
  } catch (e) { console.warn('[updates] save failed:', e.message); }
}
function appliedVersion() {
  /* 桌面版：应用内更新成功后 launcher 写入结果文件，启动时以此为准，避免一直提示更新。
     Docker/源码：版本只以镜像/代码自带的 version.json 或 package.json 为准，
     绝不能被 data 卷里残留的 app-update-result.json 覆盖（否则升级后仍显示旧版本）。 */
  if (DESKTOP) {
    try {
      const r = selfupdate.readJson(path.join(DATA_DIR, selfupdate.APP_UPDATE_RESULT), null);
      if (r && r.ok && r.verified && !r.rolledBack && r.version) return String(r.version);
    } catch (e) { /* ignore */ }
  }
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')).version || ''); } catch (e) { return ''; }
}
function runtimeInfo() {
  /* ROS_CENTER_VERSION 历史遗留可能是 "latest"（旧版自更新把 tag 当版本写入容器环境），
     它不是版本号，必须忽略，否则界面当前版本永远显示 latest。只接受 x.y.z 形态。 */
  let envVer = String(process.env.ROS_CENTER_VERSION || '').trim();
  if (!/^v?\d+(\.\d+){1,3}$/i.test(envVer)) envVer = '';
  let version = envVer || appliedVersion();
  if (!version) { try { version = String(require('./package.json').version || ''); } catch (e) { /* no package.json */ } }
  const docker = !DESKTOP && (!!process.env.DOCKER_IMAGE || fs.existsSync('/.dockerenv'));
  return {
    version: version || '0.0.0',
    digest: String(process.env.ROS_CENTER_DIGEST || '').trim(),
    runtime: DESKTOP ? 'desktop' : docker ? 'docker' : 'source',
    platform: process.platform, arch: process.arch,
    selfUpdate: DESKTOP ? 'desktop' : docker ? 'docker' : 'source',
  };
}
/* 检测源随运行方式固定：Docker 对 Docker Hub，桌面 / 源码对 GitHub Releases。
   镜像源端点与代理仍可自定义，但「检测哪一个源」不再让用户选错。 */
function derivedSource() { return runtimeInfo().selfUpdate === 'docker' ? 'dockerhub' : 'github'; }
function runtimeUpdateConfig() { return { ...updateState.config, source: derivedSource() }; }
/* 落盘的检查结果来自上一次运行：升级后 current / hasUpdate 会过期，
   读取时按当前运行版本重新判定，避免「已是最新却仍提示有更新」。 */
function freshUpdateStatus() {
  const st = updateState.status;
  if (!st || st.ok === false) return st;
  const current = runtimeInfo();
  const latest = st.latest || {};
  let hasUpdate = !!st.hasUpdate, reason = st.reason;
  if (st.source === 'dockerhub' && current.digest && latest.digest) {
    hasUpdate = current.digest !== latest.digest;
    reason = hasUpdate ? 'new-digest' : 'same-digest';
  } else {
    const cmp = updates.compareVersion(latest.version, current.version);
    if (cmp !== null) { hasUpdate = cmp > 0; reason = hasUpdate ? 'new-version' : 'up-to-date'; }
  }
  const prev = st.current || {};
  if (hasUpdate === !!st.hasUpdate && prev.version === current.version && prev.digest === current.digest) return st;
  return { ...st, current, hasUpdate, reason };
}
function publicUpdateConfig() {
  const cfg = runtimeUpdateConfig();
  return {
    ...cfg, proxy: updates.maskProxy(cfg.proxy), proxySet: !!cfg.proxy,
    configSource: updateState.configSource,
    effectiveEndpoint: updates.safeEndpoint(updates.endpointFor(cfg)),
  };
}
let updateChecking = false, updateTimer = null;

async function downloadUpdateAsset(asset, automatic) {
  const name = String(asset.name || '').replace(/[^A-Za-z0-9_.\-]/g, '');
  if (!name || !asset.url) throw new Error('缺少可用资产 / no asset');
  /* 仅允许下载本次检查结果中的资产，避免把接口变成任意 URL 代理 */
  const listed = ((updateState.status && updateState.status.latest && updateState.status.latest.assets) || [])
    .some((a) => a.url === asset.url && a.name === asset.name);
  if (!listed) throw new Error('资产不在本次检查结果中，请重新检查更新');
  const buf = await updates.downloadBinary(asset.url, { proxy: updateState.config.proxy });
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const dest = path.join(UPDATE_DIR, name);
  fs.writeFileSync(dest, buf);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const rec = { name, path: dest, size: buf.length, sha256, automatic: !!automatic, at: new Date().toISOString() };
  if (updateState.status) { updateState.status.downloaded = rec; saveUpdateState(); }
  console.log(`[updates] downloaded ${name} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
  return rec;
}
/* 最近一次成功检查的缓存有效期：普通「检查」秒回缓存，避免每次都等 GitHub/Docker Hub；
   需要真正重新请求时用 force（前端「强制检查」或定时自动检查）。 */
const UPDATE_CACHE_MS = 60 * 1000;
async function performUpdateCheck(trigger, force = false) {
  if (updateChecking) return freshUpdateStatus();
  const st = updateState.status;
  if (!force && st && st.ok && st.checkedAt && Date.now() - Date.parse(st.checkedAt) < UPDATE_CACHE_MS) {
    return freshUpdateStatus();   // 缓存新鲜，直接返回，UI 秒开
  }
  updateChecking = true;
  const current = runtimeInfo();
  const prev = updateState.status && updateState.status.ok
    ? { lastUpdated: (updateState.status.latest || {}).publishedAt || '' } : {};
  try {
    const r = await updates.check(runtimeUpdateConfig(), current, prev);
    updateState.status = { ...r, trigger };
    if (updateState.config.autoDownload && r.hasUpdate && current.runtime === 'desktop' && r.source === 'github') {
      const asset = updates.chooseAsset(r.latest, current.platform, current.arch);
      if (asset) downloadUpdateAsset(asset, true).catch((e) => console.warn('[updates] auto download:', e.message));
    }
    if (updateState.config.autoApply && r.hasUpdate && lastAutoApplyKey !== (r.latest.version + '|' + (r.latest.digest || ''))) {
      lastAutoApplyKey = r.latest.version + '|' + (r.latest.digest || '');
      const t = setTimeout(() => applySelfUpdate({ trigger: 'auto' }).catch((e) => console.warn('[updates] auto apply:', e.message)), 6000);
      if (t.unref) t.unref();
    }
  } catch (e) {
    updateState.status = {
      ok: false, error: updates.friendlyError(e), checkedAt: new Date().toISOString(),
      source: derivedSource(),
      endpoint: updates.safeEndpoint(updates.endpointFor(runtimeUpdateConfig())),
      current, hasUpdate: false, trigger,
    };
  }
  updateChecking = false;
  saveUpdateState();
  return updateState.status;
}
/* ---------- 自更新：Docker 重建容器 / 桌面替换 app 并重启 ---------- */
const SELF_PROGRESS_FILE = path.join(DATA_DIR, 'self-update-progress.json');
let selfUpdateBusy = false, lastAutoApplyKey = '', selfUpdateStartedAt = 0, selfCapCache = { at: 0, value: null };

function selfProgress(stage, message, extra) {
  const rec = { stage, message, at: new Date().toISOString(), ...(extra && typeof extra === 'object' ? extra : {}) };
  try { selfupdate.writeJson(SELF_PROGRESS_FILE, rec); } catch (e) { /* ignore */ }
  console.log('[self-update]', stage, message);
  return rec;
}
function selfResult(kind) {
  const file = kind === 'docker' ? selfupdate.DOCKER_UPDATE_RESULT : selfupdate.APP_UPDATE_RESULT;
  return selfupdate.readJson(path.join(DATA_DIR, file), null);
}
/* 进度文件随 data 卷保留。容器/进程重建后，早于本次启动的「进行中」状态都是遗留，
   否则页面会永远停在「切换版本」。error / done 是结论，保留供查看。 */
const BUSY_PROGRESS = new Set(['download', 'pull', 'prepare', 'switch', 'restart']);
function currentProgress() {
  const p = selfupdate.readJson(SELF_PROGRESS_FILE, null);
  if (p && p.at && BUSY_PROGRESS.has(p.stage) && Date.parse(p.at) < BOOT_AT) return null;
  return p;
}
function clearStaleProgress() {
  try {
    const p = selfupdate.readJson(SELF_PROGRESS_FILE, null);
    if (p && p.at && BUSY_PROGRESS.has(p.stage) && Date.parse(p.at) < BOOT_AT) {
      fs.rmSync(SELF_PROGRESS_FILE, { force: true });
      console.log('[self-update] cleared stale progress from previous process:', p.stage);
    }
  } catch (e) { /* ignore */ }
}
function latestAssets() { return ((updateState.status && updateState.status.latest) || {}).assets || []; }
function latestVersion() {
  const v = String((updateState.status && updateState.status.latest && updateState.status.latest.version) || '');
  return v.replace(/^v/i, '');
}

async function selfCapabilities(force = false) {
  const rt = runtimeInfo();
  const kind = rt.selfUpdate;
  const desktop = selfupdate.desktopCapabilities({ appDir: __dirname, dataDir: DATA_DIR, desktop: !!DESKTOP });
  let docker = null;
  if (kind === 'docker') {
    if (!force && Date.now() - selfCapCache.at < 30000 && selfCapCache.value) docker = selfCapCache.value;
    else {
      docker = await selfupdate.dockerCapabilities();
      selfCapCache = { at: Date.now(), value: docker };
    }
  }
  const bundleInfo = updates.chooseAppBundle((updateState.status && updateState.status.latest) || {});
  const reason = kind === 'source' ? '源码运行无需自更新，直接 git pull 后重启即可'
    : kind === 'docker' ? (docker.canAutoUpdate ? '' : (docker.reason || 'Docker socket 不可用'))
      : (desktop.available ? '' : (desktop.reason || '当前安装方式不支持应用内更新'));
  return {
    kind, available: kind === 'docker' ? !!docker.canAutoUpdate : kind === 'desktop' ? desktop.available : false,
    reason, desktop, docker, busy: selfUpdateBusy,
    runtime: rt, autoApply: !!updateState.config.autoApply,
    bundle: bundleInfo ? { name: bundleInfo.zip.name, size: bundleInfo.zip.size, url: bundleInfo.zip.url, checksum: !!bundleInfo.checksum } : null,
    progress: currentProgress(),
    result: selfResult(kind === 'docker' ? 'docker' : 'desktop'),
  };
}

async function applySelfUpdate(o = {}) {
  /* 若上一个任务已超过 3 分钟仍卡住（helper 未能重建容器），视为陈旧并允许重试 */
  if (selfUpdateBusy && Date.now() - selfUpdateStartedAt < 180000) throw new Error('已有更新任务正在进行');
  selfUpdateBusy = false;
  const cap = await selfCapabilities();
  if (!cap.available) throw new Error(cap.reason || '当前环境不支持自动应用更新');
  const status = updateState.status;
  if (o.force !== true && !(status && status.ok && status.hasUpdate)) {
    throw new Error('当前没有检测到新版本，请先检查更新');
  }
  const ver = latestVersion();
  selfUpdateBusy = true;
  selfUpdateStartedAt = Date.now();
  /* 正常情况下容器/进程已被重建，这个定时器不会执行；仅用于异常时避免按钮永久禁用 */
  const stale = setTimeout(() => { selfUpdateBusy = false; }, 190000);
  if (stale.unref) stale.unref();
  try {
    if (cap.kind === 'desktop') {
      const picked = updates.chooseAppBundle((status && status.latest) || {});
      if (!picked) throw new Error('该版本未提供应用内更新包（ros-center-app-*.zip），请手动下载安装包');
      const dlMsg = '正在下载应用更新包 ' + picked.zip.name;
      selfProgress('download', dlMsg, { loaded: 0, total: Number(picked.zip.size) || 0, percent: 0 });
      const buf = await updates.downloadBinary(picked.zip.url, {
        proxy: updateState.config.proxy,
        onProgress: (p) => selfProgress('download', dlMsg, p),
      });
      let checksum = '';
      if (picked.checksum) {
        const r = await updates.httpGet(picked.checksum.url, { proxy: updateState.config.proxy, timeout: 30000 });
        if (r.status < 200 || r.status >= 300) throw new Error('校验和文件下载失败 HTTP ' + r.status);
        checksum = r.body.toString('utf8').trim();
      }
      selfProgress('verify', '正在校验并暂存更新包');
      const pending = selfupdate.stageDesktopBundle(buf, {
        dataDir: DATA_DIR, appDir: __dirname, expectedSha256: checksum, version: ver,
      });
      selfProgress('restart', `更新包已就绪（${pending.version}），服务即将自动重启`);
      const out = { ok: true, mode: 'desktop', version: pending.version, files: pending.files, restartInMs: 1500 };
      setTimeout(() => { try { process.exit(selfupdate.RESTART_CODE); } catch (e) { process.exit(0); } }, 1500);
      return out;
    }
    if (cap.kind === 'docker') {
      const cfg = runtimeUpdateConfig();
      const image = o.image || ((cfg.source === 'dockerhub')
        ? `${cfg.image}:${cfg.tag}` : cap.docker.image || 'backspacem/ros-center:latest');
      selfProgress('pull', '正在拉取最新镜像并准备重建容器');
      const r = await selfupdate.dockerApply({
        dataDir: DATA_DIR, image, tag: o.tag || '', version: ver,
        onProgress: (stage, message, extra) => selfProgress(stage, message, extra),
      });
      selfProgress('switch', '助手容器已接管，容器即将重建，服务短暂中断');
      return { ok: true, mode: 'docker', ...r };
    }
    throw new Error('源码运行请直接 git pull 后重启');
  } catch (e) {
    clearTimeout(stale);
    selfUpdateBusy = false;
    selfProgress('error', e.message || String(e));
    throw e;
  }
}

function scheduleUpdateChecks() {
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  if (!updateState.config.enabled) return;
  const ms = updateState.config.intervalHours * 3600 * 1000;
  updateTimer = setInterval(() => { performUpdateCheck('auto').catch(() => {}); }, ms);
  if (updateTimer.unref) updateTimer.unref();
  const last = Date.parse((updateState.status || {}).checkedAt || '') || 0;
  if (Date.now() - last >= ms) {
    /* 启动即后台检查（1s 后），用户打开页面时通常已有结果，无需等待 */
    const t = setTimeout(() => { performUpdateCheck('startup').catch(() => {}); }, 1000);
    if (t.unref) t.unref();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  /* ---- 登录：无需鉴权 ---- */
  if (p === '/api/health') return json(res, 200, { ok: true, app: 'ros-center', version: runtimeInfo().version, pid: process.pid, port: PORT, ts: Date.now() });
  if (p === '/login' || p === '/login.html') return serveStatic(req, res, '/login.html');
  /* 登录页自身的品牌资源必须在鉴权之前放行，否则未登录时 logo / favicon 全部 401 */
  if (p === '/logo.svg' || p === '/favicon.svg' || p === '/favicon.png' || p === '/apple-touch-icon.png') return serveStatic(req, res, p);
  if (p === '/api/auth' && req.method === 'GET') {
    const su = sessionUser(req);
    const authed = !authEnabled() || !!su;
    return json(res, 200, { enabled: authEnabled(), authenticated: authed,
      user: su || (authCfg ? authCfg.user : ''), source: authCfg ? authCfg.source : '',
      role: authEnabled() ? userRole(su || (authCfg ? authCfg.user : '')) : 'admin',
      defaultPassword: !!(authCfg && authCfg.defaultPassword),
      users: authed ? authUsers().map((u) => ({ user: u.user, source: u.source, createdAt: u.createdAt || 0, role: u.role || 'admin' })) : [] });
  }
  /* WebUI 本地账户：只读列表；新增仅由「系统管理 · 用户」为 RouterOS 用户创建，且需管理员 */
  if (p === '/api/webui/users' && req.method === 'GET') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    return json(res, 200, { users: authUsers().map((u) => ({ user: u.user, source: u.source, createdAt: u.createdAt || 0, role: u.role || 'admin' })) });
  }
  if (p === '/api/webui/users' && req.method === 'POST') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可新增账户 / Admins only' });
    try {
      const b = await readBody(req);
      const user = String(b.user || '').trim(), password = String(b.password || '');
      const role = ['admin', 'write', 'read'].includes(b.role) ? b.role : 'admin';
      if (!/^[A-Za-z0-9_.\-]{1,32}$/.test(user)) throw new Error('用户名需为 1-32 位字母/数字/_/./-');
      if (b.blank !== true && password.length < 6) throw new Error('密码至少 6 位');
      if (!authEnabled()) throw new Error('请先设置首个 WebUI 账户 / Set the first account first');
      saveAuthConfig(user, password, true, role);
      console.log(`[auth] user added ${user} role=${role} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, users: authUsers().map((u) => ({ user: u.user, role: u.role || 'admin' })) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  /* 编辑 WebUI 本机账户：改名 / 改密码；与 RouterOS 用户体系完全独立 */
  if (p === '/api/webui/users/edit' && req.method === 'POST') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可编辑账户 / Admins only' });
    if (!authEnabled()) return json(res, 400, { error: '请先设置首个 WebUI 账户 / Set the first account first' });
    try {
      const b = await readBody(req);
      const oldName = String(b.user || '').trim();
      /* 先取会话名：改名后旧名字立即失效，之后再读就拿不到了 */
      const sess = sessionUser(req);
      const hit = authUsers().find((u) => u.user === oldName);
      if (!hit) throw new Error('账户不存在 / Account not found');
      if (hit.source === 'env') throw new Error('环境变量账户请在部署环境中修改 / Environment accounts are managed by deployment env');
      const newName = String(b.newName || oldName).trim();
      if (!/^[A-Za-z0-9_.\-]{1,32}$/.test(newName)) throw new Error('用户名需为 1-32 位字母/数字/_/./-');
      if (newName !== oldName && authUsers().some((u) => u.user === newName)) throw new Error('账户已存在 / Account already exists');
      const password = b.password == null ? '' : String(b.password);
      if (password && password.length < 6) throw new Error('密码至少 6 位 / password too short (min 6)');
      const wasFirst = authUsers()[0] === hit;
      hit.user = newName;
      if (password) {
        hit.salt = crypto.randomBytes(16).toString('hex');
        hit.hash = crypto.scryptSync(password, hit.salt, 32).toString('hex');
      }
      const users = authUsers();
      const twoFactor = authCfg.twoFactor;
      if (twoFactor && twoFactor.user === oldName) twoFactor.user = newName;
      const keepDefault = !!(authCfg.defaultPassword && !(password && wasFirst));
      authCfg = { user: users[0].user, salt: users[0].salt, hash: users[0].hash, source: 'webui', users, twoFactor: twoFactor || null, defaultPassword: keepDefault };
      /* 头像随改名迁移，避免改名后顶栏回退首字母 */
      if (newName !== oldName) {
        const safe = (s) => String(s).replace(/[^a-zA-Z0-9_\-]/g, '');
        const from = path.join(AVATAR_DIR, safe(oldName) + '.png'), to = path.join(AVATAR_DIR, safe(newName) + '.png');
        try { if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to); } catch (e) { /* 无头像时忽略 */ }
      }
      saveAuthFile();
      if (sess === oldName) setSessionCookie(res, signSession(newName));
      console.log(`[auth] user edited ${oldName} -> ${newName} pwd=${password ? 'yes' : 'no'} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, user: newName, users: authUsers().map((u) => ({ user: u.user, source: u.source, createdAt: u.createdAt || 0, role: u.role || 'admin' })) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/login' && req.method === 'POST') {
    if (!authEnabled()) return json(res, 200, { ok: true, enabled: false });
    try {
      const b = await readBody(req);
      if (!checkPassword(authCfg, b.user, b.password)) return json(res, 401, { error: '用户名或密码不正确 / Invalid username or password' });
      if (twoFactorEnabled()) {
        /* 启用 2FA：签发一个仅用于二次验证的临时 token，用户名为 2fa: 前缀，不写入会话 cookie */
        const pending = signSession('2fa:' + String(b.user).trim());
        return json(res, 200, { ok: false, need2fa: true, pending });
      }
      setSessionCookie(res, signSession(String(b.user).trim()));
      console.log(`[auth] login ok user=${b.user} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, user: String(b.user).trim() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/login/2fa' && req.method === 'POST') {
    if (!authEnabled() || !twoFactorEnabled()) return json(res, 400, { error: '未启用双因素认证 / 2FA not enabled' });
    try {
      const b = await readBody(req);
      const v = verifySession(String(b.pending || ''));
      if (!v || !String(v.u).startsWith('2fa:')) return json(res, 401, { error: '验证已过期，请重新登录 / Session expired' });
      if (!verifyTotp(authCfg.twoFactor.secret, b.code)) return json(res, 401, { error: '验证码不正确 / Invalid code' });
      const loginUser = String(v.u).slice(4);
      if (!authUsers().some((u) => u.user === loginUser)) return json(res, 401, { error: '账户不存在 / Account not found' });
      setSessionCookie(res, signSession(loginUser));
      console.log(`[auth] 2fa ok user=${loginUser} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, user: loginUser });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  /* 2FA 状态与设置（需已登录） */
  if (p === '/api/auth/2fa/status' && req.method === 'GET') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (!authEnabled()) return json(res, 200, { enabled: false, configured: false, noAccount: true });
    return json(res, 200, { enabled: twoFactorEnabled(), configured: !!(authCfg && authCfg.twoFactor && authCfg.twoFactor.secret) });
  }
  if (p === '/api/auth/2fa/setup' && req.method === 'POST') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可管理 2FA / Admins only' });
    if (!authEnabled()) return json(res, 400, { error: '请先设置 WebUI 账户 / Set an account first' });
    try {
      const secret = b32encode(crypto.randomBytes(20));
      /* otpauth 标签必须保留字面冒号分隔 issuer:account（仅各自编码），
         把冒号编成 %3A 会让 Microsoft Authenticator 解析失败而卡住 */
      const issuer = 'ROS-Center';
      const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(authCfg.user);
      const otpauth = 'otpauth://totp/' + label + '?secret=' + secret + '&issuer=' + encodeURIComponent(issuer) + '&algorithm=SHA1&digits=6&period=30';
      return json(res, 200, { secret, otpauth });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/auth/2fa/enable' && req.method === 'POST') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可管理 2FA / Admins only' });
    if (!authEnabled()) return json(res, 400, { error: '请先设置 WebUI 账户 / Set an account first' });
    try {
      const b = await readBody(req);
      if (!verifyTotp(b.secret, b.code)) return json(res, 400, { error: '验证码不正确：请将手机时间设为自动同步，并输入验证器中最新刷新的 6 位码 / Invalid code — set phone time to auto and use the latest code' });
      authCfg.twoFactor = { secret: String(b.secret), enabled: true, user: sessionUser(req) || authCfg.user };
      saveAuthFile();
      return json(res, 200, { ok: true, enabled: true });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/auth/2fa/disable' && req.method === 'POST') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可管理 2FA / Admins only' });
    if (!authEnabled()) return json(res, 400, { error: '请先设置 WebUI 账户 / Set an account first' });
    try {
      const b = await readBody(req);
      if (!verifyTotp(authCfg.twoFactor && authCfg.twoFactor.secret, b.code)) return json(res, 400, { error: '验证码不正确 / Invalid code' });
      authCfg.twoFactor = { secret: authCfg.twoFactor.secret, enabled: false, user: authCfg.twoFactor.user || authCfg.user };
      saveAuthFile();
      return json(res, 200, { ok: true, enabled: false });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/logout' && req.method === 'POST') {
    setSessionCookie(res, '');
    return json(res, 200, { ok: true });
  }
  /* 只读账户：允许查看，所有写操作一律拒绝（登出除外） */
  if (req.method !== 'GET' && sessionRole(req) === 'read') {
    return json(res, 403, { error: '只读账户无法执行此操作 / Read-only account' });
  }
  /* WebUI 用户头像：保存到 /data/user/avatar/<user>.png；GET 直接返回图片（带 cookie 鉴权） */
  if (p === '/api/user/avatar' && req.method === 'GET') {
    if (!authorized(req)) return deny(res, req, p);
    const who = url.searchParams.get('user') || sessionUser(req) || (authCfg ? authCfg.user : 'default') || 'default';
    const user = String(who).replace(/[^a-zA-Z0-9_\-]/g, '');
    const fp = path.join(AVATAR_DIR, user + '.png');
    try {
      const buf = fs.readFileSync(fp);
      /* 上传时统一落盘 .png，但内容可能是 JPEG/WebP/GIF：按魔数回真实 MIME */
      const mime = buf.slice(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
        : buf.slice(0, 4).toString('ascii') === 'RIFF' ? 'image/webp'
          : buf.slice(0, 3).toString('ascii') === 'GIF' ? 'image/gif' : 'image/png';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
      return res.end(buf);
    } catch (e) { res.writeHead(404, { 'Content-Length': 0 }); return res.end(); }
  }
  if (p === '/api/user/avatar' && req.method === 'POST') {
    if (needLogin(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (!authEnabled()) return json(res, 400, { error: '请先设置 WebUI 账户 / Set an account first' });
    try {
      /* 2MB 图片 base64 后约 2.7MB：通用 readBody 的 128KB 上限会直接 destroy 连接（前端表现为 Failed to fetch） */
      const b = await readBodyLimit(req, 3 * 1024 * 1024);
      const data = String(b.data || '');
      const m = data.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
      if (!m) throw new Error('图片格式不正确 / Invalid image');
      const buf = Buffer.from(m[2], 'base64');
      if (!buf.length || buf.length > 2 * 1024 * 1024) throw new Error('图片过大（上限 2 MB）/ Image too large');
      fs.mkdirSync(AVATAR_DIR, { recursive: true });
      const who = String(b.user || sessionUser(req) || authCfg.user).trim();
      /* 头像只属于 WebUI 账户；RouterOS 用户不再与头像体系联动 */
      if (!authUsers().some((u) => u.user === who)) throw new Error('仅 WebUI 账户可设置头像 / WebUI accounts only');
      const user = who.replace(/[^a-zA-Z0-9_\-]/g, '');
      if (!user) throw new Error('账户名无效 / Invalid account');
      fs.writeFileSync(path.join(AVATAR_DIR, user + '.png'), buf, { mode: 0o600 });
      return json(res, 200, { ok: true, user, url: '/api/user/avatar?user=' + encodeURIComponent(user) + '&t=' + Date.now() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (!authorized(req)) return deny(res, req, p);

  /* ---- WebUI 登录密码设置（需先登录） ---- */
  if (p === '/api/auth/password' && req.method === 'POST') {
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可修改 / Admins only' });
    try {
      const b = await readBody(req);
      const user = String(b.user || '').trim(), password = String(b.password || '');
      if (!/^[A-Za-z0-9_.\-]{1,32}$/.test(user)) throw new Error('用户名需为 1-32 位字母/数字/_/./- (invalid username)');
      if (password.length < 6) throw new Error('密码至少 6 位 / password too short (min 6)');
      saveAuthConfig(user, password);
      setSessionCookie(res, signSession(user));
      console.log(`[auth] password changed user=${user} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, enabled: true, user });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/auth/password' && req.method === 'DELETE') {
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可关闭登录保护 / Admins only' });
    clearAuthConfig();
    console.log(`[auth] login disabled by=${req.socket.remoteAddress}`);
    return json(res, 200, { ok: true, enabled: false });
  }

  if (p === '/api/schema') return json(res, 200, { groups: GROUPS, sections: SECTIONS });

  /* ---- 设备列表 / 管理 ---- */
  if (p === '/api/devices' && req.method === 'GET') {
    return json(res, 200, { devices: deviceList(), activeId, webPort: PORT, hostPort: Number(process.env.WEB_PORT || 0) || PORT });
  }
  if (p === '/api/devices/test' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const host = b.host, port = b.port, user = b.user, password = b.password || '';
      if (!validHost(host)) throw new Error('地址格式不正确');
      if (!validPort(port)) throw new Error('端口必须在 1-65535 之间');
      if (!user || typeof user !== 'string') throw new Error('账号不能为空');
      const client = new RouterOSAPI({ host: String(host).trim(), port: Number(port), user: String(user).trim(), password: String(password), tls: !!b.tls, reconnectMs: 2000 });
      let check;
      try { await client.connect(); check = await client.exec(['/system/resource/print']); if (check.status.type === 'trap') throw new Error(check.status.message || '读取系统信息失败'); }
      finally { client.close(); }
      console.log(`[devices] test ok ${host}:${port} user=${user} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, version: (check.re[0] || {}).version || '' });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  if (p === '/api/devices' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      if (!validName(b.name)) throw new Error('设备名称不能为空且不能超过 60 字符');
      if (!validHost(b.host)) throw new Error('地址格式不正确');
      if (!validPort(b.port)) throw new Error('端口必须在 1-65535 之间');
      if (!b.user || typeof b.user !== 'string') throw new Error('账号不能为空');
      const id = newId();
      /* 新增设备默认禁用：由用户确认凭据后再启用，避免错误账号反复登录被 RouterOS 封禁 */
      const dev = new Device({ id, name: String(b.name).trim(), host: String(b.host).trim(), port: Number(b.port), user: String(b.user).trim(), password: String(b.password || ''), tls: !!b.tls, demo: !!b.demo, enabled: b.enabled === true });
      devices.set(id, dev);
      if (!saveDeviceRegistry()) { devices.delete(id); throw new Error('写入 devices.json 失败（请检查 data 目录权限）'); }
      if (dev.enabled) dev.ensureConnection();
      console.log(`[devices] added ${dev.name} (${dev.cfg.host}) enabled=${dev.enabled} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, id, devices: deviceList(), activeId });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p.startsWith('/api/devices/') && req.method === 'POST') {
    try {
      const seg = p.split('/').filter(Boolean); // api devices id action
      const id = seg[2], action = seg[3];
      if (!id || !devices.has(id)) throw new Error('设备不存在');
      const dev = devices.get(id);
      if (action === 'active') {
        activeId = id;
        if (!saveDeviceRegistry()) throw new Error('写入 devices.json 失败');
        console.log(`[devices] active=${dev.name} by=${req.socket.remoteAddress}`);
        return json(res, 200, { ok: true, activeId, devices: deviceList() });
      }
      if (action === 'reconnect') {
        dev.reconnectNow();
        return json(res, 200, { ok: true, status: dev.publicStatus() });
      }
      if (action === 'enable' || action === 'disable') {
        const on = action === 'enable';
        if (!on && dev.enabled && [...devices.values()].filter((d) => d.enabled).length <= 1) throw new Error('至少保留一台启用设备 / keep at least one enabled');
        dev.setEnabled(on);
        if (!saveDeviceRegistry()) throw new Error('写入 devices.json 失败');
        console.log(`[devices] ${dev.name} ${on ? 'enabled' : 'disabled'} by=${req.socket.remoteAddress}`);
        return json(res, 200, { ok: true, devices: deviceList(), activeId });
      }
      if (action === 'edit') {
        const b = await readBody(req);
        if (b.name !== undefined) { if (!validName(b.name)) throw new Error('设备名称不正确'); dev.cfg.name = String(b.name).trim(); }
        if (b.host !== undefined) { if (!validHost(b.host)) throw new Error('地址格式不正确'); dev.cfg.host = String(b.host).trim(); }
        if (b.port !== undefined) { if (!validPort(b.port)) throw new Error('端口不正确'); dev.cfg.port = Number(b.port); }
        if (b.user !== undefined) { if (!b.user) throw new Error('账号不能为空'); dev.cfg.user = String(b.user).trim(); }
        if (b.password !== undefined && b.password !== '') dev.cfg.password = String(b.password);
        if (b.tls !== undefined) dev.cfg.tls = !!b.tls;
        if (b.demo !== undefined) dev.cfg.demo = !!b.demo;
        const wasEnabled = dev.enabled;
        if (b.enabled !== undefined) {
          if (!b.enabled && wasEnabled && [...devices.values()].filter((d) => d.enabled).length <= 1) throw new Error('至少保留一台启用设备 / keep at least one enabled');
          dev.cfg.enabled = !!b.enabled;
        }
        if (!saveDeviceRegistry()) throw new Error('写入 devices.json 失败');
        if (dev.enabled !== wasEnabled) {
          if (dev.enabled) dev.setEnabled(true);
          else dev.setEnabled(false);
        } else dev.reconnectNow();
        return json(res, 200, { ok: true, devices: deviceList(), activeId });
      }
      throw new Error('不支持的设备操作');
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p.startsWith('/api/devices/') && req.method === 'DELETE') {
    try {
      const id = p.split('/').filter(Boolean)[2];
      if (!devices.has(id)) throw new Error('设备不存在');
      if (devices.size === 1) throw new Error('至少保留一台设备');
      const dev = devices.get(id);
      if (dev.api) dev.api.close();
      if (dev.reconnectTimer) clearTimeout(dev.reconnectTimer);
      devices.delete(id);
      if (activeId === id) activeId = devices.keys().next().value;
      if (!saveDeviceRegistry()) throw new Error('写入 devices.json 失败');
      /* 设备管理页承诺「历史数据一并清除」：同步移除该设备的统计桶与趋势文件 */
      if (usageStore.devices[id]) { delete usageStore.devices[id]; usageDirty = true; saveUsage(true); }
      try { fs.unlinkSync(trendFile(id)); } catch (e) { /* 文件不存在则忽略 */ }
      console.log(`[devices] removed ${dev.name} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, devices: deviceList(), activeId });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  /* ---- 旧接口兼容：默认指向当前设备 ---- */
  if (p === '/api/status') {
    const dev = reqDevice(req, url);
    return json(res, 200, { ...(dev ? dev.publicStatus() : {}), clients: clients.size, activeId,
      deviceCount: devices.size, deviceName: dev && dev.name });
  }
  if (p === '/api/snapshot') return json(res, 200, snapshotOf(reqDevice(req, url)));
  if (p === '/api/usage' && req.method === 'GET') {
    const dev = reqDevice(req, url);
    const range = String(url.searchParams.get('range') || '').trim();
    return json(res, 200, dev ? usageSummary(dev, { range }) : emptyUsageResponse());
  }
  /* 多选参与统计的网口：interfaces=[] 表示全部接口，元素支持 * / ? 通配符。
     历史按「日 × 网口」独立保存，切换范围无需重建基线、不会丢历史，也不会混入其他网口。 */
  if (p === '/api/usage' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dev = reqDevice(req, url, body);
      if (!dev) throw new Error('没有可用设备');
      if (!Array.isArray(body.interfaces)) throw new Error('接口列表格式错误');
      const cleaned = [...new Set(body.interfaces.map((x) => String(x == null ? '' : x).trim()).filter(Boolean))]
        .filter((x) => x.length <= 64 && !/[\x00-\x1f]/.test(x)).slice(0, 64);
      usageBucket(dev).interfaces = cleaned;
      usageDirty = true; saveUsage(true);
      console.log(`[usage] ${dev.name} interfaces=${cleaned.length ? cleaned.join(',') : 'ALL'} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, ...usageSummary(dev, { range: String(body.range || '').trim() }) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  /* 采集数据保留策略：单份最大容量(MB，超过自动分片) / 最大保存份数(超过覆盖最旧) / 保留天数 */
  if (p === '/api/data-policy') {
    if (req.method === 'GET') {
      const stats = [];
      for (const dev of devices.values()) {
        const dir = trendDevDir(dev.id);
        let files = 0, bytes = 0;
        try { for (const f of fs.readdirSync(dir)) if (/\.json$/.test(f)) { files++; try { bytes += fs.statSync(path.join(dir, f)).size; } catch (e) { /* ignore */ } } } catch (e) { /* ignore */ }
        stats.push({ id: dev.id, name: dev.name, files, bytes, custom: !!(dataPolicy.devices && dataPolicy.devices[dev.id]), policy: policyFor(dev.id) });
      }
      const advice = { chunkMB: 5, maxFiles: 30, keepDays: 30, note: '按天分片：一天约 1–2 MB，建议单份 5 MB、最多 30 份，可覆盖约 1 个月。' };
      return json(res, 200, { ...dataPolicy, advice, limits: DATA_POLICY_LIMITS, stats });
    }
    if (req.method === 'POST') {
      try {
        const b = await readBody(req);
        const deviceId = String(b.deviceId || '').trim();
        if (deviceId && (!devices.has(deviceId) || !/^[a-zA-Z0-9_\-]+$/.test(deviceId))) throw new Error('设备不存在');
        if (deviceId) {
          if (b.inherit === true) {
            delete dataPolicy.devices[deviceId];
          } else {
            const cur = dataPolicy.devices[deviceId] || policyFor(deviceId);
            const next = { ...cur };
            if (b.chunkMB !== undefined) next.chunkMB = clampPolicyNum(b.chunkMB, 'chunkMB');
            if (b.maxFiles !== undefined) next.maxFiles = clampPolicyNum(b.maxFiles, 'maxFiles');
            if (b.keepDays !== undefined) next.keepDays = clampPolicyNum(b.keepDays, 'keepDays');
            dataPolicy.devices[deviceId] = { chunkMB: next.chunkMB, maxFiles: next.maxFiles, keepDays: next.keepDays };
          }
        } else {
          if (b.chunkMB !== undefined) dataPolicy.chunkMB = clampPolicyNum(b.chunkMB, 'chunkMB');
          if (b.maxFiles !== undefined) dataPolicy.maxFiles = clampPolicyNum(b.maxFiles, 'maxFiles');
          if (b.keepDays !== undefined) dataPolicy.keepDays = clampPolicyNum(b.keepDays, 'keepDays');
        }
        if (!saveDataPolicy()) throw new Error('策略已应用，但写入 /data/data-policy.json 失败');
        /* 全局策略变更重分片所有设备；单设备策略只重分片该设备 */
        if (deviceId) { const dev = devices.get(deviceId); if (dev) saveTrend(dev, true); }
        else saveAllTrends(true);
        console.log(`[data-policy] ${deviceId ? 'device=' + deviceId + ' ' : ''}${JSON.stringify(deviceId ? policyFor(deviceId) : dataPolicy)} by=${req.socket.remoteAddress}`);
        return json(res, 200, { ok: true, ...dataPolicy });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
  }
  if (p === '/api/history') {
    const dev = reqDevice(req, url);
    const range = String(url.searchParams.get('range') || '').trim();
    if (dev && (range === '1h' || range === '24h' || range === '7d' || range === '30d')) {
      const points = dev.forceDemo ? demoTrendSeries(dev, range) : trendSeries(dev, range);
      return json(res, 200, { range, points, resource: dev.resourceHistory, demo: !!dev.forceDemo, updatedAt: Date.now() });
    }
    return json(res, 200, { points: dev ? dev.history : [], resource: dev ? dev.resourceHistory : [] });
  }
  /* 拓扑按 IP 实时测速：返回所有开启了 ipRate 的节点及其速率，供「IP 流量监控」页使用 */
  if (p === '/api/ip-rates' && req.method === 'GET') {
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 200, { ok: true, deviceId: '', rows: [] });
    const targets = await ipRateTargets(dev);
    const rows = targets.map((t) => {
      /* 双栈节点已把各地址速率汇总写入主地址，这里直接读取即可 */
      const r = dev.ipRates.get(t.ips[0]) || {};
      return { id: t.id, name: t.name, ip: t.ips[0], ips: t.ips, mac: t.mac,
        rxBps: Number(r.rxBps) || 0, txBps: Number(r.txBps) || 0,
        rxBytes: Number(r.rxBytes) || 0, txBytes: Number(r.txBytes) || 0,
        connections: Number(r.connections) || 0, ts: Number(r.ts) || 0 };
    });
    return json(res, 200, { ok: true, deviceId: dev.id, deviceName: dev.name,
      interval: IP_RATE_INTERVAL, error: dev.ipRateError || '', rows });
  }
  /* 安全与策略状态：关键 drop/reject 规则命中计数 */
  if (p === '/api/security' && req.method === 'GET') {
    try { return json(res, 200, await securitySnapshot(reqDevice(req, url))); }
    catch (e) { return json(res, 500, { error: e.message }); }
  }
  /* 链路质量：Netwatch 目标的延迟 / 抖动 / 丢包 */
  if (p === '/api/link-quality' && req.method === 'GET') {
    try { return json(res, 200, await linkQualitySnapshot(reqDevice(req, url), url.searchParams.get('targets'), url.searchParams.get('mode'))); }
    catch (e) { return json(res, 500, { error: e.message }); }
  }
  /* 链路质量 · Netwatch 模式：把目标写入 /tool/netwatch，使 WinBox 中可见并产生持续探测数据 */
  if (p === '/api/link-quality/netwatch' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      return json(res, 200, await syncQualityNetwatch(reqDevice(req, url, body), body.targets, body.interval));
    } catch (e) { return json(res, 500, { error: e.message }); }
  }
  /* 扫描信道：调用路由器 /interface/wifi/scan（旧包回退 /interface/wireless/scan） */
  if (p === '/api/wifi/scan' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const dev = reqDevice(req, url, body);
      if (!dev) return json(res, 404, { error: '设备不存在' });
      const iface = String(body.interface || '').trim();
      if (!/^[A-Za-z0-9_.:\-]+$/.test(iface)) return json(res, 400, { error: '请选择无线接口' });
      const dur = Math.min(15, Math.max(3, parseInt(body.duration, 10) || 5));
      if (dev.forceDemo) {
        return json(res, 200, { ok: true, demo: true, interface: iface, rows: [], note: '演示模式未连接设备，无法执行真实扫描' });
      }
      if (!(dev.api && dev.api.connected)) return json(res, 200, { ok: false, interface: iface, rows: [], error: '路由器未连接，无法扫描' });
      let r = await dev.api.exec([`/interface/wifi/scan`, `=interface=${iface}`, `=duration=${dur}s`]);
      if (r.status && r.status.type === 'trap') {
        r = await dev.api.exec([`/interface/wireless/scan`, `=interface=${iface}`, `=duration=${dur}`]);
        if (r.status && r.status.type === 'trap') throw new Error(r.status.message || '扫描失败');
      }
      return json(res, 200, { ok: true, interface: iface, duration: dur, rows: r.re || [] });
    } catch (e) { return json(res, 500, { error: e.message }); }
  }
  /* 最近一次成功备份的状态与位置 */
  if (p === '/api/backup/config') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (req.method === 'GET') return json(res, 200, { ok: true, ...backupConfig });
    if (req.method === 'POST') {
      try {
        const b = await readBody(req);
        const name = safeNameStem(b.name).slice(0, 48);
        if (!name && String(b.name || '').trim()) throw new Error('备份名称只能包含字母、数字、汉字、下划线和短横线');
        backupConfig = { name };
        if (!saveBackupConfig()) throw new Error('写入 /data/backup-config.json 失败');
        return json(res, 200, { ok: true, ...backupConfig });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
  }
  if (p === '/api/backup/status' && req.method === 'GET') {
    const dev = reqDevice(req, url);
    return json(res, 200, { ok: true, deviceId: dev && dev.id, status: (dev && readBackupStatus()[dev.id]) || null });
  }
  /* ---- 备份文件：实时读取路由器 /file，winbox 删除后即时同步（不依赖本地缓存状态） ---- */
  if (p === '/api/backup/files' && req.method === 'GET') {
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 200, { deviceId: '', files: [], demo: false });
    if (dev.forceDemo) {
      return json(res, 200, { deviceId: dev.id, demo: true, files: [], note: '演示模式不读取真实备份文件' });
    }
    if (!(dev.api && dev.api.connected)) return json(res, 200, { deviceId: dev.id, files: [], error: '路由器未连接' });
    try {
      const r = await dev.api.exec(['/file/print']);
      if (r && r.status && r.status.type === 'trap') throw new Error(r.status.message || '读取文件失败');
      const files = (r.re || []).map((f) => {
        const name = String(f.name || '');
        if (!/\.(backup|rsc)$/i.test(name)) return null;
        const isBackup = /\.backup$/i.test(name);
        const kind = isBackup ? 'system' : 'config';
        const auto = /^auto/i.test(name);
        return { name, size: num(f.size), type: kind, method: auto ? 'auto' : 'manual',
          created: String(f['creation-time'] || ''), ts: Date.parse(f['creation-time']) || 0 };
      }).filter(Boolean).sort((a, b) => b.ts - a.ts);
      return json(res, 200, { deviceId: dev.id, files, updatedAt: Date.now() });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  /* 下载路由器上的备份文件：.rsc 文本直接下载，.backup 二进制经 FTP RETR 原样返回 */
  if (p === '/api/backup/download' && req.method === 'GET') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 400, { error: '没有可用设备' });
    const name = safeRouterFileName(String(url.searchParams.get('name') || '').trim(), 'backup|rsc');
    if (!name) return json(res, 400, { error: '备份文件名不合法' });
    try {
      if (dev.forceDemo) return json(res, 400, { error: '演示模式没有可下载的真实备份' });
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接');
      const buf = await ftpRetrieveBuffer(dev.cfg, name, { keepRemote: true });
      const ct = /\.rsc$/i.test(name) ? 'text/plain; charset=utf-8' : 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Disposition': 'attachment; filename="' + name.replace(/"/g, '') + '"',
        'Content-Length': buf.length, 'Cache-Control': 'no-store',
      });
      return res.end(buf);
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  /* 创建备份：仅支持 kind=config → /export file= (.rsc)；不再提供 .backup 系统备份 */
  if (p === '/api/backup/create' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    try {
      const body = await readBody(req);
      const dev = reqDeviceStrict(req, url, body);
      if (!dev) throw new Error('目标设备不存在，未创建备份');
      const kind = 'config';
      let name = safeNameStem(body.name);
      if (!name) name = 'export-' + new Date().toISOString().slice(0, 10);
      if (dev.forceDemo) return json(res, 200, { ok: true, demo: true, name, kind });
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接');
      const fileName = name;
      const r1 = await dev.api.exec(['/export', `=file=${fileName}`, '=show-sensitive=yes']);
      if (r1 && r1.status && r1.status.type === 'trap') {
        const r2 = await dev.api.exec(['/export', `=file=${fileName}`, '=hide-sensitive=no']);
        if (r2 && r2.status && r2.status.type === 'trap') throw new Error(r2.status.message || '配置导出失败');
      }
      writeBackupStatus(dev, name, false, '/flash/' + name + '.rsc');
      return json(res, 200, { ok: true, name, kind, fileName: name + '.rsc' });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  /* 删除路由器上的备份文件：真实调用 /file/remove，与 winbox 删除一致 */
  if (p === '/api/backup/remove' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    try {
      const body = await readBody(req);
      const dev = reqDeviceStrict(req, url, body);
      if (!dev) throw new Error('目标设备不存在，未删除任何文件');
      const name = safeRouterFileName(String(body.name || '').trim(), 'backup|rsc');
      if (!name) throw new Error('文件名不合法');
      if (dev.forceDemo) return json(res, 200, { ok: true, demo: true, name });
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接');
      /* 读取完整文件列表后按名称精确匹配：RouterOS API 对 ?.name= 的查询并不可靠，
         旧实现因此找不到文件，导致 UI 残留无法删除。 */
      const list = await dev.api.exec(['/file/print']);
      if (list && list.status && list.status.type === 'trap') throw new Error(list.status.message || '读取文件列表失败');
      const row = (list.re || []).find((f) => String(f.name || '') === name);
      if (!row || !row['.id']) {
        return json(res, 404, { ok: false, notFound: true, name, error: '路由器上未找到该文件，可能已在 WinBox 中删除；列表已刷新' });
      }
      const rr = await dev.api.exec(['/file/remove', '=.id=' + row['.id']]);
      if (rr && rr.status && rr.status.type === 'trap') throw new Error(rr.status.message || '删除失败');
      console.log(`[backup] removed ${name} on ${dev.name} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, name });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  /* DHCP 租约轻量接口：拓扑页抽屉轮询用，返回归一化字段与在线统计 */
  if (p === '/api/dhcp/leases' && req.method === 'GET') {
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 200, { deviceId: '', leases: [], counts: { total: 0, bound: 0, waiting: 0, dynamic: 0, matched: 0 }, updatedAt: Date.now() });
    try {
      const leaseList = annotateLeaseNodes(dev, normalizeDhcpLeases(await readDhcpLeaseRows(dev, 2000)));
      return json(res, 200, { deviceId: dev.id, leases: leaseList, counts: dhcpLeaseStats(leaseList),
        updatedAt: Date.now(), demo: !!dev.forceDemo });
    } catch (e) {
      return json(res, 200, { deviceId: dev.id, leases: [], counts: { total: 0, bound: 0, waiting: 0, dynamic: 0, matched: 0 },
        error: e.message, updatedAt: Date.now() });
    }
  }
  /* 网络拓扑：自动发现 + 用户自定义节点（custom 按设备持久化） */
  if (p === '/api/topology') {
    const dev = reqDevice(req, url);
    if (req.method === 'GET') {
      try {
        const auto = await autoTopology(dev);
        const store = (dev && topoStore.devices[dev.id]) || {};
        return json(res, 200, { deviceId: dev && dev.id, auto: auto.nodes, custom: customTopology(dev),
          leases: auto.leases || [],
          discovery: { ok: auto.ok, notes: auto.notes, counts: auto.counts },
          updatedAt: store.updatedAt || 0, demo: !!(dev && dev.forceDemo) });
      } catch (e) { return json(res, 500, { error: e.message }); }
    }
    if (req.method === 'POST') {
      try {
        const body = await readBody(req);
        const target = reqDevice(req, url, body);
        if (!target) throw new Error('没有可用设备');
        if (!Array.isArray(body.nodes)) throw new Error('节点格式错误');
        const allowed = new Set(['router', 'switch', 'ap', 'nas', 'dns', 'proxy', 'client', 'other']);
        const clean = (n) => {
          const id = String((n && n.id) || '').slice(0, 80);
          const name = String((n && n.name) || '').trim().slice(0, 48);
          if (!id || !name) return null;
          return { id, name, type: allowed.has(n && n.type) ? n.type : 'other',
            ip: String((n && n.ip) || '').slice(0, 64),
            /* MAC 仅用于在接口/租约/邻居等表格里复用该节点的图标，不参与测速 */
            mac: String((n && n.mac) || '').slice(0, 32),
            parent: n && n.parent == null ? null : String((n && n.parent) || '').slice(0, 80),
            parentPort: String((n && n.parentPort) || '').slice(0, 32),
            iface: String((n && n.iface) || '').slice(0, 64),
            /* ipRate：按该节点 IP 从连接表实时测速（默认 false，需显式开启） */
            ipRate: !!(n && n.ipRate),
            /* 点击该节点触发的动画：none | ports | pulse | flow | ripple */
            anim: ['none', 'pulse', 'flow', 'ripple'].includes(n && n.anim) ? n.anim : 'none',
            /*  tombstone：隐藏自动发现的节点；calcFrom：按多选下级设备求和 */
            deleted: !!(n && n.deleted),
            calcFrom: Array.isArray(n && n.calcFrom)
              ? n.calcFrom.slice(0, 64).map((x) => String(x).slice(0, 80)).filter(Boolean) : [],
            ports: Array.isArray(n && n.ports)
              ? n.ports.slice(0, 64).map((p) => String(p).trim().slice(0, 32)).filter(Boolean) : [],
            /* 与图标库文件名规则一致：允许中文/空格与 svg；用 decodeURIComponent 兼容编码后的 URL */
            icon: (() => {
              const raw = String((n && n.icon) || ''), prefix = '/api/topology/icon/';
              if (!raw.startsWith(prefix)) return '';
              let name = raw.slice(prefix.length);
              try { name = decodeURIComponent(name); } catch (e) { /* 保留原值校验 */ }
              return ICON_NAME_RE.test(name) ? prefix + name : '';
            })(),
            note: String((n && n.note) || '').slice(0, 120),
            /* 同一层级从 1 开始的显示顺序 */
            order: n && Number.isFinite(Number(n.order)) ? Math.max(0, Math.min(999, Math.round(Number(n.order)))) : 0,
            x: n && Number.isFinite(n.x) ? Math.round(n.x) : 0,
            y: n && Number.isFinite(n.y) ? Math.round(n.y) : 0 };
        };
        const seen = new Set(); const nodes = [];
        for (const n of body.nodes.slice(0, 200).map(clean)) {
          if (!n || seen.has(n.id)) continue; seen.add(n.id); nodes.push(n);
        }
        topoStore.devices[target.id] = { nodes, updatedAt: Date.now() };
        if (!saveTopology()) throw new Error('写入 data/topology.json 失败');
        /* 联动：仅在编辑器保存设备时（syncLeases=true）把填了 IP 的节点同步为
           RouterOS 静态租约。拖动/动画/测速开关等高频保存不读租约表，避免增加路由器负担。
           best-effort——失败只回传提示，不影响拓扑本身的保存。 */
        let leaseSync = null;
        if (body.syncLeases === true) {
          try { leaseSync = await syncTopologyLeases(target); }
          catch (e) { leaseSync = { added: 0, updated: 0, skipped: 0, noMac: 0, error: e.message }; }
        }
        console.log(`[topology] ${target.name} custom nodes=${nodes.length} leaseSync=${JSON.stringify(leaseSync)} by=${req.socket.remoteAddress}`);
        return json(res, 200, { ok: true, nodes, updatedAt: topoStore.devices[target.id].updatedAt, leaseSync });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    return json(res, 405, { error: '不支持的请求方法' });
  }
  /* 设备图标：支持 PNG/JPEG/WebP/GIF/SVG；SVG 读取时强制图片 MIME + nosniff 且已净化脚本 */
  if (p === '/api/topology/icons' && req.method === 'GET') {
    return json(res, 200, { ok: true, icons: listTopoIcons(), dir: 'data/topology-icons/' });
  }
  if (p === '/api/topology/icon' && req.method === 'POST') {
    try {
      const b = await readBodyLimit(req, 2 * 1024 * 1024);
      const m = /^data:(image\/(png|jpe?g|webp|gif|svg\+xml));base64,([\s\S]+)$/i.exec(String(b.data || ''));
      if (!m) throw new Error('仅支持 PNG / JPEG / WebP / GIF / SVG 图片');
      const rawExt = m[2].toLowerCase();
      const ext = rawExt === 'jpeg' ? 'jpg' : rawExt === 'svg+xml' ? 'svg' : rawExt;
      let buf = Buffer.from(m[3], 'base64');
      if (!buf.length || buf.length > 900 * 1024) throw new Error('图片大小需在 900KB 以内');
      if (ext === 'svg') buf = sanitizeSvg(buf);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      const label = iconLabel(b.label || b.fileName, '');
      fs.mkdirSync(TOPO_ICON_DIR, { recursive: true });
      const idx = readIconIndex();
      /* 1) 已登记图标按内容哈希去重：两部一样的手机只存一份 */
      for (const [name, meta] of Object.entries(idx.icons)) {
        if (meta && meta.sha256 === hash && fs.existsSync(path.join(TOPO_ICON_DIR, name))) {
          return json(res, 200, { ok: true, reused: true, name, url: '/api/topology/icon/' + name,
            label: iconLabel(meta.label, name), icons: listTopoIcons() });
        }
      }
      /* 2) 手动拷进目录的图片没有登记信息，补算哈希后再比对一次 */
      for (const it of listTopoIcons()) {
        if (idx.icons[it.name] && idx.icons[it.name].sha256) continue;
        const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(TOPO_ICON_DIR, it.name))).digest('hex');
        idx.icons[it.name] = { label: it.label, sha256: h, size: it.size, createdAt: it.mtime };
        if (h === hash) {
          saveIconIndex(idx);
          return json(res, 200, { ok: true, reused: true, name: it.name, url: it.url,
            label: it.label, icons: listTopoIcons() });
        }
      }
      /* 3) 新图标：用用户命名作为文件名（所见即所得），同名不同内容时加 -2/-3 后缀 */
      const base = iconSafeBase(label || b.fileName, 'icon');
      let name = base + '.' + ext, n = 2;
      while (fs.existsSync(path.join(TOPO_ICON_DIR, name))) name = base + '-' + (n++) + '.' + ext;
      fs.writeFileSync(path.join(TOPO_ICON_DIR, name), buf, { mode: 0o644 });
      idx.icons[name] = { label: label || iconLabel(base, 'Icon'),
        sha256: hash, size: buf.length, createdAt: new Date().toISOString() };
      saveIconIndex(idx);
      return json(res, 200, { ok: true, reused: false, name, url: '/api/topology/icon/' + name,
        label: idx.icons[name].label, icons: listTopoIcons() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/topology/icon/rename' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const name = String(b.name || '');
      if (!ICON_NAME_RE.test(name) || !fs.existsSync(path.join(TOPO_ICON_DIR, name))) throw new Error('图标不存在');
      const label = iconLabel(b.label, name);
      const idx = readIconIndex();
      idx.icons[name] = { ...(idx.icons[name] || {}), label };
      saveIconIndex(idx);
      return json(res, 200, { ok: true, icons: listTopoIcons() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/topology/icon/delete' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const name = String(b.name || '');
      if (!ICON_NAME_RE.test(name)) throw new Error('无效图标名');
      const usedBy = iconUsage()[name] || [];
      if (usedBy.length && !b.force) {
        return json(res, 409, { error: `还有 ${usedBy.length} 台设备在使用该图标：${usedBy.slice(0, 5).join('、')}`, usedBy });
      }
      const idx = readIconIndex();
      fs.rmSync(path.join(TOPO_ICON_DIR, name), { force: true });
      delete idx.icons[name];
      saveIconIndex(idx);
      if (b.force && usedBy.length) {
        const url = '/api/topology/icon/' + name;
        for (const store of Object.values(topoStore.devices || {})) {
          for (const n of (store && store.nodes) || []) if (n.icon === url) n.icon = '';
        }
        saveTopology();
      }
      return json(res, 200, { ok: true, clearedNodes: b.force ? usedBy.length : 0, icons: listTopoIcons() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p.startsWith('/api/topology/icon/') && req.method === 'GET') {
    const name = decodeURIComponent(p.slice('/api/topology/icon/'.length));
    if (!ICON_NAME_RE.test(name)) return json(res, 400, { error: '无效图标名' });
    try {
      const buf = fs.readFileSync(path.join(TOPO_ICON_DIR, name));
      const ext = name.split('.').pop().toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp'
        : ext === 'svg' ? 'image/svg+xml' : 'image/jpeg';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(buf);
    } catch (e) { return json(res, 404, { error: '图标不存在' }); }
  }
  if (p === '/api/settings' && req.method === 'GET') {
    const dev = activeDevice();
    return json(res, 200, { ...(dev ? dev.snapshotCfg() : {}), mode: dev && dev.mode, connected: !!(dev && dev.api && dev.api.connected), error: dev && dev.lastError, hostPort: Number(process.env.WEB_PORT || 0) || PORT });
  }
  if (p === '/api/settings' && req.method === 'POST') {
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可修改设备连接 / Admins only' });
    try {
      const b = await readBody(req);
      const dev = activeDevice(); if (!dev) throw new Error('没有可用设备');
      let connChanged = false;
      if (b.host !== undefined) { if (!validHost(b.host)) throw new Error('地址格式不正确'); if (String(b.host).trim() !== dev.cfg.host) connChanged = true; dev.cfg.host = String(b.host).trim(); }
      if (b.port !== undefined) { if (!validPort(b.port)) throw new Error('端口不正确'); if (Number(b.port) !== dev.cfg.port) connChanged = true; dev.cfg.port = Number(b.port); }
      if (b.user !== undefined) { if (!b.user) throw new Error('账号不能为空'); if (String(b.user).trim() !== dev.cfg.user) connChanged = true; dev.cfg.user = String(b.user).trim(); }
      if (b.password !== undefined && b.password !== '') { dev.cfg.password = String(b.password); connChanged = true; }
      if (b.tls !== undefined) { if (!!b.tls !== !!dev.cfg.tls) connChanged = true; dev.cfg.tls = !!b.tls; }
      if (b.demo !== undefined) { if (!!b.demo !== !!dev.cfg.demo) connChanged = true; dev.cfg.demo = !!b.demo; }
      let restartRequired = false;
      if (b.webPort !== undefined) {
        if (!validPort(b.webPort)) throw new Error('WebUI 端口不正确');
        if (Number(b.webPort) !== PORT) { PORT = Number(b.webPort); restartRequired = true; }
      }
      if (!saveDeviceRegistry()) throw new Error('设置已应用，但写入 data/devices.json 失败');
      if (connChanged) dev.reconnectNow();
      return json(res, 200, { ok: true, restartRequired, ...dev.snapshotCfg() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  if (p === '/api/config' && req.method === 'GET') {
    const section = SECTION_MAP[url.searchParams.get('section')];
    if (!section || !section.path) return json(res, 400, { error: '未知配置分类' });
    try {
      const dev = reqDevice(req, url);
      const rows = await rosPrint(dev, section);
      if (section.id === 'bridgePorts') await enrichBridgePorts(dev, rows);
      return json(res, 200, { deviceId: dev && dev.id, rows,
        demo: !!(dev && dev.forceDemo), offline: !dev || !(dev.api && dev.api.connected) });
    } catch (e) { return json(res, 500, { error: e.message }); }
  }
  if (p === '/api/config' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const section = SECTION_MAP[body.section];
      if (!section || !section.path) throw new Error('未知配置分类');
      if (section.adminOnly && sessionRole(req) !== 'admin') return json(res, 403, { error: '此分类仅管理员可修改 / Admins only' });
      if (!section.writable) throw new Error('该分类为只读');
      if (!['add', 'set', 'enable', 'disable', 'remove', 'run'].includes(body.action)) throw new Error('不支持的操作');
      if ((body.action === 'enable' || body.action === 'disable') && section.toggle === false) throw new Error('该分类不支持启用/禁用');
      if (body.action === 'run' && !section.runPath) throw new Error('该分类不支持运行');
      const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string').slice(0, 200) : [];
      if (['set', 'enable', 'disable', 'remove', 'run'].includes(body.action) && !ids.length && !(body.action === 'set' && section.singleton)) throw new Error('请至少选择一条记录');
      if (body.values && typeof body.values !== 'object') throw new Error('参数格式错误');
      const dev = reqDevice(req, url, body);
      const result = await rosWrite(dev, section, body.action, { ids, values: body.values || {} });
      console.log(`[write] ${dev.name} ${body.action} ${section.path} by=${req.socket.remoteAddress}`);
      /* DHCP 租约 → 拓扑：保存后按 MAC 反向同步 IP（设备名与备注各自独立）。
         仅对 add/set 且前端显式请求时执行；失败不影响配置保存结果。 */
      let topoSync = null;
      if (body.syncTopology === true && section.id === 'dhcpLeases' && ['add', 'set'].includes(body.action)) {
        try {
          let rows = [];
          if (result && result.row) rows = [result.row];
          else if (ids.length) { const all = await rosPrint(dev, section) || []; rows = all.filter((r) => ids.includes(r['.id'])); }
          topoSync = await syncLeaseToTopology(dev, rows);
        } catch (e) { topoSync = { updated: 0, added: 0, skipped: 0, error: e.message }; }
      }
      return json(res, 200, { ok: true, ...result, topoSync });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/ping/stream' && req.method === 'GET') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    const address = String(url.searchParams.get('address') || '').trim();
    if (!address) return json(res, 400, { error: '请填写目标地址 / Address is required' });
    if (!/^[a-zA-Z0-9_.:-]+$/.test(address)) return json(res, 400, { error: '地址格式不正确' });
    const count = Math.max(1, Math.floor(Number(url.searchParams.get('count')) || 5));
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 400, { error: '没有可用设备 / No device' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (obj) => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { /* ignore */ } };
    let closed = false, timer = null;
    const finish = () => { if (closed) return; closed = true; if (timer) clearInterval(timer); try { res.end(); } catch (e) { /* ignore */ } };
    req.on('close', finish);
    if (dev.forceDemo) {
      let i = 0;
      timer = setInterval(() => {
        if (closed) return;
        i++;
        send({ row: { seq: String(i), host: address, time: (1 + Math.random() * 3).toFixed(2) + 'ms', ttl: '64', size: '56' } });
        if (i >= count) { send({ done: true, demo: true }); finish(); }
      }, 650);
    } else {
      if (!(dev.api && dev.api.connected)) { send({ error: '路由器未连接，无法执行真实 ping / Router offline' }); finish(); return; }
      const client = new RouterOSAPI({ ...dev.cfg });
      client.connect().then(() => {
        if (closed) return null;
        /* onRecord 让每一条 ICMP 回复一到就立刻推送，前端逐格点亮 */
        return client.exec(['/ping', `=address=${address}`, `=count=${count}`], {
          onRecord: (rec) => { if (!closed && rec && (rec.seq !== undefined || rec.time !== undefined)) send({ row: rec }); },
        });
      }).then((r) => {
        if (r && r.status && r.status.type === 'trap') throw new Error(r.status.message || 'ping 失败');
        if (!closed) { send({ done: true }); finish(); }
      }).catch((e) => {
        if (!closed) { send({ error: e.message || String(e) }); finish(); }
      }).finally(() => { try { client.close(); } catch (e) { /* ignore */ } });
    }
    return;
  }

  /* 配置导出：返回纯文本，由浏览器生成文件下载到用户自己的设备 */
  if (p === '/api/export' && req.method === 'GET') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 400, { error: '没有可用设备 / No device' });
    const raw = String(url.searchParams.get('name') || '').replace(/[^a-zA-Z0-9_\-]/g, '');
    const name = raw || ('config-' + new Date().toISOString().slice(0, 10));
    try {
      if (dev.forceDemo) {
        writeBackupStatus(dev, name, true, '浏览器下载 / Browser download · ' + name + '.rsc');
        return json(res, 200, { name, demo: true, text: `# ROS Center DEMO export\n# device: ${dev.name}\n# 演示模式：以下为示例文本，不是真实配置\n/interface print\n/system resource print\n` });
      }
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，无法导出配置 / Router offline');
      /* RouterOS v7：/export 经 API 只回空 !done，需写文件再经 FTP 读回（见 ftpRetrieve） */
      const fileName = 'ros-center-export-' + Date.now().toString(36);
      const r = await dev.api.exec(['/export', `=file=${fileName}`]);
      if (r && r.status && r.status.type === 'trap') throw new Error(r.status.message || '导出失败');
      let text;
      try { text = await ftpRetrieve(dev.cfg, fileName + '.rsc'); }
      catch (e) { throw new Error('读取导出文件失败：' + e.message + '（需在 RouterOS 开启 FTP 服务）'); }
      const out = (text || '').trim() ? (text.endsWith('\n') ? text : text + '\n') : '\n';
      writeBackupStatus(dev, name, false, '浏览器下载 / Browser download · ' + name + '.rsc');
      return json(res, 200, { name, text: out });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }

  /* ---- 备份与导入：① ROS Center 全量设置（服务端 data + 浏览器 localStorage 由前端合并） ---- */
  const WEBUI_BACKUP_FILES = ['devices.json', 'topology.json', 'update.json', 'auth.json', 'secret.key', 'settings.json', 'data-policy.json', 'backup-config.json'];
  if (p === '/api/webui/backup' && req.method === 'GET') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可导出完整数据 / Admins only' });
    try {
      const files = {};
      for (const name of WEBUI_BACKUP_FILES) {
        const fp = path.join(DATA_DIR, name);
        if (fs.existsSync(fp)) files[name] = fs.readFileSync(fp).toString('base64');
      }
      const icons = {};
      try {
        for (const name of fs.readdirSync(TOPO_ICON_DIR)) {
          const fp = path.join(TOPO_ICON_DIR, name);
          if (fs.statSync(fp).isFile() && /^[a-zA-Z0-9_\-\u4e00-\u9fff .]+\.(png|jpe?g|webp|gif|svg)$/i.test(name)) {
            icons[name] = fs.readFileSync(fp).toString('base64');
          }
        }
      } catch (e) { /* 图标目录不存在则跳过 */ }
      const avatar = {};
      try {
        for (const name of fs.readdirSync(AVATAR_DIR)) {
          const fp = path.join(AVATAR_DIR, name);
          if (fs.statSync(fp).isFile() && /^[a-zA-Z0-9_\-]+\.png$/i.test(name)) avatar[name] = fs.readFileSync(fp).toString('base64');
        }
      } catch (e) { /* 头像目录不存在则跳过 */ }
      return json(res, 200, { format: 'ros-center-backup', version: runtimeInfo().version,
        createdAt: new Date().toISOString(), files, icons, avatar });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  if (p === '/api/webui/restore' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可导入完整数据 / Admins only' });
    try {
      const b = await readBodyLimit(req, 16 * 1024 * 1024);
      if (!b || b.format !== 'ros-center-backup' || !b.files) throw new Error('备份文件格式不正确 / Invalid backup file');
      /* 先给当前 settings 做一份保险副本，导入失败可找回 */
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safeDir = path.join(DATA_DIR, 'pre-restore-' + stamp);
      fs.mkdirSync(safeDir, { recursive: true });
      for (const name of WEBUI_BACKUP_FILES) {
        const fp = path.join(DATA_DIR, name);
        if (fs.existsSync(fp)) fs.copyFileSync(fp, path.join(safeDir, name));
      }
      let written = 0;
      for (const [name, b64] of Object.entries(b.files)) {
        if (!WEBUI_BACKUP_FILES.includes(name)) continue;
        if (typeof b64 !== 'string' || b64.length > 12 * 1024 * 1024) continue;
        fs.writeFileSync(path.join(DATA_DIR, name), Buffer.from(b64, 'base64'), { mode: 0o600 });
        written++;
      }
      let icons = 0;
      if (b.icons && typeof b.icons === 'object') {
        fs.mkdirSync(TOPO_ICON_DIR, { recursive: true });
        for (const [name, b64] of Object.entries(b.icons)) {
          if (!/^[a-zA-Z0-9_\-\u4e00-\u9fff .]+\.(png|jpe?g|webp|gif|svg)$/i.test(name)) continue;
          if (typeof b64 !== 'string' || b64.length > 8 * 1024 * 1024) continue;
          fs.writeFileSync(path.join(TOPO_ICON_DIR, name), Buffer.from(b64, 'base64'));
          icons++;
        }
      }
      let avatars = 0;
      if (b.avatar && typeof b.avatar === 'object') {
        fs.mkdirSync(AVATAR_DIR, { recursive: true });
        for (const [name, b64] of Object.entries(b.avatar)) {
          if (!/^[a-zA-Z0-9_\-]+\.png$/i.test(name)) continue;
          if (typeof b64 !== 'string' || b64.length > 4 * 1024 * 1024) continue;
          fs.writeFileSync(path.join(AVATAR_DIR, name), Buffer.from(b64, 'base64'), { mode: 0o600 });
          avatars++;
        }
      }
      return json(res, 200, { ok: true, written, icons, avatars, safeDir: path.basename(safeDir), restartRequired: true });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }

  /* ---- ② RouterOS 配置完整导出（含敏感项，可完美还原）与导入 ---- */
  if (p === '/api/routeros/export' && req.method === 'GET') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可导出 RouterOS 配置 / Admins only' });
    const dev = reqDevice(req, url);
    if (!dev) return json(res, 400, { error: '没有可用设备 / No device' });
    const name = String(url.searchParams.get('name') || '').replace(/[^a-zA-Z0-9_\-]/g, '') || ('routeros-full-' + new Date().toISOString().slice(0, 10));
    try {
      if (dev.forceDemo) return json(res, 200, { name, demo: true, text: '# ROS Center DEMO - RouterOS full export\n/interface print\n' });
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接 / Router offline');
      /* RouterOS v7 的 /export 经 API 只回空 !done，配置内容不进 !re（v6 才进）。
         改用标准做法：/export file=xxx 写入路由器文件，再用 FTP RETR 读回完整内容。
         带敏感项：v7 用 show-sensitive=yes，v6 用 hide-sensitive=no。 */
      const fileName = 'ros-center-export-' + Date.now().toString(36);
      const sensArg = ['/export', `=file=${fileName}`, '=show-sensitive=yes'];
      const r = await dev.api.exec(sensArg);
      if (r && r.status && r.status.type === 'trap') {
        /* 老版本 RouterOS 没有 show-sensitive 参数，回退到 hide-sensitive=no */
        const r2 = await dev.api.exec(['/export', `=file=${fileName}`, '=hide-sensitive=no']);
        if (r2 && r2.status && r2.status.type === 'trap') throw new Error(r2.status.message || '导出失败');
      }
      const text = await ftpRetrieve(dev.cfg, fileName + '.rsc');
      if (!text || !text.trim()) throw new Error('路由器未返回配置内容（检查 read 权限及 FTP 服务是否开启）');
      writeBackupStatus(dev, name, false, '完整导出 / Full export · ' + name + '.rsc');
      return json(res, 200, { name, text: text.endsWith('\n') ? text : text + '\n', sensitive: true });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  if (p === '/api/routeros/import' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可导入 RouterOS 配置 / Admins only' });
    try {
      const b = await readBodyLimit(req, 8 * 1024 * 1024);
      const text = String((b && b.text) || '');
      if (!text.trim()) throw new Error('配置内容为空 / Empty configuration');
      const dev = reqDevice(req, url, b);
      if (!dev) throw new Error('没有可用设备 / No device');
      if (dev.forceDemo) return json(res, 200, { ok: true, demo: true, simulated: true, lines: text.split('\n').length });
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接 / Router offline');
      /* 导入前自动保留一份当前 .backup，出问题可在 RouterOS 上 load 回滚 */
      const roll = 'ros-center-before-import-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      try { await dev.api.exec(['/system/backup/save', `=name=${roll}`]); } catch (e) { /* 回滚点失败不阻断导入 */ }
      /* 逐行执行 .rsc：跳过注释与空行，命令按 / 开头；支持分号结尾 */
      const lines = text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
      let ok = 0; const failed = [];
      for (const line of lines) {
        const cmd = line.replace(/;$/, '').trim();
        if (!cmd) continue;
        const words = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
        if (!words.length) continue;
        if (!/^\//.test(words[0])) continue; /* 跳过脚本语句 */
        try {
          const r = await dev.api.exec(words);
          if (r && r.status && r.status.type === 'trap') failed.push({ line: cmd, error: r.status.message || 'trap' });
          else ok++;
        } catch (e) { failed.push({ line: cmd, error: e.message || String(e) }); }
      }
      writeBackupStatus(dev, roll, false, '导入前自动备份 / Pre-import backup');
      return json(res, 200, { ok: true, executed: ok, failed, rollback: roll, total: lines.length });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }
  /* 从路由器上的 .rsc 文件直接导入（系统 .backup 不支持在线导入） */
  if (p === '/api/routeros/import-file' && req.method === 'POST') {
    if (!authorized(req)) return json(res, 401, { error: 'Unauthorized', loginRequired: true });
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可导入 RouterOS 配置 / Admins only' });
    try {
      const b = await readBody(req);
      const file = safeRouterFileName(b.file, 'rsc');
      if (!file) throw new Error('请选择路由 flash 中的 .rsc 文件');
      const dev = reqDeviceStrict(req, url, b);
      if (!dev) throw new Error('目标设备不存在，未导入任何配置');
      if (dev.forceDemo) return json(res, 200, { ok: true, demo: true, simulated: true, file });
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接 / Router offline');
      const list = await dev.api.exec(['/file/print']);
      if (list && list.status && list.status.type === 'trap') throw new Error(list.status.message || '读取文件列表失败');
      if (!(list.re || []).some((f) => String(f.name || '') === file)) throw new Error('路由器上未找到该文件：' + file);
      const roll = 'ros-center-before-import-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      try { await dev.api.exec(['/system/backup/save', `=name=${roll}`]); } catch (e) { /* 回滚点失败不阻断导入 */ }
      const r = await dev.api.exec(['/import', `=file-name=${file}`]);
      if (r && r.status && r.status.type === 'trap') throw new Error(r.status.message || '导入失败');
      writeBackupStatus(dev, roll, false, '导入前自动备份 / Pre-import backup');
      console.log(`[routeros] import ${file} on ${dev.name} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, file, rollback: roll });
    } catch (e) { return json(res, 400, { error: e.message || String(e) }); }
  }

  if (p === '/api/action' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const fn = SPECIAL[body.action]; if (!fn) throw new Error('不支持的操作');
      const dev = reqDeviceStrict(req, url, body);
      if (!dev) throw new Error('目标设备不存在，已取消操作');
      const result = await fn(dev, body.params || {});
      console.log(`[action] ${dev.name} ${body.action} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: true, ...result });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  /* ---- 一键配置（预览 / 下载脚本 / 执行） ---- */
  if (p === '/api/quicksetup/preview' && req.method === 'POST') {
    try {
      const plan = quicksetup.buildPlan(await readBody(req), { preview: true });
      return json(res, 200, { ok: true, summary: plan.summary, warnings: plan.warnings,
        steps: plan.steps.length, script: plan.maskScript() });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/quicksetup/script' && req.method === 'POST') {
    try {
      const plan = quicksetup.buildPlan(await readBody(req));
      return json(res, 200, { ok: true, name: 'ros-center-quicksetup', script: plan.script,
        warnings: plan.warnings });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/quicksetup/apply' && req.method === 'POST') {
    if (sessionRole(req) !== 'admin') return json(res, 403, { error: '仅管理员可执行一键配置 / Admins only' });
    try {
      const b = await readBody(req);
      const plan = quicksetup.buildPlan(b);
      const dev = reqDevice(req, url, b);
      if (!dev) throw new Error('没有可用设备 / No device');
      if (dev.forceDemo) {
        return json(res, 200, { ok: true, demo: true, simulated: true, executed: 0, removed: 0,
          credentialsSynced: false, summary: plan.summary, script: plan.maskScript(),
          warnings: [...plan.warnings, '演示模式：仅生成脚本，不会对路由器写入任何配置'], errors: [] });
      }
      if (!(dev.api && dev.api.connected)) throw new Error('路由器未连接，未写入任何配置 / Router offline - nothing was changed');
      /* 预检：读取相关菜单现有条目，用于幂等更新与清理 */
      const prints = {};
      for (const path of plan.preflightPaths) {
        try {
          const r = await dev.api.exec([`${path}/print`]);
          if (r.status.type !== 'trap') prints[path] = r.re || [];
        } catch (e) { /* 某些菜单在 v6 / 精简权限下不存在，跳过即可 */ }
      }
      const ex = quicksetup.resolveExecution(plan, prints, { clean: !!b.clean });
      let executed = 0, removed = 0;
      const errors = [];
      for (const cmd of ex.removals) {
        const r = await dev.api.exec(cmd);
        if (r.status.type === 'trap') errors.push('删除旧配置失败: ' + (r.status.message || ''));
        else removed++;
      }
      for (const s of ex.commands) {
        const r = await dev.api.exec(s.cmd);
        if (r.status.type === 'trap') errors.push(`${s.cmd[0]}: ${r.status.message || '失败'}`);
        else executed++;
      }
      let credentialsSynced = false;
      if (plan.adminChange && plan.adminChange.syncCredentials && executed > 0 && !errors.length) {
        dev.cfg.user = plan.adminChange.newUser;
        dev.cfg.password = plan.adminChange.newPassword;
        saveDeviceRegistry();
        dev.reconnectNow();
        credentialsSynced = true;
      }
      console.log(`[quicksetup] ${dev.name} mode=${plan.mode} executed=${executed} removed=${removed} errors=${errors.length} by=${req.socket.remoteAddress}`);
      return json(res, 200, { ok: errors.length === 0, executed, removed, skipped: ex.skipped.length,
        credentialsSynced, errors, warnings: [...plan.warnings, ...ex.warnings], summary: plan.summary });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  /* ---- 检查更新 / 自动更新 ---- */
  if (p === '/api/update/status' && req.method === 'GET') {
    return json(res, 200, {
      config: publicUpdateConfig(), status: freshUpdateStatus(), runtime: runtimeInfo(),
      limits: {
        selfReplace: runtimeInfo().selfUpdate !== 'source',
        selfUpdateKind: runtimeInfo().selfUpdate,
        source: derivedSource(),
        dockerCommand: 'docker pull backspacem/ros-center:latest && docker compose up -d',
      },
    });
  }
  if (p === '/api/update/config' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const cur = updateState.config;
      const patch = { ...b };
      if (patch.proxy === undefined || patch.proxy === updates.maskProxy(cur.proxy)) patch.proxy = cur.proxy;
      updateState.config = updates.normalizeConfig({ ...cur, ...patch, source: derivedSource() });
      updateState.configSource = 'webui';   // WebUI 保存后即为准，环境变量不再覆盖
      saveUpdateState();
      scheduleUpdateChecks();
      return json(res, 200, { ok: true, config: publicUpdateConfig() });
    } catch (e) { return json(res, 400, { error: updates.friendlyError(e) }); }
  }
  if (p === '/api/update/check' && req.method === 'POST') {
    let force = false;
    try { force = !!(await readBody(req)).force; } catch (e) { /* 空 body 视为普通检查 */ }
    const s = await performUpdateCheck('manual', force);
    return json(res, 200, { ok: true, status: s, config: publicUpdateConfig() });
  }
  if (p === '/api/update/download' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const latest = (updateState.status && updateState.status.latest) || {};
      const asset = b.name ? (latest.assets || []).find((a) => a.name === b.name)
        : updates.chooseAsset(latest, process.platform, process.arch);
      if (!asset) throw new Error('没有匹配的安装包资产 / no matching asset');
      if (runtimeInfo().runtime === 'docker') throw new Error('Docker 部署请直接拉取新镜像，无需下载安装包');
      const downloaded = await downloadUpdateAsset(asset, false);
      return json(res, 200, { ok: true, downloaded });
    } catch (e) { return json(res, 400, { error: updates.friendlyError(e) }); }
  }

  /* ---- 自更新：Docker 经 docker.sock 重建容器 / 桌面替换 app 并自动重启 ---- */
  if (p === '/api/update/self/status' && req.method === 'GET') {
    try {
      const force = url.searchParams.get('refresh') === '1';
      return json(res, 200, { ok: true, ...(await selfCapabilities(force)) });
    } catch (e) { return json(res, 200, { ok: false, kind: runtimeInfo().selfUpdate, available: false, reason: updates.friendlyError(e) }); }
  }
  if (p === '/api/update/self/apply' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      return json(res, 200, { ok: true, ...(await applySelfUpdate(b || {})) });
    } catch (e) { return json(res, 400, { error: updates.friendlyError(e) }); }
  }
  if (p === '/api/update/self/result' && req.method === 'GET') {
    const rt = runtimeInfo();
    return json(res, 200, { ok: true, kind: rt.selfUpdate, runtime: rt,
      progress: currentProgress(),
      result: selfResult(rt.selfUpdate === 'docker' ? 'docker' : 'desktop') });
  }
  if (p === '/api/update/self/clear' && req.method === 'POST') {
    try {
      for (const f of [SELF_PROGRESS_FILE, path.join(DATA_DIR, selfupdate.DOCKER_UPDATE_RESULT),
        path.join(DATA_DIR, selfupdate.DOCKER_UPDATE_PENDING)]) fs.rmSync(f, { force: true });
      selfUpdateBusy = false; selfUpdateStartedAt = 0; lastAutoApplyKey = '';
      selfCapCache = { at: 0, value: null };
      return json(res, 200, { ok: true });
    } catch (e) { return json(res, 400, { error: updates.friendlyError(e) }); }
  }

  return serveStatic(req, res, p);
});

server.on('upgrade', (req, socket) => {
  if (!authorized(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
    socket.destroy(); return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${wsAccept(key)}`, '\r\n'].join('\r\n'));
  socket.setNoDelay(true);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const wanted = url.searchParams.get('device');
  socket.deviceId = devices.has(wanted) ? wanted : activeId;
  clients.add(socket);
  socket.on('data', (b) => handleClientData(socket, b));
  const cleanup = () => clients.delete(socket);
  socket.on('close', cleanup); socket.on('error', cleanup);
  const dev = devices.get(socket.deviceId);
  if (dev && dev.lastPacket) sendFrame(socket, JSON.stringify(snapshotOf(dev)));
});

/* 写运行态文件：launcher 再次被点击时据此找到已在运行的实例与真实端口
   （端口可能被用户改过，也可能因占用自动顺延） */
function writeAppRuntime() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const rec = { app: 'ros-center', pid: process.pid, port: PORT, url: `http://localhost:${PORT}`, at: new Date().toISOString() };
    const tmp = APP_RUNTIME_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, APP_RUNTIME_FILE);
  } catch (e) { /* 写失败不影响服务 */ }
}
/* 桌面版双击后自动打开浏览器；ROS_NO_BROWSER=1 可关闭 */
function openBrowser(url) {
  try {
    const cp = require('child_process');
    const cmd = process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
    cp.spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (e) { /* 打不开浏览器不影响服务 */ }
}
/* 桌面版端口被占用时自动顺延，避免双击后无声失败 */
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && DESKTOP && PORT < 10111) {
    PORT += 1;
    setTimeout(() => server.listen(PORT, HOST), 200);
    return;
  }
  console.error('[ui] listen failed:', e.message);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`[ui] http://localhost:${PORT}`);
  console.log(`[ui] ${devices.size} device(s), active=${activeDevice() ? activeDevice().name : 'none'}`);
  clearStaleProgress();
  writeAppRuntime();
  if (DESKTOP && !process.env.ROS_NO_BROWSER) openBrowser(`http://localhost:${PORT}`);
  /* 服务成功起来后确认应用内更新，launcher 之后不会再按「启动失败」回滚 */
  setTimeout(() => {
    try {
      if (selfupdate.markDesktopVerified({ dataDir: DATA_DIR })) {
        const r = selfupdate.readJson(path.join(DATA_DIR, selfupdate.APP_UPDATE_RESULT), null);
        console.log('[self-update] app update verified:', r && r.version);
      }
    } catch (e) { /* ignore */ }
  }, 2500).unref?.();
});
for (const dev of devices.values()) { dev.ensureConnection(); pollDevice(dev); }
scheduleUpdateChecks();
setInterval(() => { for (const dev of devices.values()) pollDevice(dev); }, INTERVAL);
/* 拓扑 IP 测速：独立 1 秒定时器。没有任何节点开启时 pollIpRates 内部快速跳过，几乎零开销 */
ipRateTimer = setInterval(() => { pollIpRates().catch(() => {}); }, IP_RATE_INTERVAL);
if (ipRateTimer.unref) ipRateTimer.unref();
setInterval(() => { saveUsage(); saveAllTrends(); }, 15000); // 每 15 秒把流量统计与速率趋势落盘
process.on('SIGINT', () => { saveUsage(true); saveAllTrends(true); for (const d of devices.values()) if (d.api) d.api.close(); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { saveUsage(true); saveAllTrends(true); process.exit(0); });
