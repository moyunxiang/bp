// 通过本人的 BiliLens（moyunxiang.com/bilibili，本机服务）搜索教学视频并读取带时间的文字稿，
// 供提炼“对线强弱、清线抢线、前期/中期/后期强弱”使用。和 lane-hero-videos.ts 的区别：
//   - 搜索、取字幕都由 BiliLens 完成（它用本机登录态）；没有字幕的视频由它在本机做语音识别，所以以前因为没字幕跳过的视频也能用。
//   - 本脚本不直接访问B站，也不需要 BILI_COOKIE。
// 原始文字稿只保存在 data/raw/commentary/subtitles/（不进仓库、不公开）；清单写入 data/raw/commentary/bililens-videos.json。
// 低频：两次搜索间隔≥3秒，解析一个接一个；BiliLens 报告B站冷却或搜索出错时立即停止，不重试、不绕过；可断点续跑。
// 用法：
//   tsx scripts/commentary/bililens.ts --topics [--max-topics=30]
//   tsx scripts/commentary/bililens.ts --heroes [--max-videos=200] [--only=吕布,貂蝉] [--no-asr]
// 服务地址：环境变量 BILILENS_URL（默认 http://localhost:8792/api，本机口）。
import { resolve } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { RAW, ROOT, exists, readJson, sleep, writeFileSafe, writeJson } from '../lib/http.ts';
import { buildLaneIndex, laneView } from '../../src/engine/laning.ts';
import { LANES, type Bundle, type Lane, type LaneAspect } from '../../src/types.ts';
import type { HeroVideo } from './hero-guides.ts';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const BASE = (process.env.BILILENS_URL ?? 'http://localhost:8792/api').replace(/\/$/, '');
const CLIENT = 'hok-bp-pipeline';
const MAX_VIDEOS = Number(arg('max-videos') ?? 200);
const MAX_TOPICS = Number(arg('max-topics') ?? 30);
const ONLY = arg('only')?.split(',');
const ALLOW_ASR = !process.argv.includes('--no-asr');
const DIR = resolve(RAW, 'commentary');
const INDEX = resolve(DIR, 'bililens-videos.json');
const MAX_AGE_DAYS = 500;
/** 两次搜索之间的间隔；遇到过风控后续跑时用 --gap=秒 调大（不能小于3秒） */
const SEARCH_GAP_MS = Math.max(3, Number(process.argv.find((a) => a.startsWith('--gap='))?.slice(6) ?? 3)) * 1000;
const PARSE_TIMEOUT_MS = 20 * 60 * 1000;

const LANE_WORDS = /对线|抢线|线权|压制|抗压|对位|单杀|前期|开局/;
const POWER_WORDS = /强势期|后期|中期|前期|节奏|发育|成型/;
const KEYWORD = /教学|教程|教你|复盘|保姆|技巧|攻略|细节|玩法|克制|针对|思路|进阶|国服|打法|怎么玩|如何|对线|抢线|线权|压制|抗压|对位|单杀|前期|后期|强势期|开局|节奏/;
const NOISE = /万象棋|自走棋|模拟战|王者荣耀世界|王者世界|AOV|传说对决|直播回放|录播|鬼畜|翻唱|手书|同人|cos|CG|皮肤(?!.*教学)|海报|语音|台词|性格|颜值|集锦|名场面/i;
const WANT: Record<Lane, { aspects: LaneAspect[][]; query: string } | null> = {
  1: { aspects: [['lane', 'early']], query: '对抗路 对线' },
  2: null,
  3: { aspects: [['lane', 'early'], ['clear']], query: '中路 对线 抢线' },
  4: { aspects: [['lane', 'early', 'duo']], query: '射手 对线' },
  5: { aspects: [['clear'], ['duo', 'lane']], query: '辅助 开局 抢线 对线' },
};
/** 专题搜索：前期/后期强弱盘点，以及说法最少的几类对线 */
const TOPIC_QUERIES: string[] = [
  '王者荣耀 前期强势英雄 盘点',
  '王者荣耀 后期英雄 盘点',
  '王者荣耀 大后期 最强 英雄',
  '王者荣耀 英雄强势期 讲解',
  '王者荣耀 射手 强势期 前期 后期',
  '王者荣耀 打野 前期强势 后期',
  '王者荣耀 法师 前期 后期 强度',
  '王者荣耀 对抗路 前期强势 后期乏力',
  '王者荣耀 辅助 前期 后期 强度',
  '王者荣耀 辅助 对线 强度',
  '王者荣耀 辅助 开局 抢线',
  '王者荣耀 中路 清线 抢线 强度',
  '王者荣耀 对抗路 对线 强度 排行',
  '王者荣耀 射辅 组合 对线',
  '王者荣耀 发育路 对线 强度 排行',
];
const TOPIC_TITLE = /前期|后期|强势期|对线|抢线|线权|射辅|清线/;

