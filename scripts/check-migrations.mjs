#!/usr/bin/env node
/**
 * Migration drift gate, read-only.
 *
 * Every migration under db/ must eventually be reflected in the canonical
 * schema files (db/schema.sql for legacy-static, db/shard-schema.sql for
 * SHARD_MODE fleets). A migration that creates a table, index or trigger
 * without the same object appearing in a schema file is drift: a fresh
 * database initialized from schema.sql would silently miss that object.
 *
 * The check is text-level on object names — deliberately not a SQL parser —
 * so it can never block on exotic statements, only on missing objects.
 * Run from anywhere: `node scripts/check-migrations.mjs`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DB_DIR = join(ROOT, "db");
const SCHEMA_FILES = ["schema.sql", "shard-schema.sql"];
const MIGRATION_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-.*\.sql$/;

function stripSqlComments(sql) {
    return sql
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/--[^\n]*/g, " ");
}

/** CREATE / RENAME / DROP events sorted in statement offset order. */
function eventsIn(sql) {
    const clean = stripSqlComments(sql);
    const events = [];
    const createPatterns = [
        /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/gi,
        /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)\s+ON/gi,
        /CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/gi,
    ];
    for (const pattern of createPatterns) {
        for (const match of clean.matchAll(pattern)) {
            events.push({
                index: match.index ?? 0,
                type: "create",
                name: normalizeName(match[1]),
                kind: (match[0] || "").trim().split(/\s+/)[1] || "object",
            });
        }
    }
    for (const match of clean.matchAll(/ALTER\s+TABLE\s+([A-Za-z0-9_."`[\]]+)\s+RENAME\s+TO\s+([A-Za-z0-9_."`[\]]+)/gi)) {
        events.push({
            index: match.index ?? 0,
            type: "rename",
            from: normalizeName(match[1]),
            to: normalizeName(match[2]),
        });
    }
    for (const match of clean.matchAll(/DROP\s+(?:TABLE|INDEX|TRIGGER)\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/gi)) {
        events.push({
            index: match.index ?? 0,
            type: "drop",
            name: normalizeName(match[1]),
        });
    }
    events.sort((a, b) => a.index - b.index);
    return events;
}

/** CREATE TABLE / INDEX / TRIGGER names, normalized (quotes stripped). */
function objectsIn(sql) {
    const objects = new Map();
    for (const ev of eventsIn(sql)) {
        if (ev.type === "create") {
            objects.set(ev.name, ev.kind);
        } else if (ev.type === "rename") {
            const kind = objects.get(ev.from) || "TABLE";
            objects.delete(ev.from);
            objects.set(ev.to, kind);
        } else if (ev.type === "drop") {
            objects.delete(ev.name);
        }
    }
    return objects;
}

function normalizeName(raw) {
    // Drop surrounding quotes and any schema prefix: "main"."emails" -> emails.
    return raw.split(".").pop().replace(/["`[\]]/g, "");
}

function loadSchemas() {
    return SCHEMA_FILES.map((name) => {
        const path = join(DB_DIR, name);
        return { name, objects: objectsIn(readFileSync(path, "utf8")) };
    });
}

function main() {
    const schemas = loadSchemas();
    const schemaByName = new Map(schemas.map((s) => [s.name, s.objects]));
    const primaryObjects = schemaByName.get("schema.sql") ?? new Map();
    const shardObjects = schemaByName.get("shard-schema.sql") ?? new Map();

    const drift = [];
    const migrationFiles = readdirSync(DB_DIR)
        .filter((entry) => MIGRATION_PATTERN.test(entry) && entry.endsWith(".sql"))
        .sort();

    // Replay migrations chronologically so DROP + CREATE of the same index or
    // sequential table swaps reflect exact net schema state.
    const liveObjects = new Map();
    for (const entry of migrationFiles) {
        const sql = readFileSync(join(DB_DIR, entry), "utf8");
        for (const ev of eventsIn(sql)) {
            if (ev.type === "create") {
                liveObjects.set(ev.name, { kind: ev.kind, migration: entry });
            } else if (ev.type === "rename") {
                const prev = liveObjects.get(ev.from);
                liveObjects.delete(ev.from);
                liveObjects.set(ev.to, { kind: prev?.kind || "TABLE", migration: entry });
            } else if (ev.type === "drop") {
                liveObjects.delete(ev.name);
            }
        }
    }

    for (const [name, { kind, migration }] of liveObjects) {
        if (!primaryObjects.has(name) && !shardObjects.has(name)) {
            drift.push({ migration, kind, name });
        }
    }

    // Verify 2026-09-12 rendered indexes cannot resurrect 2026-12-08 dropped indexes.
    const retiredScript = readFileSync(join(DB_DIR, "2026-12-08-d1-efficiency-indexes.sql"), "utf8");
    const retiredDrops = new Set(eventsIn(retiredScript).filter((ev) => ev.type === "drop").map((ev) => ev.name));
    const providerSql = readFileSync(join(DB_DIR, "2026-09-12-provider-message-identity.sql"), "utf8");
    const rendererPy = readFileSync(join(DB_DIR, "render_idempotent_d1_migration.py"), "utf8");
    for (const ev of eventsIn(providerSql)) {
        if (ev.type === "create" && retiredDrops.has(ev.name) && !rendererPy.includes(`"${ev.name}"`)) {
            drift.push({
                migration: "2026-09-12-provider-message-identity.sql",
                kind: ev.kind,
                name: `${ev.name} (resurrected unless stripped in render_idempotent_d1_migration.py)`,
            });
        }
    }

    const checked = migrationFiles.length;

    if (drift.length > 0) {
        console.error("Migration objects missing from the canonical schema files:");
        for (const { migration, kind, name } of drift) {
            console.error(`- ${name} (${kind}) created by ${relative(ROOT, join(DB_DIR, migration))} is absent from schema.sql / shard-schema.sql`);
        }
        console.error("\nAdd the object to db/schema.sql (and db/shard-schema.sql when the feature targets shard fleets).");
        process.exitCode = 1;
    } else {
        console.log(`Migration drift check passed (${checked} migrations; all objects in canonical schema).`);
    }
}

main();