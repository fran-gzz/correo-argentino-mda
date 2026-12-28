/**
 * seed-title-templates — carga idempotente de plantillas de creación de
 * tickets desde `src/config/title-templates.json` a la tabla `title_templates`.
 *
 * Seguridad:
 *   - DRY-RUN por defecto: NO escribe (abre la DB en readonly).
 *   - `--apply` hace backup WAL-safe con db.backup() y escribe en transacción.
 *   - No borra filas: desactiva (active=0) las variantes que sobran.
 *   - Requiere que exista la tabla (correr antes align-db-to-schema.mts).
 *
 * Uso:
 *   npx tsx scripts/seed-title-templates.mts               # dry-run
 *   npx tsx scripts/seed-title-templates.mts --apply       # escribe
 *   npx tsx scripts/seed-title-templates.mts --db <ruta>   # otra DB
 */
import Database from "better-sqlite3";
import { existsSync, readFileSync } from "fs";
import { basename, dirname, join, resolve } from "path";

interface TemplateVariant {
  text: string;
  placeholders: string[];
}
interface TemplateTitle {
  id: number;
  name: string;
  variants: TemplateVariant[];
}
interface TemplatesConfig {
  version: number;
  source?: string;
  placeholders?: Record<string, string>;
  titles: TemplateTitle[];
}

type Action = "insert" | "update" | "deactivate";

interface PlannedChange {
  action: Action;
  titleId: number;
  titleName: string;
  sort: number;
  body: string;
  placeholders?: string;
}

interface SeedReport {
  dbPath: string;
  configPath: string;
  dryRun: boolean;
  titlesInConfig: number;
  titlesResolved: number;
  variants: number;
  changes: PlannedChange[];
  skipped: Array<{ id: number; name: string; reason: string }>;
  updated: number;
  backupPath: string | null;
}

const CONFIG_PATH = resolve("src/config/title-templates.json");
const INSERT_SQL = `INSERT INTO title_templates (title_id, sort, body, placeholders, active, created_at, updated_at)
                    VALUES (?, ?, ?, ?, 1, ?, ?)`;
const UPDATE_SQL = `UPDATE title_templates SET body = ?, placeholders = ?, active = 1, updated_at = ? WHERE id = ?`;
const DEACTIVATE_SQL = `UPDATE title_templates SET active = 0, updated_at = ? WHERE id = ?`;

function backupNameFor(dbFile: string): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const stem = dbFile.replace(/\.db$/i, "");
  return `${stem}.bak-seed-title-templates-${stamp}.db`;
}

function parseArgs(argv: string[]): { dbPath: string; apply: boolean } {
  const apply = argv.includes("--apply");
  const dbIdx = argv.findIndex((a) => a === "--db");
  const dbPath =
    dbIdx >= 0 && argv[dbIdx + 1] ? argv[dbIdx + 1] : "./database/mda.db";
  return { dbPath, apply };
}

