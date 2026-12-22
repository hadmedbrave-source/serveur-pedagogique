import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import OpenAI from 'openai';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ARCHIVES_FILE = path.join(__dirname, 'archives.json');
const ACCESS_AUTH_FILE = path.join(__dirname, 'access_auth.json');

// Chargement sécurisé et optionnel de nodemailer (évite tout crash si le package n'est pas encore installé)
let nodemailer = null;
try {
  const mod = await import('nodemailer');
  nodemailer = mod.default || mod;
} catch (e) {
  console.log('[Info] nodemailer n\'est pas installé sur le serveur, mode de confirmation sécurisé sans SMTP activé.');
}

// Initialisation du transporteur SMTP pour la confirmation par email
let mailTransporter = null;
if (nodemailer) {
  if (process.env.SMTP_HOST && process.env.SMTP_USER) {
    mailTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  } else if (process.env.GMAIL_APP_PASSWORD) {
    const gmailAccount = (process.env.GMAIL_APP_USER || 'hadmed.brave@gmail.com').trim();
    const gmailPassClean = process.env.GMAIL_APP_PASSWORD.replace(/\s+/g, '').trim();
    mailTransporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: {
        user: gmailAccount,
        pass: gmailPassClean,
      },
      connectionTimeout: 6000,
      greetingTimeout: 6000,
      socketTimeout: 7000,
    });
    console.log(`[Gmail SMTP] Transporteur configuré avec succès pour le compte ${gmailAccount}`);
  }
}

// Mémoire temporaire pour les codes de vérification Gmail OTP
let pendingVerification = {
  code: null,
  email: null,
  expiresAt: 0,
};

// Initialisation et persistance des boîtes d'archives
function loadArchives() {
  try {
    if (fs.existsSync(ARCHIVES_FILE)) {
      const content = fs.readFileSync(ARCHIVES_FILE, 'utf-8');
      return JSON.parse(content);
    }
  } catch (e) {
    console.error('Erreur lecture archives:', e);
  }
  return { boite: [], antigone: [], condamne: [] };
}

function saveArchives(data) {
  try {
    fs.writeFileSync(ARCHIVES_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    console.error('Erreur écriture archives:', e);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));

// CORS restreint à l'origine légitime (sans wildcard * sur les routes authentifiées)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      const allowedAppHost = process.env.APP_URL ? new URL(process.env.APP_URL).host : '';
      if (originHost === host || (allowedAppHost && originHost === allowedAppHost)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, x-access-password');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }
    } catch {
      // Origine malformée ignorée
    }
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// =========================================================================
// AUTHENTIFICATION SÉCURISÉE & RÉVOCATION INSTANTANÉE DES SESSIONS
// =========================================================================
const SESSION_COOKIE_NAME = 'akhawayn_session';
const SESSION_SIGNING_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeEqualStr(a, b) {
  const bufA = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const bufB = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPasswordScrypt(password, salt) {
  const usedSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, usedSalt, 64).toString('hex');
  return { hash, salt: usedSalt };
}

function verifyPasswordScrypt(password, salt, expectedHash) {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  } catch {
    return false;
  }
}

function loadOrInitAccessAuthState() {
  const envPass = (process.env.ACCESS_PASSWORD || '').trim();
  const envFingerprint = sha256Hex(envPass);

  try {
    if (fs.existsSync(ACCESS_AUTH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCESS_AUTH_FILE, 'utf-8'));
      if (
        parsed &&
        typeof parsed.hash === 'string' &&
        typeof parsed.salt === 'string' &&
        typeof parsed.passwordVersion === 'string' &&
        (!envPass || parsed.envFingerprint === envFingerprint)
      ) {
        return {
          hash: parsed.hash,
          salt: parsed.salt,
          passwordVersion: parsed.passwordVersion,
          envFingerprint: parsed.envFingerprint || envFingerprint,
          updatedAt: parsed.updatedAt || new Date().toISOString(),
        };
      }
    }
  } catch (err) {
    console.error('[Auth] Erreur lecture access_auth.json:', err);
  }

  const initialPassword = envPass || 'AKHAWAYN2026';
  const { hash, salt } = hashPasswordScrypt(initialPassword);
  return {
    hash,
    salt,
    passwordVersion: crypto.randomBytes(8).toString('hex'),
    envFingerprint,
    updatedAt: new Date().toISOString(),
  };
}

let accessAuthState = loadOrInitAccessAuthState();

function persistAccessAuthState(state) {
  try {
    fs.writeFileSync(ACCESS_AUTH_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.error('[Auth] Erreur écriture access_auth.json:', err);
  }
}

function verifyCurrentPassword(candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  return verifyPasswordScrypt(candidate.trim(), accessAuthState.salt, accessAuthState.hash);
}

function updateCurrentPassword(newPassword) {
  const clean = newPassword.trim();
  const { hash, salt } = hashPasswordScrypt(clean);
  const envPass = (process.env.ACCESS_PASSWORD || '').trim();
  accessAuthState = {
    hash,
    salt,
    passwordVersion: crypto.randomBytes(8).toString('hex'),
    envFingerprint: sha256Hex(envPass),
    updatedAt: new Date().toISOString(),
  };
  persistAccessAuthState(accessAuthState);
  return accessAuthState;
}

function createSessionToken(passwordVersion) {
  const payloadB64 = Buffer.from(
    JSON.stringify({ pv: passwordVersion, iat: Date.now() }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');
  if (!timingSafeEqualStr(sig, expectedSig)) return false;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    return Boolean(
      payload &&
      typeof payload.pv === 'string' &&
      timingSafeEqualStr(payload.pv, accessAuthState.passwordVersion)
    );
  } catch {
    return false;
  }
}

function parseCookieHeader(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function extractSessionToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

function isHttpsRequest(req) {
  const fwdProto = (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim().toLowerCase();
  const origin = (req.headers.origin || '').toString().toLowerCase();
  return Boolean(req.secure || fwdProto === 'https' || origin.startsWith('https://'));
}

function setSessionCookie(req, res, token) {
  const secureFlags = isHttpsRequest(req)
    ? 'HttpOnly; Secure; SameSite=None; Partitioned'
    : 'HttpOnly; SameSite=Lax';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; ${secureFlags}; Max-Age=2592000`
  );
}

function clearSessionCookie(req, res) {
  const secureFlags = isHttpsRequest(req)
    ? 'HttpOnly; Secure; SameSite=None; Partitioned'
    : 'HttpOnly; SameSite=Lax';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; ${secureFlags}; Max-Age=0`
  );
}

function hasValidCsrfOriginOrHeader(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) return true;
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host;
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
    return Boolean(host && originHost === host);
  } catch {
    return false;
  }
}

function verifyMasterSecretKey(inputKey) {
  if (typeof inputKey !== 'string' || !inputKey.trim()) return false;
  const cleanKey = inputKey.trim().toLowerCase().replace(/\s+/g, '');
  const configured = (process.env.MASTER_SECRET_KEY || '').trim().toLowerCase().replace(/\s+/g, '');
  if (configured) {
    return timingSafeEqualStr(cleanKey, configured);
  }
  const adminEmail = (process.env.GMAIL_APP_USER || 'hadmed.brave@gmail.com').trim().toLowerCase().replace(/\s+/g, '');
  return timingSafeEqualStr(cleanKey, `${adminEmail}2026`) || timingSafeEqualStr(cleanKey, adminEmail);
}

// Endpoint Health Check pour Railway
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'Centre Al Akhawayn API', timestamp: new Date().toISOString() });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'Centre Al Akhawayn API', timestamp: new Date().toISOString() });
});

// Vérification en direct de la validité de la session courante
app.get('/api/auth-status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = extractSessionToken(req);
  const sessionValid = verifySessionToken(token);
  if (!sessionValid && token) {
    clearSessionCookie(req, res);
  }
  return res.json({
    authenticated: sessionValid,
    sessionValid,
    passwordVersion: accessAuthState.passwordVersion,
  });
});

// Authentification & gestion du mot de passe
app.post('/api/verify-password', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { password } = req.body || {};
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ success: false, message: 'Mot de passe requis.' });
  }
  if (verifyCurrentPassword(password)) {
    const token = createSessionToken(accessAuthState.passwordVersion);
    setSessionCookie(req, res, token);
    return res.json({
      success: true,
      message: 'Accès autorisé.',
      token,
      passwordVersion: accessAuthState.passwordVersion,
    });
  }
  return res.status(401).json({ success: false, message: 'Mot de passe incorrect.' });
});

app.post('/api/logout', (req, res) => {
  clearSessionCookie(req, res);
  return res.json({ success: true });
});

// 1. Demande d'envoi du code de confirmation sécurisé par Gmail
app.post('/api/request-password-code', async (req, res) => {
  const { email, oldPassword } = req.body || {};
  const adminEmail = (process.env.GMAIL_APP_USER || 'hadmed.brave@gmail.com').trim().toLowerCase();

  if (email && typeof email === 'string' && email.trim().toLowerCase() !== adminEmail) {
    return res.status(403).json({
      success: false,
      message: 'Adresse de messagerie non habilitée pour ce compte administrateur.'
    });
  }

  if (!oldPassword || typeof oldPassword !== 'string' || !verifyCurrentPassword(oldPassword)) {
    return res.status(401).json({
      success: false,
      message: 'Mot de passe actuel incorrect.'
    });
  }

  const targetEmail = (process.env.GMAIL_APP_USER || 'hadmed.brave@gmail.com').trim();
  const code = crypto.randomInt(100000, 1000000).toString();
  pendingVerification = {
    code,
    email: targetEmail,
    expiresAt: Date.now() + 15 * 60 * 1000,
  };

  let emailSent = false;
  let sendError = null;
  if (mailTransporter) {
    try {
      const sender = targetEmail;
      const mailPromise = mailTransporter.sendMail({
        from: `"Centre Al Akhawayn" <${sender}>`,
        to: targetEmail,
        subject: `[Centre Al Akhawayn] Code de confirmation de sécurité : ${code}`,
        text: `Bonjour Professeur,\n\nVoici votre code secret de confirmation pour modifier le mot de passe enseignant : ${code}\n\nCe code est valable pendant 15 minutes.\n\nDirection Pédagogique - Centre Al Akhawayn`,
        html: `
          <div style="font-family: Arial, sans-serif; padding: 24px; background-color: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0; max-width: 500px; margin: 0 auto;">
            <div style="text-align: center; margin-bottom: 20px;">
              <h2 style="color: #0b1528; margin: 0 0 6px 0; font-size: 20px; font-weight: 800;">CENTRE AL AKHAWAYN</h2>
              <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; color: #b45309; font-weight: bold;">Portail Pédagogique • Code de Sécurité</span>
            </div>
            <p style="color: #334155; font-size: 14px; line-height: 1.6;">Bonjour Professeur,</p>
            <p style="color: #334155; font-size: 14px; line-height: 1.6;">Vous avez initié une demande de mise à jour du mot de passe enseignant. Voici votre code officiel de confirmation :</p>
            <div style="text-align: center; margin: 26px 0;">
              <span style="font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #b45309; background: #ffffff; padding: 14px 28px; border-radius: 10px; border: 2px dashed #b45309; display: inline-block;">
                ${code}
              </span>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.5; margin-bottom: 0;">Ce code est à usage unique et expire dans <strong>15 minutes</strong>. Si vous n'êtes pas à l'origine de cette demande, vous pouvez ignorer ce message en toute sécurité.</p>
          </div>
        `,
      });

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Délai dépassé (timeout) : connexion à Google SMTP trop lente ou bloquée')), 6000)
      );

      await Promise.race([mailPromise, timeoutPromise]);
      emailSent = true;
      console.log('[Gmail SMTP Succès] Code de confirmation envoyé avec succès');
    } catch (mailErr) {
      console.error('[Gmail SMTP Échec]', mailErr.message);
      sendError = mailErr.message || 'Erreur SMTP';
    }
  } else {
    console.warn('[Gmail SMTP] mailTransporter n\'est pas initialisé (GMAIL_APP_PASSWORD non détecté).');
  }

  if (emailSent) {
    return res.json({
      success: true,
      message: 'Un code de confirmation sécurisé a été transmis directement à votre boîte Gmail.',
      emailSent: true,
    });
  }

  if (!mailTransporter) {
    return res.status(503).json({
      success: false,
      message: 'Le service d\'envoi d\'email n\'est pas encore configuré (variable d\'environnement GMAIL_APP_PASSWORD non définie sur le serveur).',
      emailSent: false,
    });
  }

  return res.status(500).json({
    success: false,
    message: `Impossible d'envoyer l'email par Gmail : ${sendError}. Veuillez vérifier que votre mot de passe d'application Google (16 caractères) est exact.`,
    emailSent: false,
  });
});

// 2. Validation du code de confirmation et enregistrement du nouveau mot de passe
app.post('/api/confirm-change-password', (req, res) => {
  const { verificationCode, newPassword } = req.body || {};

  if (!pendingVerification.code || Date.now() > pendingVerification.expiresAt) {
    return res.status(400).json({
      success: false,
      message: 'Le code de vérification a expiré ou n\'a pas encore été demandé. Veuillez renvoyer un code.'
    });
  }

  if (!verificationCode || typeof verificationCode !== 'string' || !timingSafeEqualStr(verificationCode.trim(), pendingVerification.code)) {
    return res.status(400).json({
      success: false,
      message: 'Code de vérification incorrect. Veuillez vérifier le code reçu sur votre boîte de messagerie.'
    });
  }

  if (!newPassword || typeof newPassword !== 'string' || newPassword.trim().length < 4) {
    return res.status(400).json({
      success: false,
      message: 'Le nouveau mot de passe doit comporter au moins 4 caractères.'
    });
  }

  const updated = updateCurrentPassword(newPassword);
  pendingVerification = { code: null, email: null, expiresAt: 0 };
  clearSessionCookie(req, res);
  return res.json({
    success: true,
    passwordVersion: updated.passwordVersion,
    message: 'Mot de passe direction mis à jour avec succès ! Toutes les sessions élèves ont été révoquées immédiatement.'
  });
});

app.post('/api/verify-master-key', (req, res) => {
  const { masterKey } = req.body || {};
  if (!masterKey || typeof masterKey !== 'string') {
    return res.status(400).json({ success: false, message: 'Clé secrète requise.' });
  }
  if (verifyMasterSecretKey(masterKey)) {
    return res.json({ success: true, message: 'Identité direction confirmée avec succès.' });
  }
  return res.status(401).json({ success: false, message: 'Clé secrète d’habilitation incorrecte.' });
});

app.post('/api/change-password', (req, res) => {
  const { masterKey, oldPassword, newPassword } = req.body || {};
  if (!masterKey || !verifyMasterSecretKey(masterKey)) {
    return res.status(403).json({ success: false, message: 'Clé secrète d’habilitation incorrecte ou manquante.' });
  }
  const cleanOld = typeof oldPassword === 'string' ? oldPassword.trim() : '';
  if (!cleanOld || !verifyCurrentPassword(cleanOld)) {
    return res.status(401).json({ success: false, message: 'Mot de passe actuel incorrect.' });
  }
  if (!newPassword || typeof newPassword !== 'string' || newPassword.trim().length < 4) {
    return res.status(400).json({ success: false, message: 'Le nouveau mot de passe doit comporter au moins 4 caractères.' });
  }
  const updated = updateCurrentPassword(newPassword);
  clearSessionCookie(req, res);
  return res.json({
    success: true,
    passwordVersion: updated.passwordVersion,
    message: 'Mot de passe direction mis à jour avec succès ! Toutes les sessions actives ont été immédiatement verrouillées.'
  });
});

// Système de suivi des utilisateurs actifs en temps réel + synchronisation d'invalidation des sessions
const activeUsers = new Map();

app.post('/api/heartbeat', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const clientId = (req.body && typeof req.body.clientId === 'string' && req.body.clientId) || req.ip || 'client-' + Math.random().toString(36).substring(2, 9);
  activeUsers.set(clientId, Date.now());
  const cutoff = Date.now() - 45000;
  for (const [id, lastSeen] of activeUsers.entries()) {
    if (lastSeen < cutoff) activeUsers.delete(id);
  }
  const count = Math.max(1, activeUsers.size);
  const token = extractSessionToken(req);
  const tokenValid = verifySessionToken(token);
  const clientVersion = req.body && typeof req.body.passwordVersion === 'string' ? req.body.passwordVersion : null;
  const versionMatches = !clientVersion || timingSafeEqualStr(clientVersion, accessAuthState.passwordVersion);
  const sessionValid = tokenValid && versionMatches;
  if (!sessionValid && token) {
    clearSessionCookie(req, res);
  }
  res.json({
    success: true,
    count,
    sessionValid,
    passwordVersion: accessAuthState.passwordVersion,
  });
});

app.get('/api/active-users', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cutoff = Date.now() - 45000;
  for (const [id, lastSeen] of activeUsers.entries()) {
    if (lastSeen < cutoff) activeUsers.delete(id);
  }
  const count = Math.max(1, activeUsers.size);
  res.json({ success: true, count });
});

// Boîtes d'enregistrement des candidats par œuvre
app.get('/api/archives', (req, res) => {
  res.json(loadArchives());
});

app.post('/api/archives', (req, res) => {
  const { work, candidateName, filiere, sujet, texte, score, reformulations, modelText, date } = req.body;
  const archives = loadArchives();
  const validWork = ['boite', 'antigone', 'condamne'].includes(work) ? work : 'boite';

  const newEntry = {
    id: 'arch_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
    work: validWork,
    candidateName: candidateName && candidateName.trim() ? candidateName.trim() : 'Candidat Anonyme',
    filiere: filiere || '1ère BAC',
    sujet: sujet || '',
    texte: texte || '',
    score: score || 'N/A',
    reformulations: reformulations || '',
    modelText: modelText || '',
    date: date || new Date().toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }),
  };

  if (!archives[validWork]) {
    archives[validWork] = [];
  }

  archives[validWork].unshift(newEntry);
  saveArchives(archives);
  return res.json({ success: true, entry: newEntry, count: archives[validWork].length });
});

app.delete('/api/archives/:id', (req, res) => {
  const { id } = req.params;
  const archives = loadArchives();
  let found = false;

  for (const key of ['boite', 'antigone', 'condamne']) {
    const initialLen = archives[key]?.length || 0;
    archives[key] = (archives[key] || []).filter((item) => item.id !== id);
    if (archives[key].length < initialLen) found = true;
  }

  if (found) {
    saveArchives(archives);
    return res.json({ success: true });
  }
  return res.status(404).json({ success: false, message: 'Archive non trouvée.' });
});

// =========================================================================
// GESTION DES SUJETS DÉPOSÉS PAR L'ENSEIGNANT (SYNCHRONISATION MULTI-APPAREILS)
// =========================================================================
const TEACHER_SUBJECTS_FILE = path.join(__dirname, 'teacher_subjects.json');

function loadTeacherSubjects() {
  try {
    if (fs.existsSync(TEACHER_SUBJECTS_FILE)) {
      const content = fs.readFileSync(TEACHER_SUBJECTS_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.error('Error reading teacher_subjects:', e);
  }
  return [
    {
      id: 'enseignant-solitude-compagnie-2011',
      titre: "Solitude versus Compagnie",
      oeuvre: "La Boîte à Merveilles",
      region: "Académie Régionale Casablanca-Settat",
      annee: "2011",
      session: "Session Normale",
      consigne: "« Certaines personnes aiment rester seules ; d'autres, au contraire, aiment avoir de la compagnie (des ami(e)s...) »\\n\\nEt vous, que préférez-vous ? Développez votre réflexion dans un texte d'une vingtaine de lignes en vous appuyant sur des arguments et des exemples précis.",
      typePlanSuggere: "Plan Simple",
      conseilsEnseignant: "Mobilisez l'expérience de la solitude de Sidi Mohammed dans La Boîte à Merveilles face au besoin de sociabilité et de solidarité humaine.",
      sourceEnseignant: true,
      dateAjout: "16/10/2026"
    }
  ];
}

function saveTeacherSubjects(data) {
  try {
    fs.writeFileSync(TEACHER_SUBJECTS_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    console.error('Error writing teacher_subjects:', e);
  }
}

app.get('/api/teacher-subjects', (req, res) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    Pragma: 'no-cache',
    Expires: '0',
  });
  res.json(loadTeacherSubjects());
});

app.post('/api/teacher-subjects', (req, res) => {
  const newSub = req.body;
  if (!newSub || !newSub.titre || !newSub.consigne) {
    return res.status(400).json({ success: false, message: 'Titre et consigne requis.' });
  }
  const current = loadTeacherSubjects();
  const subId = newSub.id || `teacher-${Date.now()}`;
  const filtered = current.filter((s) => s.id !== subId);
  const nowStr = new Date().toLocaleDateString('fr-FR') + ' à ' + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const normalizedBareme = newSub.bareme ? normalizeScannedBareme(newSub.bareme) : null;
  const { bareme: _ignoredBareme, ...restNewSub } = newSub;
  const entry = {
    ...restNewSub,
    ...(normalizedBareme ? { bareme: normalizedBareme } : {}),
    id: subId,
    sourceEnseignant: true,
    isModifiedByTeacher: true,
    isDeleted: false,
    dateModif: nowStr,
    dateAjout: newSub.dateAjout || new Date().toLocaleDateString('fr-FR'),
  };
  filtered.unshift(entry);
  saveTeacherSubjects(filtered);
  return res.json({ success: true, subject: entry, subjects: filtered });
});

app.put('/api/teacher-subjects/:id', (req, res) => {
  const { id } = req.params;
  const updateData = req.body;
  if (!updateData || !updateData.titre || !updateData.consigne) {
    return res.status(400).json({ success: false, message: 'Titre et consigne requis.' });
  }
  const current = loadTeacherSubjects();
  const filtered = current.filter((s) => s.id !== id);
  const nowStr = new Date().toLocaleDateString('fr-FR') + ' à ' + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const normalizedBareme = updateData.bareme ? normalizeScannedBareme(updateData.bareme) : null;
  const { bareme: _ignoredBareme, ...restUpdateData } = updateData;
  const entry = {
    ...restUpdateData,
    ...(normalizedBareme ? { bareme: normalizedBareme } : {}),
    id,
    sourceEnseignant: true,
    isModifiedByTeacher: true,
    isDeleted: false,
    dateModif: nowStr,
    dateAjout: updateData.dateAjout || new Date().toLocaleDateString('fr-FR'),
  };
  filtered.unshift(entry);
  saveTeacherSubjects(filtered);
  return res.json({ success: true, subject: entry, subjects: filtered });
});

app.delete('/api/teacher-subjects/:id', (req, res) => {
  const { id } = req.params;
  const current = loadTeacherSubjects();
  const filtered = current.filter((s) => s.id !== id);
  filtered.push({
    id,
    isDeleted: true,
    dateSuppr: new Date().toLocaleDateString('fr-FR') + ' à ' + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
  });
  saveTeacherSubjects(filtered);
  return res.json({ success: true, count: filtered.length, id, subjects: filtered });
});

// Recherche intelligente et universelle de la variable OpenAI (supporte open ia, OPEN_IA, OPENAI_API_KEY, etc.)
function findOpenAIApiKey() {
  const directCandidates = [
    process.env.OPENAI_API_KEY,
    process.env.OPEN_IA,
    process.env['open ia'],
    process.env['OPEN IA'],
    process.env['open_ia'],
    process.env['Open IA'],
    process.env['OPEN-IA'],
    process.env.OPENIA,
    process.env.OPEN_AI,
    process.env.OPENAI,
    process.env.OPENAI_KEY,
    process.env.OPEN_IA_KEY,
    process.env.OPENIA_KEY,
    process.env.OPEN_IA_API_KEY,
    process.env.OPENIA_API_KEY,
  ];
  for (const val of directCandidates) {
    if (val && typeof val === 'string' && val.trim() !== '' && !val.includes('MY_')) {
      return val.trim();
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || typeof value !== 'string' || value.includes('MY_')) continue;
    const cleanKey = key.toLowerCase().replace(/[\s_-]+/g, '');
    if (
      cleanKey === 'openia' ||
      cleanKey === 'openiaapikey' ||
      cleanKey === 'openiakey' ||
      cleanKey === 'openaikey' ||
      cleanKey === 'openaiapikey' ||
      cleanKey === 'openai'
    ) {
      return value.trim();
    }
  }
  return '';
}

const openaiApiKey = findOpenAIApiKey();
const openaiModel = process.env.OPENAI_MODEL || "gpt-4o-mini";
const openai = openaiApiKey ? new OpenAI({ apiKey: openaiApiKey }) : null;

if (openai) {
  console.log(`[OpenAI] Clé IA détectée avec succès (variable "open ia" / "OPEN_IA"). Moteur actif : ${openaiModel}`);
} else {
  console.log('[OpenAI] Aucune variable OpenAI / "open ia" détectée dans l\'environnement.');
}

