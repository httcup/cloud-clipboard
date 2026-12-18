// 云便签 API v2 —— 多页 Markdown 笔记 + 图片
// 路由: /api/<...path>  (catch-all)
//
// KV 结构:
//   n:<name>  => { pages:[{id,title,content,createdAt,updatedAt}], createdAt, updatedAt, pwHash, readOnly, imgIds:[] }
//   i:<id>    => { type, data(base64), createdAt }
//   r:<name>  => 阅读次数(number)

const TTL = 30 * 24 * 3600; // 30 天未更新自动清理
// 永久有效的笔记本名单：这些笔记本及其图片、阅读计数不设 TTL，永不自动清理
// 默认名单写死在代码里；可在管理后台修改，保存到 KV 键 cfg:permanent（JSON 字符串数组，空数组 = 无永久笔记本）
const DEFAULT_PERMANENT = ["xhxh", "8", "9"];
let permCache = { set: null, ts: 0 };
async function getPermanentSet(env) {
  const now = Date.now();
  if (permCache.set && now - permCache.ts < 10_000) return permCache.set;
  let names = DEFAULT_PERMANENT;
  try {
    const stored = await env.NOTES_KV.get("cfg:permanent", "json");
    if (Array.isArray(stored)) names = stored.map((x) => String(x));
  } catch { /* 配置损坏时回退默认名单 */ }
  const set = new Set(names);
  permCache = { set, ts: now };
  return set;
}
async function isPermanent(env, name) {
  return (await getPermanentSet(env)).has(name);
}
const MAX_PAGES = 100;
const MAX_CONTENT = 500_000;   // 单页字符上限
const MAX_IMG = 8 * 1024 * 1024; // 单图 8MB

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    },
  });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getAuth(request) {
  const url = new URL(request.url);
  return request.headers.get("x-note-pw") || url.searchParams.get("pw") || "";
}

async function checkAuth(record, pw) {
  if (!record || !record.pwHash) return true;
  if (!pw) return false;
  return (await sha256(pw)) === record.pwHash;
}

function newId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function normalizePages(pages) {
  if (!Array.isArray(pages)) return null;
  if (pages.length > MAX_PAGES) return null;
  const out = [];
  const now = Date.now();
  for (const p of pages) {
    if (!p || typeof p.content !== "string") return null;
    if (p.content.length > MAX_CONTENT) return null;
    out.push({
      id: typeof p.id === "string" && p.id ? p.id.slice(0, 12) : newId(),
      title: typeof p.title === "string" ? p.title.slice(0, 120) : "",
      content: p.content,
      createdAt: +p.createdAt || now,
      updatedAt: +p.updatedAt || now,
      pinned: !!p.pinned,
    });
  }
  return out;
}

// 回收站：[{id,title,content,createdAt,updatedAt,deletedAt}]
function normalizeTrash(trash) {
  if (!Array.isArray(trash)) return [];
  const now = Date.now();
  return trash
    .filter((t) => t && typeof t.content === "string" && t.content.length <= MAX_CONTENT)
    .filter((t) => now - (+t.deletedAt || now) < TTL * 1000) // 超 30 天的自动清除
    .slice(0, 200)
    .map((t) => ({
      id: typeof t.id === "string" && t.id ? t.id.slice(0, 12) : newId(),
      title: typeof t.title === "string" ? t.title.slice(0, 120) : "",
      content: t.content,
      createdAt: +t.createdAt || now,
      updatedAt: +t.updatedAt || now,
      deletedAt: +t.deletedAt || now,
    }));
}

// 旧版数据迁移：{content} => 单页笔记本
function migrate(raw) {
  if (raw && raw.pages) return raw;
  if (raw && typeof raw.content === "string") {
    const now = Date.now();
    return {
      pages: [{ id: newId(), title: "", content: raw.content, createdAt: now, updatedAt: now }],
      createdAt: now, updatedAt: now, pwHash: raw.pwHash || null, readOnly: !!raw.readOnly, imgIds: [],
    };
  }
  return null;
}

