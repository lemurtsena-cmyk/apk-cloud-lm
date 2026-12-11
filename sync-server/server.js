// ============================================================================
// SERVEUR DE SYNCHRONISATION — MÉLAMINE & MÉTALLIQUE by Lemur Tsena
// ----------------------------------------------------------------------------
// * Sert l'application web (SPA compilée) sur /
// * Expose une API de synchronisation multi-appareils sur /api/*
// * Sert aussi l'URL d'appairage /pair pour l'APK Android
//
// Démarrage : npm install && npm start
// Variables : PORT (défaut 8080), DATA_DIR, JWT_SECRET, ALLOW_RESET
// ============================================================================
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { load, persist, flush } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8080);
const JWT_SECRET =
  process.env.JWT_SECRET ||
  (() => {
    const generated = crypto.randomBytes(32).toString('hex');
    console.warn(
      '⚠️  JWT_SECRET non défini : secret aléatoire généré au démarrage.\n' +
        '    → Toutes les sessions seront invalidées à chaque redémarrage.\n' +
        '    → En production, définissez JWT_SECRET.'
    );
    return generated;
  })();
const TOKEN_TTL = '30d';

// Clés de données synchronisées (tout le métier de l'ERP)
const SYNC_KEYS = new Set([
  'mm_products_ar_v1',
  'mm_orders_ar_v1',
  'mm_customers_ar_v1',
  'mm_expenses_ar_v1',
  'mm_manual_sales_v1',
]);

// Comptes locaux / préférences : NE PAS synchroniser (sessions propres à chaque appareil)
const LOCAL_ONLY_PREFIXES = ['mm_session_user_v1', 'mm_autobackup_v1', 'mm_sync_'];

