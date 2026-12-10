import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';

export function openStore(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), {recursive:true});
  const db=new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), revision INTEGER NOT NULL,
      body TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS builds (
      sha TEXT PRIMARY KEY, files TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), build_sha TEXT NOT NULL REFERENCES builds(sha),
      seed INTEGER NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS plays (
      id TEXT PRIMARY KEY, token_hash TEXT NOT NULL REFERENCES sessions(token_hash), project_id TEXT NOT NULL REFERENCES projects(id),
      build_sha TEXT NOT NULL REFERENCES builds(sha), body TEXT NOT NULL, created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS receipts (
      key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL
    ) STRICT;
  `);
  const statements = {
    event:db.prepare('INSERT INTO events(body) VALUES(?)'),
    events:db.prepare('SELECT seq,body FROM events ORDER BY seq DESC LIMIT 100'),
    revision:db.prepare('SELECT COALESCE(max(seq),0) rev FROM events'),
    run:db.prepare('INSERT INTO runs VALUES(?,?,?)'),
    runs:db.prepare('SELECT body FROM runs ORDER BY rowid DESC'),
    insert:db.prepare('INSERT INTO projects VALUES(?,?,?,?)'),
    update:db.prepare('UPDATE projects SET revision=?,body=? WHERE id=? AND revision=?'),
    get:db.prepare('SELECT body FROM projects WHERE id=?'),
    projects:db.prepare('SELECT body FROM projects ORDER BY rowid DESC'),
    saveBuild:db.prepare('INSERT INTO builds VALUES(?,?) ON CONFLICT DO NOTHING'),
    getBuild:db.prepare('SELECT files FROM builds WHERE sha=?'),
    session:db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)'),
    getSession:db.prepare('SELECT * FROM sessions WHERE token_hash=?'),
    play:db.prepare('INSERT INTO plays VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING'),
    playCount:db.prepare('SELECT count(*) count FROM plays WHERE project_id=? AND build_sha=?'),
    plays:db.prepare('SELECT body,created_at FROM plays WHERE project_id=? AND build_sha=? ORDER BY created_at DESC LIMIT 30'),
    receipt:db.prepare('SELECT * FROM receipts WHERE key=?'), saveReceipt:db.prepare('INSERT INTO receipts VALUES(?,?,?,?)'),
  };
  return {db,s:statements,transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); db.exec('COMMIT'); return result; }
    catch(e) { db.exec('ROLLBACK'); throw e; }
  }};
}
