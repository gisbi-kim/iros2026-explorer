/** Retrieve arXiv title/author metadata with resumable, rate-limited batches.
 * Run: node scripts/search_arxiv.mjs
 * Then: python scripts/match_arxiv.py && python scripts/build_html.py
 */
import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const papers = JSON.parse(await readFile(root + 'output/papers.json', 'utf8')).papers;
const path = root + 'arxiv-search-checkpoint.json';
const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const parseAtom = text => [...text.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, entry]) => ({
  title: decode(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '').replace(/\s+/g, ' ').trim(),
  url: entry.match(/<id>(.*?)<\/id>/)?.[1]?.replace('http:', 'https:').replace(/v\d+$/, ''),
  authors: [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map(([, name]) => decode(name)),
  published: entry.match(/<published>(.*?)<\/published>/)?.[1]
}));
let checkpoint;
try { checkpoint = JSON.parse(await readFile(path, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; checkpoint = {batchIndex: 0, entries: [], log: []}; }
const batches = Array.from({length: Math.ceil(papers.length / 20)}, (_, i) => papers.slice(i * 20, (i + 1) * 20));
for (let i = checkpoint.batchIndex; i < batches.length; i++) {
  const query = batches[i].map(p => 'ti:"' + p.title.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim() + '"').join(' OR ');
  const response = await fetch('https://export.arxiv.org/api/query?search_query=' + encodeURIComponent(query) + '&max_results=200', {signal: AbortSignal.timeout(45000)});
  const text = await response.text();
  if (!response.ok || !text.includes('<feed') || /<id>.*api\/errors/.test(text)) throw Error('arXiv search failed: ' + response.status);
  const entries = parseAtom(text);
  checkpoint = {batchIndex: i + 1, entries: [...checkpoint.entries, ...entries], log: [...checkpoint.log, {batch: i, count: entries.length}]};
  await writeFile(path, JSON.stringify(checkpoint));
  console.log(`Batch ${i + 1}/${batches.length}: ${entries.length} candidates`);
  await new Promise(resolve => setTimeout(resolve, 3100));
}
// A second pass tolerates title revisions: AND the four least common title
// words, then let match_arxiv.py check title similarity and author overlap.
const normalize = text => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const found = new Set(checkpoint.entries.map(e => normalize(e.title)));
const missing = papers.filter(p => !found.has(normalize(p.title)));
const frequency = new Map();
for (const p of papers) for (const word of new Set(p.title.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || [])) frequency.set(word, (frequency.get(word) || 0) + 1);
const queries = checkpoint.fallbackQueries || missing.map(p => {
  const words = [...new Set(p.title.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || [])].sort((a, b) => (frequency.get(a) || 0) - (frequency.get(b) || 0) || b.length - a.length);
  return '(' + words.slice(0, 4).map(word => 'ti:' + word).join(' AND ') + ')';
});
checkpoint = {...checkpoint, fallbackQueries: queries};
const fallback = Array.from({length: Math.ceil(queries.length / 20)}, (_, i) => queries.slice(i * 20, (i + 1) * 20));
for (let i = checkpoint.fallbackIndex || 0; i < fallback.length; i++) {
  const response = await fetch('https://export.arxiv.org/api/query?search_query=' + encodeURIComponent(fallback[i].join(' OR ')) + '&max_results=500', {signal: AbortSignal.timeout(45000)});
  const text = await response.text();
  if (!response.ok || !text.includes('<feed') || /<id>.*api\/errors/.test(text)) throw Error('arXiv keyword search failed: ' + response.status);
  const entries = parseAtom(text);
  checkpoint = {...checkpoint, fallbackIndex: i + 1, entries: [...checkpoint.entries, ...entries], fallbackLog: [...(checkpoint.fallbackLog || []), {batch: i, count: entries.length}]};
  await writeFile(path, JSON.stringify(checkpoint));
  console.log(`Keyword batch ${i + 1}/${fallback.length}: ${entries.length} candidates`);
  await new Promise(resolve => setTimeout(resolve, 3100));
}