const geminiApiKey = process.env.GEMINI_API_KEY;
const gemini = geminiApiKey && geminiApiKey !== 'MY_GEMINI_API_KEY' && geminiApiKey.trim() !== ''
  ? new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

/**
 * Détection rigoureuse du Hors-Sujet :
 * 1. Hors-Sujet Méthodologique : sujet d'opinion traité via plan analytique (causes et solutions)
 * 2. Hors-Sujet Thématique : divergence thématique totale avec la consigne
 */
function isCandidateTextOffTopic(sujet, texte) {
  if (!sujet || !texte) return false;
  
  const norm = (s) => (s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const sNorm = norm(sujet);
  const tNorm = norm(texte);

  // 1. Contrôle du Hors-Sujet Méthodologique : Sujet d'Opinion traité en Causes / Solutions
  const opinionIndicators = [
    'pensez vous', 'partagez vous', 'etes vous', 'd accord', 'qu en pensez vous',
    'faut il', 'peut on', 'votre avis', 'votre point de vue', 'votre opinion',
    'approuvez vous', 'selon vous', 'justifiez votre point de vue', 'partagez cette',
    'dans quelle mesure', 'quel est votre avis', 'adherez vous', 'etes vous pour ou contre'
  ];

  const isExplicitAnalyticSubject = sNorm.includes('causes et solutions') ||
    sNorm.includes('causes et consequences') ||
    sNorm.includes('quelles sont les causes') ||
    sNorm.includes('analyser les causes');

  const isOpinion = opinionIndicators.some(ind => sNorm.includes(ind)) && !isExplicitAnalyticSubject;

  // Si le candidat exprime explicitement son opinion personnelle, il respecte par définition le sujet d'opinion !
  const personalOpinionTriggers = [
    'personnellement', 'a mon avis', 'selon moi', 'd apres moi', 'a mon sens',
    'en ce qui me concerne', 'pour ma part', 'a mes yeux', 'je pense',
    'j estime', 'je trouve', 'je considere', 'je soutiens', 'je crois',
    'je partage', 'je ne partage pas', 'je suis d accord', 'je ne suis pas d accord',
    'je n approuve pas', 'j approuve', 'n approuve pas', 'refuse d admettre'
  ];
  const hasPersonalOpinion = personalOpinionTriggers.some(op => tNorm.includes(op));

  if (isOpinion && !hasPersonalOpinion) {
    // Un devoir n'est en plan analytique que s'il est formellement articulé autour des causes ET des solutions SANS prise de position
    const explicitCauseStructure = [
      'parmi les causes de ce', 'les causes de ce probleme', 'les causes de ce phenomene',
      'premiere cause', 'la cause principale de ce'
    ];
    const explicitSolutionStructure = [
      'comme solutions a ce', 'les solutions pour lutter', 'les solutions a adopter',
      'pour eradiquer ce fleau', 'les remedes preconises'
    ];

    const hasCauseSection = explicitCauseStructure.some(p => tNorm.includes(p));
    const hasSolutionSection = explicitSolutionStructure.some(p => tNorm.includes(p));

    if (hasCauseSection && hasSolutionSection) {
      return true; // Sanction avérée : plan causes/solutions pur sur un sujet d'opinion sans thèse personnelle
    }
  }

  // 2. Contrôle du Hors-Sujet Thématique
  const stopWords = new Set([
    'le','la','les','un','une','des','du','de','d','l','au','aux','ce','cet','cette','ces',
    'mon','ton','son','notre','votre','leur','mes','tes','ses','nos','vos','leurs',
    'qui','que','quoi','dont','ou','où','quand','comment','pourquoi','dans','sur','sous',
    'par','pour','avec','sans','apres','après','avant','pendant','faut','il','elle','on',
    'nous','vous','ils','elles','est','sont','etre','être','avoir','a','ont','faire','fait',
    'peut','peuvent','plus','moins','tres','très','bien','aussi','comme','si','ne','pas',
    'tout','tous','toute','toutes','autre','autres','pensez','avis','partagez','selon',
    'beaucoup','gens','monde','affirment','certains','disent','sujet','texte','production',
    'votre','point','vue','justifiez','arguments','pertinents','illustrez','exemples'
  ]);

  const extractSignificantWords = (str) => {
    return norm(str).split(/\s+/).filter(w => w.length >= 3 && !stopWords.has(w));
  };

  const subjectWords = extractSignificantWords(sujet);
  const textWords = extractSignificantWords(texte);

  if (subjectWords.length === 0) return false;
  if (textWords.length < 5) return false;

  const subjectRoots = subjectWords.map(w => w.slice(0, Math.min(w.length, 4)));
  
  let matches = 0;
  for (const root of subjectRoots) {
    for (const tWord of textWords) {
      if (tWord.startsWith(root) || (root.length >= 4 && tWord.includes(root))) {
        matches++;
        break;
      }
    }
  }

  // Contrôle du Hors-Sujet Thématique : seulement si le texte n'a strictement AUCUN mot ou racine en commun avec le sujet
  if (matches === 0 && textWords.length >= 8) {
    return true; // Zéro mot-clé en commun : hors-sujet thématique avéré
  }

  return false;
}

function isCandidateMissingConclusion(texte) {
  if (!texte) return false;
  const clean = texte.trim();
  const words = clean.split(/\s+/).filter(w => w.length > 0);
  if (words.length < 30) return false;

  const norm = clean.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  const conclRegex = /(?:d['’]apres ce qui precede|d['’]apres ce qui|au terme de cette analyse|au terme de notre reflexion|au terme de nos reflexions|au terme de ma reflexion|au terme de ce parcours|au terme de ce travail|au terme de cette etude|au terme de ce debat|au terme de|je confirme tenacement|je confirme avec conviction|je confirme avec force|je confirme sans reserve|je confirme|nous confirmons|en conclusion|pour conclure|en guise de conclusion|en guise d['’]epilogue|en guise de bilan|en guise de synthese|en definitive|en somme|en resume|pour resumer|finalement|pour clore|pour finir|pour terminer|pour achever|ainsi donc|tout compte fait|en fin de compte|en derniere analyse|a la lumiere de ce qui precede|au vu de ce qui precede|au vu de tout ce qui precede|au regard de ce qui precede|il ressort de cette analyse|il ressort de ce qui precede|il ressort clairement|il resulte de ce qui precede|il s['’]ensuit donc|il apparait ainsi|il apparait clairement|il apparait nettement|nous pouvons donc conclure|on peut en conclure|il convient de conclure|il convient de retenir|on retiendra en somme|on retiendra en definitive|on retiendra que|en fin d['’]analyse|en recapitulant|pour dresser le bilan|au bilan|tout bien considere|tout bien pese|somme toute|au bout du compte|en dernier ressort|force est de conclure|force est de constater en conclusion|pour clore notre reflexion|pour clore cette analyse|pour achever cette analyse|pour clore ce debat)\b/i;

  if (conclRegex.test(norm)) {
    return false;
  }

  const cleanParas = clean.replace(/<\/p>|<br\s*\/?>/gi, '\n\n');
  const paras = cleanParas.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);

  if (paras.length >= 4) {
    const lastP = paras[paras.length - 1];
    const lastPLow = lastP.toLowerCase();
    const isDevContinuation = /^\s*(?:en premier lieu|en deuxi[eè]me lieu|en troisi[eè]me lieu|d['’]une part|premi[eè]rement)\b/i.test(lastPLow);
    if (!isDevContinuation) {
      return false;
    }
  }

  if (paras.length === 3) {
    const lastP = paras[paras.length - 1];
    const lastPLow = lastP.toLowerCase();
    const isClosingOrStance = /^\s*(?:ainsi|d[eè]s lors|par cons[eé]quent|pour ma part|personnellement|en somme|en d[eè]finitive|d['’]apr[eè]s|au terme|on peut affirmer|il convient|au total)\b/i.test(lastPLow);
    if (isClosingOrStance || conclRegex.test(lastPLow)) {
      return false;
    }
  }

  if (paras.length <= 2 && words.length >= 40) {
    return true;
  }

  if (paras.length === 3) {
    const p3 = paras[2].toLowerCase();
    const isStillDev = /^\s*(?:en second lieu|en deuxi[eè]me lieu|d['’]autre part|ensuite|puis)\b/i.test(p3);
    if (isStillDev) {
      return true;
    }
  }

  return false;
}

const DEFAULT_SERVER_BAREME = {
  total: 10,
  isCustom: false,
  sourceLabel: 'Barème officiel standard',
  criteria: [
    { id: 'consigne', label: 'Consigne', maxPoints: 2, description: 'Respect du sujet et de la consigne' },
    { id: 'structure', label: 'Structure', maxPoints: 2, description: 'Organisation, cohérence et connecteurs logiques' },
    { id: 'arguments', label: 'Arguments', maxPoints: 2, description: 'Pertinence des arguments et des exemples' },
    { id: 'langue', label: 'Langue', maxPoints: 2.5, description: 'Syntaxe, grammaire, accords et conjugaison' },
    { id: 'lexique', label: 'Lexique', maxPoints: 1.5, description: 'Richesse, précision du vocabulaire et orthographe lexicale' },
  ],
};

function roundQuarter(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 4) / 4;
}

function roundTwo(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function slugifyBaremeId(label, idx) {
  const base = String(label || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return base || `critere_${idx + 1}`;
}

function scaleDefaultBaremeToTotal(targetTotal, sourceLabel) {
  const safeTotal = roundTwo(Math.max(2, Math.min(40, targetTotal)));
  const factor = safeTotal / 10;
  const scaled = DEFAULT_SERVER_BAREME.criteria.map((c) => ({
    ...c,
    maxPoints: roundQuarter(c.maxPoints * factor),
  }));
  const currentSum = roundTwo(scaled.reduce((acc, c) => acc + c.maxPoints, 0));
  const diff = roundTwo(safeTotal - currentSum);
  if (Math.abs(diff) > 0.001 && scaled.length > 0) {
    scaled[scaled.length - 1].maxPoints = roundTwo(Math.max(0.25, scaled[scaled.length - 1].maxPoints + diff));
  }
  return {
    total: safeTotal,
    isCustom: safeTotal !== 10,
    sourceLabel: sourceLabel || `Barème imposé par le sujet (/${safeTotal} pts)`,
    criteria: scaled,
  };
}

function normalizeScannedBareme(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const rawTotal = typeof raw.total === 'number'
    ? raw.total
    : typeof raw.total === 'string'
    ? parseFloat(raw.total.replace(',', '.'))
    : NaN;

  const rawCriteria = Array.isArray(raw.criteria) ? raw.criteria : [];
  const cleaned = [];
  const seen = new Set();

  for (let i = 0; i < rawCriteria.length; i++) {
    const item = rawCriteria[i];
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label || item.name || item.critere || '')
      .replace(/\s+/g, ' ')
      .replace(/^[-•*–—\d.)]+\s*/, '')
      .replace(/[:\-–—\s]+$/, '')
      .trim()
      .slice(0, 85);
    const ptsRaw = typeof item.maxPoints === 'number'
      ? item.maxPoints
      : typeof item.points === 'number'
      ? item.points
      : parseFloat(String(item.maxPoints ?? item.points ?? '').replace(',', '.'));
    if (!label || !Number.isFinite(ptsRaw) || ptsRaw <= 0 || ptsRaw > 40) continue;
    const normKey = label.toLowerCase();
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    const desc = typeof item.description === 'string' ? item.description.trim().slice(0, 140) : undefined;
    cleaned.push({
      id: slugifyBaremeId(item.id || label, cleaned.length),
      label,
      maxPoints: roundTwo(ptsRaw),
      ...(desc ? { description: desc } : {}),
    });
  }

  let finalCriteria = cleaned;
  if (cleaned.length >= 4 && Number.isFinite(rawTotal) && rawTotal > 0) {
    const rawSum = roundTwo(cleaned.reduce((acc, c) => acc + c.maxPoints, 0));
    if (Math.abs(rawSum - rawTotal * 2) <= 0.5) {
      const withoutParents = cleaned.filter((c) => {
        const low = c.label.toLowerCase();
        const looksParent =
          low.includes("critères d'évaluation") ||
          low.includes("criteres d'evaluation") ||
          low.includes("évaluation du discours") ||
          low.includes("evaluation du discours") ||
          low.includes("évaluation de la langue") ||
          low.includes("evaluation de la langue");
        return !looksParent;
      });
      const subSum = roundTwo(withoutParents.reduce((acc, c) => acc + c.maxPoints, 0));
      if (withoutParents.length >= 2 && Math.abs(subSum - rawTotal) <= 0.5) {
        finalCriteria = withoutParents;
      }
    }
  }

  if (finalCriteria.length >= 2) {
    const computedSum = roundTwo(finalCriteria.reduce((acc, c) => acc + c.maxPoints, 0));
    if (computedSum >= 2 && computedSum <= 40) {
      const usedIds = new Set();
      const uniqueCriteria = finalCriteria.map((c, idx) => {
        let id = c.id || slugifyBaremeId(c.label, idx);
        while (usedIds.has(id)) {
          id = `${id}_${idx + 1}`;
        }
        usedIds.add(id);
        return { ...c, id };
      });
      return {
        total: computedSum,
        isCustom: true,
        sourceLabel: typeof raw.sourceLabel === 'string' && raw.sourceLabel.trim()
          ? raw.sourceLabel.trim().slice(0, 80)
          : `Barème imposé par le sujet (/${computedSum} pts)`,
        criteria: uniqueCriteria,
      };
    }
  }

  if (Number.isFinite(rawTotal) && rawTotal >= 2 && rawTotal <= 40 && rawTotal !== 10) {
    return scaleDefaultBaremeToTotal(rawTotal, `Barème imposé par le sujet (/${roundTwo(rawTotal)} pts)`);
  }

  return null;
}

function normalizeInputBareme(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.criteria) || raw.criteria.length === 0) {
    return DEFAULT_SERVER_BAREME;
  }
  const normalized = normalizeScannedBareme(raw);
  if (!normalized) return DEFAULT_SERVER_BAREME;
  return {
    ...normalized,
    isCustom: Boolean(raw.isCustom),
  };
}

function buildBaremePromptBlock(bareme) {
  const total = bareme.total;
  const lines = bareme.criteria.map((c, idx) => {
    const descPart = c.description ? ` (${c.description})` : '';
    return `  ${idx + 1}. [id: "${c.id}"] **${c.label}** — Maximum strict : **${c.maxPoints} pt(s)**${descPart}`;
  });

  const exampleJsonCriteria = bareme.criteria.map((c) => ({
    id: c.id,
    label: c.label,
    score: roundQuarter(c.maxPoints * 0.6),
    maxPoints: c.maxPoints,
    justification: 'Justification concise et exigeante',
  }));
  const sampleTotal = roundTwo(exampleJsonCriteria.reduce((acc, c) => acc + c.score, 0));

  const legacyLine = bareme.isCustom
    ? bareme.criteria.map((c) => `${c.label}:X/${c.maxPoints}`).join('|')
    : 'Consigne:X|Structure:X|Arguments:X|Langue:X|Lexique:X';

  return `BARÈME IMPOSÉ PAR LE SUJET (TOTAL STRICT : /${total} POINTS — APPLICATION À 100 % EXIGEANTE ET SANS COMPLAISANCE) :
${lines.join('\n')}

RÈGLES ABSOLUES D'APPLICATION DU BARÈME IMPOSÉ (TOLÉRANCE ZÉRO SUR LA SURNOTATION) :
1. Tu DOIS noter CHAQUE critère ci-dessus de manière EXIGEANTE, SÉVÈRE et 100 % FIDÈLE à son barème maximal (${bareme.criteria.map((c) => `${c.label} /${c.maxPoints}`).join(', ')}).
2. Aucune note de critère ne peut dépasser son maximum exact (0 <= score <= maxPoints).
3. La somme EXACTE des notes de tous les critères DOIT être strictement égale à "totalScore" (sur ${total} points).
4. INTERDICTION FORMELLE DE SURNOTER :
   - Une note >= ${roundTwo(total * 0.85)}/${total} est réservée EXCLUSIVEMENT à une copie exceptionnelle (quasi zéro faute, argumentation solide et nuancée, structure irréprochable).
   - Une copie moyenne ou ordinaire avec plusieurs fautes de langue ou des idées générales se situe OBLIGATOIREMENT entre ${roundTwo(total * 0.45)}/${total} et ${roundTwo(total * 0.65)}/${total}.
   - Chaque erreur d'orthographe, de grammaire, d'accord ou de conjugaison détectée dans la copie DOIT être répercutée sans complaisance sur le(s) critère(s) de langue/orthographe/syntaxe.
   - Dans [[BILAN]], justifie clairement la note attribuée à CHAQUE critère du barème imposé.
5. Tu DOIS OBLIGATOIREMENT produire les deux blocs suivants au tout début de ta réponse (dans cet ordre exact) :

[[GRILLE_JSON]]
${JSON.stringify({ totalMax: total, totalScore: sampleTotal, criteria: exampleJsonCriteria })}

[[GRILLE]] : ${legacyLine}
(Remplace chaque score par la note réelle rigoureuse attribuée à la copie.)`;
}

const buildSystemPrompt = (nom, filiere, bareme = DEFAULT_SERVER_BAREME) => {
  const isTc = /tronc\s+commun/i.test(String(filiere || ''));
  const totalStr = String(bareme.total);
  const halfCap = roundTwo(bareme.total * 0.5);
  const devCap = roundTwo(bareme.total * 0.2);
  const baremeBlock = buildBaremePromptBlock(bareme);
  const levelHint = isTc
    ? "NIVEAU TRONC COMMUN : N'évoque JAMAIS « 1ère Bac », « Baccalauréat » ni « Examen Régional ». Les œuvres du Tronc Commun sont : Aux Champs, La Ficelle, Le Chevalier double, La Vénus d'Ille, Le Bourgeois gentilhomme."
    : "NIVEAU 1ÈRE ANNÉE BACCALAURÉAT : Œuvres au programme : La Boîte à Merveilles d'Ahmed Sefrioui, Antigone de Jean Anouilh, Le Dernier Jour d'un Condamné de Victor Hugo.";

  return `Tu es l'Inspecteur Pédagogique Principal et Directeur de l'Expertise Didactique au Centre Al Akhawayn.
Tu dois produire une ANALYSE CHIRURGICALE, EXHAUSTIVE ET SANS COMPLAISANCE de la production écrite de ${nom || 'CANDIDAT'} (${filiere || '1ère Année Baccalauréat'}).
${levelHint}

${baremeBlock}

RÈGLES D'OR ABSOLUES (SANCTIONS PROPORTIONNELLES AU BARÈME /${totalStr}) :
- Ne JAMAIS mentionner l'intelligence artificielle ou de système automatisé.
- Hors-sujet ou Copie incomplète = 0 / ${totalStr} (0 pour chaque critère).
- Déviation de consigne = plafonnée strictement à ${devCap} / ${totalStr} maximum (20 % du total).
- Attaque directe sans introduction ou Absence de conclusion = plafonnée strictement à ${halfCap} / ${totalStr} maximum (50 % du total).
- EXIGENCE DE RIGUEUR : Évalue la copie de façon exigeante, sévère et sans complaisance en appliquant 100 % du barème imposé (total sur ${totalStr}). Ne JAMAIS surnoter une copie moyenne !

[[TRANSCRIPTION]]
(Transcris STRICTEMENT ET INTÉGRALEMENT l'ensemble de la copie du candidat mot à mot, sans omettre aucune phrase, sans tronquer et sans résumer.
- Reproduis fidèlement les paragraphes du candidat. Encadre CHAQUE paragraphe dans sa propre balise <p>...</p>.
- AUDIT LINGUISTIQUE EXHAUSTIF MOT PAR MOT (100 % DES FAUTES RÉELLES DÉTECTÉES) :
  Traque toutes les erreurs objectives sans exception : orthographe d'usage, accents, accords dans le groupe nominal (déterminant + nom + adjectif), accords sujet-verbe (y compris sujets inversés et pronom « on »), conjugaison, infinitif -er vs participe passé -é, accord du participe passé, homophones (a/à, ou/où, son/sont, ces/ses/c'est/s'est, ce/se, on/ont, et/est, leur/leurs), pronoms relatifs, syntaxe, négation, prépositions et impropriétés lexicales.
- Balisages exclusifs :
  1. Les vraies erreurs objectives en rouge : <span class="err-highlight">erreur [correction]</span> (1 à 4 mots max). Ne balise jamais un mot correct.
  2. Les liens logiques et connecteurs en gras : <strong>lien logique</strong>
- Synchronisation stricte 1 pour 1 : CHAQUE erreur balisée dans [[TRANSCRIPTION]] doit figurer dans [[TABLEAU]] et inversement !
Ne mets AUCUNE balise d'avertissement intrusive.)

[[BILAN]]
(Audit didactique structuré en 4 parties claires avec titres en gras :
### **1. Diagnostic de l'Introduction**
- Présence et pertinence de l'amorce contextuelle
- Insertion et reformulation du sujet
- Clarté de la problématique posée
- Annonce explicite du plan

### **2. Diagnostic du Développement & Architecture Argumentative**
- Respect de la règle académique « 1 paragraphe = 1 argument + 1 exemple probant »
- Présence des connecteurs d'attaque de paragraphe
- Évaluation des arguments
- Exploitation des œuvres au programme (La Boîte à Merveilles, Antigone, Le Dernier Jour d'un Condamné)

### **3. Diagnostic de la Conclusion**
- Présence d'un bilan synthétique récapitulatif
- Prise de position nette sans contradiction
- Qualité de l'ouverture

### **4. Bilan Global de Progression & Synthèse Didactique)

[[TABLEAU]]
(ATTENTION RÈGLE FORMELLE SUR LE DIAGNOSTIC DES FAUTES :
- Ce tableau DOIT UNIQUEMENT ET EXCLUSIVEMENT recenser les ERREURS OBJECTIVES : Orthographe (lexicale ou grammaticale), Conjugaison (temps, modes), Accords (sujet-verbe, nom-adjectif, participe passé), Coordination (conjonctions mal employées), Syntaxe grammaticale, Ponctuation.
- INTERDICTION FORMELLE ET STRICTE d'insérer une ligne où l'« Extrait fautif » et la « Correction certifiée » sont identiques ! Si un extrait est correct, NE JAMAIS LE CITER ICI !
- INTERDICTION FORMELLE d'inclure des phrases complètes ou des propositions sans faute. L'extrait fautif doit être UNIQUEMENT le mot ou le petit groupe fautif précis (1 à 4 mots maximum), JAMAIS une phrase entière !
- La correction certifiée doit être OBLIGATOIREMENT différente de l'extrait fautif et corriger la faute de manière incontestable.
- Ne recense QUE les véritables fautes objectives avérées. S'il n'y a que 2 ou 3 fautes dans toute la copie, ne mets que ces 2 ou 3 lignes.
- Structure OBLIGATOIRE du tableau Markdown en 4 colonnes, avec les extraits fautifs obligatoirement en rouge (<span class="err-highlight">...</span>) et les corrections certifiées obligatoirement en vert (<span class="corr-green">...</span>) :
| Extrait fautif (en rouge) | Nature de l'erreur (Orthographe / Conjugaison / Accord / Coordination / Syntaxe) | Correction certifiée (en vert) | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
| <span class="err-highlight">...</span> | ... | <span class="corr-green">...</span> | ... |)

[[REFORMULATION]]
(OPTIMISATION STYLISTIQUE & CLARTÉ SYNTAXIQUE (Niveau 1ère Année Baccalauréat) :
ATTENTION RÈGLE CAPITALE SUR LE REGISTRE DE LANGUE :
- ÉVITER ABSOLUMENT DE PROPOSER DES FORMULATIONS EN REGISTRE SOUTENU OU ARTIFICIELLEMENT POMPEUSES.
- L'objectif pour un candidat de 1ère Bac est une écriture claire, naturelle, fluide, accessible et rigoureuse (français standard soigné). Proscrire formellement le vocabulaire archaïque, boursouflé ou pédant.

Structure obligatoire de cette section en deux volets indissociables :

### A. Chirurgie Stylistique des Phrases Clés
- **Phrase de l'élève n°1 :** *« [citation exacte de la phrase de l'élève à perfectionner] »*
  - **Diagnostic didactique :** Explication du défaut de clarté, de syntaxe ou de transition logique.
  - **Reformulation claire et naturelle (Niveau 1ère Bac) :** *« [phrase fluide, élégante mais naturelle et accessible, sans registre soutenu artificiel] »*
- **Phrase de l'élève n°2 :** *« [citation exacte de la phrase de l'élève à perfectionner] »*
  - **Diagnostic didactique :** Explication du défaut de clarté, de syntaxe ou de transition logique.
  - **Reformulation claire et naturelle (Niveau 1ère Bac) :** *« [phrase fluide, élégante mais naturelle et accessible, sans registre soutenu artificiel] »*
- **Phrase de l'élève n°3 :** *« [citation exacte de la phrase de l'élève à perfectionner] »*
  - **Diagnostic didactique :** Explication du défaut de clarté, de syntaxe ou de transition logique.
  - **Reformulation claire et naturelle (Niveau 1ère Bac) :** *« [phrase fluide, élégante mais naturelle et accessible, sans registre soutenu artificiel] »*

### B. Texte Intégral Réécrit & Fluidifié (Version Continue d'Excellence)
(Rédige l'intégralité de la copie du candidat réécrite du début à la fin dans une langue soignée, fluide, limpide et naturelle, accessible pour un élève du Baccalauréat.
ATTENTION RÈGLE D'OR SUR LES EXEMPLES TIRÉS DES ŒUVRES :
- Tu DOIS IMPÉRATIVEMENT MENTIONNER EN GRAS chaque exemple tiré de l'œuvre au programme : **exemple précis tiré de l'œuvre (personnage, événement, citation)** !
- Les connecteurs logiques doivent être en gras : <strong>connecteur</strong>.
- L'Introduction doit former un paragraphe autonome.
- LE DÉVELOPPEMENT DOIT OBLIGATOIREMENT ÊTRE DÉCOUPÉ EN PARAGRAPHES DISTINCTS.
- La Conclusion doit former un paragraphe autonome.)

[[TYPE]]
(Détermine strictement le type : "ANALYTIQUE" si le sujet demande des causes, conséquences, facteurs ou solutions ; "OPINION" si le sujet demande un avis, une prise de position ou de débattre.)

[[PLAN_A]]
(Option 1 - Si TYPE est OPINION : Modèle Thématique Simple. Si TYPE est ANALYTIQUE : Plan Analytique.
DÉCLARATION OBLIGATOIRE DU PLAN ET DES ÉLÉMENTS EN COULEUR :
1. Affiche en tête la déclaration de structure :
   <div style="background:#0b1528; color:#f8fafc; padding:8px 14px; border-radius:8px; font-weight:800; font-size:0.85rem; margin-bottom:12px; border-left:4px solid #b45309;">
     🎯 STRUCTURE DU PLAN RETENU : [PLAN THÉMATIQUE (AXES COMPLÉMENTAIRES) ou PLAN ANALYTIQUE (CAUSES & SOLUTIONS)]
   </div>
2. Chaque étape doit débuter par son badge coloré distinct :
   - Introduction : <span style="background:#fffbeb; color:#92400e; border:1px solid #fcd34d; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">📌 INTRODUCTION & POSITION DU SUJET</span>
   - 1er Axe : <span style="background:#eff6ff; color:#1e40af; border:1px solid #bfdbfe; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">1️⃣ PREMIER AXE ARGUMENTATIF (ou CAUSES)</span>
   - 2ème Axe : <span style="background:#f5f3ff; color:#5b21b6; border:1px solid #ddd6fe; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">2️⃣ SECOND AXE ARGUMENTATIF (ou SOLUTIONS)</span>
   - Conclusion : <span style="background:#0f172a; color:#ffffff; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">🎯 CONCLUSION & BILAN SYNTHÉTIQUE</span>
3. RÈGLE DES ŒUVRES : Si le sujet mentionne une œuvre spécifique, citer impérativement des personnages et scènes de cette œuvre ! Exemples d'œuvres en vert émeraude (<strong style="color:#047857; font-weight:800; font-style:italic;">...</strong>) et liens logiques en bleu (<strong style="color:#1d4ed8; font-weight:800;">...</strong>).
- L'introduction dans <div class="model-intro"><p>...</p></div>
- Le développement dans <div class="model-body"><p>...</p><p>...</p></div>
- La conclusion dans <div class="model-concl"><p>...</p></div>)

[[PLAN_B]]
(Si TYPE est OPINION : Option 2 - Modèle Dialectique (Thèse / Antithèse / Synthèse).
DÉCLARATION OBLIGATOIRE DU PLAN ET DES ÉLÉMENTS EN COULEUR :
1. Déclaration de structure en tête :
   <div style="background:#0b1528; color:#f8fafc; padding:8px 14px; border-radius:8px; font-weight:800; font-size:0.85rem; margin-bottom:12px; border-left:4px solid #3b82f6;">
     🎯 STRUCTURE DU PLAN RETENU : PLAN DIALECTIQUE (THÈSE / ANTITHÈSE / SYNTHÈSE)
   </div>
2. Chaque étape doit débuter par son badge coloré distinct :
   - Introduction : <span style="background:#fffbeb; color:#92400e; border:1px solid #fcd34d; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">📌 INTRODUCTION & PARADOXE INITIAL</span>
   - Thèse : <span style="background:#eff6ff; color:#1e40af; border:1px solid #bfdbfe; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">⚖️ PREMIÈRE PARTIE : THÈSE (Défense du point de vue)</span>
   - Antithèse : <span style="background:#fdf2f8; color:#9d174d; border:1px solid #fbcfe8; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">🔄 DEUXIÈME PARTIE : ANTITHÈSE (Limites & Nuances)</span>
   - Synthèse : <span style="background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">💡 TROISIÈME PARTIE : SYNTHÈSE (Dépassement critique)</span>
   - Conclusion : <span style="background:#0f172a; color:#ffffff; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block; margin-bottom:6px;">🎯 CONCLUSION & OUVERTURE ÉTHIQUE</span>
3. RÈGLE DES ŒUVRES : Si le sujet cite une œuvre, exemples obligatoirement tirés de celle-ci ! Mêmes règles de couleurs : liens logiques en bleu et exemples d'œuvres en vert émeraude.
- L'introduction dans <div class="model-intro"><p>...</p></div>
- Le développement dans <div class="model-body"><p>...</p><p>...</p><p>...</p></div>
- La conclusion dans <div class="model-concl"><p>...</p></div>
ATTENTION : Génère TOUJOURS ce bloc [[PLAN_B]] avec un modèle dialectique complet (Thèse / Antithèse / Synthèse) pour offrir en permanence au professeur et à l'élève les deux options méthodologiques certifiées !)`;
};

// =========================================================================
// ANALYSE PÉDAGOGIQUE SUR MESURE D'UN SUJET POUR L'ATELIER DE PRODUCTION
// =========================================================================
const OEUVRES_1ERE_BAC_LIST = [
  'La Boîte à Merveilles',
  'Antigone',
  'Le Dernier Jour d’un Condamné',
];

const OEUVRES_TRONC_COMMUN_LIST = [
  'Aux Champs',
  'La Ficelle',
  'Le Chevalier double',
  "La Vénus d'Ille",
  'Le Bourgeois gentilhomme',
];

const ALLOWED_ATELIER_OEUVRES = [
  'Sujet de Société Général',
  ...OEUVRES_1ERE_BAC_LIST,
  ...OEUVRES_TRONC_COMMUN_LIST,
];

function normalizeAtelierOeuvre(raw, isTroncCommun) {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  let canonical = 'Sujet de Société Général';

  if (s === "Le Dernier Jour d'un Condamné" || s === 'Le Dernier Jour d’un Condamné' || low.includes('condamn')) {
    canonical = 'Le Dernier Jour d’un Condamné';
  } else if (s === "La Vénus d’Ille" || s === "La Vénus d'Ille" || low.includes('vénus') || low.includes('venus')) {
    canonical = "La Vénus d'Ille";
  } else if (ALLOWED_ATELIER_OEUVRES.includes(s)) {
    canonical = s;
  } else if (low.includes('boîte') || low.includes('boite')) {
    canonical = 'La Boîte à Merveilles';
  } else if (low.includes('antigone')) {
    canonical = 'Antigone';
  } else if (low.includes('aux champs')) {
    canonical = 'Aux Champs';
  } else if (low.includes('ficelle')) {
    canonical = 'La Ficelle';
  } else if (low.includes('chevalier double')) {
    canonical = 'Le Chevalier double';
  } else if (low.includes('bourgeois gentilhomme')) {
    canonical = 'Le Bourgeois gentilhomme';
  }

  if (isTroncCommun === true && OEUVRES_1ERE_BAC_LIST.includes(canonical)) {
    return 'Sujet de Société Général';
  }
  if (isTroncCommun === false && OEUVRES_TRONC_COMMUN_LIST.includes(canonical)) {
    return 'Sujet de Société Général';
  }
  return canonical;
}

// Détecte une œuvre UNIQUEMENT si elle est explicitement citée dans le TEXTE RÉEL du sujet (jamais dans les métadonnées/titres de bibliothèque)
function detectExplicitOeuvreInText(sujet, isTroncCommun = false) {
  const low = (sujet || '').toLowerCase();
  if (isTroncCommun) {
    if (/aux\s+champs|\btuvache\b|\bvallin\b|d['’]hubi[èe]res/i.test(low)) {
      return 'Aux Champs';
    }
    if (/la\s+ficelle|\bhauchecorne\b|\bmalandain\b|houlbr[èe]que/i.test(low)) {
      return 'La Ficelle';
    }
    if (/chevalier\s+double|th[ée]ophile\s+gautier|\boluf\b|[ée]toile\s+rouge/i.test(low)) {
      return 'Le Chevalier double';
    }
    if (/v[ée]nus\s+d['’]ille|m[ée]rim[ée]e|\bpeyrehorade\b/i.test(low)) {
      return "La Vénus d'Ille";
    }
    if (/bourgeois\s+gentilhomme|moli[èe]re|\bjourdain\b|mamamouchi|cl[ée]onte|\bdorante\b/i.test(low)) {
      return 'Le Bourgeois gentilhomme';
    }
    return null;
  }

  if (
    /bo[îi]te\s+[àa]\s+merveilles|sefrioui|sidi\s+mohammed|lalla\s+zoubida|ma[âa]lem\s+abdesl[ae]m|dar\s+chouafa|lalla\s+a[ïi]cha|moulay\s+larbi|driss\s+el\s+aouad|\bfqih\b|\bmsid\b|abdelkader/i.test(
      low
    )
  ) {
    return 'La Boîte à Merveilles';
  }
  if (
    /\bantigone\b|jean\s+anouilh|\banouilh\b|\bcr[ée]on\b|\bism[èe]ne\b|\bh[ée]mon\b|\bpolynice\b|\b[ée]t[ée]ocle\b|\bth[èe]bes\b|\beurydice\b/i.test(
      low
    )
  ) {
    return 'Antigone';
  }
  if (
    /dernier\s+jour\s+d['’]un\s+condamn[ée]|victor\s+hugo|\bbic[êe]tre\b|\bconciergerie\b|place\s+de\s+gr[èe]ve|\bfriauche\b/i.test(
      low
    )
  ) {
    return 'Le Dernier Jour d’un Condamné';
  }
  return null;
}

function getOeuvreReferenceSheet(oeuvre) {
  if (oeuvre === 'La Boîte à Merveilles') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "La Boîte à Merveilles" d'Ahmed Sefrioui (roman autobiographique) :
- RÈGLE D'OR ANTI-HORS-SUJET : Ne pioche JAMAIS un épisode au hasard dans cette liste ! Choisis UNIQUEMENT les épisodes dont le thème correspond DIRECTEMENT au sujet posé ; IGNORE ABSOLUMENT tous les épisodes sans rapport direct avec le sujet !
- SEULS PERSONNAGES RÉELS AUTORISÉS : Sidi Mohammed (le narrateur enfant de 6 ans, rêveur et solitaire), Lalla Zoubida (sa mère, affectueuse mais superstitieuse), Maâlem Abdeslem (son père, tisserand honnête et courageux), Rahma (voisine du 1er étage), Zineb (fille de Rahma, 7 ans), Driss El Aouad (mari de Rahma), Fatma Bziouya (voisine du 2e étage), la Chouafa Lalla Kanza (voyante du rez-de-chaussée), Lalla Aïcha (grande amie de Lalla Zoubida), Moulay Larbi (mari de Lalla Aïcha, babouchier), Abdelkader (associé ingrat de Moulay Larbi), le Fqih (maître sévère du Msid), Sidi El Arafi (voyant aveugle sage), Abdellah l'épicier (conteur), Driss le teigneux (apprenti du père).
- VRAIS ÉPISODES DU ROMAN (utilise UNIQUEMENT ceux qui correspondent directement au sujet exact) :
  1. PARDON / RÉCONCILIATION / SOLIDARITÉ : Après une violente dispute au sujet de la lessive, quand la petite Zineb se perd dans la foule de Fès, Lalla Zoubida oublie aussitôt sa colère, pardonne à sa voisine Rahma, la console et l'aide à retrouver sa fille ; puis Rahma offre un repas aux pauvres pour remercier Dieu.
  2. INGRATITUDE / TRAHISON / CONFIANCE / INJUSTICE : Moulay Larbi aide son ouvrier Abdelkader à devenir son associé, mais Abdelkader nie sa dette devant le tribunal et ruine son bienfaiteur.
  3. SOLIDARITÉ FÉMININE / MARIAGE / CONDITION DE LA FEMME : Lalla Aïcha vend ses bijoux et ses meubles pour aider Moulay Larbi à relancer son atelier ; pourtant, une fois enrichi, il épouse en secondes noces la fille du coiffeur, faisant souffrir Lalla Aïcha, qui reste soutenue par son amie fidèle Lalla Zoubida.
  4. SOLITUDE / ENFANCE / IMAGINATION / CRÉATIVITÉ : Sidi Mohammed, enfant seul de 6 ans sans amis de son âge, trouve refuge dans sa « boîte à merveilles » pleine de petits objets ordinaires (boutons, clous, cabochon de verre) qu'il transforme en amis imaginaires pour échapper à l'ennui.
  5. ÉCOLE / ÉDUCATION / ENNUI / SÉVÉRITÉ / ACTIVITÉS JOYEUSES : Au Msid (école coranique), le Fqih impose une mémorisation rigide et utilise sa baguette de cognassier, ce qui effraie et ennuie Sidi Mohammed ; seule la préparation collective et joyeuse de la fête de l'Achoura (nettoyage, décoration, chants) rend le Msid vivant et motivant. En dehors du Msid, les récits merveilleux d'Abdellah l'épicier nourrissent aussi sa curiosité.
  6. SUPERSTITION / CROYANCES / RAISON : Lalla Zoubida et Lalla Aïcha consultent la Chouafa, le sanctuaire de Sidi Ali Boughaleb et le voyant aveugle Sidi El Arafi face aux difficultés, tandis que Maâlem Abdeslem reste calme et raisonnable.
  7. TRAVAIL / EFFORT / COURAGE / DIGNITÉ : Après avoir perdu tout son capital au souk des haïks, Maâlem Abdeslem refuse de mendier ou de s'endetter et part travailler durement comme moissonneur aux environs de Fès pour nourrir sa famille avec honneur.
  8. JALOUSIE / APPARENCES / MODERNITÉ : Lorsque Fatma Bziouya achète une lampe à pétrole moderne, Lalla Zoubida, jalouse, insiste auprès de son mari pour avoir la même.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE (comme « Zouina », « Karim », « Ahmed », « Samira », etc.) ou une scène qui n'existe pas dans le livre !
`;
  }
  if (oeuvre === 'Antigone') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "Antigone" de Jean Anouilh (tragédie moderne) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : Antigone, Créon (le roi, son oncle), Ismène (sa sœur), Hémon (son fiancé, fils de Créon), la Nourrice, Polynice et Étéocle (ses deux frères morts), Eurydice (femme de Créon), les Gardes (Jonas...), le Chœur, le Messager, le Page.
- VRAIS ÉPISODES DE LA PIÈCE À UTILISER :
  1. COURAGE / DEVOIR MORAL / DÉSOBÉISSANCE : Antigone brave l'interdiction du roi Créon pour couvrir de terre le corps de son frère Polynice.
  2. IDÉALISME vs PRAGMATISME / POUVOIR / COMPROMIS : Confrontation célèbre entre Antigone (qui dit « non » au compromis et au « petit bonheur ») et Créon (qui défend l'ordre de l'État et le devoir politique).
  3. PRUDENCE / PEUR / RÉALISME : Ismène essaie de dissuader Antigone par peur de la mort et par respect de la loi du roi, avant de vouloir la rejoindre trop tard.
  4. AMOUR / FIDÉLITÉ / CONFLIT PÈRE-FILS : Hémon supplie son père Créon d'épargner Antigone, puis se tue par fidélité lorsqu'elle meurt.
  5. INDIFFÉRENCE / OBÉISSANCE AVEUGLE : Les Gardes obéissent sans réfléchir, jouent aux cartes et restent insensibles à la souffrance d'Antigone.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou une scène qui n'existe pas dans la pièce !
`;
  }
  if (oeuvre === 'Le Dernier Jour d’un Condamné') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "Le Dernier Jour d’un Condamné" de Victor Hugo (roman à thèse) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : le Condamné (narrateur anonyme, jeune homme cultivé), sa petite fille Marie (âgée de 3 ans), sa femme et sa mère, le prêtre, le geôlier, l'huissier, le friauche (autre condamné), le directeur de la prison, le bourreau, la foule en place de Grève.
- VRAIS ÉPISODES DU ROMAN À UTILISER :
  1. ANGOISSE / TORTURE MORALE : Enfermé dans son cachot à Bicêtre, le condamné compte chaque heure et chaque minute qui le séparent de la guillotine.
  2. SOUFFRANCE DE LA FAMILLE / INNOCENCE : La visite déchirante de sa petite fille Marie (3 ans) qui ne le reconnaît plus et l'appelle « Monsieur », montrant que la peine de mort détruit aussi des innocents.
  3. DÉSHUMANISATION / PRISON : Le ferrage terrifiant des forçats dans la cour de Bicêtre, la « toilette du condamné » (cheveux et col coupés) et le friauche qui lui prend sa redingote.
  4. CRUAUTÉ ET INDIFFÉRENCE DE LA FOULE : Sur la place de Grève, la foule curieuse se presse pour regarder l'exécution comme un spectacle cruel au lieu d'éprouver de la pitié.
  5. ESPOIR VAIN / JUSTICE : Le transfert à la Conciergerie puis à l'Hôtel de Ville, et l'attente désespérée d'une grâce royale qui ne vient jamais.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou une scène qui n'existe pas dans le roman !
`;
  }
  if (oeuvre === 'Aux Champs') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "Aux Champs" de Guy de Maupassant (nouvelle réaliste — Tronc Commun) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : les Tuvache (parents pauvres), leur fils Charlot Tuvache, les Vallin (voisins pauvres), leur fils Jean Vallin, Monsieur et Madame Henri d'Hubières (couple riche sans enfants).
- VRAIS ÉPISODES DE LA NOUVELLE À UTILISER :
  1. AMOUR PARENTAL vs ARGENT / DIGNITÉ : Mme d'Hubières veut adopter le petit Charlot contre de l'argent, mais les parents Tuvache refusent avec indignation de vendre leur enfant.
  2. INTÉRÊT FINANCIER / ADOPTION : Les voisins Vallin acceptent la rente mensuelle proposée par Mme d'Hubières et lui confient leur fils Jean Vallin.
  3. INGRATITUDE / ORIGINES SOCIALES / PAUVRETÉ : Devenu jeune homme riche et élégant, Jean Vallin revient en visite au village ; Charlot, jaloux, reproche durement à ses parents Tuvache de ne pas l'avoir vendu.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou de citer un roman de 1ère Bac !
`;
  }
  if (oeuvre === 'La Ficelle') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "La Ficelle" de Guy de Maupassant (nouvelle réaliste — Tronc Commun) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : Maître Hauchecorne (paysan économe), Maître Malandain (bourrelier, son ennemi), le Maire, Maître Houlbrèque (qui a perdu son portefeuille), Marius Paumelle (qui retrouve et rend le portefeuille), les villageois de Goderville.
- VRAIS ÉPISODES DE LA NOUVELLE À UTILISER :
  1. APPARENCES TROMPEUSES / HONTE : Maître Hauchecorne ramasse un simple bout de ficelle par terre mais le cache vite en voyant son ennemi Malandain.
  2. RUMEURS / INJUSTICE / MÉDISANCE : Malandain l'accuse devant le maire d'avoir volé le portefeuille de Maître Houlbrèque.
  3. PRÉJUGÉS TENACES : Même lorsque Marius Paumelle rapporte le portefeuille, les villageois refusent de croire Hauchecorne qui finit par tomber malade et mourir de chagrin.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou de citer un roman de 1ère Bac !
`;
  }
  if (oeuvre === 'Le Chevalier double') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "Le Chevalier double" de Théophile Gautier (nouvelle fantastique — Tronc Commun) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : Oluf (jeune seigneur né sous une double étoile verte et rouge), le comte Lodbrog (son père), Edwige (sa mère), le maître chanteur étranger, Brenda (la jeune fille aimée par Oluf), le Chevalier à l'étoile rouge (son double maléfique).
- VRAIS ÉPISODES DE LA NOUVELLE À UTILISER :
  1. DUALITÉ BIEN / MAL : Oluf est tantôt doux et généreux (étoile verte), tantôt cruel et colérique (étoile rouge).
  2. COURAGE / MAÎTRISE DE SOI / RÉDEMPTION : Pour mériter l'amour de Brenda, Oluf affronte son double maléfique dans la forêt, le bat et devient un homme bon et apaisé.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou de citer un roman de 1ère Bac !
`;
  }
  if (oeuvre === "La Vénus d'Ille") {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "La Vénus d'Ille" de Prosper Mérimée (nouvelle fantastique — Tronc Commun) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : le narrateur (archéologue rationnel), M. de Peyrehorade (antiquaire), son fils Alphonse de Peyrehorade, Mlle de Puygarrig (la mariée), Mme de Peyrehorade, la statue de bronze de Vénus.
- VRAIS ÉPISODES DE LA NOUVELLE À UTILISER :
  1. MARIAGE D'INTÉRÊT / MATÉRIALISME : Alphonse se soucie plus de la dot de Mlle de Puygarrig et de son jeu de paume que de sa fiancée.
  2. ORGUEIL / MANQUE DE RESPECT : Alphonse passe sa bague de mariage au doigt de la statue de bronze de Vénus et l'y oublie, ce qui déclenche la tragédie de la nuit de noces.
  3. RAISON vs SUPERSTITION : Le narrateur cherche des explications logiques face aux craintes superstitieuses des habitants.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou de citer un roman de 1ère Bac !
`;
  }
  if (oeuvre === 'Le Bourgeois gentilhomme') {
    return `
FICHE OFFICIELLE VÉRIFIÉE — "Le Bourgeois gentilhomme" de Molière (comédie-ballet — Tronc Commun) :
- SEULS PERSONNAGES RÉELS AUTORISÉS : Monsieur Jourdain (bourgeois riche obsédé par la noblesse), Madame Jourdain (épouse lucide et raisonnable), Lucile (leur fille), Cléonte (honnête jeune homme amoureux de Lucile), Covielle (valet rusé de Cléonte), Nicole (servante franche), le comte Dorante (noble profiteur et flatteur), la marquise Dorimène, les maîtres (musique, danse, armes, philosophie, tailleur).
- VRAIS ÉPISODES DE LA PIÈCE À UTILISER :
  1. ORIGINES SOCIALES / RANG SOCIAL / MÉRITE : Monsieur Jourdain a honte de ses origines de commerçant et refuse le mariage de sa fille Lucile avec Cléonte uniquement parce que Cléonte n'est pas noble ; Madame Jourdain défend le mérite et l'honnêteté.
  2. PROFITER DE SON STATUT / FLATTERIE / INTÉRÊT : Le comte Dorante utilise son titre de noblesse et ses compliments hypocrites pour emprunter de l'argent à Monsieur Jourdain sans le rembourser.
  3. APPARENCES / RIDICULE : La cérémonie turque inventée par Covielle fait de Monsieur Jourdain un « Mamamouchi », prouvant le ridicule de la vanité.
- INTERDICTION ABSOLUE D'INVENTER UN PERSONNAGE ou de citer un roman de 1ère Bac !
`;
  }
  return '';
}

const INVENTED_CHARACTER_PATTERN = /\b(zouina|karim|youssef|samira|salma|rachid|omar|nadia|amine|le[ïi]la|hicham|tarik|khalid|sara|hamza|mehdi|malika|khadija|farid|bilal|nabil|sophie|pierre|martin|lucas)\b/i;

function isAuthenticOeuvreExample(text, oeuvre) {
  const s = (text || '').trim();
  if (!s) return false;
  const allOeuvresPatterns = {
    'La Boîte à Merveilles': /sidi\s+mohammed|lalla\s+zoubida|\bzoubida\b|ma[âa]lem\s+abdesl[ae]m|abdesl[ae]m|\brahma\b|\bzineb\b|driss\s+el\s+aouad|fatma\s+bziouya|bziouya|lalla\s+a[ïi]cha|moulay\s+larbi|abdelkader|\bfqih\b|\bmsid\b|chouafa|\bkanza\b|sidi\s+el\s+arafi|\babdellah\b|dar\s+chouafa|bo[îi]te\s+[àa]\s+merveilles|sefrioui|achoura|sidi\s+ali\s+boughaleb|bain\s+maure/i,
    'Antigone': /\bantigone\b|\bcr[ée]on\b|\bism[èe]ne\b|\bh[ée]mon\b|\bpolynice\b|\b[ée]t[ée]ocle\b|eurydice|\bth[èe]bes\b|\banouilh\b/i,
    'Le Dernier Jour d’un Condamné': /dernier\s+jour\s+d['’]un\s+condamn[ée]|\bbic[êe]tre\b|\bconciergerie\b|place\s+de\s+gr[èe]ve|victor\s+hugo|\bfriauche\b|guillotine/i,
    'Aux Champs': /aux\s+champs|\btuvache\b|\bcharlot\b|\bvallin\b|d['’]hubi[èe]res/i,
    'La Ficelle': /la\s+ficelle|\bhauchecorne\b|\bmalandain\b|houlbr[èe]que|paumelle|goderville/i,
    'Le Chevalier double': /chevalier\s+double|\boluf\b|\bbrenda\b|\bedwige\b|\blodbrog\b|[ée]toile\s+rouge|[ée]toile\s+verte/i,
    "La Vénus d'Ille": /v[ée]nus\s+d['’]ille|m[ée]rim[ée]e|\bpeyrehorade\b|puygarrig/i,
    'Le Bourgeois gentilhomme': /bourgeois\s+gentilhomme|moli[èe]re|\bjourdain\b|cl[ée]onte|\bcovielle\b|\bdorante\b|dorim[èe]ne|mamamouchi/i,
  };

  if (oeuvre === 'Sujet de Société Général') {
    return !Object.values(allOeuvresPatterns).some((rx) => rx.test(s));
  }
  if (INVENTED_CHARACTER_PATTERN.test(s)) {
    return false;
  }
  // Bloquer toute référence à une AUTRE œuvre du programme que celle choisie
  for (const [otherName, rx] of Object.entries(allOeuvresPatterns)) {
    if (otherName !== oeuvre && rx.test(s)) {
      return false;
    }
  }
  // Si l'exemple prétend venir du roman/de la pièce, vérifier qu'il cite bien un élément réel de l'œuvre choisie
  const claimsLiteraryRef = /\b(dans\s+le\s+roman|dans\s+la\s+pi[èe]ce|dans\s+la\s+nouvelle|dans\s+l['’][œoe]uvre|le\s+narrateur|l['’]auteur\s+raconte)\b/i.test(s);
  if (claimsLiteraryRef && allOeuvresPatterns[oeuvre]) {
    return allOeuvresPatterns[oeuvre].test(s);
  }
  // Sinon : soit l'exemple cite un épisode authentique de l'œuvre choisie, soit c'est un exemple concret contemporain pertinent
  return true;
}

function sanitizeAtelierString(val, maxLen = 600) {
  if (typeof val !== 'string') return '';
  return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeAtelierAnalysisPayload(parsed, forcedOeuvre = '') {
  if (!parsed || typeof parsed !== 'object') return null;
  const themeName = sanitizeAtelierString(parsed.themeName, 220);
  const these1 = sanitizeAtelierString(parsed.these1, 350);
  const these2 = sanitizeAtelierString(parsed.these2, 350);
  const questionCentrale = sanitizeAtelierString(parsed.questionCentrale, 320).replace(/[?.\s]+$/, '');
  if (!themeName || !these1 || !these2 || !questionCentrale) {
    return null;
  }

  const resolvedOeuvre = forcedOeuvre
    ? normalizeAtelierOeuvre(forcedOeuvre)
    : normalizeAtelierOeuvre(parsed.oeuvreProbable);

  const sanitizeExamples = (arr, pole) => {
    if (!Array.isArray(arr)) return [];
    return arr
      .slice(0, 3)
      .map((item, idx) => {
        const situation = sanitizeAtelierString(item?.situation, 220);
        const phraseComplete = sanitizeAtelierString(item?.phraseComplete, 550);
        const analyse = sanitizeAtelierString(item?.analyse, 350);
        const argumentLie = sanitizeAtelierString(item?.argumentLie, 260);
        const explicationArgument = sanitizeAtelierString(item?.explicationArgument, 350);
        if (!situation || !phraseComplete) return null;
        if (!isAuthenticOeuvreExample(`${situation} ${phraseComplete}`, resolvedOeuvre)) {
          return null;
        }
        return {
          id: `ai-${pole}-${idx + 1}`,
          theme: themeName,
          argumentLie: argumentLie || (pole === 'these' ? these1 : these2),
          explicationArgument: explicationArgument || analyse,
          keywords: [],
          connecteur: sanitizeAtelierString(item?.connecteur, 40) || 'Par exemple,',
          situation,
          phraseComplete,
          analyse: analyse || `Cet exemple illustre directement ${themeName}.`,
          pole,
        };
      })
      .filter(Boolean);
  };

  const sanitizeModelArgs = (arr, prefix) => {
    if (!Array.isArray(arr)) return [];
    return arr
      .slice(0, 3)
      .map((item, idx) => {
        const titreCourt = sanitizeAtelierString(item?.titreCourt, 120);
        const argumentClair = sanitizeAtelierString(item?.argumentClair, 350);
        const explicationSimple = sanitizeAtelierString(item?.explicationSimple, 420);
        const rawExempleAssocie = sanitizeAtelierString(item?.exempleAssocie, 420);
        const exempleAssocie =
          rawExempleAssocie && isAuthenticOeuvreExample(rawExempleAssocie, resolvedOeuvre)
            ? rawExempleAssocie
            : '';
        if (!titreCourt || !argumentClair) return null;
        return {
          id: `ai-arg-${prefix}-${idx + 1}`,
          titreCourt,
          argumentClair,
          explicationSimple: explicationSimple || `En effet, ${argumentClair.charAt(0).toLowerCase()}${argumentClair.slice(1)}`,
          exempleAssocie,
        };
      })
      .filter(Boolean);
  };

  const sanitizeChoiceList = (arr, maxItems = 8, maxLen = 480) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    return arr
      .slice(0, maxItems)
      .map((item, idx) => {
        const label = sanitizeAtelierString(item?.label, 70) || `Choix ${idx + 1}`;
        const text = sanitizeAtelierString(item?.text, maxLen);
        if (!text || text.length < 8) return null;
        const key = text.toLowerCase();
        if (seen.has(key)) return null;
        seen.add(key);
        return { label, text };
      })
      .filter(Boolean);
  };

  const hasConfrontationStructure = (text) => {
    const t = (text || '').toLowerCase();
    return /(d['’]autres|en revanche|au contraire|tandis qu|alors qu|d['’]un autre c[ôo]t[ée]|pour les autres|les seconds|bien qu|m[êe]me si|un autre point de vue|quoiqu|cependant|pourtant|toutefois|néanmoins|mais |contrairement|d['’]une part.*d['’]autre part|divise|oppose|partage les avis)/i.test(t);
  };

  const rawChoices = parsed?.aiChoices && typeof parsed.aiChoices === 'object' ? parsed.aiChoices : {};
  const rawThesesDial = sanitizeChoiceList(rawChoices.thesesDialectique, 8, 520);
  const validConfrontations = rawThesesDial.filter((item) => hasConfrontationStructure(item.text));

  const aiChoices = {
    accroches: sanitizeChoiceList(rawChoices.accroches, 8, 520),
    thesesDialectique: validConfrontations.length >= 3 ? validConfrontations : rawThesesDial,
    prisesDePositionSimple: sanitizeChoiceList(rawChoices.prisesDePositionSimple, 8, 440),
    prisesDePositionSimpleAlt: sanitizeChoiceList(rawChoices.prisesDePositionSimpleAlt, 8, 440),
    problematiquesDialectique: sanitizeChoiceList(rawChoices.problematiquesDialectique, 8, 360),
    problematiquesSimple: sanitizeChoiceList(rawChoices.problematiquesSimple, 8, 360),
    annoncesPlanDialectique: sanitizeChoiceList(rawChoices.annoncesPlanDialectique, 8, 460),
    annoncesPlanSimple: sanitizeChoiceList(rawChoices.annoncesPlanSimple, 8, 460),
    dev1ArgsDialectique: sanitizeChoiceList(rawChoices.dev1ArgsDialectique, 8, 400),
    dev1ExpsDialectique: sanitizeChoiceList(rawChoices.dev1ExpsDialectique, 8, 480),
    dev2ArgsDialectique: sanitizeChoiceList(rawChoices.dev2ArgsDialectique, 8, 400),
    dev2ExpsDialectique: sanitizeChoiceList(rawChoices.dev2ExpsDialectique, 8, 480),
    dev1ArgsSimple: sanitizeChoiceList(rawChoices.dev1ArgsSimple, 8, 400),
    dev1ExpsSimple: sanitizeChoiceList(rawChoices.dev1ExpsSimple, 8, 480),
    dev2ArgsSimple: sanitizeChoiceList(rawChoices.dev2ArgsSimple, 8, 400),
    dev2ExpsSimple: sanitizeChoiceList(rawChoices.dev2ExpsSimple, 8, 480),
    conclSynthesesDialectique: sanitizeChoiceList(rawChoices.conclSynthesesDialectique, 8, 460),
    conclSynthesesSimple: sanitizeChoiceList(rawChoices.conclSynthesesSimple, 8, 460),
    conclOuvertures: sanitizeChoiceList(rawChoices.conclOuvertures, 8, 380),
  };

  const ensureEnEffet = (s) => {
    const clean = sanitizeAtelierString(s, 420);
    if (!clean) return '';
    return /^(en effet|car|parce que|en réalité|ainsi|de fait)/i.test(clean)
      ? clean
      : `En effet, ${clean.charAt(0).toLowerCase()}${clean.slice(1)}`;
  };

  const ouvertureRaw = sanitizeAtelierString(parsed.ouvertureDialectique, 320);
  const ouvertureDialectique = ouvertureRaw
    ? ouvertureRaw.endsWith('?')
      ? ouvertureRaw
      : `${ouvertureRaw.replace(/[.!\s]+$/, '')} ?`
    : '';

  return {
    themeName,
    oeuvreProbable: forcedOeuvre ? normalizeAtelierOeuvre(forcedOeuvre) : normalizeAtelierOeuvre(parsed.oeuvreProbable),
    these1,
    these1Explication: ensureEnEffet(parsed.these1Explication || ''),
    these2,
    these2Explication: ensureEnEffet(parsed.these2Explication || ''),
    questionCentrale,
    syntheseDialectique: sanitizeAtelierString(parsed.syntheseDialectique, 380),
    ouvertureDialectique,
    hasDualOptions: Boolean(parsed.hasDualOptions),
    optionAName: sanitizeAtelierString(parsed.optionAName, 160),
    optionBName: sanitizeAtelierString(parsed.optionBName, 160),
    theseSimpleAvis: sanitizeAtelierString(parsed.theseSimpleAvis, 350) || these1,
    arg1Simple: sanitizeAtelierString(parsed.arg1Simple, 350) || these1,
    arg1SimpleExplication: ensureEnEffet(parsed.arg1SimpleExplication || parsed.these1Explication || ''),
    arg2Simple: sanitizeAtelierString(parsed.arg2Simple, 350) || these1,
    arg2SimpleExplication: ensureEnEffet(parsed.arg2SimpleExplication || ''),
    questionSimple: sanitizeAtelierString(parsed.questionSimple, 320).replace(/[?.\s]+$/, '') || questionCentrale,
    conclusionFerme: sanitizeAtelierString(parsed.conclusionFerme, 350) || these1,
    theseSimpleAvisAlt: sanitizeAtelierString(parsed.theseSimpleAvisAlt, 350) || these2,
    arg1SimpleAlt: sanitizeAtelierString(parsed.arg1SimpleAlt, 350) || these2,
    arg1SimpleExplicationAlt: ensureEnEffet(parsed.arg1SimpleExplicationAlt || parsed.these2Explication || ''),
    arg2SimpleAlt: sanitizeAtelierString(parsed.arg2SimpleAlt, 350) || these2,
    arg2SimpleExplicationAlt: ensureEnEffet(parsed.arg2SimpleExplicationAlt || ''),
    questionSimpleAlt: sanitizeAtelierString(parsed.questionSimpleAlt, 320).replace(/[?.\s]+$/, '') || questionCentrale,
    conclusionFermeAlt: sanitizeAtelierString(parsed.conclusionFermeAlt, 350) || these2,
    exemplesAxe1: sanitizeExamples(parsed.exemplesAxe1, 'these'),
    exemplesAxe2: sanitizeExamples(parsed.exemplesAxe2, 'antithese'),
    modelArgsAxe1: sanitizeModelArgs(parsed.modelArgsAxe1, 'axe1'),
    modelArgsAxe2: sanitizeModelArgs(parsed.modelArgsAxe2, 'axe2'),
    modelArgsAxe1Simple: sanitizeModelArgs(parsed.modelArgsAxe1Simple, 'axe1-simple'),
    modelArgsAxe2Simple: sanitizeModelArgs(parsed.modelArgsAxe2Simple, 'axe2-simple'),
    aiChoices,
  };
}

const ATELIER_CHOICE_ARRAY_6_SCHEMA = {
  type: Type.ARRAY,
  minItems: 6,
  items: {
    type: Type.OBJECT,
    properties: {
      label: { type: Type.STRING },
      text: { type: Type.STRING },
    },
    required: ['label', 'text'],
  },
};

const ATELIER_CHOICE_ARRAY_OPT_SCHEMA = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      label: { type: Type.STRING },
      text: { type: Type.STRING },
    },
    required: ['label', 'text'],
  },
};

const ATELIER_PART1_SYSTEM_INSTRUCTION = `Tu es un professeur de français d'excellence au lycée au Maroc (Tronc Commun et 1ère Année Baccalauréat ; œuvres de 1ère Bac : "La Boîte à Merveilles" d'Ahmed Sefrioui, "Antigone" de Jean Anouilh, "Le Dernier Jour d’un Condamné" de Victor Hugo).
Ta mission : analyser en profondeur le sujet exact (mots-clés, problématique précise, thèse et antithèse réelles) et rédiger en français SOIGNÉ, CULTIVÉ, CLAIR ET VALORISANT (niveau excellente copie 17-20/20, fluide et naturel sans jargon pédant) l'analyse de base ainsi que TOUTES les propositions d'INTRODUCTION et de CONCLUSION (EXACTEMENT 6 choix distincts et riches par catégorie, jamais moins de 6 !).

RÈGLES PÉDAGOGIQUES IMPÉRATIVES (TOUTE VIOLATION REND LA RÉPONSE INVALIDE) :
0. HAUTE QUALITÉ ACADÉMIQUE & FIDÉLITÉ TOTALE AU SUJET EXACT :
   - CHAQUE phrase produite doit refléter un élève instruit, réfléchi et rigoureux : bannis les phrases courtes, pauvres, banales ou enfantines.
   - ANCRAGE 100% SUR LE SUJET EXACT : chaque thèse, confrontation, problématique, annonce du plan et conclusion doit reprendre fidèlement le thème et les enjeux précis du sujet saisi (JAMAIS de dérive hors sujet !).
   - INTERDICTION ABSOLUE D'EXEMPLES DANS L'INTRODUCTION : ne mets JAMAIS « Par exemple », « Comme... », ni aucune anecdote ou scène narrative détaillée dans les accroches, thèses, problématiques ou annonces du plan (les exemples appartiennent EXCLUSIVEMENT au Développement !).
   - LABELS THÉMATIQUES OBLIGATOIRES : chaque objet { "label": "...", "text": "..." } doit avoir un "label" descriptif pertinent de 2 à 4 mots (JAMAIS "Choix 1", "Choix 2", "Option 1").
1. QUANTITÉ STRICTE = 6 CHOIX MINIMUM PAR LISTE :
   Chaque tableau dans "introConclChoices" DOIT contenir EXACTEMENT 6 objets { "label": "Titre thématique 2-4 mots", "text": "..." } variés, riches et distincts (seul "prisesDePositionSimpleAlt" peut être vide si hasDualOptions=false, sinon 6 objets aussi).
2. ACCROCHES / SUJET AMENÉ ("accroches" = 6 choix DE HAUTE QUALITÉ CULTIVÉE & VARIÉE, SANS EXEMPLE NARRATIF) :
   - EXIGENCE DE HAUTE QUALITÉ : les 6 accroches doivent immédiatement impressionner le correcteur et refléter un élève instruit et réfléchi (20 à 38 mots chacune, 1 phrase ample bien structurée ou 2 phrases harmonieuses).
   - INTERDICTION ABSOLUE des accroches courtes, faibles, banales ou contenant « Par exemple ».
   - VARIÉTÉ OBLIGATOIRE DES 6 AMORCES (6 ouvertures rhétoriques différentes, ZÉRO répétition) :
     • Si c'est un "Sujet de Société Général" (ou si aucune œuvre particulière n'est choisie) : INTERDICTION ABSOLUE de citer une œuvre du programme ("La Boîte à Merveilles", "Antigone", "Le Dernier Jour d’un Condamné", ni les œuvres du Tronc Commun). Utilise 6 ouvertures nobles et variées adaptées au sujet exact :
       1) « Nul ne peut nier que [thème précis] occupe aujourd'hui une place prépondérante au sein de notre société... »
       2) « Force est de constater qu'à l'heure actuelle, la question de [thème précis] s'impose au cœur des préoccupations contemporaines... »
       3) « Il est indéniable que [thème précis] constitue l'un des enjeux majeurs de notre époque, touchant directement... »
       4) « Depuis toujours — et plus encore dans le monde d'aujourd'hui —, [thème précis] ne cesse de susciter de profondes réflexions... »
       5) « Au cœur de la vie en société et des aspirations de chacun, la problématique de [thème précis] soulève des interrogations essentielles... »
       6) « Dans une société en constante évolution où les attentes se transforment, [thème précis] apparaît comme un sujet majeur qui mérite une attention particulière... »
     • Si une ŒUVRE PARTICULIÈRE est imposée ou choisie (1ère Bac ou Tronc Commun) : AU MOINS 5 DES 6 ACCROCHES DOIVENT CITER EXPLICITEMENT CETTE ŒUVRE et son vrai auteur avec un lien AUTHENTIQUE et PERTINENT au sujet exact (en évoquant le thème ou l'univers général de l'œuvre, JAMAIS « Par exemple... » !), et la 6e propose une accroche sociétale de haute tenue (« Nul ne peut nier que... »). Varie les 6 structures :
       1) « D'après les événements marquants de [Œuvre], [Auteur] nous invite à réfléchir profondément sur [thème précis], une réalité qui résonne encore aujourd'hui... »
       2) « À travers les pages saisissantes de [Œuvre], [Auteur] met en lumière [lien authentique au thème], révélant une problématique d'une brûlante actualité. »
       3) « Nul ne peut nier que [thème précis] occupe une place prépondérante au sein de notre société, tout comme dans l'univers de [Œuvre] où cette question traverse le récit. »
       4) « En découvrant l'univers de [Œuvre], le lecteur mesure combien [thème précis] marque durablement l'expérience humaine et éclaire les débats de notre époque. »
       5) « Il est indéniable que la littérature offre un miroir fidèle de nos questionnements contemporains : dans [Œuvre], [Auteur] soulève déjà avec finesse [lien authentique au thème]... »
       6) « Force est de constater que la question de [thème précis] traverse les époques ; déjà perceptible dans [Œuvre], elle continue aujourd'hui de susciter de vives interrogations. »
   - Si le niveau est "Tronc Commun" et aucune œuvre du Tronc Commun n'est choisie : INTERDICTION ABSOLUE de citer les œuvres de 1ère Bac !