const db = load();
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '12mb' }));

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------
const now = () => new Date().toISOString();
const id = (prefix) => `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
const norm = (s) => String(s || '').trim().toLowerCase();

const WORKSPACE_NAME_RE = /^[\p{L}\p{N} &'’\-.]{2,60}$/u;
const USERNAME_RE = /^[a-z0-9_.\-]{3,24}$/;
const JOIN_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newJoinCode() {
  let code;
  do {
    code = Array.from(
      { length: 6 },
      () => JOIN_CODE_ALPHABET[crypto.randomInt(JOIN_CODE_ALPHABET.length)]
    ).join('');
  } while (db.joinCodes[code]);
  return code;
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    fullName: u.fullName,
    workspaceId: u.workspaceId,
    createdAt: u.createdAt,
  };
}

function workspaceSummary(workspaceId) {
  const ws = db.workspaces[workspaceId];
  if (!ws) return null;
  const memberCount = Object.values(db.members).filter(
    (m) => m.workspaceId === workspaceId
  ).length;
  return { id: ws.id, name: ws.name, createdAt: ws.createdAt, memberCount };
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, ws: user.workspaceId, role: user.role },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL }
  );
}

function auth(req, res, next) {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token manquant.' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.users[payload.sub];
    if (!user) return res.status(401).json({ error: 'Compte introuvable.' });
    if (user.workspaceId !== payload.ws) {
      return res.status(401).json({ error: 'Espace de travail modifié.' });
    }
    req.user = user;
    req.workspaceId = user.workspaceId;
    return next();
  } catch {
    return res.status(401).json({ error: 'Session expirée, reconnectez-vous.' });
  }
}

// ---------------------------------------------------------------------------
// Santé
// ---------------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'lemur-tsena-sync',
    version: 1,
    time: now(),
    workspaces: Object.keys(db.workspaces).length,
    users: Object.keys(db.users).length,
    syncKeys: [...SYNC_KEYS],
  });
});

// ---------------------------------------------------------------------------
// Inscription : crée un espace de travail + le compte administrateur
// ---------------------------------------------------------------------------
app.post('/api/auth/register', async (req, res) => {
  const { workspaceName, username, password, fullName } = req.body || {};

  if (!WORKSPACE_NAME_RE.test(String(workspaceName || '').trim())) {
    return res.status(400).json({
      error: "Nom d'entreprise invalide (2 à 60 caractères).",
    });
  }
  if (!USERNAME_RE.test(norm(username))) {
    return res.status(400).json({
      error:
        'Identifiant invalide : 3 à 24 caractères, lettres minuscules, chiffres, . _ -',
    });
  }
  if (String(password || '').length < 6) {
    return res.status(400).json({ error: 'Mot de passe : 6 caractères minimum.' });
  }

  const uname = norm(username);
  if (Object.values(db.users).some((u) => u.username === uname)) {
    return res.status(409).json({ error: 'Cet identifiant est déjà utilisé.' });
  }

  const workspaceId = id('ws');
  const userId = id('usr');

  db.workspaces[workspaceId] = {
    id: workspaceId,
    name: String(workspaceName).trim(),
    createdAt: now(),
    plan: 'standard',
  };
  db.users[userId] = {
    id: userId,
    workspaceId,
    username: uname,
    passwordHash: await bcrypt.hash(String(password), 10),
    role: 'ADMIN',
    fullName: String(fullName || '').trim() || 'Administrateur',
    createdAt: now(),
  };
  db.members[`${workspaceId}:${userId}`] = {
    workspaceId,
    userId,
    role: 'ADMIN',
    createdAt: now(),
  };
  persist();

  const user = db.users[userId];
  res.status(201).json({
    token: signToken(user),
    user: publicUser(user),
    workspace: workspaceSummary(workspaceId),
  });
});

// ---------------------------------------------------------------------------
// Connexion
// ---------------------------------------------------------------------------
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  const user = Object.values(db.users).find((u) => u.username === norm(username));
  if (!user) return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });

  const ok = await bcrypt.compare(String(password || ''), user.passwordHash);
  if (!ok) return res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });

  res.json({
    token: signToken(user),
    user: publicUser(user),
    workspace: workspaceSummary(user.workspaceId),
  });
});

// ---------------------------------------------------------------------------
// Appairage d'un appareil par code (pratique pour l'APK : pas de mot de passe)
// ---------------------------------------------------------------------------
app.post('/api/auth/code', (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  const entry = db.joinCodes[code];
  if (!entry) return res.status(404).json({ error: "Code d'appairage inconnu ou expiré." });

  // Le code ouvre une session sur le compte administrateur de l'espace
  const admin = Object.values(db.users).find(
    (u) => u.workspaceId === entry.workspaceId && u.role === 'ADMIN'
  );
  if (!admin) return res.status(410).json({ error: 'Aucun compte administrateur dans cet espace.' });

  res.json({
    token: signToken(admin),
    user: publicUser(admin),
    workspace: workspaceSummary(entry.workspaceId),
  });
});

// ---------------------------------------------------------------------------
// Profil courant
// ---------------------------------------------------------------------------
app.get('/api/me', auth, (req, res) => {
  res.json({
    user: publicUser(req.user),
    workspace: workspaceSummary(req.workspaceId),
    serverTime: now(),
  });
});

// ---------------------------------------------------------------------------
// Génération d'un code d'appairage (réservé aux administrateurs)
// ---------------------------------------------------------------------------
app.post('/api/pair-code', auth, (req, res) => {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Réservé au compte administrateur.' });
  }
  const code = newJoinCode();
  db.joinCodes[code] = {
    workspaceId: req.workspaceId,
    createdAt: now(),
    createdBy: req.user.id,
  };
  // On ne garde que les 25 derniers codes de l'espace
  const mine = Object.entries(db.joinCodes)
    .filter(([, v]) => v.workspaceId === req.workspaceId)
    .sort((a, b) => a[1].createdAt.localeCompare(b[1].createdAt));
  while (mine.length > 25) {
    const [oldCode] = mine.shift();
    delete db.joinCodes[oldCode];
  }
  persist();
  res.status(201).json({ code, expiresInDays: 0 });
});

// ---------------------------------------------------------------------------
// SYNCHRONISATION — lecture
// ---------------------------------------------------------------------------
app.get('/api/sync', auth, (req, res) => {
  const data = {};
  const revs = {};
  for (const key of SYNC_KEYS) {
    const blob = db.blobs[`${req.workspaceId}:${key}`];
    if (blob) {
      data[key] = blob.payload;
      revs[key] = blob.rev;
    }
  }
  res.json({
    workspaceId: req.workspaceId,
    keys: data,
    revs,
    serverTime: now(),
  });
});

// ---------------------------------------------------------------------------
// SYNCHRONISATION — écriture (idempotente, horodatée)
// ---------------------------------------------------------------------------
app.put('/api/sync/:key', auth, (req, res) => {
  const key = String(req.params.key || '');
  if (!SYNC_KEYS.has(key)) {
    return res.status(400).json({ error: `Clé non synchronisable : ${key}` });
  }
  const payload = req.body?.data;
  if (payload === undefined) {
    return res.status(400).json({ error: 'Champ « data » manquant.' });
  }

  const storageKey = `${req.workspaceId}:${key}`;
  const previous = db.blobs[storageKey];
  const rev = (previous?.rev || 0) + 1;

  db.blobs[storageKey] = {
    key,
    rev,
    updatedAt: now(),
    updatedBy: req.user.id,
    payload,
  };
  persist();

  res.json({
    ok: true,
    key,
    rev,
    updatedAt: db.blobs[storageKey].updatedAt,
    updatedBy: publicUser(req.user),
    serverTime: now(),
  });
});

// ---------------------------------------------------------------------------
// SYNCHRONISATION — écriture groupée (utilisée au premier envoi)
// ---------------------------------------------------------------------------
app.post('/api/sync/batch', auth, (req, res) => {
  const entries = req.body?.entries || {};
  const applied = {};
  let touched = false;

  for (const [key, payload] of Object.entries(entries)) {
    if (!SYNC_KEYS.has(key) || payload === undefined) continue;
    const storageKey = `${req.workspaceId}:${key}`;
    const rev = (db.blobs[storageKey]?.rev || 0) + 1;
    db.blobs[storageKey] = {
      key,
      rev,
      updatedAt: now(),
      updatedBy: req.user.id,
      payload,
    };
    applied[key] = rev;
    touched = true;
  }

  if (touched) persist();
  res.json({ ok: true, applied, serverTime: now() });
});

// ---------------------------------------------------------------------------
// EXPORT COMPLET (sauvegarde serveur)
// ---------------------------------------------------------------------------
app.get('/api/export', auth, (req, res) => {
  const keys = {};
  for (const key of SYNC_KEYS) {
    const blob = db.blobs[`${req.workspaceId}:${key}`];
    if (blob) keys[key] = blob.payload;
  }
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="lemurtsena_cloud_${new Date().toISOString().slice(0, 10)}.json"`
  );
  res.json({
    app: 'melamine-metallique-lemur-tsena',
    schemaVersion: 1,
    source: 'cloud',
    exportedAt: now(),
    workspace: workspaceSummary(req.workspaceId),
    keys,
  });
});