async function runSeed(opts: {
  dbPath: string;
  configPath: string;
  apply: boolean;
}): Promise<SeedReport> {
  const dbPath = resolve(opts.dbPath);
  const apply = opts.apply;
  if (!existsSync(dbPath)) throw new Error(`No existe la DB: ${dbPath}`);
  if (!existsSync(opts.configPath)) {
    throw new Error(`No existe el config: ${opts.configPath}`);
  }

  const config = JSON.parse(
    readFileSync(opts.configPath, "utf8"),
  ) as TemplatesConfig;
  if (!Array.isArray(config.titles)) {
    throw new Error("Config inválido: falta array 'titles'.");
  }

  const db = apply
    ? new Database(dbPath)
    : new Database(dbPath, { readonly: true });

  try {
    const tableCols = db
      .prepare(`PRAGMA table_info("title_templates")`)
      .all() as Array<{ name: string }>;
    if (tableCols.length === 0) {
      throw new Error(
        "Falta la tabla title_templates: corré primero npx tsx scripts/align-db-to-schema.mts.",
      );
    }

    const titleRows = db
      .prepare("SELECT id, name FROM titles")
      .all() as Array<{ id: number; name: string }>;
    const byId = new Map(titleRows.map((r) => [r.id, r.name]));
    const byName = new Map(titleRows.map((r) => [r.name, r.id]));

    const changes: PlannedChange[] = [];
    const skipped: SeedReport["skipped"] = [];
    let titlesResolved = 0;
    let variants = 0;

    for (const t of config.titles) {
      let titleId: number | null = null;
      const dbName = byId.get(t.id);
      if (dbName === t.name) {
        titleId = t.id;
      } else {
        const byNameId = byName.get(t.name);
        if (byNameId != null) {
          titleId = byNameId;
        }
      }
      if (titleId == null) {
        skipped.push({
          id: t.id,
          name: t.name,
          reason: byId.has(t.id)
            ? `id ${t.id} existe pero el nombre no coincide ("${byId.get(t.id)}")`
            : `id ${t.id} no existe en titles`,
        });
        continue;
      }
      titlesResolved++;

      const existingRows = db
        .prepare(
          "SELECT id, sort, body, placeholders, active FROM title_templates WHERE title_id = ? ORDER BY sort",
        )
        .all(titleId) as Array<{
        id: number;
        sort: number;
        body: string;
        placeholders: string;
        active: number;
      }>;
      const bySort = new Map(existingRows.map((r) => [r.sort, r]));

      const list = Array.isArray(t.variants) ? t.variants : [];
      list.forEach((v, sort) => {
        variants++;
        const body = String(v.text ?? "");
        const placeholders = JSON.stringify(v.placeholders ?? []);
        const existing = bySort.get(sort);
        if (!existing) {
          changes.push({
            action: "insert",
            titleId,
            titleName: t.name,
            sort,
            body,
            placeholders,
          });
        } else if (
          existing.body !== body ||
          existing.placeholders !== placeholders ||
          existing.active !== 1
        ) {
          changes.push({
            action: "update",
            titleId,
            titleName: t.name,
            sort,
            body,
            placeholders,
          });
        }
      });

      for (const row of existingRows) {
        if (row.sort >= list.length && row.active === 1) {
          changes.push({
            action: "deactivate",
            titleId,
            titleName: t.name,
            sort: row.sort,
            body: row.body,
          });
        }
      }
    }

    let updated = 0;
    let backupPath: string | null = null;

    if (apply && changes.length > 0) {
      backupPath = join(dirname(dbPath), backupNameFor(basename(dbPath)));
      try {
        await db.backup(backupPath);
      } catch (e) {
        throw new Error(
          `No se pudo crear el backup en ${backupPath}: ${(e as Error).message}. Abortado, sin cambios.`,
        );
      }

      const now = Math.floor(Date.now() / 1000);
      const tx = db.transaction((items: PlannedChange[]) => {
        for (const c of items) {
          const existing = db
            .prepare("SELECT id FROM title_templates WHERE title_id = ? AND sort = ?")
            .get(c.titleId, c.sort) as { id: number } | undefined;
          if (c.action === "insert" && !existing) {
            db.prepare(INSERT_SQL).run(
              c.titleId,
              c.sort,
              c.body,
              c.placeholders ?? "[]",
              now,
              now,
            );
          } else if (c.action === "update" && existing) {
            db.prepare(UPDATE_SQL).run(
              c.body,
              c.placeholders ?? "[]",
              now,
              existing.id,
            );
          } else if (c.action === "deactivate" && existing) {
            db.prepare(DEACTIVATE_SQL).run(now, existing.id);
          }
        }
      });
      tx(changes);
      updated = changes.length;
    }

    return {
      dbPath,
      configPath: opts.configPath,
      dryRun: !apply,
      titlesInConfig: config.titles.length,
      titlesResolved,
      variants,
      changes,
      skipped,
      updated,
      backupPath,
    };
  } finally {
    db.close();
  }
}

function printReport(r: SeedReport): void {
  console.log(`seed-title-templates — ${r.dryRun ? "DRY-RUN (no escribe)" : "APPLY"}`);
  console.log(`DB    : ${r.dbPath}`);
  console.log(`Config: ${r.configPath}`);
  console.log("");
  console.log(`Títulos en config : ${r.titlesInConfig}`);
  console.log(`Títulos resueltos : ${r.titlesResolved}`);
  console.log(`Variantes         : ${r.variants}`);
  if (r.skipped.length > 0) {
    console.log(`Omitidos (${r.skipped.length}):`);
    for (const s of r.skipped) {
      console.log(`  - #${s.id} "${s.name}": ${s.reason}`);
    }
  }
  const ins = r.changes.filter((c) => c.action === "insert").length;
  const upd = r.changes.filter((c) => c.action === "update").length;
  const deact = r.changes.filter((c) => c.action === "deactivate").length;
  console.log(
    `Cambios: ${ins} inserts, ${upd} updates, ${deact} deactivations`,
  );
  if (r.dryRun && r.changes.length > 0) {
    console.log("");
    console.log("Ejecutá con --apply para escribir.");
  } else if (!r.dryRun) {
    console.log(`Escritos: ${r.updated}`);
    console.log(`Backup : ${r.backupPath ?? "(sin cambios)"}`);
  }
}

async function main(): Promise<void> {
  const { dbPath, apply } = parseArgs(process.argv.slice(2));
  try {
    const report = await runSeed({ dbPath, configPath: CONFIG_PATH, apply });
    printReport(report);
  } catch (e) {
    console.error("ERROR:", (e as Error).message);
    process.exit(1);
  }
}

void main();