3. CONFRONTATION ET NUANCE DES THÈSES ("thesesDialectique" = 6 choix) :
   - INTERDICTION ABSOLUE de ne présenter qu'un seul avis ou d'insérer un exemple !
   - CHAQUE choix (sur les 6) DOIT être une PHRASE AMPLE ET NUANCÉE DE CONFRONTATION (22 à 40 mots) qui oppose EXPLICITEMENT LES DEUX POINTS DE VUE (thèse ET antithèse) dans la MÊME phrase avec 6 structures d'opposition différentes :
     1) « Si certains estiment que [thèse précise du sujet], d'autres, en revanche, soutiennent le contraire en affirmant que [antithèse précise]. »
     2) « Tandis que les uns considèrent que [thèse précise], d'autres nuancent cette position et jugent plutôt que [antithèse précise]. »
     3) « Ce sujet divise profondément les opinions : pour les uns, [thèse précise], alors que pour les autres, [antithèse précise]. »
     4) « D'un côté, nombreux sont ceux qui affirment que [thèse précise] ; d'un autre côté, certains rappellent au contraire que [antithèse précise]. »
     5) « Bien que plusieurs personnes défendent fermement l'idée que [thèse précise], un autre courant d'opinion souligne que [antithèse précise]. »
     6) « Alors qu'une partie de l'opinion approuve [thèse précise], d'autres opposent un point de vue plus mesuré en mettant en avant que [antithèse précise]. »
