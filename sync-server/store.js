// ============================================================================
// Stockage persistant — fichier JSON atomique.
// Zéro dépendance native : fonctionne sur tous les hébergeurs Node
// (Render, Railway, Fly.io, VPS…) sans compilation.
//
// ⚠️ Sur un hébergeur à système de fichiers éphémère (Railway, Fly, Render free),
//    montez un VOLUME sur DATA_DIR pour que les données survivent aux redéploiements.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const EMPTY_DB = {
  version: 1,
  createdAt: new Date().toISOString(),
  workspaces: {},  // id -> { id, name, createdAt, plan }
  users: {},       // id -> { id, workspaceId, username, passwordHash, role, fullName, createdAt }
  members: {},     // `${workspaceId}:${userId}` -> { workspaceId, userId, role }
  joinCodes: {},   // code -> { workspaceId, createdAt, createdBy }
  blobs: {},       // `${workspaceId}:${key}` -> { key, rev, updatedAt, updatedBy, payload }
};

let db = null;
let writeTimer = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function load() {
  ensureDir();
  if (db) return db;
  if (fs.existsSync(DB_FILE)) {
    try {
      db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      // garde-fous si le fichier a été écrit par une version antérieure
      for (const k of Object.keys(EMPTY_DB)) {
        if (db[k] === undefined) db[k] = structuredClone(EMPTY_DB[k]);
      }
    } catch (e) {
      console.error('⚠️ db.json illisible, sauvegarde puis réinitialisation :', e.message);
      try {
        fs.copyFileSync(DB_FILE, DB_FILE + '.corrupt-' + Date.now());
      } catch {}
      db = structuredClone(EMPTY_DB);
    }
  } else {
    db = structuredClone(EMPTY_DB);
    persistNow();
  }
  return db;
}

function persistNow() {
  if (!db) return;
  ensureDir();
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), 'utf8');
  fs.renameSync(tmp, DB_FILE); // écriture atomique
}

// Écriture différée pour ne pas saturer le disque sur les rafales de sync
export function persist() {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      persistNow();
    } catch (e) {
      console.error('❌ Écriture db.json impossible :', e.message);
    }
  }, 120);
}

export function flush() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  persistNow();
}

export { DB_FILE, DATA_DIR };