async function getNotebook(env, name) {
  return migrate(await env.NOTES_KV.get("n:" + name, "json"));
}

// ---- 违禁词过滤 ----
// 词库存于 KV 键 "cfg:banned"：纯文本，一行一个词（也兼容逗号/、分隔）。
// 在 Cloudflare 后台 KV 中随时编辑该键即可生效（本模块缓存 60 秒）。
let bannedCache = { list: null, ts: 0 };
async function getBannedWords(env) {
  const now = Date.now();
  if (bannedCache.list && now - bannedCache.ts < 60_000) return bannedCache.list;
  let list = [];
  try {
    const raw = await env.NOTES_KV.get("cfg:banned");
    if (raw) {
      list = raw
        .split(/[\n,，、]+/)
        .map((w) => w.trim())
        .filter(Boolean);
    }
  } catch { /* 词库读取失败时不拦截 */ }
  bannedCache = { list, ts: now };
  return list;
}

function findBanned(text, words) {
  if (!words.length || !text) return null;
  for (const w of words) {
    if (text.toLowerCase().includes(w.toLowerCase())) return w;
  }
  return null;
}

// 返回命中的违禁词（未命中返回 null）
async function checkBanned(env, pages) {
  const words = await getBannedWords(env);
  if (!words.length) return null;
  for (const p of pages) {
    const hit = findBanned((p.title || "") + "\n" + (p.content || ""), words);
    if (hit) return hit;
  }
  return null;
}

async function bumpReads(env, name) {
  const n = (await env.NOTES_KV.get("r:" + name)) || "0";
  const next = parseInt(n, 10) || 0;
  const opts = (await isPermanent(env, name)) ? {} : { expirationTtl: TTL };
  await env.NOTES_KV.put("r:" + name, String(next + 1), opts);
  return next + 1;
}

export async function onRequestGet(context) {
  const { env, request } = context;
  const path = context.params.path || [];
  const [kind, a] = path;

  // GET /api/img/<id> —— 图片
  if (kind === "img" && a) {
    const img = await env.NOTES_KV.get("i:" + a, "json");
    if (!img) return json({ error: "图片不存在或已过期" }, 404);
    const bytes = Uint8Array.from(atob(img.data), (c) => c.charCodeAt(0));
    return new Response(bytes, {
      headers: {
        "content-type": img.type || "image/png",
        "cache-control": "public, max-age=86400",
        "access-control-allow-origin": "*",
      },
    });
  }

  // GET /api/note/<name> —— 读笔记本
  if (kind === "note" && a) {
    const name = decodeURIComponent(a).trim().slice(0, 64);
    const record = await getNotebook(env, name);
    if (!record) return json({ exists: false });
    const ok = await checkAuth(record, getAuth(request));
    if (!ok) return json({ exists: true, locked: true, hasPassword: true });
    const url = new URL(request.url);
    const reads = url.searchParams.has("nocount") ? undefined : await bumpReads(env, name);
    return json({
      exists: true,
      locked: false,
      hasPassword: !!record.pwHash,
      readOnly: !!record.readOnly,
      pages: record.pages,
      trash: normalizeTrash(record.trash),
      meta: { createdAt: record.createdAt, updatedAt: record.updatedAt, imgIds: record.imgIds || [], ...(reads !== undefined ? { reads } : {}) },
    });
  }
  // GET /api/admin/... —— 管理后台
  if (kind === "admin") return adminGet(context, path.slice(1));
  return json({ error: "未知接口" }, 404);
}