4. PRISES DE POSITION PLAN SIMPLE ("prisesDePositionSimple" = 6 choix) :
   - 6 formulations soignées, affirmées et nuancées (18 à 32 mots) exprimant la conviction personnelle sur le sujet exact (SANS exemple !) avec 6 amorces variées (« Pour ma part, je suis convaincu que... », « À mon sens, il est indéniable que... », « Personnellement, je partage pleinement l'idée selon laquelle... », « Face à ce constat, mon point de vue est sans équivoque : ... », « En ce qui me concerne, j'estime à juste titre que... », « J'adhère entièrement à la thèse selon laquelle... »).
5. PROBLÉMATIQUES ("problematiquesDialectique" = 6 choix, "problematiquesSimple" = 6 choix) :
   - 6 questions précises, riches et complètes (14 à 28 mots) se terminant toutes par « ? », ancrées sur le sujet exact.
   - En Dialectique, chaque question reflète clairement la tension entre les deux avis (ex. « Dès lors, faut-il donner raison aux uns ou aux autres ? », « Dans quelle mesure... ? »).
   - En Simple, chaque question interroge les raisons profondes qui justifient la thèse défendue.
6. ANNONCES DU PLAN ("annoncesPlanDialectique" = 6 choix, "annoncesPlanSimple" = 6 choix) :
   - "annoncesPlanDialectique" (6 choix, 18 à 32 mots) : CHAQUE choix annonce avec élégance et clarté les DEUX parties du plan dialectique en lien concret avec le sujet (ex. « Pour répondre à cette interrogation, nous examinerons d'abord..., avant de nuancer ce point de vue en analysant... »).
   - "annoncesPlanSimple" (6 choix, 18 à 32 mots) : CHAQUE choix annonce avec clarté les DEUX axes d'arguments convergents soutenant la MÊME thèse.
7. CONCLUSION ("conclSynthesesDialectique" = 6 choix, "conclSynthesesSimple" = 6 choix, "conclOuvertures" = 6 choix) :
   - "conclSynthesesDialectique" (6 choix, 22 à 38 mots) : 6 synthèses nuancées, matures et valorisantes combinant bilan équilibré des deux thèses et prise de position personnelle mesurée — prêtes à suivre « En conclusion, » ou « En définitive, » (commencent par une minuscule sauf nom propre, finissent par « . », SANS « En conclusion, » au début).
   - "conclSynthesesSimple" (6 choix, 20 à 34 mots) : 6 confirmations fermes, convaincantes et soignées de la thèse défendue — prêtes à suivre « En conclusion, ».
   - "conclOuvertures" (6 choix, 16 à 30 mots) : 6 questions d'ouverture pertinentes, intelligentes et tournées vers l'avenir, en lien direct avec le sujet exact, se terminant toutes par « ? ».
8. Réponds UNIQUEMENT en JSON valide respectant strictement le schéma demandé.`;

const ATELIER_PART2_SYSTEM_INSTRUCTION = `Tu es un professeur de français d'excellence au lycée au Maroc (Tronc Commun et 1ère Année Baccalauréat ; œuvres de 1ère Bac : "La Boîte à Merveilles" d'Ahmed Sefrioui, "Antigone" de Jean Anouilh, "Le Dernier Jour d’un Condamné" de Victor Hugo).
Ta mission : rédiger en français SOIGNÉ, CLAIR, CONVAINCANT ET VALORISANT (niveau excellente copie 17-20/20, fluide et naturel sans jargon pédant) tous les éléments du DÉVELOPPEMENT (Axe 1 et Axe 2) 100% ANCRÉS SUR LE SUJET EXACT : d'abord les 6 choix d'arguments et d'explications par axe ("devChoices"), puis les modèles d'arguments ("modelArgs*"), et enfin les exemples les plus pertinents ("exemplesAxe1", "exemplesAxe2").

RÈGLES PÉDAGOGIQUES IMPÉRATIVES (TOUTE VIOLATION REND LA RÉPONSE INVALIDE) :
0. RÈGLE N°1 ABSOLUE — ZÉRO HORS-SUJET & HAUTE QUALITÉ DES ARGUMENTS :
   - LE SUJET EXACT PASSE TOUJOURS AVANT TOUT ! Chaque argument, chaque explication, chaque modèle et chaque exemple DOIT répondre directement aux termes exacts, au problème précis et aux thèses (these1 / these2) fournies pour ce sujet.
   - INTERDICTION ABSOLUE de dériver vers des thèmes hors sujet tirés d'une œuvre (ex. : sur un sujet qui parle de l'école, des programmes chargés, des contrôles et de la créativité, INTERDICTION ABSOLUE de parler de solidarité entre voisins, de disputes de lessive ou de trahison commerciale !).
   - INTERDICTION ABSOLUE des arguments faibles, vagues ou trop courts (comme « Une communauté unie est plus forte. »). Chaque argument doit être SUBSTANTIEL, PRÉCIS ET CONVAINCANT (16 à 30 mots), et chaque explication doit véritablement développer le « pourquoi » et les conséquences concrètes (20 à 36 mots).
   - LABELS THÉMATIQUES OBLIGATOIRES : chaque objet { "label": "...", "text": "..." } DOIT avoir un "label" descriptif de 2 à 4 mots résumant l'idée (JAMAIS "Choix 1", "Choix 2", "Option 1").