export interface BlVideo extends HeroVideo {
  /** 文字稿来源：cc=UP主字幕，ai=B站AI字幕，asr=BiliLens在本机做的语音识别 */
  source: 'cc' | 'ai' | 'asr';
}
interface Index {
  heroes: Record<string, BlVideo[] | boolean>;
  topics: BlVideo[];
  topicQueriesDone: string[];
}

class Stop extends Error {}

/** BiliLens 连B站时偶发的网络错误（不是风控）：等几秒重试，最多两次；其他错误一律停下 */
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce<T>(path, init);
    } catch (e) {
      if (!(e instanceof Stop) || attempt >= 2 || !/网络错误|ConnectError|ReadTimeout|ConnectTimeout/.test(e.message)) throw e;
      await sleep(6000 * (attempt + 1));
    }
  }
}

async function callOnce<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...init, headers: { 'X-Client-Id': CLIENT, 'Content-Type': 'application/json', ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(60000) });
  } catch (e) {
    throw new Stop(`连不上 BiliLens（${BASE}）：${(e as Error).message}`);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* 非JSON */
  }
  if (!res.ok) throw new Stop(`BiliLens 返回 ${res.status}：${String((body as { detail?: unknown })?.detail ?? text).slice(0, 120)}`);
  return body as T;
}

async function ensureReady() {
  const h = await call<{ ok: boolean; role: string; bili?: { has_login: boolean; cooldown_seconds: number; cooldown_reason: string } }>('/health');
  if (!h.ok || !h.bili) throw new Stop('BiliLens 未就绪（需要口令或服务异常）');
  if (!h.bili.has_login) throw new Stop('BiliLens 没有B站登录态，取不到字幕（在 BiliLens 项目里运行 make login-browser）');
  if (h.bili.cooldown_seconds > 0) throw new Stop(`BiliLens 正在冷却（${h.bili.cooldown_reason}，还要 ${Math.ceil(h.bili.cooldown_seconds)} 秒）`);
}

interface SearchItem {
  bvid: string;
  aid: number;
  title: string;
  author: string;
  mid: number;
  play: number;
  duration: number;
  pubdate: number;
}
let lastSearch = 0;
async function search(keyword: string): Promise<SearchItem[]> {
  const wait = lastSearch + SEARCH_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastSearch = Date.now();
  const data = await call<{ items: SearchItem[] }>(`/search/videos?keyword=${encodeURIComponent(keyword)}&order=totalrank&page=1&page_size=50`);
  return data.items ?? [];
}

const strip = (s: string) => s.replace(/<[^>]+>/g, '');
const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function toVideo(v: SearchItem, query: string, score: number): Omit<BlVideo, 'source'> {
  return {
    bvid: v.bvid,
    aid: v.aid,
    title: strip(v.title ?? ''),
    uploader: v.author,
    mid: v.mid,
    play: v.play,
    pubdate: new Date(v.pubdate * 1000).toISOString().slice(0, 10),
    seconds: v.duration,
    url: `https://www.bilibili.com/video/${v.bvid}`,
    query,
    score: Math.round(score * 100) / 100,
  };
}

