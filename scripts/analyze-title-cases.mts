/**
 * analyze-title-cases — análisis READ-ONLY de casos históricos de InvGate que
 * matchean con los títulos estandarizados del portal.
 *
 * Objetivo: relevar las descripciones de apertura (`description`) de casos que
 * corresponden a cada título, para después derivar plantillas de creación de
 * tickets. NO escribe en la DB ni en InvGate; solo genera un reporte JSON.
 *
 * Uso:
 *   npx tsx scripts/analyze-title-cases.mts [--window 30000] [--cases 15] [--titles 10]
 *                                           [--out scripts/reports/title-descriptions.json]
 *                                           [--min-score 0.8]
 */
import "dotenv/config";
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { invgateGet } from "../src/lib/invgateClient";
import { normalizeForCompare } from "../src/lib/workflow/labels";
import { htmlToPlainText } from "../src/lib/format/html-to-text";

/** Conectores/articles que no aportan al matching de títulos. */
const STOPWORDS = new Set([
  "de",
  "del",
  "la",
  "las",
  "el",
  "los",
  "y",
  "e",
  "o",
  "en",
  "a",
  "al",
  "con",
  "sin",
  "por",
  "para",
  "no",
  "un",
  "una",
  "se",
  "su",
]);

/** Tokeniza normalizado conservando siglas cortas (HH, STS, PC, TV…). */
function matchTokens(text: string): string[] {
  return normalizeForCompare(text)
    .split(/[^a-z0-9]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
}

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) return fallback;
  const n = Number.parseInt(process.argv[i + 1], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function argStr(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const WINDOW = arg("window", 30000);
const CASES_PER_TITLE = arg("cases", 15);
const TOP_TITLES = arg("titles", 10);
const MIN_SCORE_RAW = argStr("min-score", "0.8");
const MIN_SCORE = Number.isFinite(Number.parseFloat(MIN_SCORE_RAW))
  ? Number.parseFloat(MIN_SCORE_RAW)
  : 0.8;
const OUT = resolve(argStr("out", "scripts/reports/title-descriptions.json"));
const DB_PATH = resolve("./database/mda.db");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;

async function api<T>(endpoint: string, tries = 4): Promise<T> {
  let lastErr = "";
  for (let attempt = 1; attempt <= tries; attempt++) {
    const res = await invgateGet<T>(endpoint, 90_000);
    if (res.ok) return res.data;
    lastErr = res.message;
    await sleep(600 * attempt);
  }
  throw new Error(`InvGate API falló (${endpoint}): ${lastErr}`);
}

async function pool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let cur = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, async () => {
      for (;;) {
        const i = cur++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

interface TitleRow {
  id: number;
  name: string;
}
interface IncidentRow {
  id: number;
  title: string;
  description: string;
  created_at: number;
  status_id: number;
}

// ---------- 1. títulos del portal ----------
const db = new Database(DB_PATH, { readonly: true });
const titleRows = db
  .prepare(
    "SELECT id, name FROM titles WHERE COALESCE(deprecated, 0) = 0 ORDER BY name",
  )
  .all() as TitleRow[];
db.close();

const titleInfo = titleRows
  .map((row) => {
    const normalized = normalizeForCompare(row.name);
    const tokens = [...new Set(matchTokens(row.name))];
    return { ...row, normalized, tokens };
  })
  .filter((t) => t.normalized.length > 0);

const inverted = new Map<string, number[]>();
titleInfo.forEach((t, idx) => {
  for (const tok of t.tokens) {
    const list = inverted.get(tok) ?? [];
    list.push(idx);
    inverted.set(tok, list);
  }
});

console.log(
  `[${ts()}] títulos activos=${titleInfo.length} | window=${WINDOW} | casos/título=${CASES_PER_TITLE} | top=${TOP_TITLES} | minScore=${MIN_SCORE}`,
);

// ---------- 2. estado "cerrado" y total ----------
let closedStatusId = 6;
let closedStatusName = "Cerrado (id 6)";
try {
  const statuses = await api<
    Array<{ id: number; name?: string; status?: string }>
  >("incident.attributes.status");
  if (Array.isArray(statuses)) {
    const found = statuses.find((s) =>
      /cerrad|closed|resuelt|finaliz|complet/i.test(
        `${s.name ?? s.status ?? ""}`,
      ),
    );
    if (found?.id) {
      closedStatusId = found.id;
      closedStatusName = found.name ?? found.status ?? `id ${found.id}`;
    }
  }
} catch (e) {
  console.warn(`[${ts()}] no se pudo leer incident.attributes.status: ${e}`);
}

const head = await api<{ requestIds?: number[]; total?: number }>(
  `incidents.by.status?status_ids[]=${closedStatusId}&limit=1&offset=0`,
);
const totalClosed = Number(head.total ?? 0);
const startOffset = Math.max(0, totalClosed - WINDOW);
const offsets: number[] = [];
for (let o = startOffset; o < totalClosed; o += 500) offsets.push(o);

console.log(
  `[${ts()}] estado=${closedStatusId} (${closedStatusName}) total=${totalClosed} | tomando últimos ${Math.min(WINDOW, totalClosed)} | páginas=${offsets.length}`,
);

// ---------- 3. ids + hidratación (conservando description) ----------
const idPages = await pool(offsets, 6, async (offset) => {
  const data = await api<{ requestIds?: number[] }>(
    `incidents.by.status?status_ids[]=${closedStatusId}&limit=500&offset=${offset}`,
  );
  return data.requestIds ?? [];
});
const allIds = Array.from(new Set(idPages.flat()));
console.log(`[${ts()}] ids únicos=${allIds.length}`);

const idChunks: number[][] = [];
for (let i = 0; i < allIds.length; i += 200) {
  idChunks.push(allIds.slice(i, i + 200));
}
let hydrated = 0;
const incidents: IncidentRow[] = [];
await pool(idChunks, 5, async (chunk) => {
  const query = chunk.map((id) => `ids[]=${id}`).join("&");
  const data = await api<Record<string, any>>(`incidents?${query}`);
  for (const obj of Object.values(data)) {
    if (!obj || typeof obj !== "object") continue;
    incidents.push({
      id: Number(obj.id),
      title: String(obj.title ?? ""),
      description: String(obj.description ?? ""),
      created_at: Number(obj.created_at ?? 0),
      status_id: Number(obj.status_id ?? 0),
    });
  }
  hydrated += chunk.length;
  if (hydrated % 5000 === 0) {
    console.log(`[${ts()}] hidratados ~${hydrated}/${allIds.length}`);
  }
});
console.log(`[${ts()}] incidentes hidratados=${incidents.length}`);

// ---------- 4. matching contra títulos ----------
type MatchResult = { idx: number; score: number };
function matchIncident(incidentTitle: string): MatchResult | null {
  const norm = normalizeForCompare(incidentTitle);
  if (!norm) return null;

  // 4.a contiene: el título estandarizado aparece dentro del título real.
  // Preferimos el título más largo (más específico).
  let bestContains: { idx: number; len: number } | null = null;
  for (let i = 0; i < titleInfo.length; i++) {
    const t = titleInfo[i];
    if (t.normalized.length < 5) continue;
    if (norm.includes(t.normalized)) {
      if (!bestContains || t.normalized.length > bestContains.len) {
        bestContains = { idx: i, len: t.normalized.length };
      }
    }
  }
  if (bestContains) return { idx: bestContains.idx, score: 1 };

  // 4.b cobertura de tokens vía índice invertido.
  const incTokens = new Set(matchTokens(incidentTitle));
  if (incTokens.size === 0) return null;
  const candidateSet = new Set<number>();
  for (const tok of incTokens) {
    for (const idx of inverted.get(tok) ?? []) candidateSet.add(idx);
  }
  let best: MatchResult | null = null;
  for (const idx of candidateSet) {
    const tokens = titleInfo[idx].tokens;
    if (tokens.length === 0) continue;
    let matched = 0;
    for (const tt of tokens) {
      for (const it of incTokens) {
        if (it === tt || it.startsWith(tt) || tt.startsWith(it)) {
          matched++;
          break;
        }
      }
    }
    const score = matched / tokens.length;
    if (score < MIN_SCORE) continue;
    if (
      !best ||
      score > best.score ||
      (score === best.score &&
        tokens.length > titleInfo[best.idx].tokens.length)
    ) {
      best = { idx, score };
    }
  }
  return best;
}

const matchesByTitle = new Map<number, IncidentRow[]>();
let matchedTotal = 0;
let minCreated = Infinity;
let maxCreated = -Infinity;
for (const inc of incidents) {
  if (inc.created_at > 0) {
    if (inc.created_at < minCreated) minCreated = inc.created_at;
    if (inc.created_at > maxCreated) maxCreated = inc.created_at;
  }
  const match = matchIncident(inc.title);
  if (!match) continue;
  matchedTotal++;
  const list = matchesByTitle.get(match.idx) ?? [];
  list.push(inc);
  matchesByTitle.set(match.idx, list);
}

const ranked = Array.from(matchesByTitle.entries())
  .map(([idx, list]) => ({
    idx,
    title: titleInfo[idx],
    cases: list.sort((a, b) => b.created_at - a.created_at),
  }))
  .sort((a, b) => b.cases.length - a.cases.length)
  .slice(0, TOP_TITLES);

console.log(
  `[${ts()}] casos matcheados=${matchedTotal} | títulos con match=${matchesByTitle.size}`,
);
console.log("Top títulos por volumen:");

const iso = (sec: number) =>
  sec > 0 ? new Date(sec * 1000).toISOString() : null;

const result = {
  generatedAt: new Date().toISOString(),
  source: {
    statusId: closedStatusId,
    statusName: closedStatusName,
    totalClosed,
    windowRequested: WINDOW,
    scanned: incidents.length,
    matchedCases: matchedTotal,
    titlesScanned: titleInfo.length,
    dateRange: {
      from: iso(minCreated),
      to: iso(maxCreated),
    },
  },
  titles: ranked.map((r, i) => {
    const sampled = r.cases.slice(0, CASES_PER_TITLE);
    console.log(
      `  ${i + 1}. #${r.title.id} (${r.cases.length}) ${r.title.name}`,
    );
    return {
      id: r.title.id,
      name: r.title.name,
      matchedCases: r.cases.length,
      sampledCases: sampled.length,
      cases: sampled.map((c) => ({
        id: c.id,
        title: c.title,
        createdAt: iso(c.created_at),
        description: htmlToPlainText(c.description),
      })),
    };
  }),
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2), "utf8");

const withDescription = result.titles.reduce(
  (acc, t) =>
    acc + t.cases.filter((c) => c.description.trim().length > 0).length,
  0,
);
const totalSampled = result.titles.reduce((acc, t) => acc + t.cases.length, 0);
console.log(
  `[${ts()}] casos muestreados=${totalSampled} | con descripción no vacía=${withDescription}`,
);
console.log(`Reporte escrito en: ${OUT}`);
