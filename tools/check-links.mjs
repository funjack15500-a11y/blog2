// 网盘链接验活：夸克/百度/阿里云三家精确判定，其余网盘跳过。
// 一条链接要连续两次判为失效才算「确认失效」，确认后写进 dead-links.json，
// 同步脚本按这份清单跳过，manual 层则直接从文件里删掉。
// 用法：
//   node tools/check-links.mjs              # 只体检、只更新缓存和清单
//   node tools/check-links.mjs --apply      # 体检 + 清理 manual-resources.js
//   node tools/check-links.mjs --max=300    # 本次最多新检 300 条
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
const statusFile = path.join(root, "tools", "link-status.json");
const deadFile = path.join(root, "tools", "dead-links.json");
const reportFile = path.join(root, "link-check-report.json");
const manualFile = path.join(root, "manual-resources.js");
const manualBackup = path.join(root, "tools", "manual-resources.before-link-check.js");

const apply = process.argv.includes("--apply");
const maxChecks = Number(process.argv.find((v) => v.startsWith("--max="))?.split("=")[1] || 400);
const concurrency = Number(process.argv.find((v) => v.startsWith("--concurrency="))?.split("=")[1] || 6);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DAY = 86400000;
const FRESH = { ok: 3 * DAY, dead: 7 * DAY, unknown: 1 * DAY };

function loadLayer(file, key) {
  if (!fs.existsSync(file)) return [];
  const ctx = { window: {} };
  vm.createContext(ctx);
  try {
    vm.runInContext(fs.readFileSync(file, "utf8"), ctx);
  } catch (err) {
    console.warn(`读取 ${path.basename(file)} 失败：${err.message}`);
    return [];
  }
  return Array.isArray(ctx.window[key]) ? ctx.window[key] : [];
}

function platform(url) {
  if (/pan\.quark\.cn/.test(url)) return "quark";
  if (/pan\.baidu\.com/.test(url)) return "baidu";
  if (/(aliyundrive|alipan)\.com/.test(url)) return "aliyun";
  if (/pan\.xunlei\.com/.test(url)) return "xunlei";
  return "other";
}

const shareId = (url) => (url.match(/\/s\/([A-Za-z0-9]+)/) || [])[1] || "";

// 同一份分享常有两种等价写法：「/s/<id>」和「/share/init?surl=<id>」。
// 按「平台:分享ID」归一化，任何一种形式被判死，另一种形式一起算失效。
const shareKey = (url) => {
  const u = String(url || "");
  const quark = u.match(/pan\.quark\.cn\/s\/([A-Za-z0-9]+)/);
  if (quark) return `quark:${quark[1]}`;
  // 百度的短链 ID 比 surl 多一个前导 1（/s/1RkKk... 对 share/init?surl=RkKk...），去掉后再比
  const baiduKey = (id) => {
    const s = String(id || "");
    return s.length > 20 && s.startsWith("1") ? s.slice(1) : s;
  };
  const baiduShort = u.match(/pan\.baidu\.com\/s\/([A-Za-z0-9_-]+)/);
  if (baiduShort) return `baidu:${baiduKey(baiduShort[1])}`;
  const baiduInit = u.match(/pan\.baidu\.com\/share\/init\?surl=([A-Za-z0-9_-]+)/);
  if (baiduInit) return `baidu:${baiduKey(baiduInit[1])}`;
  const aliyun = u.match(/(?:aliyundrive|alipan)\.com\/s\/([A-Za-z0-9]+)/);
  if (aliyun) return `aliyun:${aliyun[1]}`;
  return "";
};

async function checkQuark(url) {
  const id = shareId(url);
  if (!id) return { state: "unknown", reason: "解析不到分享 ID" };
  const res = await fetch("https://drive-pc.quark.cn/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", "user-agent": UA, referer: "https://pan.quark.cn/" },
    body: JSON.stringify({ pwd_id: id, passcode: "" })
  });
  const json = await res.json().catch(() => ({}));
  if (json.code === 0) {
    const expiredAt = Number(json.data?.expired_at || 0);
    if (expiredAt && expiredAt < Date.now()) return { state: "dead", reason: "分享已过期" };
    return { state: "ok", reason: "在线" };
  }
  const message = String(json.message || "");
  // 41006 分享不存在 / 41012 好友已取消分享 / 41004 提取码错误（这类链接对访客等于失效）
  if ([41004, 41006, 41012].includes(json.code) || /不存在|已取消|失效|过期/.test(message)) {
    return { state: "dead", reason: `${json.code} ${message}`.trim() };
  }
  return { state: "unknown", reason: `code=${json.code} ${message}`.trim() };
}