// ---------------------------------------------------------------------------
// PAGE D'APPAIRAGE (ouverte par l'APK)
// ---------------------------------------------------------------------------
app.get('/pair', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pair.html'));
});

// ---------------------------------------------------------------------------
// Application web compilée
// ---------------------------------------------------------------------------
const WEB_DIR = process.env.WEB_DIR || path.join(__dirname, 'public');
app.use(
  express.static(WEB_DIR, {
    index: 'index.html',
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

// Toute route non-API retombe sur l'application (SPA)
app.get(/^(?!\/api\/).*/, (_req, res) => {
  const indexFile = path.join(WEB_DIR, 'index.html');
  if (fs.existsSync(indexFile)) return res.sendFile(indexFile);
  return res
    .status(404)
    .send("Application non compilée : lancez `npm run build` dans le dossier de l'ERP.");
});

app.use((_req, res) => res.status(404).json({ error: 'Route inconnue.' }));

// Gestion d'erreur globale — ne jamais fuiter de stack trace au client
app.use((err, _req, res, _next) => {
  console.error('❌', err);
  res.status(500).json({ error: 'Erreur interne du serveur.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Synchronisation Lemur Tsena sur http://0.0.0.0:${PORT}`);
  console.log(`   Santé   : http://localhost:${PORT}/api/health`);
  console.log(`   Appairage : http://localhost:${PORT}/pair`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try {
      flush();
    } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
  });
}

export { app, server, SYNC_KEYS, LOCAL_ONLY_PREFIXES };
