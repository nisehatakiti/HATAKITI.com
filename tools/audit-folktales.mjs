#!/usr/bin/env node
// Audit canonical folktale records in data/folktales against the live
// snapshot in site-export/, and classify each one for import.
//
// Usage: node tools/audit-folktales.mjs [--json out.json]
//
// A "canonical record" is a standalone JSON file holding one record with
// schema_version + record_id (batch/index files and hubs/ are excluded:
// they are research work files, not publishable records).

import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data', 'folktales');
const LIVE = join(ROOT, 'site-export', 'folktale');

const walk = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const norm = (s) => String(s || '').replace(/[\s・「」『』（）()、。　]/g, '');
const text = (h) => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/g, ' ').replace(/\s+/g, '');
const len = (s) => String(s || '').replace(/\s/g, '').length;

// ---- manual verdicts (data/folktales/review/*.json, later files win)
const REVIEW = join(DATA, 'review');
const OVERRIDES = {};
try {
  for (const f of readdirSync(REVIEW).filter((n) => n.endsWith('.json')).sort()) {
    Object.assign(OVERRIDES, JSON.parse(readFileSync(join(REVIEW, f), 'utf8')).overrides || {});
  }
} catch { /* no review directory yet */ }

// ---- live snapshot
const live = readdirSync(LIVE).map((f) => JSON.parse(readFileSync(join(LIVE, f), 'utf8')));
const liveTitles = new Map(live.map((r) => [norm(text(r.title.rendered)), r.id]));

// ---- repo: every record id that appears anywhere (for related_records resolution)
const allFiles = walk(DATA).filter((p) => p.endsWith('.json') && !p.startsWith(REVIEW) && !p.includes(join(DATA, 'imports')));
const knownIds = new Set();
const canon = [];
for (const f of allFiles) {
  let j;
  try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { continue; }
  const arr = Array.isArray(j) ? j : Array.isArray(j.records) ? j.records : j.record_id ? [j] : [];
  for (const r of arr) if (r && r.record_id) knownIds.add(r.record_id);
  if (!f.includes(`${'hubs'}`) && !Array.isArray(j) && !j.records && j.record_id && j.schema_version) {
    canon.push({ file: relative(ROOT, f).replace(/\\/g, '/'), r: j });
  }
}

// Words that indicate internal research notes leaking into public text.
const INTERNAL = /補わない|補わず|補完しない|推測しない|本文未確認|未確認|要確認|調査中|research|record_id|GitHub|batch|TODO|推定|おそらく|と思われる|題名から|不明だが/i;
const AGGREGATE = /伝承群|ネットワーク|network|traditions|総覧|諸説|一覧/i;
// Body text that only describes the *research state* (title known, story
// text not read) — it would render as a confirmed story but has none.
const NO_STORY = /本文未確認|本文(未)?照合(前|ができ)|本文未照合|が題材とな|題名どおり|本文の具体的.{0,8}未確認|具体的な(物語|筋|内容|出来事)は(未確認|推測しない|補わない)|題名から物語を作らず|題名以上の筋|候補レコード|伝承候補|（候補）/;

const byTitle = new Map();
for (const c of canon) {
  const k = norm(c.r.title);
  byTitle.set(k, (byTitle.get(k) || []).concat(c.r.record_id));
}
const idCount = new Map();
for (const c of canon) idCount.set(c.r.record_id, (idCount.get(c.r.record_id) || 0) + 1);

const rows = [];
for (const { file, r } of canon) {
  const onLive = liveTitles.has(norm(r.title));
  const story = len(r.story_content);
  const summ = len(r.story_summary || r.public_summary);
  const tier = story ? 'content_confirmed' : summ ? 'summary_confirmed' : 'researching';
  const srcs = Array.isArray(r.sources) ? r.sources : [];
  const flags = [];
  if (String(r.schema_version) !== '1.0') flags.push(`schema ${r.schema_version} (importer accepts 1.0 only)`);
  if (!srcs.length) flags.push('no sources (import would fail)');
  if (!r.region || !r.region.prefecture) flags.push('no prefecture');
  if (tier === 'content_confirmed' && story < 150) flags.push(`thin body ${story}字`);
  // Judge by the short synopsis: a record whose synopsis is itself a
  // research note has no story; a real synopsis with a trailing caveat
  // in story_content still has one.
  const synopsis = r.story_summary || r.public_summary || r.story_content || '';
  const noStory = NO_STORY.test(`${r.title}${synopsis}`);
  if (noStory) flags.push('no story text (research note / candidate only)');
  else if (INTERNAL.test(`${r.story_summary || ''}${r.story_content || ''}`) || NO_STORY.test(r.story_content || '')) flags.push('internal wording in public text');
  if (AGGREGATE.test(`${r.title}${r.record_id}`)) flags.push('aggregate/hub-like unit');
  if (r.title_origin && /generated/.test(r.title_origin)) flags.push('generated title');
  if ((byTitle.get(norm(r.title)) || []).length > 1) flags.push('same title as another canonical record');
  if (idCount.get(r.record_id) > 1) flags.push('duplicate record_id across canonical files');
  const rel = Array.isArray(r.related_records) ? r.related_records : [];
  const dangling = rel.map((x) => (typeof x === 'string' ? x : x && x.record_id)).filter((id) => id && !knownIds.has(id) && !/^hub-/.test(id));
  if (dangling.length) flags.push(`related_records unresolved: ${dangling.length}`);
  if (!srcs.some((s) => s && (s.url || s.title))) flags.push('sources lack title/url');

  let verdict;
  if (onLive) verdict = 'live';
  else if (flags.some((f) => /schema|no sources|duplicate record_id/.test(f))) verdict = 'fix-before-import';
  else if (tier === 'researching' || noStory) verdict = 'hold (no confirmed story)';
  else if (flags.some((f) => /internal wording/.test(f))) verdict = 'needs-edit (research notes in public text)';
  else if (flags.some((f) => /aggregate|same title/.test(f))) verdict = 'review';
  // A short body is fine when it carries a real story: many sources
  // (日文研カード, 民俗調査報告) are themselves only a few lines long.
  else verdict = 'ready';
  const ov = OVERRIDES[r.record_id];
  if (ov && !onLive) {
    verdict = ov.verdict;
    flags.push(`manual: ${ov.reason}`);
  }

  rows.push({
    file, record_id: r.record_id, title: r.title, prefecture: r.region?.prefecture || '',
    municipality: r.region?.municipality || '', tier, story_chars: story, summary_chars: summ,
    sources: srcs.length, related: rel.length, on_live: onLive, flags, verdict,
  });
}