// 百度正常页面里也内嵌了「链接不存在」这类通用模板文案，不能只看文字；
// 有 yunData / file_list 就是真页面，只有 4xx 或「没有 yunData 且带失效文案」才算失效。
async function checkBaidu(url) {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
    headers: { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9" }
  });
  if ([404, 410].includes(res.status)) return { state: "dead", reason: `HTTP ${res.status}` };
  const body = (await res.text()).slice(0, 400000);
  const realPage = /yunData|file_list/.test(body);
  if (realPage) return { state: "ok", reason: `HTTP ${res.status}` };
  if (/分享的文件已经被取消|你访问的页面不存在|分享已过期|该分享已被取消/.test(body)) {
    return { state: "dead", reason: "页面提示失效" };
  }
  if (res.status === 429 || res.status >= 500) return { state: "unknown", reason: `服务异常 HTTP ${res.status}` };
  return { state: "unknown", reason: `HTTP ${res.status} 无法确认` };
}

async function checkAliyun(url) {
  const id = shareId(url);
  if (!id) return { state: "unknown", reason: "解析不到分享 ID" };
  const res = await fetch("https://api.aliyundrive.com/adrive/v3/share_link/get_share_by_anonymous", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ share_id: id })
  });
  const json = await res.json().catch(() => ({}));
  if (json.code === "NotFound.ShareLink" || /NotFound/i.test(String(json.code || ""))) {
    return { state: "dead", reason: "分享不存在" };
  }
  if (json.share_id || json.file_count !== undefined) {
    if (json.expired) return { state: "dead", reason: "分享已过期" };
    return { state: "ok", reason: "在线" };
  }
  return { state: "unknown", reason: `HTTP ${res.status} ${String(json.code || "")}`.trim() };
}

const CHECKERS = { quark: checkQuark, baidu: checkBaidu, aliyun: checkAliyun };

async function checkOnce(url, plat) {
  const checker = CHECKERS[plat];
  if (!checker) return { state: "unknown", reason: "该网盘暂不支持验活" };
  try {
    return await checker(url);
  } catch (err) {
    const reason = err.name === "TimeoutError" || err.name === "AbortError" ? "请求超时" : err.message;
    return { state: "unknown", reason };
  }
}

// 判死要复核：两次都失效才算确认，单次失败只记一次 fail。
async function check(url, plat) {
  const first = await checkOnce(url, plat);
  if (first.state !== "dead") return first;
  await new Promise((r) => setTimeout(r, 1200));
  const second = await checkOnce(url, plat);
  if (second.state === "dead") return { state: "dead", reason: second.reason, confirmed: true };
  if (second.state === "ok") return { state: "ok", reason: "复核在线" };
  return { state: "unknown", reason: `首次判失效后复核未通过：${second.reason}` };
}

const auto = loadLayer(path.join(root, "auto-resources.js"), "AUTO_RESOURCES");
const manual = loadLayer(manualFile, "MANUAL_RESOURCES");
const manualUrls = new Set();
for (const row of manual) for (const key of ["quark", "baidu", "aliyun"]) if (row[key]) manualUrls.add(row[key]);

const allUrls = new Set(manualUrls);
for (const row of auto) for (const key of ["quark", "baidu", "aliyun"]) if (row[key]) allUrls.add(row[key]);

// 站上已经不再展示、但聚合站还会继续吐出来的链接也要体检，
// 否则本轮删掉的死链会在下次同步时被重新放回站上。
try {
  const res = await fetch("http://127.0.0.1:3000/api/state", { signal: AbortSignal.timeout(8000) });
  const state = await res.json();
  let merged = 0;
  for (const item of state.items || []) {
    for (const share of Array.isArray(item.share) ? item.share : []) {
      if (!["quark", "baidu", "aliyun"].includes(platform(share.url))) continue;
      if (allUrls.has(share.url)) continue;
      allUrls.add(share.url);
      merged++;
    }
  }
  console.log(`并入聚合站链接池：新增 ${merged} 条，合计 ${allUrls.size} 条`);
} catch (error) {
  console.warn(`读取聚合站状态失败，本次只检查站内链接：${error.message}`);
}

const cache = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : {};
const now = Date.now();

