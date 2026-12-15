import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "fs";
import { join } from "path";
import * as yaml from "js-yaml";
import { ProcessManager } from "../../helpers/process-manager";

describe("Session cleanup", () => {
  const processes = new ProcessManager(20);
  let db: Database;
  let root: string;
  let url: string;

  beforeAll(async () => {
    const wg = await processes.startWg();
    const config = yaml.load(readFileSync(wg.configPath, "utf8")) as any;
    db = new Database(join(config.database_url.replace(/^sqlite:/, ""), "db.sqlite3"));
    db.exec("PRAGMA busy_timeout = 8000");
    root = config.recordings.path;
    url = `https://localhost:${wg.httpPort}/admin/api/sessions`;
  });

  afterAll(async () => {
    db?.close();
    await processes.stop();
  });

  function seed(protocol: string, closed = true) {
    const id = randomUUID();
    const bytes = Buffer.from(id.replaceAll("-", ""), "hex");
    const now = new Date().toISOString();
    db.run("INSERT INTO sessions (id, remote_address, started, ended, protocol) VALUES (?, ?, ?, ?, ?)",
      [bytes, "127.0.0.1:0", now, closed ? now : null, protocol]);
    db.run("INSERT INTO recordings (id, name, started, session_id, kind, metadata) VALUES (randomblob(16), 'screen', ?, ?, 'desktop', '{}')",
      [now, bytes]);
    mkdirSync(join(root, id), { recursive: true });
    const path = join(root, id, "screen");
    writeFileSync(path + ".index", "index");
    return { id, path, hasRow: () => !!db.query("SELECT 1 FROM recordings WHERE session_id = ?").get(bytes) };
  }

  function request(path: string, method = "DELETE") {
    return fetch(url + path, { method, headers: { "X-Gated-Token": "token-value" }, tls: { rejectUnauthorized: false } });
  }

  test("a session ending after the audit is left for the next cleanup", async () => {
    const first = seed("WebRDP");
    const late = seed("WebVNC", false);
    db.exec(`CREATE TRIGGER end_late AFTER INSERT ON management_audit
      WHEN json_extract(NEW."values", '$.event') = 'session.delete' BEGIN
      UPDATE sessions SET ended = started WHERE protocol = 'WebVNC' AND ended IS NULL;
    END`);
    try {
      const result = await request("/closed");
      expect(await result.json()).toBe(1);
      expect(first.hasRow()).toBe(false);
      expect(late.hasRow()).toBe(true);
      expect(existsSync(late.path + ".index")).toBe(true);
    } finally {
      db.exec("DROP TRIGGER end_late");
      await request("/closed");
    }
  });

  test("deletes more than one batch with one matching audit record", async () => {
    const now = new Date().toISOString();
    db.run(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<501)
      INSERT INTO sessions (id, remote_address, started, ended, protocol)
      SELECT randomblob(16), '127.0.0.1:0', ?, ?, 'SSH' FROM seq`, [now, now]);
    const response = await request("/closed");
    expect(await response.json()).toBe(501);
    const audit = db.query(`SELECT json_array_length("values", '$.session_ids') AS count
      FROM management_audit WHERE json_extract("values", '$.sessions_deleted') = 501`).all();
    expect(audit).toEqual([{ count: 501 }]);
  });

  test("missing payload does not leave a desktop index", async () => {
    const rec = seed("WebRDP");
    expect((await request("/" + rec.id)).ok).toBe(true);
    expect(existsSync(rec.path + ".index")).toBe(false);
    expect(rec.hasRow()).toBe(false);
  });

  for (const bulk of [false, true]) {
    test(`failed ${bulk ? "bulk" : "single"} removal keeps the recording retryable`, async () => {
      const rec = seed("WebVNC");
      mkdirSync(rec.path);
      const path = bulk ? "/closed" : "/" + rec.id;
      const result = await request(path);
      rmdirSync(rec.path);
      expect(result.ok).toBe(false);
      expect(rec.hasRow()).toBe(true);
      expect((await request(path)).ok).toBe(true);
      expect(rec.hasRow()).toBe(false);
      expect(existsSync(rec.path + ".index")).toBe(false);
    });
  }

  test("desktop protocol filters select the matching web sessions", async () => {
    const rdp = seed("WebRDP");
    const vnc = seed("WebVNC");
    for (const [family, rec] of [["rdp", rdp], ["vnc", vnc]] as const) {
      const result = await request("?protocol=" + family, "GET");
      expect((await result.json()).items.map((s: { id: string }) => s.id)).toEqual([rec.id]);
    }
  });
});