rows.sort((a, b) => a.verdict.localeCompare(b.verdict) || a.file.localeCompare(b.file));
const count = (k) => rows.reduce((m, r) => ((m[r[k]] = (m[r[k]] || 0) + 1), m), {});
console.log('canonical records', rows.length);
console.log('verdict', count('verdict'));
console.log('tier (not live)', rows.filter((r) => !r.on_live).reduce((m, r) => ((m[r.tier] = (m[r.tier] || 0) + 1), m), {}));
const flagCount = {};
rows.filter((r) => !r.on_live).forEach((r) => r.flags.forEach((f) => { const k = f.replace(/\d+/g, 'N'); flagCount[k] = (flagCount[k] || 0) + 1; }));
console.log('flags (not live)', flagCount);

const i = process.argv.indexOf('--json');
if (i > 0) writeFileSync(process.argv[i + 1], JSON.stringify(rows, null, 2) + '\n');

// --batch <out.json> [--only <regex on file path>]: write an importer batch
// of every "ready" record (wp-admin 民話 → JSONインポート accepts {records:[]}).
const b = process.argv.indexOf('--batch');
if (b > 0) {
  const o = process.argv.indexOf('--only');
  const only = o > 0 ? new RegExp(process.argv[o + 1]) : null;
  const pick = rows.filter((r) => r.verdict === 'ready' && (!only || only.test(r.file)));
  const records = pick.map((r) => JSON.parse(readFileSync(join(ROOT, r.file), 'utf8')));
  writeFileSync(process.argv[b + 1], JSON.stringify({ records }, null, 2) + '\n');
  console.log(`batch: ${records.length} records -> ${process.argv[b + 1]}`);
}

// --md <out.md>: human-readable review table of everything not yet live.
const m = process.argv.indexOf('--md');
if (m > 0) {
  const LABEL = {
    ready: '取り込み可',
    'hold (no confirmed story)': '保留：話の筋が未確認',
    'fix-before-import': '保留：出典なし／調査用ファイル',
    'owner decision': '要判断',
    excluded: '掲載しない',
  };
  const esc = (s) => String(s).replace(/\|/g, '\\|');
  const out = ['# 未公開の民話レコード 精査結果', '', `- 生成: \`node tools/audit-folktales.mjs --md\`（${new Date().toISOString().slice(0, 10)}）`, '- 手動判定: `data/folktales/review/*.json`', ''];
  const notLive = rows.filter((r) => !r.on_live);
  out.push('| 判定 | 件数 |', '|---|---|');
  for (const [k, v] of Object.entries(notLive.reduce((a, r) => ((a[r.verdict] = (a[r.verdict] || 0) + 1), a), {}))) out.push(`| ${LABEL[k] || k} | ${v} |`);
  for (const v of Object.keys(LABEL)) {
    const list = notLive.filter((r) => r.verdict === v);
    if (!list.length) continue;
    out.push('', `## ${LABEL[v]}（${list.length}件）`, '', '| タイトル | 地域 | 本文字数 | 出典数 | メモ | ファイル |', '|---|---|---|---|---|---|');
    for (const r of list) out.push(`| ${esc(r.title)} | ${esc(r.prefecture + r.municipality)} | ${r.story_chars} | ${r.sources} | ${esc(r.flags.join('; '))} | \`${r.file.replace('data/folktales/', '')}\` |`);
  }
  writeFileSync(process.argv[m + 1], out.join('\n') + '\n');
  console.log(`report -> ${process.argv[m + 1]}`);
}