export async function onRequestPost(context) {
  const { env, request } = context;
  const path = context.params.path || [];
  const [kind, a] = path;

  // POST /api/img/<name> —— 上传图片（原始二进制，附 x-img-type 头）
  if (kind === "img" && a) {
    const name = decodeURIComponent(a).trim().slice(0, 64);
    const record = await getNotebook(env, name);
    if (record) {
      const ok = await checkAuth(record, getAuth(request));
      if (!ok) return json({ error: "密码错误或缺少密码" }, 403);
    }
    const type = (request.headers.get("x-img-type") || "image/png").slice(0, 60);
    if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) return json({ error: "仅支持 png/jpeg/webp/gif" }, 415);
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return json({ error: "空的图片数据" }, 400);
    if (buf.byteLength > MAX_IMG) return json({ error: "图片超过 8MB 上限" }, 413);
    const id = newId();
    let binary = "";
    const bytes = new Uint8Array(buf);
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    // 永久笔记本的图片不设 TTL（KV 不传 expirationTtl 即永不删除）
    const imgOpts = (await isPermanent(env, name)) ? {} : { expirationTtl: TTL };
    await env.NOTES_KV.put("i:" + id, JSON.stringify({ type, data: btoa(binary), createdAt: Date.now() }), imgOpts);
    return json({ ok: true, id, url: `/api/img/${id}` });
  }

  // POST /api/note/<name> —— 保存笔记本
  if (kind === "note" && a) {
    const name = decodeURIComponent(a).trim().slice(0, 64);
    let body;
    try { body = await request.json(); } catch { return json({ error: "请求体不是合法 JSON" }, 400); }

    const record = await getNotebook(env, name);
    if (record) {
      const ok = await checkAuth(record, body.pw);
      if (!ok) return json({ error: "密码错误或缺少密码" }, 403);
    }
    const pages = normalizePages(body.pages);
    if (pages === null) return json({ error: "pages 数据不合法" }, 400);
    if (pages.length === 0) return json({ error: "至少保留一个页面" }, 400);

    // 违禁词校验（词库：KV 键 cfg:banned）
    const bannedHit = await checkBanned(env, pages);
    if (bannedHit) return json({ error: "保存失败：内容包含违禁词「" + bannedHit + "」，请修改后重试" }, 400);

    const now = Date.now();
    const pwHash = body.password
      ? await sha256(body.password)
      : body.password === "" || body.password === null
        ? null
        : record?.pwHash || null;

    const next = {
      pages,
      trash: normalizeTrash(body.trash || record?.trash),
      createdAt: record?.createdAt || now,
      updatedAt: now,
      pwHash,
      readOnly: !!body.readOnly,
      imgIds: Array.isArray(body.imgIds) ? body.imgIds.slice(0, 500).map(String) : record?.imgIds || [],
    };
    // 白名单笔记本永久有效（不传 expirationTtl，KV 永不删除）
    const putOpts = (await isPermanent(env, name)) ? {} : { expirationTtl: TTL };
    await env.NOTES_KV.put("n:" + name, JSON.stringify(next), putOpts);
    return json({ ok: true, hasPassword: !!pwHash, readOnly: next.readOnly });
  }
  // POST /api/admin/... —— 管理后台
  if (kind === "admin") return adminPost(context, path.slice(1));
  return json({ error: "未知接口" }, 404);
}

export async function onRequestDelete(context) {
  const { env, request } = context;
  const path = context.params.path || [];
  const [kind, a] = path;
  if (kind === "admin") return adminDelete(context, path.slice(1));
  if (kind !== "note" || !a) return json({ error: "未知接口" }, 404);

  const name = decodeURIComponent(a).trim().slice(0, 64);
  const record = await getNotebook(env, name);
  if (record) {
    const ok = await checkAuth(record, getAuth(request));
    if (!ok) return json({ error: "密码错误或缺少密码" }, 403);
    for (const id of record.imgIds || []) await env.NOTES_KV.delete("i:" + id);
  }
  await env.NOTES_KV.delete("n:" + name);
  await env.NOTES_KV.delete("r:" + name);
  return json({ ok: true });
}

// ==================== 管理后台 ====================
// 鉴权：请求头 x-admin-pw 携带「管理员密码的 SHA-256 十六进制摘要」（前端用 WebCrypto 计算），
// 与 KV 键 cfg:admin_hash 中保存的值比对；不在网络上传输明文密码。
// 相关 KV 键：
//   cfg:admin_hash  => 管理员密码的 SHA-256（64 位十六进制）
//   cfg:banned      => 违禁词文本（原有）
//   cfg:permanent   => 永久笔记本名单（JSON 数组；未设置时用 DEFAULT_PERMANENT）