function usable(v: SearchItem, minPlay: number) {
  const cutoff = Date.now() / 1000 - MAX_AGE_DAYS * 86400;
  const title = strip(v.title ?? '');
  return !!v.bvid && v.duration >= 90 && v.duration <= 40 * 60 && v.pubdate >= cutoff && (v.play ?? 0) >= minPlay && !NOISE.test(title) && !NOISE.test(v.author ?? '');
}
const baseScore = (v: SearchItem) => Math.log10(Math.max(v.play, 1)) - (1.2 * (Date.now() / 1000 - v.pubdate)) / (365 * 86400);

/**
 * 让 BiliLens 解析一个视频并把文字稿存成本地字幕文件。
 * 返回文字稿来源；null 表示没有可用的文字稿（不算错误）。
 * mustMention：文字稿里至少要出现其中一个词（防止拿到别的视频的字幕），为空则不检查。
 */
async function transcript(v: Omit<BlVideo, 'source'>, mustMention: string[]): Promise<BlVideo['source'] | null> {
  const { jobs } = await call<{ jobs: { id: string }[] }>('/parse', { method: 'POST', body: JSON.stringify({ items: [{ bvid: v.bvid }], allow_asr: ALLOW_ASR }) });
  const id = jobs?.[0]?.id;
  if (!id) return null;
  const started = Date.now();
  for (;;) {
    await sleep(2000);
    const job = await call<{ status: string; message: string; error: string }>(`/jobs/${id}`);
    if (job.status === 'succeeded') break;
    if (job.status === 'failed' || job.status === 'canceled') {
      const why = job.error || job.message;
      // B站风控或登录失效：停下来，不继续请求
      if (/风控|冷却|验证|412|登录/.test(why)) throw new Stop(`解析 ${v.bvid} 时 BiliLens 报告：${why.slice(0, 80)}`);
      console.log(`  解析失败，跳过 ${v.bvid}（${why.slice(0, 60)}）`);
      return null;
    }
    if (Date.now() - started > PARSE_TIMEOUT_MS) {
      await call(`/jobs/${id}/cancel`, { method: 'POST' }).catch(() => null);
      console.log(`  解析超时，跳过 ${v.bvid}`);
      return null;
    }
  }
  const data = await call<{ parsed: boolean; video?: { transcript_source: BlVideo['source'] }; segments?: { start: number; text: string }[] }>(`/videos/${v.bvid}`);
  const lines = (data.segments ?? []).filter((s) => s.text?.trim());
  if (!data.parsed || lines.length < 15) return null;
  const all = lines.map((l) => l.text).join('');
  if (mustMention.length && !mustMention.some((w) => all.includes(w))) {
    console.log(`  文字稿里没有出现英雄名，可能不是这个视频的内容，跳过 ${v.bvid}`);
    return null;
  }
  const source = data.video?.transcript_source ?? 'ai';
  const text = lines.map((l) => `${fmt(l.start)} ${l.text.replace(/\s+/g, ' ').trim()}`).join('\n');
  await writeFileSafe(resolve(DIR, 'subtitles', `${v.bvid}.txt`), `# ${v.title}\n# UP主：${v.uploader}  发布：${v.pubdate}  播放：${v.play}  链接：${v.url}  文字稿：BiliLens/${source}\n\n${text}\n`);
  return source;
}

async function loadIndex(): Promise<Index> {
  const index: Partial<Index> = (await exists(INDEX)) ? await readJson(INDEX) : {};
  return { heroes: index.heroes ?? {}, topics: index.topics ?? [], topicQueriesDone: index.topicQueriesDone ?? [] };
}
const haveSubtitles = async () => new Set((await readdir(resolve(DIR, 'subtitles'))).filter((f) => f.endsWith('.txt')).map((f) => f.replace('.txt', '')));