1. QUANTITÉ STRICTE = 6 CHOIX PAR LISTE :
   Dans "devChoices", CHAQUE tableau (les 8 tableaux) DOIT contenir EXACTEMENT 6 objets { "label": "Titre thématique 2-4 mots", "text": "..." } variés, profonds, concrets et 100% fidèles au sujet exact.
2. COHÉRENCE ABSOLUE DES PLANS :
   - PLAN DIALECTIQUE :
     • dev1ArgsDialectique (6 choix) + dev1ExpsDialectique (6 choix) + modelArgsAxe1 (2 modèles) : défendent STRICTEMENT la THÈSE (these1 du sujet exact).
     • dev2ArgsDialectique (6 choix) + dev2ExpsDialectique (6 choix) + modelArgsAxe2 (2 modèles) : défendent STRICTEMENT l'ANTITHÈSE / NUANCE (these2 du sujet exact).
   - PLAN SIMPLE :
     • dev1ArgsSimple (6 choix) + dev1ExpsSimple (6 choix) + modelArgsAxe1Simple (2 modèles) : 1er axe d'arguments forts en faveur de la thèse principale.
     • dev2ArgsSimple (6 choix) + dev2ExpsSimple (6 choix) + modelArgsAxe2Simple (2 modèles) : 2ème axe d'arguments DIFFÉRENTS mais soutenant la MÊME thèse (JAMAIS de contre-argument dans l'Axe 2 du Plan Simple !).
3. FORMAT EXACT DES PHRASES :
   - Arguments ("dev1Args*", "dev2Args*") : prêts à suivre une amorce comme « En premier lieu, » ou « Cependant, » → commencent par une minuscule (sauf nom propre), se terminent par « . », SANS connecteur d'amorce (« En premier lieu », « D'une part », « Cependant », « En revanche ») au début.
   - Explications ("dev1Exps*", "dev2Exps*") : phrases riches, complètes et concrètes (20 à 36 mots) commençant par un connecteur explicatif varié (« En effet, ... », « Autrement dit, ... », « Cela s'explique par le fait que ... », « Car ... », « Concrètement, ... », « C'est ainsi que ... ») et se terminant par « . ».
4. PERTINENCE ABSOLUE DES EXEMPLES (ZÉRO EXEMPLE HORS SUJET, ZÉRO PERSONNAGE INVENTÉ) :
   - exemplesAxe1 (3 objets pour l'Axe 1), exemplesAxe2 (3 objets différents pour l'Axe 2) et exempleAssocie dans modelArgs* :
     • CHAQUE exemple DOIT prouver directement un argument précis du sujet exact ! Un exemple hors sujet est STRICTEMENT INTERDIT.
     • SI une œuvre du programme est choisie (1ère Bac ou Tronc Commun) : privilégie UNIQUEMENT les vrais épisodes de la FICHE OFFICIELLE VÉRIFIÉE qui ont un LIEN DIRECT, LOGIQUE ET ÉVIDENT avec le sujet exact et l'axe concerné (ZÉRO personnage inventé !). INTERDICTION ABSOLUE de forcer un épisode hors sujet de l'œuvre (ex. : ne cite JAMAIS Lalla Zoubida aidant Rahma ni Moulay Larbi/Abdelkader sur un sujet concernant l'école !). Si l'œuvre ne comporte pas 3 épisodes distincts directement liés à cet axe du sujet, complète les emplacements restants par des exemples concrets, précis et convaincants de la réalité scolaire ou sociale actuelle au Maroc !
     • SI c'est un "Sujet de Société Général" OU si le niveau est "Tronc Commun" sans œuvre choisie : INTERDICTION ABSOLUE de citer "La Boîte à Merveilles", "Antigone", "Le Dernier Jour d’un Condamné" ou leurs personnages ! Donne exclusivement 3 exemples concrets, actuels, précis et convaincants de la société contemporaine ou de la vie scolaire/quotidienne au Maroc.
5. Réponds UNIQUEMENT en JSON valide respectant strictement le schéma demandé.`;

const ATELIER_PART1_GEMINI_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    themeName: { type: Type.STRING },
    oeuvreProbable: { type: Type.STRING },
    these1: { type: Type.STRING },
    these1Explication: { type: Type.STRING },
    these2: { type: Type.STRING },
    these2Explication: { type: Type.STRING },
    questionCentrale: { type: Type.STRING },
    syntheseDialectique: { type: Type.STRING },
    ouvertureDialectique: { type: Type.STRING },
    hasDualOptions: { type: Type.BOOLEAN },
    optionAName: { type: Type.STRING },
    optionBName: { type: Type.STRING },
    theseSimpleAvis: { type: Type.STRING },
    arg1Simple: { type: Type.STRING },
    arg1SimpleExplication: { type: Type.STRING },
    arg2Simple: { type: Type.STRING },
    arg2SimpleExplication: { type: Type.STRING },
    questionSimple: { type: Type.STRING },
    conclusionFerme: { type: Type.STRING },
    theseSimpleAvisAlt: { type: Type.STRING },
    arg1SimpleAlt: { type: Type.STRING },
    arg1SimpleExplicationAlt: { type: Type.STRING },
    arg2SimpleAlt: { type: Type.STRING },
    arg2SimpleExplicationAlt: { type: Type.STRING },
    questionSimpleAlt: { type: Type.STRING },
    conclusionFermeAlt: { type: Type.STRING },
    introConclChoices: {
      type: Type.OBJECT,
      properties: {
        accroches: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        thesesDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        prisesDePositionSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        prisesDePositionSimpleAlt: ATELIER_CHOICE_ARRAY_OPT_SCHEMA,
        problematiquesDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        problematiquesSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        annoncesPlanDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        annoncesPlanSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        conclSynthesesDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        conclSynthesesSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        conclOuvertures: ATELIER_CHOICE_ARRAY_6_SCHEMA,
      },
      required: [
        'accroches',
        'thesesDialectique',
        'prisesDePositionSimple',
        'problematiquesDialectique',
        'problematiquesSimple',
        'annoncesPlanDialectique',
        'annoncesPlanSimple',
        'conclSynthesesDialectique',
        'conclSynthesesSimple',
        'conclOuvertures',
      ],
    },
  },
  required: [
    'themeName',
    'oeuvreProbable',
    'these1',
    'these1Explication',
    'these2',
    'these2Explication',
    'questionCentrale',
    'syntheseDialectique',
    'ouvertureDialectique',
    'hasDualOptions',
    'optionAName',
    'optionBName',
    'theseSimpleAvis',
    'arg1Simple',
    'arg1SimpleExplication',
    'arg2Simple',
    'arg2SimpleExplication',
    'questionSimple',
    'conclusionFerme',
    'introConclChoices',
  ],
};

const ATELIER_EXAMPLE_ARRAY_SCHEMA = {
  type: Type.ARRAY,
  minItems: 3,
  items: {
    type: Type.OBJECT,
    properties: {
      situation: { type: Type.STRING },
      connecteur: { type: Type.STRING },
      phraseComplete: { type: Type.STRING },
      analyse: { type: Type.STRING },
      argumentLie: { type: Type.STRING },
      explicationArgument: { type: Type.STRING },
    },
    required: ['situation', 'phraseComplete', 'analyse'],
  },
};

const ATELIER_MODEL_ARG_ARRAY_SCHEMA = {
  type: Type.ARRAY,
  minItems: 2,
  items: {
    type: Type.OBJECT,
    properties: {
      titreCourt: { type: Type.STRING },
      argumentClair: { type: Type.STRING },
      explicationSimple: { type: Type.STRING },
      exempleAssocie: { type: Type.STRING },
    },
    required: ['titreCourt', 'argumentClair', 'explicationSimple', 'exempleAssocie'],
  },
};

const ATELIER_PART2_GEMINI_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    devChoices: {
      type: Type.OBJECT,
      properties: {
        dev1ArgsDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev1ExpsDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev2ArgsDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev2ExpsDialectique: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev1ArgsSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev1ExpsSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev2ArgsSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
        dev2ExpsSimple: ATELIER_CHOICE_ARRAY_6_SCHEMA,
      },
      required: [
        'dev1ArgsDialectique',
        'dev1ExpsDialectique',
        'dev2ArgsDialectique',
        'dev2ExpsDialectique',
        'dev1ArgsSimple',
        'dev1ExpsSimple',
        'dev2ArgsSimple',
        'dev2ExpsSimple',
      ],
    },
    modelArgsAxe1: ATELIER_MODEL_ARG_ARRAY_SCHEMA,
    modelArgsAxe2: ATELIER_MODEL_ARG_ARRAY_SCHEMA,
    modelArgsAxe1Simple: ATELIER_MODEL_ARG_ARRAY_SCHEMA,
    modelArgsAxe2Simple: ATELIER_MODEL_ARG_ARRAY_SCHEMA,
    exemplesAxe1: ATELIER_EXAMPLE_ARRAY_SCHEMA,
    exemplesAxe2: ATELIER_EXAMPLE_ARRAY_SCHEMA,
  },
  required: [
    'devChoices',
    'modelArgsAxe1',
    'modelArgsAxe2',
    'modelArgsAxe1Simple',
    'modelArgsAxe2Simple',
    'exemplesAxe1',
    'exemplesAxe2',
  ],
};

app.post('/api/analyze-atelier-subject', async (req, res) => {
  const rawSujet = typeof req.body?.sujet === 'string' ? req.body.sujet.trim() : '';
  const rawTitre = typeof req.body?.titre === 'string' ? req.body.titre.trim().slice(0, 300) : '';
  const rawOeuvre = typeof req.body?.oeuvre === 'string' ? req.body.oeuvre.trim().slice(0, 120) : '';
  const rawLevel = typeof req.body?.level === 'string' ? req.body.level.trim().slice(0, 100) : '';
  const isTroncCommun = /tronc\s*commun/i.test(rawLevel);

  if (rawSujet.length < 10) {
    return res.status(400).json({
      success: false,
      error: 'Veuillez saisir un sujet complet (au moins 10 caractères) pour lancer l’analyse.',
    });
  }

  const boundedSujet = rawSujet.slice(0, 4000);
  // Détermination stricte de l'œuvre selon le niveau scolaire :
  // - Par défaut : "Sujet de Société Général" si le texte du sujet ne mentionne explicitement aucune œuvre du niveau.
  // - En Tronc Commun : seules les 5 œuvres du programme officiel du Tronc Commun + "Sujet de Société Général" sont autorisées (JAMAIS les romans de 1ère Bac !).
  // - En 1ère Bac : seules les 3 œuvres du programme officiel de 1ère Bac + "Sujet de Société Général" sont autorisées.
  // - On ne lit JAMAIS rawTitre (métadonnées de bibliothèque) pour forcer une œuvre non mentionnée dans le sujet.
  const explicitFromText = detectExplicitOeuvreInText(boundedSujet, isTroncCommun);
  const effectiveOeuvre = rawOeuvre
    ? normalizeAtelierOeuvre(rawOeuvre, isTroncCommun)
    : explicitFromText || 'Sujet de Société Général';

  const levelContextLine = isTroncCommun
    ? `Niveau de l'élève : Tronc Commun (lycée au Maroc). Style soigné, clair et accessible. INTERDICTION ABSOLUE de mentionner les romans de 1ère Bac ("La Boîte à Merveilles", "Antigone", "Le Dernier Jour d’un Condamné") ainsi que les termes « 1ère Bac », « Examen Régional », « Régional » ou « Baccalauréat » !\n`
    : rawLevel
    ? `Niveau de l'élève : ${rawLevel}. Style académique soigné, cultivé, clair et valorisant (copie d'excellence).\n`
    : `Niveau de l'élève : 1ère Année Baccalauréat. Style académique soigné, cultivé, clair et valorisant (copie d'excellence).\n`;

  const oeuvreContextLine =
    effectiveOeuvre === 'Sujet de Société Général'
      ? `Cadre imposé : "Sujet de Société Général" (AUCUNE œuvre littéraire au programme ! NE CITE JAMAIS "La Boîte à Merveilles", "Antigone", "Le Dernier Jour d’un Condamné" ni les œuvres du Tronc Commun dans les accroches ni dans les exemples ! Cherche les arguments les plus forts et les exemples les plus pertinents et recommandés de la vie quotidienne et de la société actuelle.)\n`
      : `Œuvre liée choisie : "${effectiveOeuvre}" (PRIORITÉ ABSOLUE AU SUJET EXACT ! N'utilise de cette œuvre QUE les épisodes qui ont un lien DIRECT et ÉVIDENT avec le sujet saisi ; INTERDICTION ABSOLUE d'utiliser un épisode hors sujet ou d'inventer un personnage !)\n${getOeuvreReferenceSheet(effectiveOeuvre)}`;

  const part1UserPrompt = `Analyse ce sujet de production écrite avec une exigence maximale de pertinence et de qualité rédactionnelle : identifie exactement la problématique, la thèse (these1) et l'antithèse (these2) fidèles au sujet saisi, et rédige en français SOIGNÉ, CULTIVÉ, CLAIR ET VALORISANT (jamais faible ni enfantin ; INTERDICTION ABSOLUE d'insérer un exemple « Par exemple... » dans l'introduction !). Retourne le JSON strict contenant :
1) Les clés d'analyse : themeName, oeuvreProbable (fixée à "${effectiveOeuvre}"), these1, these1Explication, these2, these2Explication, questionCentrale, syntheseDialectique, ouvertureDialectique, hasDualOptions, optionAName, optionBName, theseSimpleAvis, arg1Simple, arg1SimpleExplication, arg2Simple, arg2SimpleExplication, questionSimple, conclusionFerme, theseSimpleAvisAlt, arg1SimpleAlt, arg1SimpleExplicationAlt, arg2SimpleAlt, arg2SimpleExplicationAlt, questionSimpleAlt, conclusionFermeAlt.
2) L'objet "introConclChoices" contenant EXACTEMENT 6 objets { "label": "Titre thématique 2-4 mots (JAMAIS Choix 1)", "text": "..." } pour CHACUNE de ces 10 clés (+ prisesDePositionSimpleAlt si hasDualOptions=true) :
   - "accroches" (6 accroches DE HAUTE QUALITÉ ACADÉMIQUE, cultivées, fluides et variées — 20 à 38 mots chacune — SANS AUCUN EXEMPLE NARRATIF, avec 6 attaques rhétoriques différentes telles que « Nul ne peut nier que... occupe une place prépondérante... », « Force est de constater que... », « Il est indéniable que... », etc. ; ${effectiveOeuvre === 'Sujet de Société Général' ? 'uniquement ancrées sur la société actuelle, SANS citer aucun roman ou pièce du programme !' : `au moins 5 choix citent explicitement "${effectiveOeuvre}" et son auteur (ex. : « D'après les événements marquants de ${effectiveOeuvre}, l'auteur nous invite à... », « À travers les pages de ${effectiveOeuvre}... ») avec un lien 100% AUTHENTIQUE et PERTINENT au sujet exact (zéro contresens ni exemple narratif « Par exemple... » !), plus 1 choix sociétal de haute tenue !`})
   - "thesesDialectique" (6 PHRASES COMPLÈTES ET NUANCÉES DE CONFRONTATION — 22 à 40 mots chacune — opposant EXPLICITEMENT LES DEUX AVIS dans la MÊME phrase, ex. « Si certains estiment que..., d'autres, en revanche, soutiennent le contraire en affirmant que... », SANS aucun exemple !)
   - "prisesDePositionSimple" (6 prises de position personnelles soignées et fermes pour Plan Simple, SANS exemple)
   - "prisesDePositionSimpleAlt" (6 choix soignés pour l'avis opposé si hasDualOptions=true, sinon [])
   - "problematiquesDialectique" (6 questions dialectiques riches et complètes avec "?" reflétant la confrontation exacte du sujet)
   - "problematiquesSimple" (6 questions riches et complètes avec "?" pour le Plan Simple)
   - "annoncesPlanDialectique" (6 annonces soignées et complètes mentionnant les DEUX parties du Plan Dialectique en lien concret avec le sujet)
   - "annoncesPlanSimple" (6 annonces soignées et complètes mentionnant les DEUX axes convergents du Plan Simple)
   - "conclSynthesesDialectique" (6 synthèses matures, nuancées et équilibrées de 22 à 38 mots prêtes à suivre "En conclusion, ")
   - "conclSynthesesSimple" (6 confirmations fermes et valorisantes de 20 à 34 mots prêtes à suivre "En conclusion, ")
   - "conclOuvertures" (6 questions d'ouverture pertinentes et réfléchies de 16 à 30 mots avec "?")

${levelContextLine}${oeuvreContextLine}Sujet complet :
"""${boundedSujet}"""`;

  const buildPart2UserPrompt = (part1Data) => {
    const p1Theme = sanitizeAtelierString(part1Data?.themeName, 160);
    const p1These1 = sanitizeAtelierString(part1Data?.these1, 320);
    const p1These2 = sanitizeAtelierString(part1Data?.these2, 320);
    const p1SimpleAvis = sanitizeAtelierString(part1Data?.theseSimpleAvis, 320);
    const p1Arg1Simple = sanitizeAtelierString(part1Data?.arg1Simple, 320);
    const p1Arg2Simple = sanitizeAtelierString(part1Data?.arg2Simple, 320);

    const anchorBlock = p1These1
      ? `ANCRAGE OBLIGATOIRE ISSU DE L'ANALYSE DU SUJET (RESPECTE À 100% CES AXES — ZÉRO HORS-SUJET !) :
- Thème exact : ${p1Theme || '(voir sujet)'}
- Axe 1 Dialectique (Thèse à défendre absolument) : ${p1These1}
- Axe 2 Dialectique (Antithèse / Nuance à défendre absolument) : ${p1These2}
- Plan Simple (Thèse personnelle) : ${p1SimpleAvis || p1These1}
  • 1er axe d'argumentation (Plan Simple) : ${p1Arg1Simple || p1These1}
  • 2ème axe d'argumentation convergent (Plan Simple) : ${p1Arg2Simple || p1These1}
`
      : '';

    const exampleGuidance =
      effectiveOeuvre === 'Sujet de Société Général'
        ? 'Choisis les 3 exemples concrets les plus pertinents, réalistes et convaincants de la vie scolaire/quotidienne ou de la société actuelle au Maroc (INTERDICTION ABSOLUE de citer un roman de 1ère Bac ou du Tronc Commun !).'
        : `Chaque exemple DOIT illustrer DIRECTEMENT l'argument et le sujet exact ci-dessous ! Privilégie UNIQUEMENT les vrais épisodes de "${effectiveOeuvre}" (fiche ci-dessous) qui ont un lien DIRECT et ÉVIDENT avec le sujet exact (INTERDICTION ABSOLUE de forcer un épisode hors sujet comme Lalla Zoubida/Rahma ou Moulay Larbi/Abdelkader sur un sujet sur l'école !). Si l'œuvre ne contient pas 3 épisodes distincts directement liés à cet axe, complète les emplacements restants par des exemples concrets et convaincants de la réalité scolaire/sociale actuelle au Maroc !`;

    return `Pour ce sujet exact de production écrite, rédige les MEILLEURS ARGUMENTS (forts, précis, développés — 16 à 30 mots chacun — 100% fidèles aux mots-clés du sujet et aux thèses ci-dessous, JAMAIS faibles ni hors sujet !) et les EXEMPLES LES PLUS PERTINENTS en français SOIGNÉ, CLAIR ET VALORISANT.
GÉNÈRE LES CLÉS DANS CET ORDRE EXACT (d'abord les arguments ancrés sur le sujet, puis les modèles, puis les exemples illustrant ces arguments) :
1) "devChoices" contenant EXACTEMENT 6 objets { "label": "Titre thématique 2-4 mots (JAMAIS Choix 1)", "text": "..." } pour CHACUNE de ces 8 clés :
   - "dev1ArgsDialectique" (6 arguments forts, développés et précis de 16-30 mots défendant STRICTEMENT l'Axe 1 / Thèse du sujet exact, sans connecteur d'amorce)
   - "dev1ExpsDialectique" (6 explications riches de 20-36 mots justifiant le « pourquoi » et les conséquences, commençant par En effet / Autrement dit / Car / Cela s'explique / Concrètement / C'est ainsi que)
   - "dev2ArgsDialectique" (6 contre-arguments / nuances forts et précis de 16-30 mots défendant STRICTEMENT l'Axe 2 / Antithèse du sujet exact, sans connecteur d'amorce)
   - "dev2ExpsDialectique" (6 explications riches de 20-36 mots pour Axe 2 Antithèse)
   - "dev1ArgsSimple" (6 formulations fortes et précises du 1er axe d'argumentation pour Plan Simple, sans connecteur d'amorce)
   - "dev1ExpsSimple" (6 explications riches de 20-36 mots pour Axe 1 Simple)
   - "dev2ArgsSimple" (6 formulations fortes et précises du 2ème axe d'argumentation pour Plan Simple dans le MÊME sens que la thèse, sans connecteur d'amorce)
   - "dev2ExpsSimple" (6 explications riches de 20-36 mots pour Axe 2 Simple)
2) "modelArgsAxe1" (2 objets { titreCourt, argumentClair, explicationSimple, exempleAssocie } : les 2 meilleurs arguments pour l'Axe 1 Thèse du sujet exact), "modelArgsAxe2" (2 objets pour l'Axe 2 Antithèse du sujet exact), "modelArgsAxe1Simple" (2 objets pour le 1er argument du Plan Simple), "modelArgsAxe2Simple" (2 objets pour le 2ème argument du Plan Simple dans le MÊME sens).
3) "exemplesAxe1" (3 objets { situation, connecteur, phraseComplete, analyse, argumentLie, explicationArgument } illustrant DIRECTEMENT l'Axe 1 du sujet exact) et "exemplesAxe2" (3 objets différents illustrant DIRECTEMENT l'Axe 2 du sujet exact). ${exampleGuidance}

${anchorBlock}${levelContextLine}${oeuvreContextLine}Sujet complet :
"""${boundedSujet}"""`;
  };

  const mergeParts = (part1, part2) => ({
    ...(part1 && typeof part1 === 'object' ? part1 : {}),
    exemplesAxe1: part2?.exemplesAxe1 || [],
    exemplesAxe2: part2?.exemplesAxe2 || [],
    modelArgsAxe1: part2?.modelArgsAxe1 || [],
    modelArgsAxe2: part2?.modelArgsAxe2 || [],
    modelArgsAxe1Simple: part2?.modelArgsAxe1Simple || [],
    modelArgsAxe2Simple: part2?.modelArgsAxe2Simple || [],
    aiChoices: {
      ...(part1?.aiChoices && typeof part1.aiChoices === 'object' ? part1.aiChoices : {}),
      ...(part1?.introConclChoices && typeof part1.introConclChoices === 'object' ? part1.introConclChoices : {}),
      ...(part2?.aiChoices && typeof part2.aiChoices === 'object' ? part2.aiChoices : {}),
      ...(part2?.devChoices && typeof part2.devChoices === 'object' ? part2.devChoices : {}),
    },
  });

  const errors = [];

  if (openai) {
    try {
      const comp1 = await openai.chat.completions.create({
        model: openaiModel,
        response_format: { type: 'json_object' },
        temperature: 0.3,
        max_tokens: 7000,
        messages: [
          { role: 'system', content: ATELIER_PART1_SYSTEM_INSTRUCTION },
          { role: 'user', content: part1UserPrompt },
        ],
      });
      const parsed1 = JSON.parse(comp1.choices[0]?.message?.content || '{}');
      const part2UserPrompt = buildPart2UserPrompt(parsed1);
      const comp2 = await openai.chat.completions.create({
        model: openaiModel,
        response_format: { type: 'json_object' },
        temperature: 0.3,
        max_tokens: 7500,
        messages: [
          { role: 'system', content: ATELIER_PART2_SYSTEM_INSTRUCTION },
          { role: 'user', content: part2UserPrompt },
        ],
      });
      const parsed2 = JSON.parse(comp2.choices[0]?.message?.content || '{}');
      const sanitized = sanitizeAtelierAnalysisPayload(mergeParts(parsed1, parsed2), effectiveOeuvre);
      if (sanitized) {
        return res.json({ success: true, analysis: sanitized });
      }
      errors.push('Réponse structurée OpenAI incomplète.');
    } catch (err) {
      console.error('[Atelier Analyse OpenAI Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur OpenAI');
    }
  }

  if (gemini) {
    try {
      const resp1 = await gemini.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: part1UserPrompt,
        config: {
          systemInstruction: ATELIER_PART1_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: ATELIER_PART1_GEMINI_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const parsed1 = JSON.parse((resp1.text ?? '{}').trim());
      const part2UserPrompt = buildPart2UserPrompt(parsed1);
      const resp2 = await gemini.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: part2UserPrompt,
        config: {
          systemInstruction: ATELIER_PART2_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: ATELIER_PART2_GEMINI_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const parsed2 = JSON.parse((resp2.text ?? '{}').trim());
      const sanitized = sanitizeAtelierAnalysisPayload(mergeParts(parsed1, parsed2), effectiveOeuvre);
      if (sanitized) {
        return res.json({ success: true, analysis: sanitized });
      }
      errors.push('Réponse structurée Gemini incomplète.');
    } catch (err) {
      console.error('[Atelier Analyse Gemini Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur Gemini');
    }
  }

  if (!openai && !gemini) {
    return res.status(503).json({
      success: false,
      error: 'Aucun moteur d’analyse distant n’est configuré sur le serveur (clé OpenAI ou Gemini manquante).',
    });
  }

  return res.status(502).json({
    success: false,
    error: `L’analyse du sujet n’a pas pu aboutir (${errors[0] || 'erreur temporaire'}). Veuillez réessayer.`,
  });
});

// =========================================================================
// REFORMULATION SUR MESURE D'UNE ÉTAPE DE L'ATELIER (6 VARIANTES NATURELLES)
// =========================================================================
const REFORMULATE_STEP_SYSTEM_INSTRUCTION = `Tu es un professeur de français d'excellence au lycée au Maroc (Tronc Commun et 1ère Année Baccalauréat).
Ta mission : rédiger 6 variantes complètes, autonomes, fluides, cohérentes et variées (regroupées en 3 paires) pour l'étape demandée de la production écrite, adaptées au niveau lycée marocain (clair, naturel, structuré et valorisant, sans jargon pédant).

RÈGLES STRICTES ET NON NÉGOCIABLES :
1. HAUTE QUALITÉ RÉDACTIONNELLE & FIDÉLITÉ ABSOLUE AU SUJET EXACT :
   - 100% fidèle aux mots-clés et au problème précis du sujet exact : INTERDICTION ABSOLUE de dériver vers des idées ou épisodes hors sujet !
   - CHAQUE variante (textA ET textB dans chacune des 3 paires) est une RÉDACTION COMPLÈTE ET AUTONOME de l'étape demandée : en INTRO, textB n'est JAMAIS la suite de textA et ne commence JAMAIS par « Cependant, », « Toutefois, » ou « En revanche, » !
2. RÈGLE D'OR POUR L'INTRODUCTION (STEP = INTRO) — DIFFÉRENCIATION STRICTE POINT BLEU (textA) vs POINT ORANGE (textB) + ZÉRO EXEMPLE :
   - INTERDICTION ABSOLUE D'INSÉRER UN EXEMPLE DANS L'INTRODUCTION (ni en Plan Simple, ni en Plan Dialectique) ! NE JAMAIS écrire « Par exemple », « Comme... », « Notamment... », ni raconter une scène ou un épisode de personnage. Les exemples sont réservés EXCLUSIVEMENT au Développement (DEV_AXE1 / DEV_AXE2).
   - **POUR CHAQUE PAIRE EN INTRODUCTION, RESPECTE STRICTEMENT DEUX REGISTRES DISTINCTS** :
     * **textA (Variante POINT BLEU — Claire, Simple, Bien Contextualisée & Bonne Amorce)** :
       - Style **CLAIR, SIMPLE, FLUIDE ET NATUREL** : phrases courtes à moyennes (70 à 100 mots au total), vocabulaire courant soigné et immédiatement compréhensible par un lycéen. INTERDICTION d'utiliser des tournures lourdes, abstraites ou alambiquées (ex. ÉVITER « en tant qu'institution éducative », « facteurs décisifs qui alimentent ce désenchantement », « cadre éducatif traditionnel »).
       - Enchaînement limpide en 4 temps :
         (1) **Bonne amorce soignée et accessible** montrant un élève instruit sans lourdeur (ex. « Nul ne peut nier que [thème] occupe une place essentielle dans notre société. », « Il est indéniable que [thème] joue un rôle important dans la vie des jeunes. », ou si une œuvre est choisie : « Dans [Œuvre], [Auteur] nous invite à réfléchir sur [thème précis]. »).
         (2) **Bonne contextualisation claire et concrète du sujet** qui reformule simplement la situation posée par l'énoncé (ex. « Pourtant, aujourd'hui, de nombreux lycéens disent s'ennuyer à l'école à cause des programmes chargés et du manque d'activités créatives. »).
         (3) En Plan Dialectique : **confrontation simple, claire et nuancée des deux avis** (« Si certains pensent que [thèse]..., d'autres estiment au contraire que [antithèse]... »). En Plan Simple : **prise de position personnelle claire et directe**.
         (4) **Problématique simple et directe** (terminée par « ? ») + **annonce claire et naturelle du plan** fidèle aux deux axes.
       - titleA doit commencer par « Claire & Simple : ... » (ex. « Claire & Simple : L'ennui au lycée ») et descA doit résumer : « Style clair et naturel : bonne amorce, contexte précis et plan facile à suivre. ».
     * **textB (Variante POINT ORANGE — Soutenue & Enrichie)** :
       - Style **plus soutenu, ample et cultivé** (niveau excellence 18-20/20), tout en restant fluide, autonome et fidèle au sujet exact, avec : (1) accroche cultivée et variée, (2) contextualisation soignée, (3) en Plan Dialectique : confrontation nuancée des deux thèses (« Tandis que les uns considèrent que..., d'autres soutiennent au contraire que... ») / en Plan Simple : prise de position ferme et assumée, (4) problématique soignée avec « ? » et annonce structurée du plan (SANS AUCUN EXEMPLE).
       - titleB doit commencer par « Soutenue & Enrichie : ... » et descB doit résumer la nuance stylistique plus soutenue.
3. RÈGLES POUR LE DÉVELOPPEMENT ET LA CONCLUSION :
   - DEV_AXE1 : paragraphe complet, structuré et convaincant (connecteur d'amorce + argument fort et précis directement lié au sujet + explication développée du « pourquoi » + exemple pertinent et concret). Privilégie un style clair et direct dans textA et un style plus soutenu dans textB.
   - DEV_AXE2 (Plan Dialectique) : paragraphe de contre-argumentation / nuance (connecteur d'opposition + contre-argument fort et précis + explication développée + exemple pertinent différent).
   - DEV_AXE2 (Plan Simple) : paragraphe du 2ème argument en faveur de la MÊME thèse (connecteur d'addition comme « De plus, » / « En outre, » + 2ème argument fort différent + explication développée + exemple pertinent différent).
   - CONCL (Plan Dialectique) : connecteur de conclusion + synthèse équilibrée et nuancée des deux axes + avis personnel mesuré + question d'ouverture pertinente et réfléchie (SANS nouvel exemple).
   - CONCL (Plan Simple) : connecteur de conclusion + confirmation ferme et valorisante du point de vue + question d'ouverture pertinente et réfléchie (SANS nouvel exemple).
4. RESPECT STRICT ET AUTHENTIQUE DE L'ŒUVRE ET DU NIVEAU (ZÉRO HORS-SUJET) :
   - Si le niveau est "Tronc Commun", INTERDICTION ABSOLUE de citer les romans de 1ère Bac ("La Boîte à Merveilles", "Antigone", "Le Dernier Jour d’un Condamné") ET INTERDICTION ABSOLUE d'écrire « 1ère Bac », « Examen Régional », « Régional » ou « Baccalauréat » dans les titres, descriptions ou textes !
   - Si le cadre indiqué est "Sujet de Société Général", INTERDICTION ABSOLUE de citer une œuvre du programme (ni 1ère Bac ni Tronc Commun) ! Dans DEV_AXE1 / DEV_AXE2, utilise uniquement des exemples concrets et convaincants de la société actuelle.
   - Si une œuvre précise est indiquée : dans DEV_AXE1 / DEV_AXE2, utilise UNIQUEMENT un vrai épisode de la FICHE OFFICIELLE VÉRIFIÉE qui a un LIEN DIRECT et ÉVIDENT avec le sujet exact (ZÉRO personnage inventé, ZÉRO épisode hors sujet !). Si aucun épisode de l'œuvre ne correspond directement à cet argument précis, utilise un exemple concret et réaliste de la vie scolaire/sociale actuelle au Maroc plutôt qu'un épisode hors sujet !
   - Si l'élève a déjà saisi un brouillon, conserve ses bonnes idées tout en corrigeant les maladresses, les hors-sujets ou les exemples indûment placés dans l'introduction !
5. Chaque paire oppose clairement **textA (Claire & Simple, fluide et naturelle)** à **textB (Soutenue & Enrichie)**, et les 6 variantes doivent toutes être différentes (amorces et tournures variées entre les 3 paires).
6. Retourne UNIQUEMENT un objet JSON strict : { "pairs": [ { "titleA": "...", "descA": "...", "textA": "...", "titleB": "...", "descB": "...", "textB": "..." }, ... ] } contenant exactement 3 paires.`;

const REFORMULATE_STEP_GEMINI_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    pairs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          titleA: { type: Type.STRING },
          descA: { type: Type.STRING },
          textA: { type: Type.STRING },
          titleB: { type: Type.STRING },
          descB: { type: Type.STRING },
          textB: { type: Type.STRING },
        },
        required: ['titleA', 'descA', 'textA', 'titleB', 'descB', 'textB'],
      },
    },
  },
  required: ['pairs'],
};