const HEX64_RE = /^[a-f0-9]{64}$/;

async function getAdminHash(env) {
  try {
    const raw = await env.NOTES_KV.get("cfg:admin_hash");
    return raw ? String(raw).trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

// 返回 Response 表示鉴权失败；返回 null 表示通过
async function adminGuard(env, request) {
  const hash = await getAdminHash(env);
  if (!hash) {
    return json({ error: "管理后台尚未初始化：请先设置管理员密码（KV 键 cfg:admin_hash）", initialized: false }, 503);
  }
  const key = (request.headers.get("x-admin-pw") || "").trim().toLowerCase();
  if (!key) return json({ error: "未登录，请输入管理员密码", initialized: true }, 401);
  if (key !== hash) return json({ error: "管理员密码错误", initialized: true }, 401);
  return null;
}

async function listKvKeys(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const res = await env.NOTES_KV.list({ prefix, cursor });
    for (const k of res.keys) keys.push(k);
    cursor = res.list_complete ? null : res.cursor;
  } while (cursor);
  return keys;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const run = async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  };
  const workers = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(run());
  await Promise.all(workers);
  return out;
}

function titleOf(pages) {
  for (const p of pages) {
    if (p.title && p.title.trim()) return p.title.trim().slice(0, 60);
  }
  for (const p of pages) {
    const line = (p.content || "").split("\n").map((s) => s.trim()).find((s) => s && !/^[|\-\s]+$/.test(s));
    if (line) return line.replace(/^#{1,6}\s*/, "").replace(/^>\s*/, "").slice(0, 60);
  }
  return "（空白笔记）";
}

// 切换永久状态后重写该笔记本相关 KV 键的 TTL，使其立即生效：
// 永久 → 不传 expirationTtl；取消永久 → 重新按 30 天 TTL 计时
async function syncPermanentTtl(env, name, permanent) {
  const raw = await env.NOTES_KV.get("n:" + name);
  if (raw === null) return;
  const opts = permanent ? {} : { expirationTtl: TTL };
  await env.NOTES_KV.put("n:" + name, raw, opts);
  const reads = await env.NOTES_KV.get("r:" + name);
  if (reads !== null) await env.NOTES_KV.put("r:" + name, reads, opts);
  try {
    const rec = JSON.parse(raw);
    for (const id of rec.imgIds || []) {
      const img = await env.NOTES_KV.get("i:" + id);
      if (img !== null) await env.NOTES_KV.put("i:" + id, img, opts);
    }
  } catch { /* 旧数据解析失败时跳过图片 */ }
}

async function adminGet(context, rest) {
  const { env, request } = context;
  const [sub, a] = rest;

  // 登录状态探测（无需鉴权）：返回是否已初始化、当前密钥是否正确
  if (sub === "auth") {
    const hash = await getAdminHash(env);
    if (!hash) return json({ ok: false, initialized: false });
    const key = (request.headers.get("x-admin-pw") || "").trim().toLowerCase();
    return json({ ok: !!key && key === hash, initialized: true });
  }

  const denied = await adminGuard(env, request);
  if (denied) return denied;

  // 概览 + 全部笔记本
  if (sub === "notes") {
    const [noteKeys, imgKeys, permSet, bannedWords] = await Promise.all([
      listKvKeys(env, "n:"),
      listKvKeys(env, "i:"),
      getPermanentSet(env),
      getBannedWords(env),
    ]);
    const expMap = new Map(noteKeys.map((k) => [k.name, k.expiration]));
    const notes = (await mapLimit(noteKeys, 8, async (k) => {
      const name = k.name.slice(2);
      const rec = await getNotebook(env, name);
      if (!rec) return null;
      const readsRaw = await env.NOTES_KV.get("r:" + name);
      const pages = rec.pages || [];
      const trash = normalizeTrash(rec.trash);
      let chars = 0;
      for (const p of pages) chars += (p.title || "").length + (p.content || "").length;
      const permanent = permSet.has(name);
      const expSec = expMap.get(k.name);
      return {
        name,
        title: titleOf(pages),
        pages: pages.length,
        chars,
        pinned: pages.filter((p) => p.pinned).length,
        trash: trash.length,
        reads: parseInt(readsRaw || "0", 10) || 0,
        images: Array.isArray(rec.imgIds) ? rec.imgIds.length : 0,
        hasPassword: !!rec.pwHash,
        readOnly: !!rec.readOnly,
        permanent,
        createdAt: rec.createdAt || 0,
        updatedAt: rec.updatedAt || 0,
        expiresAt: permanent ? null : expSec ? expSec * 1000 : (rec.updatedAt || 0) + TTL * 1000,
      };
    })).filter(Boolean);
    notes.sort((x, y) => y.updatedAt - x.updatedAt);
    const stats = {
      notebooks: notes.length,
      pages: notes.reduce((s, n) => s + n.pages, 0),
      chars: notes.reduce((s, n) => s + n.chars, 0),
      reads: notes.reduce((s, n) => s + n.reads, 0),
      images: imgKeys.length,
      trash: notes.reduce((s, n) => s + n.trash, 0),
      permanent: notes.filter((n) => n.permanent).length,
      banned: bannedWords.length,
    };
    return json({ ok: true, notes, stats });
  }

  // 单个笔记本详情（管理员可绕过访问密码查看全部内容）
  if (sub === "note" && a) {
    const name = decodeURIComponent(a).trim().slice(0, 64);
    const rec = await getNotebook(env, name);
    if (!rec) return json({ error: "笔记本不存在或已过期" }, 404);
    const permSet = await getPermanentSet(env);
    const readsRaw = await env.NOTES_KV.get("r:" + name);
    const permanent = permSet.has(name);
    return json({
      ok: true,
      name,
      title: titleOf(rec.pages || []),
      pages: rec.pages || [],
      trash: normalizeTrash(rec.trash),
      reads: parseInt(readsRaw || "0", 10) || 0,
      images: Array.isArray(rec.imgIds) ? rec.imgIds : [],
      hasPassword: !!rec.pwHash,
      readOnly: !!rec.readOnly,
      permanent,
      createdAt: rec.createdAt || 0,
      updatedAt: rec.updatedAt || 0,
      expiresAt: permanent ? null : (rec.updatedAt || 0) + TTL * 1000,
    });
  }

  // 系统配置：违禁词、永久名单
  if (sub === "config") {
    let banned = "";
    try { banned = (await env.NOTES_KV.get("cfg:banned")) || ""; } catch { /* ignore */ }
    let stored = null;
    try {
      const raw = await env.NOTES_KV.get("cfg:permanent", "json");
      if (Array.isArray(raw)) stored = raw.map((x) => String(x));
    } catch { /* ignore */ }
    return json({
      ok: true,
      banned,
      permanent: stored !== null ? stored : DEFAULT_PERMANENT.slice(),
      permanentCustomized: stored !== null,
      defaultPermanent: DEFAULT_PERMANENT.slice(),
    });
  }

  return json({ error: "未知接口" }, 404);
}

async function adminPost(context, rest) {
  const { env, request } = context;
  const [sub, a, action] = rest;
  const denied = await adminGuard(env, request);
  if (denied) return denied;

  let body;
  try { body = await request.json(); } catch { return json({ error: "请求体不是合法 JSON" }, 400); }
  if (!body || typeof body !== "object") return json({ error: "请求体不合法" }, 400);

  // 重置 / 清除指定笔记本的访问密码（body.password 为 null 或空字符串 = 清除密码）
  if (sub === "note" && a && action === "password") {
    if (body.password !== null && typeof body.password !== "string") {
      return json({ error: "password 必须是字符串或 null" }, 400);
    }
    const pw = typeof body.password === "string" ? body.password : "";
    if (pw.length > 128) return json({ error: "访问密码最长 128 位" }, 400);
    const name = decodeURIComponent(a).trim().slice(0, 64);
    const rec = await getNotebook(env, name);
    if (!rec) return json({ error: "笔记本不存在或已过期" }, 404);
    const pwHash = pw ? await sha256(pw) : null;
    const next = {
      pages: rec.pages || [],
      trash: normalizeTrash(rec.trash),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      pwHash,
      readOnly: !!rec.readOnly,
      imgIds: Array.isArray(rec.imgIds) ? rec.imgIds : [],
    };
    // 永久笔记本不设 TTL；普通笔记本重写后重新按 30 天 TTL 计时
    const putOpts = (await isPermanent(env, name)) ? {} : { expirationTtl: TTL };
    await env.NOTES_KV.put("n:" + name, JSON.stringify(next), putOpts);
    return json({ ok: true, name, hasPassword: !!pwHash });
  }

  // 保存违禁词库（纯文本，一行/逗号/顿号分隔）
  if (sub === "banned") {
    if (typeof body.text !== "string") return json({ error: "缺少 text 字段" }, 400);
    if (body.text.length > 100_000) return json({ error: "违禁词文本过长（上限 10 万字符）" }, 400);
    const text = body.text.replace(/\r\n?/g, "\n").trim();
    await env.NOTES_KV.put("cfg:banned", text);
    bannedCache = { list: null, ts: 0 }; // 当前实例立即生效
    const count = text ? text.split(/[\n,，、]+/).map((w) => w.trim()).filter(Boolean).length : 0;
    return json({ ok: true, count, note: "已保存，其余实例最多 60 秒内生效" });
  }

  // 保存永久笔记本名单
  if (sub === "permanent") {
    if (!Array.isArray(body.names)) return json({ error: "names 必须是数组" }, 400);
    if (body.names.length > 500) return json({ error: "名单过长（最多 500 个）" }, 400);
    const names = [];
    for (const raw of body.names) {
      if (typeof raw !== "string") return json({ error: "名单项必须是字符串" }, 400);
      const n = raw.trim().slice(0, 64);
      if (n && !names.includes(n)) names.push(n);
    }
    const oldSet = await getPermanentSet(env);
    await env.NOTES_KV.put("cfg:permanent", JSON.stringify(names));
    permCache = { set: new Set(names), ts: Date.now() };
    const newSet = new Set(names);
    // 让 TTL 变更立即生效
    for (const n of names) if (!oldSet.has(n)) await syncPermanentTtl(env, n, true);
    for (const n of oldSet) if (!newSet.has(n)) await syncPermanentTtl(env, n, false);
    return json({ ok: true, names });
  }

  // 修改管理员密码（body.newKey 为新密码的 SHA-256 十六进制）
  if (sub === "password") {
    const newKey = typeof body.newKey === "string" ? body.newKey.trim().toLowerCase() : "";
    if (!HEX64_RE.test(newKey)) return json({ error: "新密码格式不正确" }, 400);
    const current = await getAdminHash(env);
    if (newKey === current) return json({ error: "新密码不能与当前密码相同" }, 400);
    await env.NOTES_KV.put("cfg:admin_hash", newKey);
    return json({ ok: true });
  }

  return json({ error: "未知接口" }, 404);
}

async function adminDelete(context, rest) {
  const { env, request } = context;
  const [sub, a] = rest;
  const denied = await adminGuard(env, request);
  if (denied) return denied;

  // 彻底删除笔记本（连带全部图片与阅读计数）
  if (sub === "note" && a) {
    const name = decodeURIComponent(a).trim().slice(0, 64);
    const record = await getNotebook(env, name);
    if (record) {
      for (const id of record.imgIds || []) await env.NOTES_KV.delete("i:" + id);
    }
    await env.NOTES_KV.delete("n:" + name);
    await env.NOTES_KV.delete("r:" + name);
    return json({ ok: true, existed: !!record });
  }

  return json({ error: "未知接口" }, 404);
}
