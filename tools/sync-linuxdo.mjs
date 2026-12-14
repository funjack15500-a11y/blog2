import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

// 用法：node tools/sync-linuxdo.mjs
// 作用：把「每日优惠情报」聚合站里 LINUX DO 资源荟萃的网盘资源，整理成资源AI小站能吃的条目，
//       写进 auto-resources.js（前端按标题归并），不影响人工维护的 resource-data.json / manual-resources.js。
// 前置：聚合站服务要活着（默认 http://127.0.0.1:3000），否则读不到最新条目。

const root = path.resolve(import.meta.dirname, "..");
const autoFile = path.join(root, "auto-resources.js");
const endpoint = process.env.AGGREGATOR_URL || "http://127.0.0.1:3000/api/state";
const MAX_KEEP = 420;

const PROVIDER_FIELD = { 夸克网盘: "quark", 百度网盘: "baidu", 阿里云盘: "aliyun" };
const rowKey = (r) => `${r.title}|${r.quark || ""}|${r.baidu || ""}|${r.aliyun || ""}`;
const blankLinks = () => ({ quark: "", baidu: "", aliyun: "" });

// check-links.mjs 验活后写下的失效清单；命中的链接不再输出，只剩失效链接的整行丢弃。
// 同一份分享有「/s/<id>」与「/share/init?surl=<id>」两种写法，按分享 ID 归一化后再比对。
const deadFile = path.join(root, "tools", "dead-links.json");
const shareKey = (url) => {
  const u = String(url || "");
  const quark = u.match(/pan\.quark\.cn\/s\/([A-Za-z0-9]+)/);
  if (quark) return `quark:${quark[1]}`;
  // 百度短链 ID 比 surl 多一个前导 1，去掉后两种写法才能对上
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
const deadLinks = (() => {
  if (!fs.existsSync(deadFile)) return new Set();
  try {
    const data = JSON.parse(fs.readFileSync(deadFile, "utf8"));
    return new Set(Object.keys(data.urls || {}));
  } catch {
    return new Set();
  }
})();
const deadKeys = new Set([...deadLinks].map(shareKey).filter(Boolean));
const isDead = (url) => deadLinks.has(url) || (shareKey(url) && deadKeys.has(shareKey(url)));

// 聚合站里的 publishedAt 是 UTC ISO 串，直接 slice(0,10) 会把凌晨发的帖显示成前一天，
// 这里统一换算成北京时间再取日期。
function cstDate(value) {
  const text = String(value || "");
  const t = Date.parse(text);
  if (!Number.isFinite(t)) return text.slice(0, 10) || "—";
  return new Date(t + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function pickVersion(text) {
  const match = String(text).match(/[更全]\s*[至新]?\s*\d+\s*集/) || String(text).match(/更新\s*\d+\s*集/);
  return match ? match[0].replace(/\s+/g, "") : "—";
}

// 帖子标题里的「卖点词」：画质、字幕、集数进度、附带季、发布标注。
// 用词元（空格/括号切开后逐段）过滤，比一串正则替换干净得多——先前把「杜比视界」拆掉只留「视界」就是正则替换的坑。
const NOISE_TOKEN =
  /^(4k|8k|1080p|720p|2160p|hdr|dv|nf|web|web-dl|sdr|uhd|imax|bluray|蓝光|高清|超清|国语|粤语|国粤|中字|中文字幕|国语中字|中英|中英字幕|简繁|简中|简繁英|官中|双语|字幕|内封|内嵌|内嵌中英双字|内嵌简繁|内封简繁|内封官中|内封中英|内封简繁英|更|更新|更至|更新至|最新|已更新|全集|完结|完结季|纯净收藏版|臻享|臻彩|高码|高码率|60帧|双更|双更臻享|每周五|正式版|加码|重映版|版|修复|易和谐|nsfw|胆小勿看|首更|首播|加长版|加长|持更|全|流媒体|历史|战争|剧情|动作|惊悚|犯罪|悬疑|喜剧|爱情|科幻|奇幻|恐怖|冒险|传记|真人|漫改)$/i;

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };

// 方括号里如果是画质/集数/附带季这类噪音就整段丢掉，如果是片名（【奥德赛】4K）就把括号本身去掉、留住内容
const BRACKET_NOISE = /^(4k|8k|1080p|720p|web|hdr|dv|nf|sdr|uhd|imax|更|更新|中字|中文字幕|双语|内封|简中|简繁|官中|全集|完结|附|含|修复|纯净|收藏|nsfw|易和谐|胆小|首更|首播|加长)\b/i;

function unwrapBrackets(input) {
  return input
    .replace(/【([^】]*)】/g, (match, inner) => (BRACKET_NOISE.test(String(inner).trim()) ? " " : ` ${inner} `))
    .replace(/\[([^\]]*)\]/g, (match, inner) => (BRACKET_NOISE.test(String(inner).trim()) ? " " : ` ${inner} `));
}

function tidyTitle(raw) {
  let title = String(raw || "").replace(/[\u200e\u200f\u00a0]/g, " ").trim();
  title = unwrapBrackets(title)
    .replace(/【/g, " ")
    .replace(/】/g, " ")
    .replace(/「/g, " ")
    .replace(/」/g, " ")
    .replace(/[更全]\s*[至新]?\s*\d+\s*集/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  title = title.replace(/^(教程|课程|资源|影视|动漫|韩剧|韩影|美剧|英剧|日剧|日影|国剧|台剧|港剧|漫剧|短剧|综艺|纪录片|新好看|好剧推荐|高分|推荐|超前点映|点映|抢先看|音轨正常|画质正常|字幕正常|分享个电视剧|分享个电影|分享一部|分享一部电视剧|分享一部电影|好看！|好看!|好看)\s*/, "").trim();
  // 「斗破苍穹·双帝之战 追更的动漫又少一部」这类发帖感想，不是片名
  title = title.replace(/\s*追更的\S*\s*(又|再)?\S*$/, " ").trim();
  // 「《入地眼》主播：甩浪浪 完」这类署名后缀，不是片名的一部分
  title = title.replace(/\s*主播[：:]\s*\S+/g, " ").replace(/\s+|完$/g, " ").trim();
  // 「谷雨 2026 张颂文主演大反派」：主演说明不是片名的一部分，连带后面一起切掉
  title = title.replace(/\s*\S{0,4}主演.*$/g, " ").replace(/\s+/g, " ").trim();
  title = title.replace(/\s*\d+月\d+日(更新)?\s*$/, "").trim();
  title = title.replace(/[（(【「『]+[^）)】」』]*$/, "").trim();
  // 帖子标题常带 emoji 和一大段推广语，只留前面的片名
  title = title.replace(/^\p{Extended_Pictographic}\s*/u, "").trim();
  if (title.length > 18 && title.includes("，")) title = title.split("，")[0].trim();

  // 先把括号统一成空格，再逐个词元过滤噪音
  title = title.replace(/[（）()【】\[\]「」『』]/g, " ").replace(/[｜|/]/g, " ");
  // 集数进度（「第179集」「更至103集」「全8集」「11.07期」）先整段去掉，免得粘在片名后面
  title = title
    .replace(/\p{Extended_Pictographic}/gu, " ")
    .replace(/附[前面]*[0-9一二三四五六七八九十两]+季[全集]*/g, " ")
    .replace(/(?:至|到|更至|更新至|已更新|已更|全|共)?\s*第?\s*\d+\s*集/g, " ")
    .replace(/\d+\.\d+\s*期/g, " ")
    .replace(/(臻享|臻彩|加码|加长|重映|正式|纯净收藏|收藏|修复)版/g, " ")
    .replace(/DV流媒体|流媒体|蓝光原盘REMUX|REMUX/gi, " ")
    .replace(/[，,\s]*[至到]\s*$/g, " ");
  const tokens = title
    .split(/\s+/)
    .map((t) => t.replace(/^[，,、：:·\-—]+|[，,、：:·\-—]+$/g, "").trim())
    .filter(
      (t) =>
        t &&
        !NOISE_TOKEN.test(t) &&
        !/^(杜比|内封|简繁|简中|官中|国粤|英日|中英|双语|高清|超清|Netflix|网飞|泰语|韩语|日语|英语|原声|4k|8k|1080p|720p)/i.test(t) &&
        !/^(动漫|动画|剧集|新剧|影片)$/.test(t) &&
        !/^\p{Script=Hangul}+$/u.test(t) &&
        !/(字幕|音轨|双语|中字)$/.test(t) &&
        !/^附[前面]*[0-9一二三四五六七八九十两]+季/.test(t) &&
        !/^含[0-9\-—~]/.test(t) &&
        !/版$/.test(t)
    );
  title = tokens.join(" ").replace(/\s+/g, " ").trim();
  // 词元过滤后仍可能留下「更至」「最新」这类残缺进度词
  title = title.replace(/(更新|更至|更新至|最新|已更新|已更)\s*/g, " ").replace(/\s+/g, " ").trim();
  title = title.replace(/[，,、：:·\-—]+$/g, "").trim();
  // 「更」「总」这类被切剩的单字也去掉
  title = title.replace(/\s+(更|总|第|集|至|到)$/g, "").replace(/^(更|总|第|集|至|到)\s+/g, "").trim();
  // 「漫剧 漫剧XXX」这种同词重复的前缀压一次
  title = title.replace(/^(漫剧|短剧|剧集)\s+\1/, "$1");

  // 多剧合帖（「A & B 双更」）只留第一部；但第一部太短（「谷雨&玫瑰战争」）就保留完整，
  // 免得只剩个认不出来的半截名字
  const parts = title.split(/\s*[&＆]\s*/);
  title = parts.length > 1 && parts[0].trim().length >= 4 ? parts[0].trim() : parts.join("，");
  title = title.replace(/[，,、]{2,}/g, "，").replace(/^[，,、\s]+|[，,、\s]+$/g, "").trim();
  // 清完只剩画质词/单字的，不是片名
  if (title.replace(/[^\p{L}\p{N}]/gu, "").length < 2) return "";
  return title || String(raw).trim();
}

// 「沧元图3 (2026)」「沧元图 第三季【更至103集】」「沧元图第 第103集」本质是同一部剧，
// 用系列名做归并键：去年份、去集数、去画质尾巴，把「第X季」统一成数字季。
function seriesKey(title) {
  let key = String(title || "")
    .replace(/（\d{4}）|\(\d{4}\)|\d{4}/g, "")
    .replace(/第(十一|十二|一|二|三|四|五|六|七|八|九|十)季/g, (m, cn) => `${CN_NUM[cn]}季`)
    .replace(/最终季|完结季|新季|全集|完结|收藏版|纯净收藏版|收藏/g, "")
    .replace(/[（(【\[].*?[）)】\]]/g, "")
    .replace(/年番\s*([0-9一二三四五六七八九十]+)/g, "")
    .replace(/第?\d+\s*集/g, "")
    .replace(/Ⅱ|II/g, "2")
    .replace(/^(影视|动漫|电影|电视剧|韩剧|韩影|美剧|英剧|日剧|日影|国剧|台剧|港剧|泰剧|漫剧|短剧|综艺|纪录片|美剧|新好看)/, "")
    .replace(/附[前面]*[0-9一二三四五六七八九十两]+季.*$/g, "")
    .replace(/(1080p|720p|2160p|4k|8k|hdr|dv|nf|web|sdr|uhd|hq|imax|中字|中英|双语|字幕|内封|简繁|简中|官中|国语|粤语|臻彩|高码率|高码|纯净收藏版)/gi, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
  // 「傲慢与偏见 prideandprejudice」这种中文名后挂英文副标题的，归并时只看中文部分
  const hanPrefix = key.match(/^\p{Script=Han}[\p{Script=Han}\p{N}]*/u);
  if (hanPrefix && hanPrefix[0].length >= 2 && hanPrefix[0].length < key.length) key = hanPrefix[0];
  key = key.replace(/季$/g, "");
  // 「沧元图3」「牧神记 年番2」这类季数尾巴并到主名下，同一部剧只留一张卡
  key = key.replace(/(?<=\p{Script=Han})\d+$/gu, "");
  return key;
}

function pickType(text) {
  // 「AI恋爱短剧教学」「短剧实战课」这类挂“剧”字的其实是课程，先按课判
  if (/课|教学|教程|训练营|实战|慕课|极客时间|学院|班|考证|备考|网校/.test(text)) return "课程";
  // 英语分级动画、启蒙动画这类是学习资料，不是剧集
  if (/学英语|英语启蒙|分级动画|启蒙动画|英语学习/.test(text)) return "课程";
  // 「某某讲某某 166 集」这种是讲座课，不是剧
  if (/讲/.test(text) && /\d+\s*集/.test(text)) return "课程";
  // 「资源荟萃」不止有剧，还混着课程、电子书、软件包。这些词的标题一律按资料包挡掉，
  // 否则「《运筹术》：…」「1524个无损音效包」会被当成电影塞进列表。
  if (/资源汇总|资源包|音效|素材|字体|壁纸|模板|工具包|工具箱|软件|插件|教程|训练营|集训营|陪跑|变现|获客|跑通|方法论|心法|秘籍|法则|原理|策略|读本|讲义|手册|图鉴|词典|字典|宝典|大全|电子书|PDF|套装|全[两三四五六七八九十\d]+册|[0-9]+\s*册|合集|书单|资料|笔记|案例|报告|研报|清单|试卷|题库|课件|PPT|Vlog|拍摄|剪辑|小学|初中|高中|年级|课本|教材|一本通|剧本|全赛道|作品集|求职|竞争力|完整流程|流程|从0到1|二创|日更|精品动画|开启孩子|智慧人生|零基础|从零|入门课|单词表|打卡循环|声音与硬件|[0-9]+\s*讲|提示词|资产汇总|资产包|攻略|讲谈社|无损音乐|黑胶|演唱会|音乐全集|听书|有声书/.test(text)) return "资料包";
  if (/剧|番|季|集|电影|剧场版|综艺|纪录片|动漫|动画/.test(text)) return "影视";
  return "其他";
}

async function loadState() {
  const res = await fetch(endpoint);
  if (!res.ok) throw new Error(`聚合站返回 HTTP ${res.status}`);
  return res.json();
}

function existingRows() {
  if (!fs.existsSync(autoFile)) return [];
  const text = fs.readFileSync(autoFile, "utf8");
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < 0) return [];
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
}

const state = await loadState();
const netdisk = (state.items || []).filter(
  (item) => item.category === "网盘资源" && Array.isArray(item.share) && item.share.length
);

// 聚合站 /api/state 不带 tags，所以「影视」这个论坛标签靠 ldo-film-ids.json 传过来
// （由分类页快照里的 topic 标签生成），用于把「奥德赛」「心乡迷踪」这类纯电影名认成影视。
const filmIdsFile = path.join("E:\\codex_out\\linux", "data", "ldo-film-ids.json");
let filmIds = new Set();
try {
  if (fs.existsSync(filmIdsFile)) {
    const doc = JSON.parse(fs.readFileSync(filmIdsFile, "utf8"));
    if (Date.now() - fs.statSync(filmIdsFile).mtimeMs < 48 * 60 * 60 * 1000) {
      filmIds = new Set((doc.ids || []).map(String));
    }
  }
} catch (error) {
  console.warn("读取 ldo-film-ids.json 失败：", error.message);
}

// Jina 阅读器开始要 API Key（直连 r.jina.ai 401、直连 linux.do 403），聚合站抓不到 linux.do 时，
// 用浏览器侧抓下来的帖子快照补位：data/ldo-extra.json 由人工/浏览器流程生成，24 小时内有效。
const extraFile = process.env.LDO_EXTRA || path.join("E:\\codex_out\\linux", "data", "ldo-extra.json");
let extraCount = 0;
try {
  if (fs.existsSync(extraFile)) {
    const stamp = fs.statSync(extraFile).mtimeMs;
    if (Date.now() - stamp < 24 * 60 * 60 * 1000) {
      const extra = JSON.parse(fs.readFileSync(extraFile, "utf8"));
      for (const item of extra) {
        if (!Array.isArray(item.share) || !item.share.length) continue;
        netdisk.push(item);
        extraCount++;
      }
    }
  }
} catch (error) {
  console.warn("读取 ldo-extra.json 失败：", error.message);
}

const rows = [];
const seen = new Set();
const indexByKey = new Map();
// 同一部剧同一组链接，之前同步过就会保留旧行；旧行的 updated 是上次抓到的日期，
// 如果这次拿到更新的日期要顶上去，否则会一直卡在第一次收录的那天。
const push = (row) => {
  const key = rowKey(row);
  const prev = indexByKey.get(key);
  if (prev) {
    if (String(row.updated || "") > String(prev.updated || "")) prev.updated = row.updated;
    return false;
  }
  indexByKey.set(key, row);
  seen.add(key);
  rows.push(row);
  return true;
};

// 只收影视/剧集类；课程、付费文章、资料包一律进不来
const KEEP_TYPES = new Set(["影视"]);

// 先保留上几次同步进来的条目，避免它们退出 7 天窗口后从库里消失
let droppedExistingDead = 0;
for (const row of existingRows()) {
  const title = tidyTitle(row.title);
  if (!title) continue;
  const type = String(row.category || "").includes("影视") ? "影视" : pickType(row.title);
  // 老条目也重新判一次：以前漏进来的课程 / 付费文章 / 资料包要清出去
  const recheck = pickType(`${row.title} ${row.version || ""}`);
  if (!KEEP_TYPES.has(type) || /^(课程|资料包)$/.test(recheck)) continue;
  if (title.length <= 10 && /主演|领衔|出品|执导/.test(title)) continue;
  // 「｜动漫｜」这类只有装饰符号的老条目，也要清出去
  if (/^[\p{P}\p{S}\s]*(动漫|动画|影视|剧集|资源|网盘)?[\p{P}\p{S}\s]*$/u.test(title)) continue;
  // 「某某讲某某」是讲座课，不是剧集
  if (/讲/.test(title) && !/[剧番季]/.test(title)) continue;
  if (/^\d{3,4}\s*(短剧|影视|电影|剧集|资源)/.test(title)) continue;
  // 「11.21 国剧 A、B、C」「11月21日短剧日更」这类多剧清单帖，一条顶十几部，会把列表刷成流水账
  if (/^\d{1,2}\.\d{1,2}\s*[^、]*、/.test(title) || /短剧日更/.test(title) || /^\d+(\s+\d+)+$/.test(title)) continue;
  // 历史行也要过验活：判死的链接摘掉，一条活链接都不剩就整行丢弃
  const kept = { ...row };
  let hadLink = false;
  let aliveLink = false;
  for (const field of ["quark", "baidu", "aliyun"]) {
    if (!kept[field]) continue;
    hadLink = true;
    if (isDead(kept[field])) delete kept[field];
    else aliveLink = true;
  }
  if (hadLink && !aliveLink) {
    droppedExistingDead++;
    continue;
  }
  push({ ...kept, title });
}

let added = 0;
const skipped = { 其他网盘: 0, 无链接: 0, 非影视: 0, 无片名: 0, 失效链接: 0 };
const skippedList = [];

for (const item of netdisk) {
  const providers = item.share.filter((s) => PROVIDER_FIELD[s.provider]);
  if (!providers.length) {
    if (item.share.length) skipped.其他网盘++;
    else skipped.无链接++;
    continue;
  }
  const title = tidyTitle(item.title);
  // 「1120短剧」「1113短剧」这类按日期起的汇总帖，没有片名
  if (/^\d{3,4}\s*(短剧|影视|电影|剧集|资源)/.test(title)) {
    skipped.无片名++;
    continue;
  }
  // 多剧清单帖、日期日记帖、纯数字垃圾标题，都不是单部资源
  if (/^\d{1,2}\.\d{1,2}\s*[^、]*、/.test(title) || /短剧日更/.test(title) || /^\d+(\s+\d+)+$/.test(title)) {
    skipped.无片名++;
    continue;
  }
  // 清完只剩画质词的（「iMAX UHD」「NF DV」）不算片名
  if (!title) {
    skipped.无片名++;
    if (process.env.SYNC_DEBUG) skippedList.push(`[空标题] ${item.title}`);
    continue;
  }
  // 「赵本山特别主演 4K高清」这类只有主演没有片名的推广帖，指认不出是哪部剧
  if (title.length <= 10 && /主演|领衔|出品|执导/.test(title) && !/《/.test(item.title)) {
    skipped.无片名++;
    continue;
  }
  // 「｜动漫｜」这种只剩装饰符号+类目词的标题，不是片名
  if (/^[\p{P}\p{S}\s]*(动漫|动画|影视|剧集|资源|网盘)?[\p{P}\p{S}\s]*$/u.test(title)) {
    skipped.无片名++;
    if (process.env.SYNC_DEBUG) skippedList.push(`[无片名] ${item.title}`);
    continue;
  }
  const version = pickVersion(item.title);
  let type = pickType(`${item.title} ${item.drive || ""}`);
  // 论坛帖子自带标签，电影名（如「奥德赛」「心乡迷踪」）标题里没有剧/集字样会被判成「其他」，
  // 带「影视」标签的按标签补回影视；但训练营/教程这类即使挂了影视标签也还是课程。
  const tagFilm = Array.isArray(item.tags) && item.tags.includes("影视");
  const idFilm =
    filmIds.size > 0 && /(?:t\/topic\/|t\/)(\d+)/.test(String(item.link || '')) &&
    filmIds.has(((String(item.link || '').match(/(?:t\/topic\/|t\/)(\d+)/) || [])[1] || ''));
  if ((tagFilm || idFilm) && type === "其他") type = "影视";
  // 「泰森·富里：重量级拳王（2026）NF 4K DV&HDR 内封官中」这类发布向命名，标题里没有剧/集，
  // 但整套压制标签只在影视资源里出现；课程/书单帖即使写了 4K 也会带课件、教程这类词，排除掉。
  const releaseTag = /(内封|官中|简繁|中英双字|中字|DV&?HDR|HDR|REMUX|Blu-?Ray|WEB-?DL|AMZN|NF\s*4K|4K)/i.test(String(item.title || ""));
  const courseTag = /(教程|课程|训练营|讲义|课件|资料包|电子书|书单|PDF|论文|答辩|源码|安装包|全\d+册|全集\d+卷)/.test(String(item.title || ""));
  if (type === "其他" && releaseTag && !courseTag) type = "影视";
  if (!KEEP_TYPES.has(type)) {
    skipped.非影视++;
    if (process.env.SYNC_DEBUG) skippedList.push(`[${type}] ${item.title}`);
    continue;
  }
  const category = `网盘资源 · ${type}`;
  const updated = cstDate(item.publishedAt) || "—";

  for (const share of providers) {
    const field = PROVIDER_FIELD[share.provider];
    // 验活判定失效的链接直接跳过，别再挂到站上
    if (isDead(share.url)) {
      skipped.失效链接++;
      continue;
    }
    const row = { title, version, category, updated, ...blankLinks() };
    row[field] = share.url;
    const existed = indexByKey.has(rowKey(row));
    push(row);
    if (!existed) added++;
  }
}

// 同一个资源常被不同人用不同标题重复发（「现在就出发 第四季」vs「现在就出发 第四季 现在就出发4(2026)11.07期」），
// 按「系列名」归并，取最短的那个标题做展示名，前端再把链接合并成一条。
const bestBySeries = new Map();
for (const row of rows) {
  const key = seriesKey(row.title).replace(/第$/g, "");
  if (!key) continue;
  const prev = bestBySeries.get(key);
  const better =
    !prev ||
    row.title.length < prev.title.length ||
    (row.title.length === prev.title.length && String(row.updated || "") > String(prev.updated || ""));
  if (better) bestBySeries.set(key, row);
}
// 同一部剧的帖子里常有「A」与「A+主演/导演说明」两种写法，短系列名是长系列名的前缀时按短的算。
function prefixMerge(map) {
  const keys = [...map.keys()];
  for (const longKey of keys) {
    if (!map.has(longKey)) continue;
    for (const shortKey of keys) {
      if (shortKey === longKey || shortKey.length < 3) continue;
      if (!longKey.startsWith(shortKey)) continue;
      const shortRow = map.get(shortKey);
      const longRow = map.get(longKey);
      if (!shortRow || !longRow) continue;
      if (shortRow.title.length <= longRow.title.length) {
        map.delete(longKey);
        break;
      }
    }
  }
}
prefixMerge(bestBySeries);

function canonTitle(title) {
  const key = seriesKey(title).replace(/第$/g, "");
  const best = bestBySeries.get(key);
  if (!best) return title;
  return best.title.length <= title.length ? best.title : title;
}

const renamed = rows.map((row) => ({ ...row, title: canonTitle(row.title) }));
const unique = [];
const keys = new Set();
for (const row of renamed) {
  const key = rowKey(row);
  if (keys.has(key)) continue;
  const category = String(row.category || "").includes("网盘资源") ? row.category : `网盘资源 · ${pickType(row.title)}`;
  keys.add(key);
  unique.push({ ...row, category });
}

const sorted = unique
  .sort((a, b) => String(b.updated || "").localeCompare(String(a.updated || "")))
  .slice(0, MAX_KEEP);

const text = `window.AUTO_RESOURCES=${JSON.stringify(sorted)};\n`;
fs.writeFileSync(autoFile, text);
fs.writeFileSync(path.join(root, "dist", "auto-resources.js"), text);

// 浏览器会把 auto-resources.js 缓存住，内容更新了页面还显示旧条目。
// 每次同步在 script 地址上加一个版本参数，强制重新拉取。
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
for (const htmlPath of [path.join(root, "index.html"), path.join(root, "dist", "index.html")]) {
  if (!fs.existsSync(htmlPath)) continue;
  const html = fs.readFileSync(htmlPath, "utf8");
  const patched = html.replace(/(\.\/(?:auto|manual)-resources\.js|\.\/(?:script|style)\.(?:js|css))(\?v=[^"]*)?/g, `$1?v=${stamp}`);
  if (patched !== html) fs.writeFileSync(htmlPath, patched);
}

console.log(
  JSON.stringify(
    {
      聚合站网盘条数: netdisk.length,
      本次新增行: added,
      跳过: skipped,
      历史行剔除失效: droppedExistingDead,
      被过滤样本: process.env.SYNC_DEBUG ? skippedList : undefined,
      文件总行: sorted.length,
      bytes: Buffer.byteLength(text, "utf8"),
    },
    null,
    2
  )
);

try {
  execFileSync(process.execPath, [path.join(root, "tools", "build-updates.mjs")], { cwd: root, stdio: "inherit" });
} catch (error) {
  console.error("生成 updates.json 失败：", error.message);
}