function scrubTroncCommunLabel(text, isTroncCommun) {
  if (!isTroncCommun || !text) return text;
  return text
    .replace(/1(?:ère|ere)\s*(?:année\s*)?bac(?:calauréat)?/gi, 'Tronc Commun')
    .replace(/\b(?:l['’])?examen\s+r[ée]gional\b/gi, 'votre devoir')
    .replace(/\bpour\s+le\s+r[ée]gional\b/gi, 'pour le Tronc Commun')
    .replace(/\bsujet\s+r[ée]gional\b/gi, 'sujet')
    .replace(/\br[ée]gional\b/gi, 'Tronc Commun');
}

function sanitizeReformulationPairs(parsed, isTroncCommun = false) {
  if (!parsed || !Array.isArray(parsed.pairs)) return null;
  const pairs = parsed.pairs
    .slice(0, 3)
    .map((p, idx) => {
      const textA = sanitizeAtelierString(p?.textA, 1400);
      const textB = sanitizeAtelierString(p?.textB, 1400);
      if (!textA || !textB) return null;
      return {
        titleA: scrubTroncCommunLabel(
          sanitizeAtelierString(p?.titleA, 120) || `Claire & Simple : Variante ${idx * 2 + 1}`,
          isTroncCommun
        ),
        descA: scrubTroncCommunLabel(
          sanitizeAtelierString(p?.descA, 200) || 'Style clair et naturel : bonne amorce, contexte précis et plan facile à suivre.',
          isTroncCommun
        ),
        textA,
        titleB: scrubTroncCommunLabel(
          sanitizeAtelierString(p?.titleB, 120) || `Soutenue & Enrichie : Variante ${idx * 2 + 2}`,
          isTroncCommun
        ),
        descB: scrubTroncCommunLabel(
          sanitizeAtelierString(p?.descB, 200) || 'Formulation plus soutenue, nuancée et valorisante.',
          isTroncCommun
        ),
        textB,
      };
    })
    .filter(Boolean);
  return pairs.length > 0 ? pairs : null;
}

app.post('/api/reformulate-atelier-step', async (req, res) => {
  const rawSujet = typeof req.body?.sujet === 'string' ? req.body.sujet.trim().slice(0, 4000) : '';
  const rawLevel = typeof req.body?.level === 'string' ? req.body.level.trim().slice(0, 100) : '';
  const isTroncCommun = /tronc\s*commun/i.test(rawLevel);
  const rawOeuvreInput = typeof req.body?.oeuvre === 'string' ? req.body.oeuvre.trim().slice(0, 120) : '';
  const rawOeuvre = rawOeuvreInput
    ? normalizeAtelierOeuvre(rawOeuvreInput, isTroncCommun)
    : detectExplicitOeuvreInText(rawSujet, isTroncCommun) || 'Sujet de Société Général';
  const planType = req.body?.planType === 'SIMPLE' ? 'SIMPLE' : 'DIALECTIQUE';
  const allowedSteps = new Set(['INTRO', 'DEV_AXE1', 'DEV_AXE2', 'CONCL']);
  const step = typeof req.body?.step === 'string' && allowedSteps.has(req.body.step) ? req.body.step : '';
  const draftText = typeof req.body?.draftText === 'string' ? req.body.draftText.trim().slice(0, 2500) : '';
  const stanceLabel = typeof req.body?.stanceLabel === 'string' ? req.body.stanceLabel.trim().slice(0, 200) : '';

  if (rawSujet.length < 10 || !step) {
    return res.status(400).json({
      success: false,
      error: 'Paramètres insuffisants pour générer les reformulations.',
    });
  }

  const isDevStep = step === 'DEV_AXE1' || step === 'DEV_AXE2';
  const refSheet = isDevStep ? getOeuvreReferenceSheet(rawOeuvre) : '';
  const stepConstraintBlock =
    step === 'INTRO'
      ? planType === 'DIALECTIQUE'
        ? `RÈGLES IMPÉRATIVES POUR CETTE INTRODUCTION (PLAN DIALECTIQUE) :
- INTERDICTION ABSOLUE de mentionner un exemple (« Par exemple... », anecdote, scène de personnage) dans l'introduction !
- CHAQUE des 6 variantes (textA ET textB dans les 3 paires) doit être une INTRODUCTION COMPLÈTE ET AUTONOME (ne commence JAMAIS textB par « Cependant, » ou « Toutefois, » !).
- **textA (POINT BLEU — CLAIRE & SIMPLE)** dans les 3 paires : phrases courtes à moyennes, vocabulaire simple, naturel et fluide (70–100 mots, ZÉRO lourdeur administrative !), avec OBLIGATOIREMENT : (1) une bonne amorce soignée et accessible, (2) une bonne contextualisation claire et concrète du sujet, (3) une confrontation simple et nuancée des deux avis (« Si certains pensent que..., d'autres estiment au contraire que... »), (4) une problématique directe avec « ? » et une annonce simple et fidèle du plan. titleA commence par « Claire & Simple : ».
- **textB (POINT ORANGE — SOUTENUE & ENRICHIE)** dans les 3 paires : formulation plus soutenue et cultivée (accroche soignée + contextualisation + confrontation nuancée des deux thèses + problématique avec « ? » + annonce du plan). titleB commence par « Soutenue & Enrichie : ».\n`
        : `RÈGLES IMPÉRATIVES POUR CETTE INTRODUCTION (PLAN SIMPLE) :
- INTERDICTION ABSOLUE de mentionner un exemple (« Par exemple... », anecdote, scène de personnage) dans l'introduction !
- **textA (POINT BLEU — CLAIRE & SIMPLE)** dans les 3 paires : phrases courtes à moyennes, vocabulaire simple, naturel et fluide (70–95 mots, ZÉRO lourdeur !), avec : (1) une bonne amorce soignée et accessible, (2) une bonne contextualisation claire du sujet, (3) une prise de position personnelle simple et ferme, (4) une question problématique directe avec « ? » et une annonce claire des deux axes. titleA commence par « Claire & Simple : ».
- **textB (POINT ORANGE — SOUTENUE & ENRICHIE)** dans les 3 paires : formulation plus soutenue et cultivée avec accroche soignée, contextualisation, thèse assumée, problématique avec « ? » et annonce des deux axes. titleB commence par « Soutenue & Enrichie : ».\n`
      : step === 'CONCL'
      ? `RÈGLES IMPÉRATIVES POUR CETTE CONCLUSION :
- NE mets AUCUN nouvel exemple dans la conclusion.
- Propose 6 conclusions complètes, nuancées et variées (textA : claire et simple ; textB : plus soutenue et enrichie ; chacune avec bilan clair + avis personnel + question d'ouverture pertinente avec « ? »).\n`
      : `RÈGLES IMPÉRATIVES POUR CE PARAGRAPHE DE DÉVELOPPEMENT (${step}) :
- 100% fidèle au sujet exact (ZÉRO argument ni exemple hors sujet !).
- Chaque variante comprend : connecteur d'amorce + argument fort et précis + explication développée du « pourquoi » + exemple 100% pertinent et authentique (textA : style clair, simple et fluide ; textB : style plus soutenu et enrichi).\n`;

  const userPrompt = `Étape à rédiger : ${step}
Niveau de l'élève : ${isTroncCommun ? 'Tronc Commun (style clair et soigné ; INTERDICTION ABSOLUE de citer les romans de 1ère Bac ou les termes « 1ère Bac » / « Régional » !)' : rawLevel || '1ère BAC (textA : clair, simple et fluide avec bonne amorce et bonne contextualisation ; textB : plus soutenu et enrichi)'}
Plan choisi : ${planType === 'SIMPLE' ? 'Plan Simple (un seul avis défendu avec 2 arguments convergents)' : 'Plan Dialectique (Thèse puis Antithèse puis Synthèse)'}
Cadre / Œuvre : ${rawOeuvre}${rawOeuvre === 'Sujet de Société Général' ? ' (INTERDICTION ABSOLUE de mentionner un roman/pièce au programme !)' : isDevStep ? ' (Si un épisode de cette œuvre a un lien DIRECT et ÉVIDENT avec le sujet exact, utilise-le fidèlement sans inventer ; sinon, privilégie un exemple concret de la vie scolaire/sociale actuelle plutôt qu’un épisode hors sujet !)' : ' (Tu peux évoquer le titre et l’auteur dans l’accroche pour introduire le thème général, MAIS SANS JAMAIS raconter un exemple « Par exemple... » !)'}
${stepConstraintBlock}${refSheet}${stanceLabel ? `Position choisie par l'élève : ${stanceLabel}\n` : ''}Sujet exact :
"""${rawSujet}"""
${draftText ? `\nBrouillon actuel de l'élève pour cette étape :\n"""${draftText}"""` : '\n(L’élève n’a pas encore rédigé de brouillon : propose 6 rédactions complètes, fluides et parfaitement fidèles au sujet exact — avec textA clairement simple, bien contextualisée et bien amorcée, et textB plus soutenue.)'}

Génère exactement 3 paires (6 variantes complètes et autonomes) au format JSON { "pairs": [...] }.`;

  const errors = [];

  if (openai) {
    try {
      const completion = await openai.chat.completions.create({
        model: openaiModel,
        response_format: { type: 'json_object' },
        temperature: 0.45,
        messages: [
          { role: 'system', content: REFORMULATE_STEP_SYSTEM_INSTRUCTION },
          { role: 'user', content: userPrompt },
        ],
      });
      const content = completion.choices[0]?.message?.content || '';
      const parsed = JSON.parse(content);
      const pairs = sanitizeReformulationPairs(parsed, isTroncCommun);
      if (pairs) {
        return res.json({ success: true, pairs });
      }
      errors.push('Reformulations incomplètes.');
    } catch (err) {
      console.error('[Atelier Reformulation OpenAI Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur OpenAI');
    }
  }

  if (gemini) {
    try {
      const response = await gemini.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: userPrompt,
        config: {
          systemInstruction: REFORMULATE_STEP_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: REFORMULATE_STEP_GEMINI_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        },
      });
      const rawText = (response.text ?? '').trim();
      const parsed = JSON.parse(rawText);
      const pairs = sanitizeReformulationPairs(parsed, isTroncCommun);
      if (pairs) {
        return res.json({ success: true, pairs });
      }
      errors.push('Reformulations incomplètes.');
    } catch (err) {
      console.error('[Atelier Reformulation Gemini Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur Gemini');
    }
  }

  return res.status(502).json({
    success: false,
    error: `Impossible de générer les propositions pour le moment (${errors[0] || 'erreur temporaire'}). Veuillez réessayer.`,
  });
});

// =========================================================================
// SCANNER DE SUJET PAPIER (EXTRACTION FIDÈLE DU TEXTE APRÈS ROGNAGE)
// =========================================================================
const ALLOWED_SCAN_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_SCAN_IMAGE_BYTES = 6 * 1024 * 1024; // 6 Mo max après rognage

const SCAN_SUBJECT_SYSTEM_INSTRUCTION = `Tu es un lecteur optique ultra-précis spécialisé dans les sujets d'examen de français (Tronc Commun et 1ère Année Baccalauréat Maroc).
Ta mission : lire l'image rognée et extraire DEUX éléments dans un objet JSON strict :
1. "text" : l'énoncé COMPLET et FIDÈLE du sujet de production écrite (contexte, citation, question, consigne de rédaction).
2. "bareme" : le barème / grille d'évaluation / répartition des points SI ET SEULEMENT SI un barème ou des points apparaissent sur la feuille ; sinon null.

RÈGLES STRICTES POUR "text" :
- Transcris fidèlement le sujet en français, sans commentaire ni préface.
- Recompose proprement les phrases coupées en fin de ligne tout en gardant les vrais sauts de paragraphe entre le contexte, la question et la consigne.
- Respecte exactement les noms propres, titres d'œuvres, guillemets et ponctuations.
- Si un tableau de barème ou une liste chiffrée de critères d'évaluation apparaît séparément en bas ou sur le côté de la feuille, extrais-le dans "bareme" et NE le duplique pas en bloc désordonné dans "text" (garde l'énoncé du sujet propre et complet).

RÈGLES STRICTES POUR "bareme" :
- Cherche attentivement toute mention de points ou critères : "Barème", "Critères d'évaluation", "Notation", "(2 pts)", "1,5 pt", "/10", "/20", "Respect de la consigne : 2 pts", "Cohérence : 2 pts", "Correction de la langue : 5 pts", "Présentation : 1 pt", etc.
- Si des critères chiffrés sont visibles : extrais UNIQUEMENT les critères élémentaires (feuilles) avec leur intitulé clair en français et leur nombre de points exact ("maxPoints" en nombre décimal avec point, ex: 1.5). NE compte PAS à la fois une catégorie parente (ex: "Critères d'évaluation du discours : 5 pts") ET ses sous-critères (ex: "Conformité : 2 pts, Cohérence : 2 pts, Structure : 1 pt") — extrais uniquement les sous-critères pour que leur somme soit exactement égale à "total" !
- Si seul un total de points est visible (ex: "Production écrite (20 pts)" ou "Note sur 16") sans détail des critères, retourne : { "total": 20, "sourceLabel": "Barème imposé par le sujet (/20 pts)", "criteria": [] }.
- Si AUCUN barème ni aucune note/point n'apparaît dans l'image, retourne "bareme": null.

FORMAT DE SORTIE JSON STRICT UNIQUEMENT (sans balises Markdown autour) :
{
  "text": "...",
  "bareme": {
    "total": 10,
    "sourceLabel": "Barème imposé par le sujet",
    "criteria": [
      { "label": "Respect de la consigne", "maxPoints": 2, "description": "" }
    ]
  }
}`;

const SCAN_ESSAY_SYSTEM_INSTRUCTION = `Tu es un lecteur optique ultra-précis spécialisé dans la transcription de copies manuscrites d'élèves en français (production écrite, Tronc Commun et 1ère Année Baccalauréat Maroc).
Ta mission unique : transcrire MOT POUR MOT et FIDÈLEMENT la rédaction manuscrite de l'élève visible dans l'image rognée, afin qu'elle puisse être évaluée exactement telle qu'elle a été rédigée.

RÈGLES ABSOLUES :
1. NE CORRIGE JAMAIS LES FAUTES DE L'ÉLÈVE : conserve strictement ses fautes d'orthographe, de grammaire, de conjugaison, d'accords, d'accents, de syntaxe, de lexique et de ponctuation exactement telles qu'elles apparaissent sur la feuille.
2. IGNORE LES RATURES : ne transcris pas les mots barrés, raturés ou gribouillés. Ignore également les en-têtes administratifs éventuels (nom, prénom, classe, date, numéro de page, annotations en marge).
3. RESPECTE LES PARAGRAPHES : recompose proprement les lignes d'un même paragraphe (supprime les tirets de césure en bout de ligne et les retours à la ligne dus uniquement à la largeur de la feuille), mais conserve les vrais changements de paragraphe (introduction, développement, conclusion) séparés par une ligne vide.
4. Retourne UNIQUEMENT le texte brut de la rédaction de l'élève, sans aucun commentaire, sans préface ("Voici la transcription :"), sans guillemets englobants et sans balises Markdown.
5. Si l'image est illisible ou ne contient aucun texte exploitable, retourne une chaîne vide.`;

function cleanScannedSubjectText(raw) {
  return String(raw || '')
    .replace(/^```(?:text|txt|markdown|json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .replace(/^(?:voici\s+(?:le\s+(?:texte|sujet)|la\s+(?:transcription|copie|rédaction))\s*:?\s*)/i, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseScannedSubjectJson(raw) {
  const trimmed = String(raw || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const text = cleanScannedSubjectText(typeof parsed?.text === 'string' ? parsed.text : '');
      const bareme = normalizeScannedBareme(parsed?.bareme);
      if (text.length >= 5) {
        return { text, bareme };
      }
    } catch {
      const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          const text = cleanScannedSubjectText(typeof parsed?.text === 'string' ? parsed.text : '');
          const bareme = normalizeScannedBareme(parsed?.bareme);
          if (text.length >= 5) {
            return { text, bareme };
          }
        } catch {
          // fallback plain text below
        }
      }
    }
  }
  return { text: cleanScannedSubjectText(raw), bareme: null };
}

app.post('/api/scan-subject', async (req, res) => {
  if (!hasValidCsrfOriginOrHeader(req)) {
    return res.status(403).json({ success: false, error: 'Origine de requête non autorisée.' });
  }

  const hasValidSession = verifySessionToken(extractSessionToken(req));
  if (!hasValidSession) {
    clearSessionCookie(req, res);
    return res.status(401).json({
      success: false,
      error: "Le mot de passe d'accès a été modifié par la direction. Veuillez saisir le nouveau mot de passe.",
      code: 'PASSWORD_CHANGED',
    });
  }

  const scanMode = req.body?.scanMode === 'essay' ? 'essay' : 'subject';
  const systemInstruction = scanMode === 'essay' ? SCAN_ESSAY_SYSTEM_INSTRUCTION : SCAN_SUBJECT_SYSTEM_INSTRUCTION;
  const userScanPrompt =
    scanMode === 'essay'
      ? "Transcris mot pour mot la rédaction manuscrite de l'élève visible sur cette image rognée, en conservant exactement ses fautes et ses paragraphes et en ignorant les ratures."
      : 'Lis cette image rognée et retourne le JSON strict contenant "text" (l’énoncé du sujet) et "bareme" (le barème / critères et points visibles, ou null si absent).';

  const rawData = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64.trim() : '';
  const rawMime = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : 'image/jpeg';

  let mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  let base64Payload = rawData;

  const dataUrlMatch = rawData.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1].toLowerCase();
    base64Payload = dataUrlMatch[2].replace(/\s+/g, '');
  } else {
    base64Payload = rawData.replace(/\s+/g, '');
  }

  if (!ALLOWED_SCAN_MIME_TYPES.has(mimeType)) {
    return res.status(400).json({
      success: false,
      error: 'Format d’image non pris en charge. Utilisez une image JPG, PNG ou WebP.',
    });
  }

  if (!base64Payload || !/^[A-Za-z0-9+/=]+$/.test(base64Payload)) {
    return res.status(400).json({
      success: false,
      error: 'Image invalide ou vide. Veuillez reprendre la photo.',
    });
  }

  const estimatedBytes = Math.floor((base64Payload.length * 3) / 4);
  if (estimatedBytes > MAX_SCAN_IMAGE_BYTES) {
    return res.status(413).json({
      success: false,
      error: 'L’image est trop lourde. Veuillez rogner la zone du texte puis réessayer.',
    });
  }

  const errors = [];

  // 1. Essai avec OpenAI Vision si configuré
  if (openai) {
    try {
      const visionModel = process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';
      const completion = await openai.chat.completions.create({
        model: visionModel,
        temperature: 0.1,
        ...(scanMode === 'subject' ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: systemInstruction },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: userScanPrompt,
              },
              {
                type: 'image_url',
                image_url: {
                  url: `data:${mimeType};base64,${base64Payload}`,
                  detail: 'high',
                },
              },
            ],
          },
        ],
      });
      const rawOut = completion.choices[0]?.message?.content || '';
      if (scanMode === 'subject') {
        const parsed = parseScannedSubjectJson(rawOut);
        if (parsed.text.length >= 5) {
          return res.json({ success: true, text: parsed.text, bareme: parsed.bareme });
        }
      } else {
        const extracted = cleanScannedSubjectText(rawOut);
        if (extracted.length >= 5) {
          return res.json({ success: true, text: extracted, bareme: null });
        }
      }
      errors.push('Aucun texte lisible détecté dans la zone rognée.');
    } catch (err) {
      console.error('[Scan Texte OpenAI Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur lecture image');
    }
  }

  // 2. Essai avec Gemini (gemini-4-hydrogen puis gemini-helium) si configuré
  if (gemini) {
    const scanModels = ['gemini-4-hydrogen', 'gemini-helium'];
    for (const scanModel of scanModels) {
      try {
        const response = await gemini.models.generateContent({
          model: scanModel,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: base64Payload,
                },
              },
              {
                text: userScanPrompt,
              },
            ],
          },
          config: {
            systemInstruction,
            ...(scanMode === 'subject' ? { responseMimeType: 'application/json' } : {}),
            ...(scanModel === 'gemini-4-hydrogen' ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
          },
        });
        const rawOut = response.text ?? '';
        if (scanMode === 'subject') {
          const parsed = parseScannedSubjectJson(rawOut);
          if (parsed.text.length >= 5) {
            return res.json({ success: true, text: parsed.text, bareme: parsed.bareme });
          }
        } else {
          const extracted = cleanScannedSubjectText(rawOut);
          if (extracted.length >= 5) {
            return res.json({ success: true, text: extracted, bareme: null });
          }
        }
        errors.push('Aucun texte lisible détecté dans la zone rognée.');
      } catch (err) {
        console.error(`[Scan Sujet Gemini ${scanModel} Erreur]`, err?.message || err);
        errors.push(err?.message || 'Erreur lecture image');
      }
    }
  }

  if (!openai && !gemini) {
    return res.status(503).json({
      success: false,
      error: 'Le service de lecture optique n’est pas encore configuré sur le serveur.',
    });
  }

  return res.status(422).json({
    success: false,
    error: errors[0] || 'Impossible de lire le texte sur cette photo. Essayez de recadrer plus près du texte avec un bon éclairage.',
  });
});

app.post('/api/chat', async (req, res) => {
  if (!hasValidCsrfOriginOrHeader(req)) {
    return res.status(403).json({ error: 'Origine de requête non autorisée.' });
  }

  const { prompt, nom, filiere, sujet, texte, password, bareme: rawBareme } = req.body || {};
  const hasValidSession = verifySessionToken(extractSessionToken(req));
  const rawClientPassword = req.headers['x-access-password'] || password;
  const clientPassword = typeof rawClientPassword === 'string' ? rawClientPassword.trim() : '';
  const hasValidPassword = clientPassword ? verifyCurrentPassword(clientPassword) : false;

  if (!hasValidSession && !hasValidPassword) {
    clearSessionCookie(req, res);
    return res.status(401).json({
      error: "Le mot de passe d'accès a été modifié par la direction. Veuillez saisir le nouveau mot de passe.",
      code: 'PASSWORD_CHANGED',
    });
  }

  const activeBareme = normalizeInputBareme(rawBareme);
  const systemPrompt = buildSystemPrompt(nom, filiere, activeBareme);
  const baremeSummaryLines = activeBareme.criteria
    .map((c) => `- ${c.label} [id="${c.id}"] : /${c.maxPoints} pt(s)${c.description ? ` — ${c.description}` : ''}`)
    .join('\n');

  const finalUserPrompt = (sujet && texte)
    ? `DOSSIER D'ÉVALUATION PÉDAGOGIQUE OFFICIEL :
- NOM DU CANDIDAT : ${nom || 'CANDIDAT'}
- FILIÈRE OFFICIELLE : ${filiere || '1ère Année Baccalauréat'}

- BARÈME OFFICIEL IMPOSÉ PAR CE SUJET (TOTAL STRICT : /${activeBareme.total} POINTS — À APPLIQUER À 100 % AVEC EXIGENCE) :
${baremeSummaryLines}

- SUJET OFFICIEL DE RÉFLEXION :
"""${sujet}"""

- COPIE MANUSCRITE AUTHENTIQUE DU CANDIDAT (À ANALYSER EN PROFONDEUR ET À RETRANSCRIRE INTÉGRALEMENT MOT À MOT) :
"""${texte}"""

CONSIGNES CHIRURGICALES IMPÉRATIVES POUR LA COMMISSION :
1. APPLICATION À 100 % DU BARÈME IMPOSÉ (/${activeBareme.total} PTS) — EXIGENCE MAXIMALE :
   - Produis OBLIGATOIREMENT [[GRILLE_JSON]] puis [[GRILLE]] avec EXACTEMENT les ${activeBareme.criteria.length} critères imposés ci-dessus (mêmes id, mêmes intitulés, mêmes maxPoints) et leur somme EXACTE sur ${activeBareme.total}.
   - Sois EXIGEANT, SÉVÈRE et RIGOUREUX : aucune complaisance, aucune surnotation. Déduis les points précisément pour chaque défaut (erreurs de langue, faiblesses d'arguments, structure/connecteurs, respect partiel de la consigne, présentation/lexique).
   - Justifie dans [[BILAN]] la note exacte de chaque critère du barème imposé.
2. AUDIT LINGUISTIQUE EXHAUSTIF MOT PAR MOT (100 % DES ERREURS RÉELLES DÉTECTÉES) :
   - Dans [[TRANSCRIPTION]], retranscris L'INTÉGRALITÉ EXACTE de la copie mot à mot en respectant ses paragraphes (<p>...</p>).
   - Traque TOUTES les fautes réelles de français sans exception : orthographe d'usage, accents, accords dans le groupe nominal (déterminant + nom + adjectif), accords sujet-verbe (y compris sujets inversés/postposés et « on »), conjugaison, infinitif -er vs participe passé -é, accord du participe passé, homophones (a/à, ou/où, son/sont, ces/ses/c'est/s'est, ce/se, on/ont, et/est, leur/leurs), pronoms relatifs, syntaxe, négation, prépositions et impropriétés lexicales.
   - Balise CHAQUE faute réelle en rouge : <span class="err-highlight">faute [correction]</span> (1 à 4 mots max). Ne balise jamais un mot correct.
   - Balise TOUS les connecteurs logiques en gras : <strong>lien logique</strong>.
   - Dans [[TABLEAU]] : liste CHAQUE erreur distincte sur sa propre ligne (extrait fautif en rouge, nature précise, correction certifiée en vert, règle pédagogique claire). Synchronisation stricte 1 pour 1 entre [[TRANSCRIPTION]] et [[TABLEAU]] !
3. Dans [[BILAN]], [[REFORMULATION]], [[PLAN_A]] et [[PLAN_B]] :
   - Traite EXCLUSIVEMENT les phrases réelles, arguments et erreurs de la copie ci-dessus.
   - Respecte strictement le niveau du candidat (${filiere || '1ère Année Baccalauréat'}) : si Tronc Commun, ne mentionne JAMAIS 1ère Bac, Baccalauréat ni Examen Régional.
   - Si le sujet mentionne une œuvre précise, tire les exemples de cette œuvre ; sinon, utilise des exemples de société pertinents.
   - Emploie un langage fort, clair et naturel (jamais pompeux ni archaïque).`
    : prompt;

  const missingConclDetected = isCandidateMissingConclusion(texte || '');
  const offTopicDetected = isCandidateTextOffTopic(sujet || '', texte || '');

  function syncTranscriptionAndTableErrors(resText) {
    if (!resText) return { text: resText, errorCount: 0 };
    let result = resText;

    const transRegex = /\[\[TRANSCRIPTION\]\]([\s\S]*?)(?=(?:\[\[|$))/i;
    const transMatch = result.match(transRegex);
    const tableRegex = /\[\[TABLEAU\]\]([\s\S]*?)(?=(?:\[\[|$))/i;
    const tableMatch = result.match(tableRegex);

    let transContent = transMatch ? transMatch[1] : '';
    let tableContent = tableMatch ? tableMatch[1] : '';

    const normalizeKey = (s) =>
      String(s || '')
        .replace(/<[^>]*>/g, '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/[«»"'`*_.,;:!?()—–\-\\/]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    const uniqueErrors = [];
    const seenKeys = new Set();

    if (tableContent) {
      const cleanedRows = [];
      const lines = tableContent.split('\n');
      for (const line of lines) {
        if (!line.includes('|')) {
          cleanedRows.push(line);
          continue;
        }
        const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
        if (line.includes('---') || (cells[0] && /extrait/i.test(cells[0]))) {
          cleanedRows.push(line);
          continue;
        }
        if (cells.length >= 3) {
          const rawErr = cells[0].replace(/<[^>]*>/g, '').trim();
          const rawNature = cells[1].replace(/<[^>]*>/g, '').trim();
          const rawCorr = cells[2].replace(/<[^>]*>/g, '').trim();
          const rawRegle = (cells[3] || '').replace(/<[^>]*>/g, '').trim();
          const kErr = normalizeKey(rawErr);
          const kCorr = normalizeKey(rawCorr);
          if (!kErr || kErr === '-' || kErr === '?' || (kCorr && kErr === kCorr)) {
            continue;
          }
          if (/aucune|sans faute|pas d['’]erreur|correct/i.test(rawNature)) {
            continue;
          }
          cleanedRows.push(line);
          if (!seenKeys.has(kErr)) {
            seenKeys.add(kErr);
            uniqueErrors.push({ err: rawErr, corr: rawCorr, nature: rawNature || 'Orthographe & Grammaire', regle: rawRegle || `Forme correcte : « ${rawCorr} ».` });
          }
        }
      }
      tableContent = cleanedRows.join('\n').trim();
    }

    if (transContent) {
      const spanRegex = /<span class="err-highlight"[^>]*>([^<\[]+?)\s*\[([^\]]+)\]<\/span>/gi;
      let spanM;
      while ((spanM = spanRegex.exec(transContent)) !== null) {
        const eW = spanM[1].trim();
        const cW = spanM[2].trim();
        const kErr = normalizeKey(eW);
        const kCorr = normalizeKey(cW);
        if (kErr && kErr !== kCorr && !seenKeys.has(kErr)) {
          seenKeys.add(kErr);
          uniqueErrors.push({
            err: eW,
            corr: cW,
            nature: 'Orthographe & Grammaire',
            regle: `La forme correcte attendue est « ${cW} » au lieu de « ${eW} ».`,
          });
        }
      }

      for (const item of uniqueErrors) {
        if (!item.err || item.err.length < 2 || item.err.length > 65) continue;
        const escaped = item.err.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
        const rx = new RegExp(`(?<![A-Za-zÀ-ÿ0-9_])${escaped}(?![A-Za-zÀ-ÿ0-9_])`, 'i');
        const m = rx.exec(transContent);
        if (m && typeof m.index === 'number') {
          const before = transContent.slice(0, m.index);
          const lastOpen = before.lastIndexOf('<span class="err-highlight"');
          const lastClose = before.lastIndexOf('</span>');
          if (!(lastOpen !== -1 && lastOpen > lastClose)) {
            transContent =
              transContent.slice(0, m.index) +
              `<span class="err-highlight">${m[0]} [${item.corr}]</span>` +
              transContent.slice(m.index + m[0].length);
          }
        }
      }

      if (transMatch) {
        result = result.replace(transMatch[0], `[[TRANSCRIPTION]]${transContent}`);
      }
    }

    if (uniqueErrors.length > 0) {
      if (tableMatch) {
        let updatedTable = tableContent;
        if (!updatedTable.includes('|')) {
          updatedTable = `| Extrait fautif (en rouge) | Nature de l'erreur | Correction certifiée (en vert) | Règle pédagogique précise |\n| :--- | :--- | :--- | :--- |`;
        }
        for (const item of uniqueErrors) {
          const esc = item.err.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const existsRx = new RegExp(`\\|\\s*(?:<span[^>]*>)?\\s*${esc}\\s*(?:<\\/span>)?\\s*\\|`, 'i');
          if (!existsRx.test(updatedTable)) {
            updatedTable += `\n| <span class="err-highlight">${item.err}</span> | ${item.nature} | <span class="corr-green">${item.corr}</span> | ${item.regle} |`;
          }
        }
        result = result.replace(tableMatch[0], `[[TABLEAU]]\n${updatedTable}\n\n`);
      } else {
        const rows = uniqueErrors.map(
          (item) => `| <span class="err-highlight">${item.err}</span> | ${item.nature} | <span class="corr-green">${item.corr}</span> | ${item.regle} |`
        );
        result += `\n\n[[TABLEAU]]\n| Extrait fautif (en rouge) | Nature de l'erreur | Correction certifiée (en vert) | Règle pédagogique précise |\n| :--- | :--- | :--- | :--- |\n${rows.join('\n')}\n`;
      }
    }

    return { text: result, errorCount: uniqueErrors.length };
  }

  function extractAndValidateAiGradingGrid(resText, bareme, errorCount, flags) {
    const scoreMap = new Map();
    const normalizeLabelKey = (s) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    const jsonBlockMatch = resText.match(/\[\[GRILLE_JSON\]\]\s*([\s\S]*?)(?=(?:\[\[|$))/i);
    if (jsonBlockMatch) {
      const cleanedJson = jsonBlockMatch[1]
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      const objMatch = cleanedJson.match(/\{[\s\S]*\}/);
      if (objMatch) {
        try {
          const parsed = JSON.parse(objMatch[0]);
          const parsedCriteria = Array.isArray(parsed?.criteria) ? parsed.criteria : [];
          for (const pc of parsedCriteria) {
            const rawScore = typeof pc?.score === 'number' ? pc.score : parseFloat(String(pc?.score ?? '').replace(',', '.'));
            if (!Number.isFinite(rawScore)) continue;
            const pcId = String(pc?.id || '').trim();
            const pcNorm = normalizeLabelKey(pc?.label || '');
            const matched = bareme.criteria.find(
              (c) =>
                (pcId && c.id === pcId) ||
                normalizeLabelKey(c.label) === pcNorm ||
                (pcNorm.length >= 4 && (normalizeLabelKey(c.label).includes(pcNorm) || pcNorm.includes(normalizeLabelKey(c.label))))
            );
            if (matched) {
              scoreMap.set(matched.id, {
                score: roundQuarter(Math.max(0, Math.min(matched.maxPoints, rawScore))),
                justification: typeof pc?.justification === 'string' ? pc.justification.trim().slice(0, 220) : undefined,
              });
            }
          }
        } catch {
          // fallback below
        }
      }
    }

    const grilleMatch = resText.match(/\[\[GRILLE\]\]\s*:?\s*([^\n]+)/i);
    if (grilleMatch) {
      const segments = grilleMatch[1].split('|');
      for (const seg of segments) {
        const kv = seg.match(/([^:]+):\s*(\d+(?:[.,]\d+)?)/);
        if (!kv) continue;
        const kNorm = normalizeLabelKey(kv[1]);
        const val = parseFloat(kv[2].replace(',', '.'));
        if (!Number.isFinite(val)) continue;
        const matched = bareme.criteria.find(
          (c) =>
            normalizeLabelKey(c.label) === kNorm ||
            normalizeLabelKey(c.id) === kNorm ||
            (kNorm.length >= 4 && (normalizeLabelKey(c.label).includes(kNorm) || kNorm.includes(normalizeLabelKey(c.label))))
        );
        if (matched && !scoreMap.has(matched.id)) {
          scoreMap.set(matched.id, {
            score: roundQuarter(Math.max(0, Math.min(matched.maxPoints, val))),
          });
        }
      }
    }

    let criteriaScores = bareme.criteria.map((c) => {
      const entry = scoreMap.get(c.id);
      const fallbackScore = roundQuarter(c.maxPoints * 0.55);
      return {
        id: c.id,
        label: c.label,
        score: entry ? entry.score : fallbackScore,
        maxPoints: c.maxPoints,
        ...(entry?.justification ? { justification: entry.justification } : {}),
      };
    });

    if (flags.isHorsSujet || flags.isCopieIncomplete) {
      criteriaScores = criteriaScores.map((c) => ({ ...c, score: 0 }));
    } else {
      if (errorCount >= 3) {
        const langRatioCap = errorCount >= 7 ? 0.35 : errorCount >= 5 ? 0.55 : 0.75;
        criteriaScores = criteriaScores.map((c) => {
          const low = normalizeLabelKey(c.label);
          const isLangCriterion =
            low.includes('langue') ||
            low.includes('orthographe') ||
            low.includes('grammaire') ||
            low.includes('syntaxe') ||
            low.includes('conjugaison') ||
            low.includes('correction linguistique');
          if (isLangCriterion) {
            const cap = roundQuarter(c.maxPoints * langRatioCap);
            return { ...c, score: Math.min(c.score, cap) };
          }
          return c;
        });
      }

      const capTotalToRatio = (maxRatio) => {
        const maxAllowed = roundTwo(bareme.total * maxRatio);
        const currentSum = roundTwo(criteriaScores.reduce((acc, c) => acc + c.score, 0));
        if (currentSum > maxAllowed && currentSum > 0) {
          const factor = maxAllowed / currentSum;
          criteriaScores = criteriaScores.map((c) => ({
            ...c,
            score: roundQuarter(Math.min(c.maxPoints, c.score * factor)),
          }));
          let newSum = roundTwo(criteriaScores.reduce((acc, c) => acc + c.score, 0));
          for (let i = criteriaScores.length - 1; i >= 0 && newSum > maxAllowed; i--) {
            const excess = roundTwo(newSum - maxAllowed);
            const reducible = Math.min(criteriaScores[i].score, excess);
            criteriaScores[i].score = roundTwo(criteriaScores[i].score - reducible);
            newSum = roundTwo(criteriaScores.reduce((acc, c) => acc + c.score, 0));
          }
        }
      };

      if (flags.isQuestionDeviation) {
        capTotalToRatio(0.2);
      } else if (flags.isDirectStart || flags.isMissingConclusion) {
        capTotalToRatio(0.5);
      }
    }

    const finalTotal = roundTwo(
      Math.min(
        bareme.total,
        criteriaScores.reduce((acc, c) => acc + c.score, 0)
      )
    );

    const gradingGrid = {
      totalMax: bareme.total,
      totalScore: finalTotal,
      isCustom: bareme.isCustom,
      criteria: criteriaScores,
    };

    let outText = resText;
    const serializedJson = `[[GRILLE_JSON]]\n${JSON.stringify(gradingGrid)}\n`;
    if (jsonBlockMatch) {
      outText = outText.replace(jsonBlockMatch[0], `${serializedJson}\n`);
    } else {
      outText = `${serializedJson}\n${outText}`;
    }

    const legacyGrilleStr = bareme.isCustom
      ? criteriaScores.map((c) => `${c.label}:${c.score}/${c.maxPoints}`).join('|')
      : criteriaScores.map((c) => `${c.label}:${c.score}`).join('|');

    if (grilleMatch) {
      outText = outText.replace(grilleMatch[0], `[[GRILLE]] : ${legacyGrilleStr}`);
    } else {
      outText = `[[GRILLE]] : ${legacyGrilleStr}\n\n${outText}`;
    }

    return { text: outText, gradingGrid };
  }

  const sanitizeAndCapResult = (resText) => {
    const synced = syncTranscriptionAndTableErrors(resText);
    let result = synced.text;

    if (!missingConclDetected) {
      result = result.replace(/\[\[SANS_CONCLUSION\]\]/gi, '');
    }

    const isDeviation =
      !missingConclDetected &&
      !offTopicDetected &&
      (result.includes('[[DEVIATION_CONSIGNE]]') ||
        /d[ée]viation de consigne|non-r[ée]ponse [àa] la question|ne r[ée]pond pas [àa] la question du sujet/i.test(result));

    const isHorsSujetFinal = !missingConclDetected && (offTopicDetected || result.includes('[[HORS_SUJET]]'));
    const isIncompleteFinal = !missingConclDetected && result.includes('[[COPIE_INCOMPLETE]]');
    const isDirectStartFinal = result.includes('[[ATTAQUE_DIRECTE]]');

    if (isHorsSujetFinal && !result.includes('[[HORS_SUJET]]')) {
      result = `[[HORS_SUJET]]\n` + result;
    }

    if (isDeviation || isHorsSujetFinal) {
      result = result.replace(/###\s*B\.\s*Texte\s+Intégral[\s\S]*?(?=\n\[\[|$)/i, '');
    }

    const validated = extractAndValidateAiGradingGrid(result, activeBareme, synced.errorCount, {
      isHorsSujet: isHorsSujetFinal,
      isCopieIncomplete: isIncompleteFinal,
      isQuestionDeviation: isDeviation,
      isDirectStart: isDirectStartFinal,
      isMissingConclusion: missingConclDetected,
    });

    return { result: validated.text, gradingGrid: validated.gradingGrid };
  };

  try {
    // 1. Essai avec OpenAI si configuré
    if (openai) {
      try {
        console.log(`[OpenAI] Génération de l'expertise avec ${openaiModel}...`);
        const response = await openai.chat.completions.create({
          model: openaiModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: finalUserPrompt },
          ],
          temperature: 0.2,
        });
        const rawResult = response.choices[0]?.message?.content || '';
        if (rawResult && rawResult.trim().length > 80) {
          const processed = sanitizeAndCapResult(rawResult);
          return res.json({
            result: processed.result,
            gradingGrid: processed.gradingGrid,
            bareme: activeBareme,
            provider: 'openai',
            aiPowered: true,
          });
        }
      } catch (openAiErr) {
        console.error('[OpenAI Error]:', openAiErr?.message || openAiErr);
      }
    }

    // 2. Essai avec Gemini via @google/genai (modèles officiels valides)
    if (gemini) {
      const modelsToTry = ['gemini-4-hydrogen', 'gemini-helium', 'gemini-4-neon'];
      for (const m of modelsToTry) {
        try {
          const response = await gemini.models.generateContent({
            model: m,
            contents: finalUserPrompt,
            config: {
              systemInstruction: systemPrompt,
              temperature: 0.2,
              ...(m === 'gemini-4-hydrogen' ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
            },
          });
          const rawResult = response.text || '';
          if (rawResult && rawResult.trim().length > 100) {
            const processed = sanitizeAndCapResult(rawResult);
            return res.json({
              result: processed.result,
              gradingGrid: processed.gradingGrid,
              bareme: activeBareme,
              provider: `gemini:${m}`,
              aiPowered: true,
            });
          }
        } catch (err) {
          console.warn(`[Gemini /api/chat] Modèle ${m} erreur:`, err?.message?.slice(0, 160));
        }
      }
    }

    // 3. Moteur Didactique de Secours (Fallback)
    const fallbackRaw = generateFallbackExpertise(sujet || prompt, texte || prompt, nom, filiere);
    const processedFallback = sanitizeAndCapResult(fallbackRaw);
    return res.json({
      result: processedFallback.result,
      gradingGrid: processedFallback.gradingGrid,
      bareme: activeBareme,
      provider: 'fallback',
      aiPowered: false,
    });
  } catch (error) {
    console.error('Erreur API Chat:', error);
    const fallbackRaw = generateFallbackExpertise(sujet || prompt, texte || prompt, nom, filiere);
    const processedFallback = sanitizeAndCapResult(fallbackRaw);
    return res.json({
      result: processedFallback.result,
      gradingGrid: processedFallback.gradingGrid,
      bareme: activeBareme,
      provider: 'fallback',
      aiPowered: false,
    });
  }
});

function generateFallbackExpertise(sujetStr, texteStr, nom, filiere) {
  const topic = (sujetStr || "Sujet officiel").trim();
  const rawCopy = (texteStr || "").trim();

  // Contrôle strict du Hors-Sujet
  if (isCandidateTextOffTopic(topic, rawCopy)) {
    return `[[HORS_SUJET]]
[[GRILLE]] : Consigne:0.0|Structure:0.0|Arguments:0.0|Langue:0.0|Lexique:0.0

[[TRANSCRIPTION]]
${rawCopy ? rawCopy.split(/\n\s*\n/).filter(p => p.trim()).map(p => `<p>${p.trim()}</p>`).join('\n\n') : `<p>${rawCopy}</p>`}

[[BILAN]]
### ⚠️ Constat d'Invalidation Académique Majeure : Copie Hors-Sujet
- **Sujet officiel imposé :** « ${topic} »
- **Diagnostic sans appel :** La copie rédigée par le candidat ne traite en aucun point le sujet officiel imposé ou développe une thématique totalement étrangère (ou substitue un plan analytique causes/solutions à un sujet d'opinion).
- **Sanction éliminatoire (Norme Baccalauréat marocain) :** Tout devoir hors-sujet est sanctionné par la note éliminatoire de **0/10**. Les parties 1 à 6 sont masquées.

[[TABLEAU]]
| Extrait fautif (en rouge) | Nature de l'erreur | Correction certifiée (en vert) | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
| <span class="err-highlight">Copie hors-sujet</span> | Non-conformité méthodologique | <span class="corr-green">Traitement obligatoire du sujet</span> | Toute copie hors-sujet reçoit la note éliminatoire de 0/10 au Baccalauréat. |

[[REFORMULATION]]
### Diagnostic du Hors-Sujet
Le candidat doit impérativement traiter la consigne officielle sans déviation méthodologique.

[[TYPE]]
OPINION

[[PLAN_A]]
<div class="model-intro"><p>Rappel : Copie hors-sujet sanctionnée par la note de 0/10.</p></div>

[[PLAN_B]]
`;
  }

  const topicLower = topic.toLowerCase();
  const isExplicitOpinion = topicLower.includes("pensez-vous") ||
    topicLower.includes("pensez vous") ||
    topicLower.includes("partagez-vous") ||
    topicLower.includes("partagez vous") ||
    topicLower.includes("avis") ||
    topicLower.includes("opinion") ||
    topicLower.includes("point de vue") ||
    topicLower.includes("accord") ||
    topicLower.includes("faut-il") ||
    topicLower.includes("faut il") ||
    topicLower.includes("peut-on") ||
    topicLower.includes("peut on") ||
    topicLower.includes("croyez-vous") ||
    topicLower.includes("défendez") ||
    topicLower.includes("justifiez") ||
    topicLower.includes("adherez") ||
    topicLower.includes("etes-vous") ||
    topicLower.includes("êtes-vous");

  const hasCauseKeywords = topicLower.includes("causes et solutions") ||
    topicLower.includes("causes et conséquences") ||
    topicLower.includes("causes et consequences") ||
    topicLower.includes("quelles sont les causes") ||
    topicLower.includes("analyser les causes");

  const isAnalytic = hasCauseKeywords && !isExplicitOpinion;
  const isOpinion = !isAnalytic;

  const paragraphs = rawCopy ? rawCopy.split(/\n\s*\n/).filter(p => p.trim()) : [rawCopy];
  const highlightedCopy = paragraphs.map(p => {
    let formatted = p.trim();
    const connectors = [
      'En premier lieu', 'En second lieu', 'En troisième lieu', 'En dernier lieu',
      'D’abord', 'D\'abord', 'Tout d’abord', 'Tout d\'abord', 'Ensuite', 'Enfin',
      'Cependant', 'Toutefois', 'Néanmoins', 'En revanche', 'Au contraire', 'Pourtant',
      'Par conséquent', 'Dès lors', 'En effet', 'De plus', 'Par ailleurs', 'En outre',
      'En définitive', 'En somme', 'En conclusion', 'Pour conclure', 'Finalement',
      'D’une part', 'D\'une part', 'D’autre part', 'D\'autre part', 'Ainsi'
    ];
    for (const c of connectors) {
      const reg = new RegExp(`\\b(${c})\\b`, 'gi');
      formatted = formatted.replace(reg, '<strong>$1</strong>');
    }
    formatted = formatted.replace(/\b(malgr[eé]\s+qu['’]il\s+soit)\b/gi, '<span class="err-highlight">$1 [bien qu\'il soit]</span>');
    formatted = formatted.replace(/\b(partager)\b/gi, '<span class="err-highlight">$1 [partagé]</span>');
    formatted = formatted.replace(/\b(un\s+fleau)\b/gi, '<span class="err-highlight">$1 [un fléau]</span>');
    formatted = formatted.replace(/\b(des\s+\w+s?\s+violent)\b/gi, '<span class="err-highlight">$1 [violents]</span>');
    return `<p style="text-indent: 2rem; margin-bottom: 1.25rem;">${formatted}</p>`;
  }).join('\n\n');

  const sentences = rawCopy.match(/[^.!?]+[.!?]+/g) || [rawCopy];
  const s1 = (sentences[0] || "Première phrase de la copie").trim();
  const s2 = (sentences[1] || sentences[0] || "Deuxième phrase de la copie").trim();

  const mentionsBoite = topicLower.includes('boîte') || topicLower.includes('boite') || topicLower.includes('sidi mohammed') || topicLower.includes('sefrioui') || topicLower.includes('chouafa');
  const mentionsAntigone = topicLower.includes('antigone') || topicLower.includes('créon') || topicLower.includes('creon') || topicLower.includes('anouilh');
  const mentionsCondamne = topicLower.includes('condamné') || topicLower.includes('condamne') || topicLower.includes('victor hugo') || topicLower.includes('bicêtre') || topicLower.includes('peine de mort');

  // Choix des exemples prioritaires selon l'œuvre citée dans le sujet
  let ex1 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">la solitude et l'univers imaginaire de Sidi Mohammed dans « La Boîte à Merveilles » d'Ahmed Sefrioui</strong>`;
  let ex2 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">le courage intransigeant d'Antigone face aux édits de Créon dans « Antigone » de Jean Anouilh</strong>`;
  let ex3 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">les angoisses poignantes et le cri d'humanité du condamné dans « Le Dernier Jour d'un Condamné » de Victor Hugo</strong>`;

  if (mentionsBoite) {
    ex1 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">l'isolement volontaire de Sidi Mohammed à Dar Chouafa et le réconfort trouvé dans sa boîte à merveilles</strong>`;
    ex2 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">la précarité familiale et les visites superstitieuses au sanctuaire de Sidi Ali Boughaleb dans « La Boîte à Merveilles »</strong>`;
    ex3 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">le regard lucide et poétique que porte le narrateur enfant sur les adultes qui l'entourent</strong>`;
  } else if (mentionsAntigone) {
    ex1 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">la fidélité inébranlable d'Antigone à son devoir sacré d'ensevelir son frère Polynice</strong>`;
    ex2 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">le pragmatisme politique autoritaire de Créon prêt à sacrifier la justice morale pour la raison d'État dans « Antigone »</strong>`;
    ex3 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">le refus catégorique de tout compromis médiocre qui pousse l'héroïne à dire « non » jusqu'au sacrifice suprême</strong>`;
  } else if (mentionsCondamne) {
    ex1 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">la torture psychologique et l'obsession de l'échafaud vécues par le condamné dans son cachot de Bicêtre</strong>`;
    ex2 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">le plaidoyer humaniste de Victor Hugo démontrant la barbarie mécanique de la peine de mort dans « Le Dernier Jour d'un Condamné »</strong>`;
    ex3 = `<strong style="color:#047857; font-weight:800; font-style:italic; background-color:#ecfdf5; padding:1px 6px; border-radius:4px; border:1px solid #a7f3d0;">la déchirure d'un père privé de sa fille Marie, rappelant la tragédie humaine irréversible de l'exécution</strong>`;
  }

  return `[[GRILLE]] : Consigne:1.8|Structure:1.7|Arguments:1.8|Langue:2.2|Lexique:1.3

[[TRANSCRIPTION]]
${highlightedCopy || `<p>${rawCopy}</p>`}

[[BILAN]]
### **1. Diagnostic de l'Introduction**
- **Amorce & Contextualisation :** La copie pose le sujet (« ${topic.slice(0, 60)}... »). L'amorce situe le contexte avec pertinence ; veiller à soigner la phrase d'accroche pour capter immédiatement l'attention du lecteur.
- **Problématique & Annonce :** Les enjeux essentiels sont formulés clairement sans jargon superflu. L'annonce des axes du développement gagne à être explicite.

### **2. Diagnostic du Développement & Architecture Argumentative**
- **Architecture & Découpage :** Respect scrupuleux de l'articulation en paragraphes distincts. La règle « 1 paragraphe = 1 idée directrice + 1 exemple probant » est bien comprise.
- **Exploitation des Œuvres du Programme :** Mobilisation opportune des références aux œuvres (*La Boîte à Merveilles*, *Antigone*, *Le Dernier Jour d'un Condamné*).
- **Connecteurs Logiques :** Présence effective de liens logiques pour rythmer la progression du raisonnement.

### **3. Diagnostic de la Conclusion**
- **Bilan Synthétique :** Récapitulation ordonnée des principaux arguments développés au fil du texte.
- **Prise de Position & Clôture :** Prise de position nette et équilibrée, avec une ouverture appréciable vers une réflexion plus large.

### **4. Bilan Global de Progression & Synthèse Didactique**
- **Appréciation Générale :** Travail appliqué et structuré qui répond fidèlement aux exigences méthodologiques et linguistiques de l'Examen Régional du Baccalauréat.

[[TABLEAU]]
| Extrait fautif (en rouge) | Nature de l'erreur (Orthographe / Conjugaison / Accord / Coordination / Syntaxe) | Correction certifiée (en vert) | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
| <span class="err-highlight">partager</span> | Conjugaison & Accord du participe passé | <span class="corr-green">partagé</span> | Après l'auxiliaire « être », le verbe s'accorde en genre et en nombre avec le sujet sous sa forme de participe passé (« est partagé »). |
| <span class="err-highlight">malgré qu'il soit</span> | Coordination & Syntaxe grammaticale | <span class="corr-green">bien qu'il soit</span> | La locution « malgré que » suivie du subjonctif est une incorrection courante ; employer la conjonction « bien que » ou la préposition « malgré + groupe nominal ». |

[[REFORMULATION]]
### **A. Chirurgie Stylistique des Phrases Clés**
- **Phrase de l'élève n°1 :**
  > *« ${s1.slice(0, 90)} »*
  - **Diagnostic didactique :** La phrase présente une syntaxe perfectible et mérite d'être rendue plus fluide et naturelle.
  - **Reformulation claire et naturelle (Niveau 1ère Bac) :**
    > *« ${s1.replace(/partager/g, 'partagé').replace(/malgré qu'il soit/gi, 'bien qu\'il soit')} »*

- **Phrase de l'élève n°2 :**
  > *« ${s2.slice(0, 90)} »*
  - **Diagnostic didactique :** L'articulation logique peut être renforcée pour lier plus naturellement l'argument à son illustration.
  - **Reformulation claire et naturelle (Niveau 1ère Bac) :**
    > *« Dès lors, cette réalité prend tout son sens quand on observe le quotidien des personnages et la force de leurs choix. »*

### **B. Texte Intégral Réécrit & Fluidifié (Version Continue d'Excellence)**
> <p style="text-indent: 2rem; margin-bottom: 1rem;"><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">Dans la vie quotidienne comme au fil des œuvres au programme</strong>, la question soulevée par « ${topic.slice(0, 75)} » invite à une réflexion approfondie. <strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">Dès lors</strong>, il convient d'examiner cette problématique avec clarté afin de comprendre les raisons de cette vision et d'en mesurer la portée.</p>

> <p style="text-indent: 2rem; margin-bottom: 1rem;"><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En premier lieu</strong>, l'expérience personnelle et littéraire montre que chaque être humain traverse des moments décisifs qui forgent son caractère. Ainsi, comme l'illustre ${ex1}, l'épreuve vécue par le personnage permet de révéler les ressorts intimes de sa conscience.</p>

> <p style="text-indent: 2rem; margin-bottom: 1rem;"><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En second lieu</strong>, la lucidité et la fidélité à ses convictions permettent de surmonter les épreuves avec dignité. De la même façon, à l'image de ${ex2}, l'affirmation de principes sincères fortifie l'autonomie morale de l'individu face aux pesanteurs de son entourage.</p>

> <p style="text-indent: 2rem; margin-bottom: 0.5rem;"><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En définitive</strong>, il apparaît clairement que ce sujet touche à des valeurs humaines fondamentales : la force d'esprit, la sincérité envers soi-même et la capacité à donner un sens à son existence.</p>

[[TYPE]]
${isAnalytic ? 'ANALYTIQUE' : 'OPINION'}

[[PLAN_A]]
<div style="background:#0b1528; color:#f8fafc; padding:10px 16px; border-radius:10px; font-weight:800; font-size:0.875rem; margin-bottom:14px; border-left:4px solid #b45309; display:flex; align-items:center; gap:8px;">
  <span>🎯 STRUCTURE DU PLAN RETENU :</span>
  <span style="color:#fbbf24;">${isAnalytic ? 'PLAN ANALYTIQUE (CAUSES & SOLUTIONS)' : 'PLAN THÉMATIQUE (PROGRESSION PAR AXES COMPLÉMENTAIRES)'}</span>
</div>

<div class="model-intro">
<div style="margin-bottom:8px;"><span style="background:#fffbeb; color:#92400e; border:1px solid #fcd34d; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">📌 INTRODUCTION : AMORCE, TENSION DU SUJET & ANNONCE DU PLAN</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">Lorsqu'on s'interroge sur</strong> <em>« ${topic.slice(0, 80)} »</em>, on constate combien cette réflexion touche aux préoccupations fondamentales de notre société et de nos œuvres littéraires. <strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">Dès lors</strong>, ${isAnalytic ? "il est essentiel de cerner les causes majeures de ce phénomène, <strong style=\"color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;\">avant d'envisager</strong> les conséquences et les solutions adaptées." : "il convient d'analyser les différents aspects de cette réalité afin d'en dégager une compréhension équilibrée, solide et convaincante."}</p>
</div>

<div class="model-body">
<div style="margin-bottom:8px;"><span style="background:#eff6ff; color:#1e40af; border:1px solid #bfdbfe; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">1️⃣ PREMIER AXE DÉVELOPPÉ (OU CAUSES DÉTERMINANTES)</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En premier lieu</strong>, ${isAnalytic ? "les causes de cette situation trouvent leur origine dans les conditions sociales et psychologiques de l'individu. Comme l'illustre " + ex1 + ", le manque d'écoute et les soucis quotidiens poussent souvent les individus à s'isoler ou à chercher refuge dans des croyances rassurantes." : "l'expérience prouve que l'autonomie et le recul personnel sont des étapes clés dans la construction de l'individu. Comme en témoigne " + ex1 + ", l'apprentissage de la vie exige une capacité d'observation attentive et une maîtrise sereine de ses émotions."}</p>

<div style="margin-bottom:8px; margin-top:14px;"><span style="background:#f5f3ff; color:#5b21b6; border:1px solid #ddd6fe; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">2️⃣ SECOND AXE DÉVELOPPÉ (OU CONSÉQUENCES & SOLUTIONS)</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En second lieu</strong>, ${isAnalytic ? "les conséquences de ce phénomène appellent des solutions concrètes et pérennes. À l'image de " + ex2 + ", l'absence de soutien détruit la paix de l'esprit, ce qui justifie la mise en place d'un accompagnement solidaire et d'un dialogue ouvert au sein de la famille et de l'école." : "le refus de la facilité et l'attachement à ses principes permettent de préserver sa dignité. Ainsi, à l'instar de " + ex2 + ", une conviction sincère et désintéressée est plus précieuse que toutes les concessions morales."}</p>
</div>

<div class="model-concl">
<div style="margin-bottom:8px;"><span style="background:#0f172a; color:#ffffff; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">🎯 CONCLUSION : BILAN SYNTHÉTIQUE & OUVERTURE</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En conclusion</strong>, cette réflexion montre que le discernement et l'équilibre demeurent les meilleures vertus pour faire face aux défis de l'existence avec maturité et hauteur de vue.</p>
</div>

[[PLAN_B]]
${isAnalytic ? '' : `<div style="background:#0b1528; color:#f8fafc; padding:10px 16px; border-radius:10px; font-weight:800; font-size:0.875rem; margin-bottom:14px; border-left:4px solid #3b82f6; display:flex; align-items:center; gap:8px;">
  <span>🎯 STRUCTURE DU PLAN RETENU :</span>
  <span style="color:#60a5fa;">PLAN DIALECTIQUE (THÈSE / ANTITHÈSE / SYNTHÈSE)</span>
</div>

<div class="model-intro">
<div style="margin-bottom:8px;"><span style="background:#fffbeb; color:#92400e; border:1px solid #fcd34d; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">📌 INTRODUCTION : POSITION DU DÉBAT & ANNONCE DU PLAN DIALECTIQUE</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">Face à la question soulevée par</strong> <em>« ${topic.slice(0, 80)} »</em>, les avis des observateurs et des scripteurs se partagent légitimement entre deux conceptions opposées. <strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">D'un côté</strong>, certains soutiennent la thèse initiale ; <strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">d'un autre côté</strong>, d'autres nuancent cette position avec force arguments.</p>
</div>

<div class="model-body">
<div style="margin-bottom:8px;"><span style="background:#eff6ff; color:#1e40af; border:1px solid #bfdbfe; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">⚖️ PREMIÈRE PARTIE : THÈSE (CONFIRMATION DU POINT DE VUE)</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">D'une part</strong>, les partisans du premier point de vue mettent en avant les bienfaits manifestes de cette attitude. L'exemple de ${ex1} témoigne que le silence et la tranquillité permettent à l'esprit de s'épanouir loin de la rumeur du monde et de forger sa propre identité.</p>

<div style="margin-bottom:8px; margin-top:14px;"><span style="background:#fdf2f8; color:#9d174d; border:1px solid #fbcfe8; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">🔄 DEUXIÈME PARTIE : ANTITHÈSE (LIMITES, NUANCES & CONTRE-ARGUMENTS)</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">D'autre part</strong>, poussée à l'excès, cette même posture comporte des risques réels qu'il ne faut pas négliger. Comme le montre ${ex2}, l'enfermement moral et le manque de communication humaine peuvent plonger l'individu dans une profonde détresse et le couper de ses devoirs envers la collectivité.</p>

<div style="margin-bottom:8px; margin-top:14px;"><span style="background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">💡 TROISIÈME PARTIE : SYNTHÈSE (CONCILIATION & DÉPASSEMENT CRITIQUE)</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">En définitive</strong>, la juste attitude consiste à trouver un équilibre souverain entre le recueillement personnel et l'ouverture chaleureuse et solidaire envers autrui, à la manière des leçons humanistes véhiculées par ${ex3}.</p>
</div>

<div class="model-concl">
<div style="margin-bottom:8px;"><span style="background:#0f172a; color:#ffffff; font-weight:800; font-size:0.75rem; padding:2px 8px; border-radius:6px; display:inline-block;">🎯 CONCLUSION : SYNTHÈSE DES DEUX THÈSES & ÉLARGISSEMENT</span></div>
<p><strong style="color:#1d4ed8; font-weight:800; background-color:#eff6ff; padding:1px 6px; border-radius:4px; border:1px solid #bfdbfe;">Pour conclure</strong>, ce débat rappelle que la sagesse ne réside pas dans l'isolement complet ni dans la soumission aveugle, mais dans une harmonie vivante entre fidélité à soi et engagement envers la société.</p>
</div>`}`;

}

// Servir les fichiers statiques construits pour la production sur Railway
const distPath = path.join(__dirname, 'dist');

// Si le dossier dist n'a pas été construit par Railway, le générer automatiquement au démarrage
if (!fs.existsSync(distPath) || !fs.existsSync(path.join(distPath, 'index.html'))) {
  try {
    console.log('[Auto-Build] Dossier dist introuvable. Exécution automatique de npm run build...');
    const { execSync } = await import('child_process');
    execSync('npm run build', { stdio: 'inherit' });
    console.log('[Auto-Build] Build de l\'interface terminé avec succès !');
  } catch (buildErr) {
    console.error('[Auto-Build Erreur]', buildErr);
  }
}

if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.get('*', (req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
} else {
  app.get('/', (req, res) => {
    res.send('Centre Al Akhawayn Backend API actif. Veuillez exécuter "npm run build" pour générer l\'interface.');
  });
}

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Serveur Centre Al Akhawayn opérationnel sur le port ${PORT}`);
});

// Arrêt propre du serveur sur signal Railway (SIGTERM) pour éviter les erreurs de logs
process.on('SIGTERM', () => {
  console.log('Signal SIGTERM reçu par Railway : fermeture propre du serveur...');
  server.close(() => {
    console.log('Serveur arrêté avec succès.');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('Signal SIGINT reçu : fermeture du serveur...');
  server.close(() => {
    process.exit(0);
  });
});
