import assert from "node:assert/strict";
import { d1QuotaKvKey, QuotaTelemetryError } from "./d1_quota.ts";

export const makeClock = (ms) => ({
    now: () => ms,
    advance: (delta) => { ms += delta; },
});

export const makeKv = (store = new Map()) => ({
    store,
    gets: [],
    puts: [],
    async get(key) {
        this.gets.push(key);
        return store.has(key) ? store.get(key) : null;
    },
    async put(key, value, options) {
        this.puts.push({ key, value, options });
        store.set(key, value);
    },
});

export const snapshot = (now, overrides = {}) => ({
    v: 1,
    shard_id: "primary",
    utc_date: new Date(now).toISOString().slice(0, 10),
    rows_read: 100,
    rows_written: 2,
    flushed_at: now,
    flush_count: 1,
    ...overrides,
});

export const assertTelemetryError = (error, operation, cause, date = "2026-10-04") => {
    assert.ok(error instanceof QuotaTelemetryError);
    assert.equal(error.name, "QuotaTelemetryError");
    assert.equal(error.operation, operation);
    assert.equal(error.shard_id, "primary");
    assert.equal(error.utc_date, date);
    assert.equal(error.key, d1QuotaKvKey(date));
    if (cause !== undefined) assert.equal(error.cause, cause);
    assert.match(error.message, /primary/);
    assert.match(error.stack, /QuotaTelemetryError/);
    return true;
};

export const makeStmt = ({ rows = [], meta = { rows_read: 4, rows_written: 1 } } = {}) => {
    const stmt = {
        bind(..._args) {
            assert.equal(this, stmt);
            return stmt;
        },
        async all() {
            assert.equal(this, stmt);
            return { results: rows, meta, success: true };
        },
        async run() {
            assert.equal(this, stmt);
            return { success: true, meta };
        },
        async first(col) {
            const row = rows[0] ?? null;
            if (row == null) return null;
            return col ? row[col] : row;
        },
        async raw() {
            return rows.map((row) => Object.values(row));
        },
    };
    return stmt;
};