async function topics(index: Index) {
  const have = await haveSubtitles();
  const heroNames = (await readJson<Bundle>(resolve(ROOT, 'public/data/bundle.json'))).heroes.map((h) => h.name.replace(/[（(].*$/, '')).filter((n) => n.length >= 2);
  let saved = 0;
  for (const q of TOPIC_QUERIES) {
    if (index.topicQueriesDone.includes(q) || index.topics.length >= MAX_TOPICS) continue;
    const cands = (await search(q))
      .filter((v) => usable(v, 5000) && v.duration >= 150 && TOPIC_TITLE.test(strip(v.title)) && !have.has(v.bvid))
      .map((v) => toVideo(v, q, baseScore(v)))
      .sort((a, b) => b.score - a.score);
    const picked: string[] = [];
    for (const v of cands.slice(0, 4)) {
      if (index.topics.length >= MAX_TOPICS) break;
      // 同一位UP主的专题最多两个
      if (index.topics.filter((t) => t.mid === v.mid).length >= 2) continue;
      const source = await transcript(v, []);
      if (!source) continue;
      // 专题视频要讲到多个英雄：文字稿里出现的英雄名少于4个的不要
      const body = await readFile(resolve(DIR, 'subtitles', `${v.bvid}.txt`), 'utf-8');
      if (heroNames.filter((n) => body.includes(n)).length < 4) {
        console.log(`  讲到的英雄太少，不当专题用 ${v.bvid}《${v.title.slice(0, 20)}》`);
        have.add(v.bvid);
        continue;
      }
      index.topics.push({ ...v, source });
      have.add(v.bvid);
      picked.push(`${v.uploader}《${v.title.slice(0, 18)}》[${source}]`);
      saved++;
    }
    index.topicQueriesDone.push(q);
    await writeJson(INDEX, index);
    console.log(`专题「${q}」：候选 ${cands.length}，新文字稿 ${picked.length}${picked.length ? `（${picked.join('、')}）` : ''}`);
  }
  console.log(`专题视频：本次新保存 ${saved} 个，累计 ${index.topics.length} 个`);
}

async function heroes(index: Index) {
  const bundle = await readJson<Bundle>(resolve(ROOT, 'public/data/bundle.json'));
  const { aliases } = await readJson<{ aliases: Record<string, string[]> }>(resolve(ROOT, 'data/curated/aliases.json'));
  const ix = buildLaneIndex(bundle.laning ?? null);
  const have = await haveSubtitles();
  const known = (id: number, aspects: LaneAspect[], lane: Lane | null) =>
    aspects.some((a) => {
      const v = laneView(ix, id, a, lane);
      return v && v.level !== 'mixed';
    });
  const todo = bundle.heroes
    .filter((h) => !h.isLimited && (!ONLY || ONLY.includes(h.name)))
    .map((h) => ({
      hero: h,
      lanes: LANES.filter((l) => h.lanes[l - 1] >= 0.3 && WANT[l] && WANT[l]!.aspects.some((as) => !known(h.id, as, l))),
      power: (['early', 'mid', 'late'] as LaneAspect[]).filter((a) => !known(h.id, [a], null)),
    }))
    .filter((x) => x.lanes.length || x.power.length)
    // 对线说法缺得多的排前面
    .sort((a, b) => b.lanes.length - a.lanes.length);
  console.log(`还缺说法的英雄 ${todo.length} 个（其中缺对线说法的 ${todo.filter((x) => x.lanes.length).length} 个）`);

  let saved = 0;
  const bySource: Record<string, number> = {};
  for (const { hero: h, lanes } of todo) {
    if (index.heroes[`${h.id}:done`]) continue;
    if (saved >= MAX_VIDEOS) break;
    const base = h.name.replace(/[（(].*$/, '');
    const names = [...new Set([h.name, base, ...(aliases[h.name] ?? []).filter((a) => a.length >= 2)])];
    const otherNames = bundle.heroes.map((x) => x.name.replace(/[（(].*$/, '')).filter((n) => n !== base && n.length >= 2 && !base.includes(n));
    // 每个英雄最多两次搜索：缺对线说法的先搜那一路的对线，再搜强势期
    const queries = [...lanes.slice(0, 1).map((l) => `王者荣耀 ${base} ${WANT[l]!.query}`), `王者荣耀 ${base} 教学 强势期 前期 后期`];
    const found = new Map<string, Omit<BlVideo, 'source'>>();
    for (const q of queries)
      for (const v of await search(q)) {
        if (found.has(v.bvid) || have.has(v.bvid) || !usable(v, 2000)) continue;
        const title = strip(v.title ?? '');
        // 先去掉标题里其他英雄的全名，避免“鲁班”匹配到“鲁班大师”的视频
        const own = otherNames.reduce((t, n) => t.split(n).join(' '), title);
        if (!names.some((n) => own.includes(n)) || !KEYWORD.test(title)) continue;
        // 标题里还有别的英雄并且排在前面时（如“孙尚香教学：如何对线墨子”），视频的主角是那个英雄，不能算到这个英雄头上
        const at = Math.min(...names.map((n) => title.indexOf(n)).filter((i) => i >= 0));
        if (otherNames.some((n) => title.indexOf(n) >= 0 && title.indexOf(n) < at)) continue;
        found.set(v.bvid, toVideo(v, q, baseScore(v) + (LANE_WORDS.test(title) ? 2 : 0) + (POWER_WORDS.test(title) ? 1 : 0)));
      }
    const cands = [...found.values()].sort((a, b) => b.score - a.score);
    const want = lanes.length ? 2 : 1;
    const picked: BlVideo[] = [];
    const uploaders = new Set<number>();
    let attempts = 0;
    // 单字英雄名在自动字幕里常被识别成别的字，不做“文字稿里要出现英雄名”的检查
    const mention = base.length >= 2 ? names : [];
    for (const v of cands) {
      if (picked.length >= want || attempts >= want + 2) break;
      if (uploaders.has(v.mid)) continue;
      attempts++;
      const source = await transcript(v, mention);
      if (!source) continue;
      picked.push({ ...v, source });
      uploaders.add(v.mid);
      have.add(v.bvid);
      saved++;
      bySource[source] = (bySource[source] ?? 0) + 1;
    }
    const before = index.heroes[h.id];
    index.heroes[h.id] = [...(Array.isArray(before) ? before : []), ...picked];
    index.heroes[`${h.id}:done`] = true;
    await writeJson(INDEX, index);
    console.log(`${h.name}：候选 ${cands.length}，新文字稿 ${picked.length}${picked.length ? `（${picked.map((p) => `${p.uploader}《${p.title.slice(0, 18)}》[${p.source}]`).join('、')}）` : ''}`);
  }
  console.log(`按英雄：本次新保存 ${saved} 个（${Object.entries(bySource).map(([k, n]) => `${k} ${n}`).join('、') || '无'}）；已处理 ${todo.filter((x) => index.heroes[`${x.hero.id}:done`]).length}/${todo.length} 个英雄`);
}

async function main() {
  const mode = process.argv.includes('--topics') ? 'topics' : process.argv.includes('--heroes') ? 'heroes' : null;
  if (!mode) {
    console.log('用法：tsx scripts/commentary/bililens.ts --topics | --heroes [--max-videos=200] [--only=吕布,貂蝉] [--no-asr]');
    process.exit(2);
  }
  const index = await loadIndex();
  try {
    await ensureReady();
    if (mode === 'topics') await topics(index);
    else await heroes(index);
  } catch (e) {
    if (e instanceof Stop) console.log(`已停止：${e.message}。本次不再继续请求，之后可以原样重跑续上。`);
    else throw e;
  } finally {
    await writeJson(INDEX, index);
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