const pending = [...allUrls]
  .filter((url) => {
    const hit = cache[url];
    if (!hit) return true;
    const age = now - Date.parse(hit.at || 0);
    const limit = FRESH[hit.state] || DAY;
    return !(age >= 0 && age < limit);
  })
  .sort((a, b) => (Date.parse(cache[a]?.at || 0) || 0) - (Date.parse(cache[b]?.at || 0) || 0))
  .slice(0, Math.max(0, maxChecks));

console.log(`链接总数 ${allUrls.size}，本次计划复检 ${pending.length} 条`);

let cursor = 0;
let done = 0;
const fresh = {};
async function worker() {
  while (true) {
    const index = cursor++;
    if (index >= pending.length) return;
    const url = pending[index];
    const plat = platform(url);
    const result = await check(url, plat);
    cache[url] = { state: result.state, reason: result.reason, at: new Date().toISOString(), confirmed: Boolean(result.confirmed), platform: plat };
    fresh[url] = cache[url];
    done++;
    if (done % 20 === 0 || done === pending.length) {
      const dead = Object.values(fresh).filter((v) => v.state === "dead").length;
      console.log(`[${done}/${pending.length}] 本轮失效 ${dead}`);
    }
    await new Promise((r) => setTimeout(r, 120 + Math.random() * 160));
  }
}

await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));

const dead = {};
for (const [url, info] of Object.entries(cache)) {
  // 已确认失效的链接即使已经从资源里删掉也保留判定，避免下次同步又被当成好链接放回来
  if (info.state === "dead") dead[url] = { platform: info.platform, reason: info.reason, since: String(info.at).slice(0, 10) };
}
// 等价形式传染：同一份分享只要有任一写法确认失效，其它写法一并判死
const deadKeys = new Map();
for (const [url, info] of Object.entries(dead)) {
  const key = shareKey(url);
  if (key) deadKeys.set(key, info);
}
if (deadKeys.size) {
  for (const url of allUrls) {
    if (dead[url]) continue;
    const info = deadKeys.get(shareKey(url));
    if (!info) continue;
    dead[url] = { platform: platform(url), reason: `同一分享已失效（${info.reason}）`, since: info.since };
  }
}
// 已经从资源里消失的缓存顺手清掉，避免文件越滚越大；失效判定保留 30 天
for (const url of Object.keys(cache)) {
  if (allUrls.has(url)) continue;
  const age = Date.now() - (Date.parse(cache[url]?.at || 0) || 0);
  if (cache[url]?.state !== "dead" || age > 30 * DAY) delete cache[url];
}

fs.writeFileSync(statusFile, JSON.stringify(cache, null, 2));
fs.writeFileSync(deadFile, JSON.stringify({ generatedAt: new Date().toISOString(), total: Object.keys(dead).length, urls: dead }, null, 2));

const summary = {
  checkedAt: new Date().toISOString(),
  apply,
  checkedThisRun: pending.length,
  totalLinks: allUrls.size,
  deadTotal: Object.keys(dead).length,
  deadThisRun: Object.values(fresh).filter((v) => v.state === "dead").length,
  unknownThisRun: Object.values(fresh).filter((v) => v.state === "unknown").length,
  unchecked: allUrls.size - Object.keys(cache).length
};

let removedLinks = 0;
let removedRows = 0;
if (apply && Object.keys(dead).length) {
  const alive = (url) => !dead[url];
  const cleaned = [];
  for (const row of manual) {
    const next = { ...row };
    for (const key of ["quark", "baidu", "aliyun"]) {
      if (next[key] && !alive(next[key])) {
        next[key] = "";
        removedLinks++;
      }
    }
    if (!next.quark && !next.baidu && !next.aliyun) {
      removedRows++;
      continue;
    }
    cleaned.push(next);
  }
  if (removedLinks) {
    if (!fs.existsSync(manualBackup)) fs.copyFileSync(manualFile, manualBackup);
    const lines = cleaned.map((row) => {
      const fields = [];
      for (const key of ["title", "version", "category", "updated", "priority", "quark", "baidu", "aliyun"]) {
        if (row[key] === undefined || row[key] === "") continue;
        fields.push(`${key}:${JSON.stringify(row[key])}`);
      }
      return `  {${fields.join(",")}}`;
    });
    fs.writeFileSync(manualFile, `window.MANUAL_RESOURCES=[\n${lines.join(",\n")}\n];\n`);
    fs.copyFileSync(manualFile, path.join(root, "dist", "manual-resources.js"));
  }
}
summary.manualRemovedLinks = removedLinks;
summary.manualRemovedRows = removedRows;

fs.writeFileSync(reportFile, JSON.stringify({ summary, dead }, null, 2));
console.log(JSON.stringify(summary, null, 2));
