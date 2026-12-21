// The team server's store: one SQLite file. Node's own driver, so installing needs nothing native.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
create table if not exists people (
  id text primary key, name text not null, role text not null, grp text, created_at integer not null
);
create table if not exists devices (
  id text primary key, person_id text not null references people(id), public_key text not null unique,
  label text, status text not null, created_at integer not null, approved_by text, removed_at integer
);
create table if not exists invites (
  code_hash text primary key, kind text not null, name text, role text, grp text, person_id text,
  created_by text, created_at integer not null, expires_at integer not null, used_at integer
);
create table if not exists messages (
  id text primary key, from_person text not null, from_device text not null, to_person text not null,
  kind text not null, text text not null, reply_to text, sent_at integer not null, sig text not null,
  delivered_at integer
);
create index if not exists messages_to on messages(to_person, delivered_at);
create index if not exists messages_from on messages(from_person, sent_at);
create table if not exists nonces (nonce text primary key, at integer not null);
create table if not exists log (
  seq integer primary key autoincrement, at integer not null, actor text, event text not null, data text
);
create table if not exists settings (key text primary key, value text not null);
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal; pragma foreign_keys = on;');
  db.exec(SCHEMA);
  return db;
}

/** Appends to the log. Nothing in the log is ever edited. */
export function log(db, actor, event, data = {}) {
  db.prepare('insert into log (at, actor, event, data) values (?, ?, ?, ?)').run(
    Date.now(),
    actor ?? null,
    event,
    JSON.stringify(data),
  );
}

export function getSetting(db, key, fallback) {
  const row = db.prepare('select value from settings where key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}
export function setSetting(db, key, value) {
  db.prepare('insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}
