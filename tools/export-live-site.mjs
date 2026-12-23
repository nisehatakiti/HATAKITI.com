#!/usr/bin/env node
// Snapshot the public content of the live hatakiti.com into site-export/.
//
// Usage: node tools/export-live-site.mjs [--base https://hatakiti.com] [--no-media]
//
// - Uses only the public (unauthenticated) WP REST API and public pages, so
//   drafts / private posts are NOT included.
// - Records (theatre_record / film_record / activity_record) keep their
//   structured fields in post meta that the REST API does not expose, so for
//   every item the rendered <main> of its public page is saved as well.
// - Output is deterministic (sorted keys by id) so re-running produces a
//   clean git diff of what changed on the live site.

import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const argVal = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const BASE = argVal('--base', 'https://hatakiti.com').replace(/\/$/, '');
const WITH_MEDIA = !args.includes('--no-media');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'site-export');
const UA = 'hatakiti-site-export/1.0';

const TYPES = ['posts', 'pages', 'theatre_record', 'film_record', 'activity_record', 'folktale', 'occult_weekly'];
const TAXONOMIES = ['categories', 'tags', 'film_genre', 'activity_type', 'activity_category', 'folktale_theme', 'folktale_story_type', 'folktale_being'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, as = 'json', tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error(`${res.status} ${url}`);
      if (as === 'json') return { body: await res.json(), headers: res.headers };
      if (as === 'text') return { body: await res.text(), headers: res.headers };
      return { body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(1000 * i);
    }
  }
}

async function getAll(restBase, extra = '') {
  const out = [];
  for (let page = 1; ; page++) {
    const { body, headers } = await get(`${BASE}/wp-json/wp/v2/${restBase}?per_page=100&page=${page}&orderby=id&order=asc${extra}`);
    out.push(...body);
    const pages = Number(headers.get('x-wp-totalpages') || 1);
    if (page >= pages) break;
  }
  return out;
}

const json = (v) => JSON.stringify(v, null, 2) + '\n';

function strip(item) {
  const { _links, guid, ...rest } = item;
  return rest;
}

function extractMain(html) {
  const m = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  // Normalize line endings: files saved through wp-admin's theme editor
  // come back as CRLF, which would otherwise churn every snapshot file.
  return (m ? m[1] : '').replace(/\r\n?/g, '\n').trim();
}

const decode = (s) => {
  try { return decodeURIComponent(s); } catch { return s; }
};

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  }));
}

async function main() {
  // Clean previous snapshot (except nothing else lives there).
  await rm(ROOT, { recursive: true, force: true });
  await mkdir(ROOT, { recursive: true });

  const { body: site } = await get(`${BASE}/wp-json/`);
  const summary = { base: BASE, exported_at: new Date().toISOString(), site: { name: site.name, description: site.description, timezone: site.timezone_string }, counts: {} };

  // Taxonomies
  await mkdir(join(ROOT, 'taxonomies'), { recursive: true });
  for (const tax of TAXONOMIES) {
    const terms = (await getAll(tax)).map(strip);
    await writeFile(join(ROOT, 'taxonomies', `${tax}.json`), json(terms));
    summary.counts[`taxonomy:${tax}`] = terms.length;
  }

  // Content
  const index = [];
  for (const type of TYPES) {
    const items = await getAll(type);
    summary.counts[type] = items.length;
    if (!items.length) continue;
    const dir = join(ROOT, type);
    await mkdir(dir, { recursive: true });
    await pool(items, 4, async (item) => {
      const rec = strip(item);
      rec.slug_decoded = decode(item.slug);
      rec.link_decoded = decode(item.link);
      const { body: html } = await get(item.link, 'text');
      rec.rendered_main = extractMain(html);
      await writeFile(join(dir, `${item.id}.json`), json(rec));
    });
    for (const it of items) {
      const title = it.title?.rendered || decode(it.slug);
      index.push({ type, id: it.id, date: it.date, modified: it.modified, title, link: decode(it.link) });
    }
    console.log(`${type}: ${items.length}`);
  }

  // Media (metadata + original files)
  const media = (await getAll('media')).map(strip);
  summary.counts.media = media.length;
  await mkdir(join(ROOT, 'media'), { recursive: true });
  await writeFile(join(ROOT, 'media', 'media.json'), json(media));
  if (WITH_MEDIA) {
    await pool(media, 4, async (m) => {
      if (!m.source_url) return;
      const ext = extname(new URL(m.source_url).pathname) || '';
      const { body } = await get(m.source_url, 'buffer');
      await writeFile(join(ROOT, 'media', `${m.id}${ext}`), body);
    });
  }
  console.log(`media: ${media.length}`);

  index.sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id);
  await writeFile(join(ROOT, 'index.json'), json(index));
  await writeFile(join(ROOT, 'summary.json'), json(summary));

  const md = ['# hatakiti.com live snapshot', '', `- Source: ${BASE}`, `- Exported: ${summary.exported_at}`, '- Generated by `node tools/export-live-site.mjs` (public content only; drafts/private posts are not included).', '', '## Counts', '', '| type | count |', '|---|---|',
    ...Object.entries(summary.counts).map(([k, v]) => `| ${k} | ${v} |`), '', '## Items', '', '| type | id | date | title |', '|---|---|---|---|',
    ...index.map((r) => `| ${r.type} | [${r.id}](${r.type}/${r.id}.json) | ${r.date.slice(0, 10)} | ${String(r.title).replace(/\|/g, '\\|').replace(/<[^>]+>/g, '')} |`), ''];
  await writeFile(join(ROOT, 'README.md'), md.join('\n'));
}

main().catch((e) => { console.error(e); process.exit(1); });
