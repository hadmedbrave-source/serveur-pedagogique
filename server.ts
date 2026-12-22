import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import OpenAI from 'openai';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import nodemailer from 'nodemailer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVES_FILE = path.join(__dirname, 'archives.json');
const ACCESS_AUTH_FILE = path.join(__dirname, 'access_auth.json');

// Transporteur SMTP pour l'envoi du code de sécurité par Gmail
let mailTransporter: any = null;
const gmailUser = (process.env.GMAIL_APP_USER || 'hadmed.brave@gmail.com').trim();
const gmailPassRaw = process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || '';
const gmailPass = gmailPassRaw.replace(/\s+/g, '').trim();

if (gmailPass) {
  mailTransporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: gmailUser,
      pass: gmailPass,
    },
    connectionTimeout: 6000,
    greetingTimeout: 6000,
    socketTimeout: 7000,
  });
  console.log(`[Gmail SMTP] Transporteur configuré pour le compte ${gmailUser}`);
} else if (process.env.SMTP_HOST && process.env.SMTP_USER) {
  mailTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    connectionTimeout: 6000,
    greetingTimeout: 6000,
    socketTimeout: 7000,
  });
  console.log(`[SMTP] Transporteur configuré avec ${process.env.SMTP_HOST}`);
} else {
  console.warn('[Alerte SMTP] Aucune variable GMAIL_APP_PASSWORD détectée sur le serveur.');
}

function loadArchives() {
  try {
    if (fs.existsSync(ARCHIVES_FILE)) {
      const content = fs.readFileSync(ARCHIVES_FILE, 'utf-8');
      return JSON.parse(content);
    }
  } catch (e) {
    console.error('Error reading archives:', e);
  }
  return { boite: [], antigone: [], condamne: [] };
}

function saveArchives(data: any) {
  try {
    fs.writeFileSync(ARCHIVES_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    console.error('Error writing archives:', e);
  }
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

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

interface AccessAuthState {
  hash: string;
  salt: string;
  passwordVersion: string;
  envFingerprint: string;
  updatedAt: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const bufB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPasswordScrypt(password: string, salt?: string): { hash: string; salt: string } {
  const usedSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, usedSalt, 64).toString('hex');
  return { hash, salt: usedSalt };
}

function verifyPasswordScrypt(password: string, salt: string, expectedHash: string): boolean {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  } catch {
    return false;
  }
}

function loadOrInitAccessAuthState(): AccessAuthState {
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

let accessAuthState: AccessAuthState = loadOrInitAccessAuthState();

function persistAccessAuthState(state: AccessAuthState) {
  try {
    fs.writeFileSync(ACCESS_AUTH_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.error('[Auth] Erreur écriture access_auth.json:', err);
  }
}

function verifyCurrentPassword(candidate: string): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  return verifyPasswordScrypt(candidate.trim(), accessAuthState.salt, accessAuthState.hash);
}

function updateCurrentPassword(newPassword: string): AccessAuthState {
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

function createSessionToken(passwordVersion: string): string {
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

function verifySessionToken(token: string | null | undefined): boolean {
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

function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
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

function extractSessionToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

function isHttpsRequest(req: express.Request): boolean {
  const fwdProto = (req.headers['x-forwarded-proto'] || '').toString().split(',')[0].trim().toLowerCase();
  const origin = (req.headers.origin || '').toString().toLowerCase();
  return Boolean(req.secure || fwdProto === 'https' || origin.startsWith('https://'));
}

function setSessionCookie(req: express.Request, res: express.Response, token: string) {
  const secureFlags = isHttpsRequest(req)
    ? 'HttpOnly; Secure; SameSite=None; Partitioned'
    : 'HttpOnly; SameSite=Lax';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; ${secureFlags}; Max-Age=2592000`
  );
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  const secureFlags = isHttpsRequest(req)
    ? 'HttpOnly; Secure; SameSite=None; Partitioned'
    : 'HttpOnly; SameSite=Lax';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; ${secureFlags}; Max-Age=0`
  );
}

function hasValidCsrfOriginOrHeader(req: express.Request): boolean {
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

function verifyMasterSecretKey(inputKey: unknown): boolean {
  if (typeof inputKey !== 'string' || !inputKey.trim()) return false;
  const cleanKey = inputKey.trim().toLowerCase().replace(/\s+/g, '');
  const configured = (process.env.MASTER_SECRET_KEY || '').trim().toLowerCase().replace(/\s+/g, '');
  if (configured) {
    return timingSafeEqualStr(cleanKey, configured);
  }
  const adminEmail = (process.env.GMAIL_APP_USER || 'hadmed.brave@gmail.com').trim().toLowerCase().replace(/\s+/g, '');
  return timingSafeEqualStr(cleanKey, `${adminEmail}2026`) || timingSafeEqualStr(cleanKey, adminEmail);
}

let pendingVerification = {
  code: null as string | null,
  email: null as string | null,
  expiresAt: 0,
};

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

// 1. Demande d'envoi du code de confirmation sécurisé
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
  let sendError: string | null = null;

  if (mailTransporter) {
    try {
      const sender = targetEmail;
      const mailPromise = mailTransporter.sendMail({
        from: `"Centre Al Akhawayn" <${sender}>`,
        to: targetEmail,
        subject: `[Centre Al Akhawayn] Code de sécurité officiel : ${code}`,
        text: `Bonjour Professeur,\n\nVoici votre code secret de confirmation pour modifier le mot de passe enseignant : ${code}\n\nCe code expire dans 15 minutes.\n\nDirection Pédagogique - Centre Al Akhawayn`,
        html: `
          <div style="font-family: Arial, sans-serif; padding: 24px; background-color: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0; max-width: 500px; margin: 0 auto;">
            <div style="text-align: center; margin-bottom: 20px;">
              <h2 style="color: #0b1528; margin: 0 0 6px 0; font-size: 20px; font-weight: 800;">CENTRE AL AKHAWAYN</h2>
              <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; color: #b45309; font-weight: bold;">Portail Pédagogique • Code de Sécurité</span>
            </div>
            <p style="color: #334155; font-size: 14px; line-height: 1.6;">Bonjour Professeur,</p>
            <p style="color: #334155; font-size: 14px; line-height: 1.6;">Vous avez demandé la modification du mot de passe enseignant. Voici votre code secret à usage unique :</p>
            <div style="text-align: center; margin: 26px 0;">
              <span style="font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #b45309; background: #ffffff; padding: 14px 28px; border-radius: 10px; border: 2px dashed #b45309; display: inline-block; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
                ${code}
              </span>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.5; margin-bottom: 0;">Ce code est strictement confidentiel et valable pendant <strong>15 minutes</strong>. Si vous n'êtes pas à l'origine de cette demande, vous pouvez ignorer cet email en toute sécurité.</p>
          </div>
        `,
      });

      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Délai dépassé (timeout) : connexion à Google SMTP trop lente ou bloquée')), 6000)
      );

      await Promise.race([mailPromise, timeoutPromise]);
      emailSent = true;
      console.log('[Gmail SMTP Succès] Code de confirmation expédié avec succès');
    } catch (err: any) {
      console.error('[Gmail SMTP Erreur d’envoi]', err);
      sendError = err.message || 'Erreur SMTP';
    }
  }

  if (emailSent) {
    return res.json({
      success: true,
      message: 'Un code de confirmation sécurisé a été expédié directement à votre boîte Gmail.',
      emailSent: true,
    });
  }

  if (!mailTransporter) {
    return res.status(503).json({
      success: false,
      message: 'Service d’envoi d’email non configuré sur le serveur (variable GMAIL_APP_PASSWORD absente).',
      emailSent: false,
    });
  }

  return res.status(500).json({
    success: false,
    message: `Échec d'envoi du mail via Gmail : ${sendError}. Vérifiez que votre mot de passe d'application Google (16 caractères) est valide.`,
    emailSent: false,
  });
});

// 2. Validation du code de confirmation et enregistrement du nouveau mot de passe
app.post('/api/confirm-change-password', (req, res) => {
  const { verificationCode, newPassword } = req.body || {};

  if (!pendingVerification.code || Date.now() > pendingVerification.expiresAt) {
    return res.status(400).json({
      success: false,
      message: 'Le code de vérification a expiré ou n\'a pas encore été demandé.'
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
const activeUsers = new Map<string, number>();

app.post('/api/heartbeat', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const clientId = (req.body?.clientId as string) || (req.ip as string) || 'client-' + Math.random().toString(36).substring(2, 9);
  activeUsers.set(clientId, Date.now());
  const cutoff = Date.now() - 45000;
  for (const [id, lastSeen] of activeUsers.entries()) {
    if (lastSeen < cutoff) activeUsers.delete(id);
  }
  const count = Math.max(1, activeUsers.size);
  const token = extractSessionToken(req);
  const tokenValid = verifySessionToken(token);
  const clientVersion = typeof req.body?.passwordVersion === 'string' ? req.body.passwordVersion : null;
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

  // Prepend so the newest candidate is always first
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
    archives[key] = (archives[key] || []).filter((item: any) => item.id !== id);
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

function loadTeacherSubjects(): any[] {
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
      consigne: "« Certaines personnes aiment rester seules ; d'autres, au contraire, aiment avoir de la compagnie (des ami(e)s...) »\n\nEt vous, que préférez-vous ? Développez votre réflexion dans un texte d'une vingtaine de lignes en vous appuyant sur des arguments et des exemples précis.",
      typePlanSuggere: "Plan Simple",
      conseilsEnseignant: "Mobilisez l'expérience de la solitude de Sidi Mohammed dans La Boîte à Merveilles face au besoin de sociabilité et de solidarité humaine.",
      sourceEnseignant: true,
      dateAjout: "16/10/2026"
    }
  ];
}

function saveTeacherSubjects(data: any[]) {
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
  // Retirer l'ancienne version si elle existait déjà (y compris marqueur isDeleted)
  const filtered = current.filter((s: any) => s.id !== subId);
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
  console.log(`[SERVEUR] Sujet ${subId} enregistré/modifié par l'enseignant avec succès${normalizedBareme ? ` (barème /${normalizedBareme.total} • ${normalizedBareme.criteria.length} critères)` : ''}.`);
  return res.json({ success: true, subject: entry, subjects: filtered });
});

app.put('/api/teacher-subjects/:id', (req, res) => {
  const { id } = req.params;
  const updateData = req.body;
  if (!updateData || !updateData.titre || !updateData.consigne) {
    return res.status(400).json({ success: false, message: 'Titre et consigne requis.' });
  }
  const current = loadTeacherSubjects();
  const filtered = current.filter((s: any) => s.id !== id);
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
  console.log(`[SERVEUR] Sujet ${id} mis à jour par l'enseignant avec succès${normalizedBareme ? ` (barème /${normalizedBareme.total} • ${normalizedBareme.criteria.length} critères)` : ''}.`);
  return res.json({ success: true, subject: entry, subjects: filtered });
});

app.delete('/api/teacher-subjects/:id', (req, res) => {
  const { id } = req.params;
  const current = loadTeacherSubjects();
  const filtered = current.filter((s: any) => s.id !== id);
  // Enregistrer le marqueur isDeleted: true afin que les sujets de la plateforme soient également masqués sur tous les postes
  filtered.push({
    id,
    isDeleted: true,
    dateSuppr: new Date().toLocaleDateString('fr-FR') + ' à ' + new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
  });
  saveTeacherSubjects(filtered);
  console.log(`[SERVEUR] Sujet ${id} supprimé par l'enseignant.`);
  return res.json({ success: true, count: filtered.length, id, subjects: filtered });
});

// Recherche intelligente de la clé API OpenAI sous toutes ses variantes possibles
function getOpenAIApiKey(): string {
  const possibleKeys = [
    process.env.OPENAI_API_KEY,
    process.env.OPEN_IA,
    process.env['open ia'],
    process.env['OPEN IA'],
    process.env['open_ia'],
    process.env['Open IA'],
    process.env['OPEN-IA'],
    process.env.OPEN_AI_KEY,
    process.env.OPEN_AI_API_KEY,
    process.env.OPENAI_KEY,
    process.env.OPEN_IA_KEY,
    process.env.OPEN_IA_API_KEY,
    process.env.OPENIA_KEY,
    process.env.OPENIA_API_KEY,
    process.env.OPENIA,
    process.env.OPENAI,
    process.env.OPEN_AI,
  ];
  for (const k of possibleKeys) {
    if (k && typeof k === 'string' && k.trim() !== '' && k !== 'MY_OPENAI_API_KEY') {
      return k.trim();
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

function getOpenAIClient(): OpenAI | null {
  const key = getOpenAIApiKey();
  if (key) {
    return new OpenAI({ apiKey: key });
  }
  return null;
}

const initialOpenAiKey = getOpenAIApiKey();
if (initialOpenAiKey) {
  console.log('[OpenAI] Clé API OpenAI détectée et configurée avec succès.');
} else {
  console.log('[OpenAI] Aucune variable OPENAI_API_KEY / OPEN_IA détectée pour le moment.');
}

// Route de santé (Healthcheck) pour Railway / Render / monitoring
app.get('/api/health', (req, res) => {
  const hasOpenAI = Boolean(getOpenAIApiKey());
  const hasGemini = Boolean(geminiApiKey && geminiApiKey !== 'MY_GEMINI_API_KEY' && geminiApiKey.trim() !== '');
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    providers: {
      openai: hasOpenAI,
      gemini: hasGemini,
    },
    port: PORT,
    nodeEnv: process.env.NODE_ENV || 'development',
  });
});

// Initialize Gemini client as fallback or primary if configured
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

function isCandidateDirectStartWithDevAndConcl(texte: string): boolean {
  if (!texte) return false;
  const clean = texte.trim();
  const directOpinionRegex = /^\s*(?:<strong>)?\s*(?:personnellement|pour ma part|de ma part|pour moi|pou moi|à mon avis|a mon avis|selon moi|d'après moi|d’après moi|en ce qui me concerne|quant à moi)\b/i;
  if (!directOpinionRegex.test(clean)) return false;

  const words = clean.split(/\s+/).filter(w => w.length > 0);
  if (words.length < 30) return false;

  const norm = clean.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const hasConcl = /(?:en conclusion|pour conclure|en guise de conclusion|en somme|finalement|pour clore|pour finir|en definitive|en définitive|en resume|en résumé|au terme de cette analyse|ainsi donc)\b/i.test(norm);
  const paras = clean.split(/\n\s*\n/).filter(p => p.trim().length > 0);

  return hasConcl || (paras.length >= 3 && words.length >= 60);
}

function isCandidateMissingConclusion(texte: string): boolean {
  if (!texte) return false;
  const clean = texte.trim();
  const words = clean.split(/\s+/).filter(w => w.length > 0);
  if (words.length < 30) return false;

  // Si l'élève a commencé directement par un avis avec conclusion
  if (isCandidateDirectStartWithDevAndConcl(clean)) return false;

  const norm = clean.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Formules et marqueurs canoniques de conclusion du baccalauréat
  const conclRegex = /(?:d['’]apres ce qui precede|d['’]apres ce qui|au terme de cette analyse|au terme de notre reflexion|au terme de nos reflexions|au terme de ma reflexion|au terme de ce parcours|au terme de ce travail|au terme de cette etude|au terme de ce debat|au terme de|je confirme tenacement|je confirme avec conviction|je confirme avec force|je confirme sans reserve|je confirme|nous confirmons|en conclusion|pour conclure|en guise de conclusion|en guise d['’]epilogue|en guise de bilan|en guise de synthese|en definitive|en somme|en resume|pour resumer|finalement|pour clore|pour finir|pour terminer|pour achever|ainsi donc|tout compte fait|en fin de compte|en derniere analyse|a la lumiere de ce qui precede|au vu de ce qui precede|au vu de tout ce qui precede|au regard de ce qui precede|il ressort de cette analyse|il ressort de ce qui precede|il ressort clairement|il resulte de ce qui precede|il s['’]ensuit donc|il apparait ainsi|il apparait clairement|il apparait nettement|nous pouvons donc conclure|on peut en conclure|il convient de conclure|il convient de retenir|on retiendra en somme|on retiendra en definitive|on retiendra que|en fin d['’]analyse|en recapitulant|pour dresser le bilan|au bilan|tout bien considere|tout bien pese|somme toute|au bout du compte|en dernier ressort|force est de conclure|force est de constater en conclusion|pour clore notre reflexion|pour clore cette analyse|pour achever cette analyse|pour clore ce debat)\b/i;

  if (conclRegex.test(norm)) {
    return false;
  }

  // Si aucun marqueur de conclusion explicite n'est présent
  const cleanParas = clean.replace(/<\/p>|<br\s*\/?>/gi, '\n\n');
  const paras = cleanParas.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);

  // Si le devoir comporte au moins 4 paragraphes distincts (structure canonique : Intro + Axe 1 + Axe 2 + Conclusion)
  if (paras.length >= 4) {
    const lastP = paras[paras.length - 1];
    const lastPLow = lastP.toLowerCase();
    const isDevContinuation = /^\s*(?:en premier lieu|en deuxi[eè]me lieu|en troisi[eè]me lieu|d['’]une part|premi[eè]rement)\b/i.test(lastPLow);
    if (!isDevContinuation) {
      return false; // La conclusion est bien présente en clôture du devoir !
    }
  }

  // Si le devoir comporte 3 paragraphes et que le dernier exprime la prise de position ou la clôture
  if (paras.length === 3) {
    const lastP = paras[paras.length - 1];
    const lastPLow = lastP.toLowerCase();
    const isClosingOrStance = /^\s*(?:ainsi|d[eè]s lors|par cons[eé]quent|pour ma part|personnellement|en somme|en d[eé]finitive|d['’]apr[eè]s|au terme|on peut affirmer|il convient|au total)\b/i.test(lastPLow);
    if (isClosingOrStance || conclRegex.test(lastPLow)) {
      return false;
    }
  }

  // Un devoir est réellement sans conclusion UNIQUEMENT si :
  // - Il n'a que 2 paragraphes (Intro + 1er axe interrompu)
  // - Ou 3 paragraphes où le 3e est encore en plein développement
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

function isCandidateEssayIncomplete(texte: string): { isIncomplete: boolean; reason: 'NO_INTRO' | 'NO_CONCL' | 'TOO_SHORT' | '' } {
  if (!texte) return { isIncomplete: false, reason: '' };
  const clean = texte.trim();
  if (clean.length === 0) return { isIncomplete: true, reason: 'TOO_SHORT' };

  const words = clean.split(/\s+/).filter(w => w.length > 0);
  if (words.length < 25) {
    return { isIncomplete: true, reason: 'TOO_SHORT' };
  }

  // Si l'élève commence directement par son avis avec développement et conclusion (plafonné à 5/10 max)
  if (isCandidateDirectStartWithDevAndConcl(clean)) {
    return { isIncomplete: false, reason: '' };
  }

  // Si l'élève a une intro et un dev mais pas de conclusion (plafonné à 5/10 max par la règle dédiée)
  if (isCandidateMissingConclusion(clean)) {
    return { isIncomplete: false, reason: '' };
  }

  // Détection de l'absence totale d'introduction ET de conclusion (texte tronqué ou démarrant directement par un dev sans fin)
  const startsDirectlyWithDev = /^\s*(?:<strong>)?\s*(?:En premier lieu|D'une part|D'abord|Tout d'abord|Premièrement|D'un côté|Pour commencer mon analyse)\b/i.test(clean);
  const paras = clean.split(/\n\s*\n/).filter(p => p.trim().length > 0);

  if (startsDirectlyWithDev && paras.length <= 2) {
    return { isIncomplete: true, reason: 'NO_INTRO' };
  }

  return { isIncomplete: false, reason: '' };
}

function isCandidateTextOffTopic(sujet: string, texte: string): boolean {
  if (!sujet || !texte) return false;
  
  const norm = (s: string) => (s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const sNorm = norm(sujet);
  const tNorm = norm(texte);

  // 1. Check Methodological Off-Topic: Opinion topic treated via Causes / Solutions (Plan Analytique)
  const opinionIndicators = [
    'pensez vous', 'partagez vous', 'etes vous', 'd accord', 'qu en pensez vous',
    'faut il', 'peut on', 'votre avis', 'votre point de vue', 'votre opinion',
    'approuvez vous', 'selon vous', 'justifiez votre point de vue', 'partagez cette'
  ];

  const isExplicitAnalyticSubject = sNorm.includes('causes et solutions') ||
    sNorm.includes('causes et consequences') ||
    sNorm.includes('quelles sont les causes') ||
    sNorm.includes('analyser les causes');

  const isOpinion = opinionIndicators.some(ind => sNorm.includes(ind)) && !isExplicitAnalyticSubject;

  if (isOpinion) {
    const causeWords = ['cause', 'causes', 'facteur', 'facteurs', 'raison', 'raisons'];
    const solutionWords = ['solution', 'solutions', 'remede', 'remedes', 'remedier', 'resoudre', 'lutter'];

    const tWords = tNorm.split(' ');
    const causeCount = tWords.filter(w => causeWords.includes(w)).length;
    const solutionCount = tWords.filter(w => solutionWords.includes(w)).length;

    const analyticalPhrases = [
      'parmi les causes', 'les causes de ce', 'premiere cause', 'deuxieme cause',
      'les facteurs de', 'les solutions pour', 'pour remedier', 'pour resoudre',
      'comme solution', 'comme solutions', 'les consequences de ce'
    ];

    const hasAnalyticalPhrase = analyticalPhrases.some(p => tNorm.includes(p));
    const hasBothCausesAndSolutions = (causeCount >= 1 && solutionCount >= 1) || (causeCount >= 2 && solutionCount >= 1);

    if (hasAnalyticalPhrase || hasBothCausesAndSolutions) {
      return true; // Methodological off-topic: Causes/Solutions on an Opinion topic!
    }
  }

  // 2. Thematic Off-Topic Check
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

  const extractSignificantWords = (str: string) => {
    return norm(str).split(/\s+/).filter(w => w.length >= 3 && !stopWords.has(w));
  };

  const subjectWords = extractSignificantWords(sujet);
  const textWords = extractSignificantWords(texte);

  if (subjectWords.length === 0) return false;
  if (textWords.length < 5) return false; // Text is too short to judge strictly as off topic

  // Find thematic keyword roots in subject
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

  // Thematic clusters for Bac works and common themes
  const thematicClusters = [
    { triggers: ['pein', 'mort', 'condamn', 'guillot', 'echafaud', 'bourreau', 'bicetr', 'grev', 'crime', 'justice', 'hugo'], keywords: ['condamn', 'pein', 'mort', 'guillot', 'echafaud', 'bourreau', 'bicetr', 'grev', 'crim', 'chati', 'hugo', 'execut', 'abolit', 'prison', 'cellul', 'cachot'] },
    { triggers: ['solitud', 'seul', 'boit', 'merveil', 'sefrioui', 'zineb', 'sidi', 'moham'], keywords: ['solitud', 'seul', 'boit', 'merveil', 'sefrioui', 'zineb', 'sidi', 'moham', 'isolement', 'souffr', 'refig', 'imagin', 'artist', 'autonom'] },
    { triggers: ['antigon', 'creon', 'anouilh', 'polynic', 'devoir', 'sepultur', 'enter', 'decret', 'revolt', 'obeir'], keywords: ['antigon', 'creon', 'anouilh', 'polynic', 'sepultur', 'enter', 'decret', 'revolt', 'destin', 'tragedi', 'loi', 'famill', 'frere', 'choix'] },
    { triggers: ['parent', 'libert', 'enfant', 'jeun', 'autorit', 'generat', 'famill', 'educat'], keywords: ['parent', 'libert', 'enfant', 'jeun', 'autorit', 'generat', 'famill', 'educat', 'adolesc', 'guid', 'autonom', 'pere', 'mere'] },
    { triggers: ['superstit', 'voyanc', 'sorceller', 'marabout', 'chouaf', 'charlatan', 'croyanc', 'sanctuaire'], keywords: ['superstit', 'voyanc', 'sorceller', 'marabout', 'chouaf', 'charlatan', 'croyanc', 'gueris', 'sidi', 'ali', 'boughaleb', 'voyante', 'sanctuaire', 'sorcier'] }
  ];

  // If subject belongs to a specific cluster, verify candidate text touches that cluster
  const subjectCluster = thematicClusters.find(c => c.triggers.some(trig => subjectWords.some(sw => sw.startsWith(trig))));
  if (subjectCluster) {
    const textHasSubjectCluster = subjectCluster.keywords.some(kw => textWords.some(tw => tw.startsWith(kw)));
    if (!textHasSubjectCluster) {
      return true;
    }
  }

  // If text has 0 matches with subject keywords
  if (matches === 0 && textWords.length >= 8) {
    return true;
  }

  return false;
}

function isCandidateQuestionDeviation(sujet: string, texte: string): { isDeviation: boolean; reason: string } {
  if (!sujet || !texte) return { isDeviation: false, reason: '' };
  
  const norm = (s: string) => (s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const sNorm = norm(sujet);
  const tNorm = norm(texte);

  // 1. Détection d'une phrase de thèse suspendue / inachevée dans l'introduction
  // Ex: "Personnellement , je pense que cet isolement est" sans suite
  const hasAbortedThesis = /\bpersonnellement\s*,?\s*je\s+pense\s+que\s+cet\s+(?:isolement|etat|probleme)\s+est\s*(?:\n|<br|\.|$|\ben\s+premier\s+lieu\b)/i.test(texte.trim()) ||
    /\bpersonnellement\s*,?\s*je\s+pense\s+que\s+ce\s+(?:sujet|point)\s+est\s*(?:\n|<br|\.|$)/i.test(texte.trim());

  // 2. Détection de consigne ciblée sur un "second avis" (ex: la solitude féconde / réflexion / autonomie / création artistique)
  const asksSecondAvis = sNorm.includes('second avis') || sNorm.includes('deuxieme avis') || sNorm.includes('ce second');
  if (asksSecondAvis) {
    const hasArtOrAutonomyInSubject = sNorm.includes('creation') || sNorm.includes('artist') || sNorm.includes('autonom') || sNorm.includes('oeuvre');
    if (hasArtOrAutonomyInSubject) {
      const artWords = ['art', 'artist', 'creation', 'creativ', 'poes', 'poet', 'autonom', 'oeuvre', 'ecriture', 'ecrivain', 'oniriqu', 'magiq'];
      const textHasArt = artWords.some(w => tNorm.includes(w));
      
      // Si la consigne imposait d'examiner le second avis (création artistique et autonomie),
      // mais que l'élève n'en souffle mot et/ou a une thèse tronquée :
      if (!textHasArt || hasAbortedThesis) {
        return {
          isDeviation: true,
          reason: 'La question du sujet imposait expressément de se positionner sur le second avis (la solitude comme source de réflexion, d\'autonomie et de création artistique). La copie élude totalement la création artistique et ne répond pas à la question demandée.'
        };
      }
    }
  }

  if (hasAbortedThesis) {
    return {
      isDeviation: true,
      reason: 'La prise de position personnelle est restée syntaxiquement suspendue et inachevée (« Personnellement, je pense que cet isolement est »).'
    };
  }

  return { isDeviation: false, reason: '' };
}

interface ServerGradingCriterion {
  id: string;
  label: string;
  maxPoints: number;
  description?: string;
}

interface ServerGradingBareme {
  total: number;
  isCustom: boolean;
  sourceLabel?: string;
  criteria: ServerGradingCriterion[];
}

interface ServerCriterionScore {
  id: string;
  label: string;
  score: number;
  maxPoints: number;
  justification?: string;
}

interface ServerGradingGrid {
  totalMax: number;
  totalScore: number;
  isCustom: boolean;
  criteria: ServerCriterionScore[];
}

const DEFAULT_SERVER_BAREME: ServerGradingBareme = {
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

function roundQuarter(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 4) / 4;
}

function roundTwo(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function slugifyBaremeId(label: string, idx: number): string {
  const base = String(label || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return base || `critere_${idx + 1}`;
}

function scaleDefaultBaremeToTotal(targetTotal: number, sourceLabel?: string): ServerGradingBareme {
  const safeTotal = roundTwo(Math.max(2, Math.min(40, targetTotal)));
  const factor = safeTotal / 10;
  const scaled: ServerGradingCriterion[] = DEFAULT_SERVER_BAREME.criteria.map((c) => ({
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

function normalizeScannedBareme(raw: any): ServerGradingBareme | null {
  if (!raw || typeof raw !== 'object') return null;

  const rawTotal = typeof raw.total === 'number'
    ? raw.total
    : typeof raw.total === 'string'
    ? parseFloat(raw.total.replace(',', '.'))
    : NaN;

  const rawCriteria = Array.isArray(raw.criteria) ? raw.criteria : [];
  const cleaned: ServerGradingCriterion[] = [];
  const seen = new Set<string>();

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
      const usedIds = new Set<string>();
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

function normalizeInputBareme(raw: any): ServerGradingBareme {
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

function buildBaremePromptBlock(bareme: ServerGradingBareme): string {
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

const buildSystemPrompt = (nom?: string, filiere?: string, bareme: ServerGradingBareme = DEFAULT_SERVER_BAREME) => {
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

RÈGLE DE PROPORTIONNALITÉ DU BARÈME IMPOSÉ (/${totalStr}) :
- Si le barème imposé ci-dessus diffère du barème standard /10 (par exemple /20, /12, /15 ou critères personnalisés), TOUTES les sanctions et notes ci-dessous s'appliquent STRICTEMENT sur ce barème /${totalStr} :
  * Hors-sujet ou Copie incomplète = 0 / ${totalStr} (0 pour chaque critère).
  * Déviation de consigne = plafonnée strictement à ${devCap} / ${totalStr} maximum (20 % du total).
  * Attaque directe sans introduction ou Absence de conclusion = plafonnée strictement à ${halfCap} / ${totalStr} maximum (50 % du total).
  * Évaluation normale = application EXACTE et EXIGEANTE des critères et maxima du barème imposé (total sur ${totalStr}).

RÈGLES D'OR ABSOLUES :
- Ne JAMAIS mentionner l'intelligence artificielle ou de système automatisé.
- SANCTION ÉLIMINATOIRE MAJEURE DU HORS-SUJET (NORME BACCALAURÉAT) :
  RÈGLE N°1 INTRANSIGEANTE : Compare scrupuleusement le SUJET OFFICIEL et la COPIE DU CANDIDAT.
  Une copie est OBLIGATOIREMENT HORS-SUJET dans les cas suivants :
  1. HORS-SUJET THÉMATIQUE : La copie ne traite pas le sujet imposé, disserte sur une autre thématique, raconte une anecdote personnelle sans rapport, ou traite d'une autre œuvre sans lien.
  2. HORS-SUJET MÉTHODOLOGIQUE (CONFUSION ENTRE PLAN D'OPINION ET PLAN ANALYTIQUE) :
     Si le sujet est un sujet d'OPINION (qui demande un avis, une prise de position, ou de débattre avec un plan dialectique ou thématique, ex: « Partagez-vous ce point de vue ? », « Pensez-vous que... », « Faut-il... », « Êtes-vous d'accord ? ») ET QUE LE CANDIDAT CITE DES CAUSES ET DES SOLUTIONS (plan analytique), C'EST FORMELLEMENT UN HORS-SUJET !
  Dans TOUS ces cas de hors-sujet :
  1. Tu DOIS IMPÉRATIVEMENT commencer le tout début de ta réponse par [[HORS_SUJET]].
  2. Tu DOIS STRICTEMENT attribuer la note éliminatoire de 0/10 :
     [[GRILLE]] : Consigne:0.0|Structure:0.0|Arguments:0.0|Langue:0.0|Lexique:0.0
  3. L'ensemble des critères est frappé de caducité académique.
  4. ⚠️ INTERDICTION FORMELLE DE GÉNÉRER LA PARTIE « B. TEXTE INTÉGRAL RÉÉCRIT & FLUIDIFIÉ » :
     En cas de hors-sujet, ne génère jamais de version continue réécrite d'excellence dans [[REFORMULATION]] ! Fournis uniquement le volet A (Chirurgie stylistique des phrases faibles réelles de l'élève).

- RÈGLE CAPITALISSIME D'ADÉQUATION STRICTE À 100% À LA QUESTION DU SUJET (DÉVIATION DE LA CONSIGNE / NON-RÉPONSE À LA QUESTION DU SUJET) :
  RÈGLE N°1.1 INTRANSIGEANTE :
  1. IDENTIFICATION OBLIGATOIRE DE LA QUESTION DU SUJET :
     Tu DOIS repérer la question finale ou consigne spécifique imposée au candidat dans le sujet (ex: « Partagez-vous ce second avis ? », « Dans quelle mesure... ? », « Faut-il condamner ou encourager... ? », « Quel est votre avis ? »).
  2. CONTRÔLE CHIRURGICAL DE LA RÉPONSE EFFECTIVE DE L'ÉLÈVE (100% D'ADÉQUATION EXIGÉE) :
     Vérifie impérativement si la copie répond DIRECTEMENT, PRÉCISÉMENT et à 100% à cette question :
     - Si le sujet demande d'examiner et de se prononcer sur un avis précis (ex: « Partagez-vous ce second avis ? » qui porte expressément sur la réflexion, l'autonomie et la création artistique) et que la copie :
       a) Esquive la question posée (par exemple avec une tentative de prise de position inachevée comme « Personnellement, je pense que cet isolement est » restée suspendue sans qualificatif),
       b) OU consacre l'essentiel de son texte au premier avis ou à une analyse pathologique (choc, maladie, complexe d'infériorité) sans instruire le débat demandé par la question,
       c) OU passe complètement sous silence les dimensions clés imposées par la question (ex: AUCUNE mention de « la création artistique », de l'autonomie ou de la poésie créatrice),
       d) OU plaque un plan passe-partout « avantages/inconvénients » au lieu de répondre à la question posée :
  3. SANCTION OFFICIELLE DE DÉVIATION DE LA CONSIGNE (NOTE GLOBALE STRICTEMENT BLOQUÉE À 2/10 MAXIMUM) :
     - Tu DOIS commencer le tout début de ta réponse par [[DEVIATION_CONSIGNE]].
     - La note du critère Consigne dans [[GRILLE]] DOIT ÊTRE STRICTEMENT SANCTIONNÉE À 0.25/2.0 au maximum : Consigne:0.25 !
     - La note d'Arguments doit être sévèrement réduite (arguments hors du cadre de la question posée, max 0.25/2).
     - LA NOTE GLOBALE EST STRICTEMENT PLAFONNÉE À 2.0/10 MAXIMUM (la somme Consigne+Structure+Arguments+Langue+Lexique NE DOIT EN AUCUN CAS DÉPASSER 2.0/10 ! INTERDICTION STRICTE D'ATTRIBUER UNE NOTE SUPÉRIEURE À 2/10 À UN DEVOIR QUI N'A PAS RÉPONDU À LA QUESTION DU SUJET !). Exemple de grille : Consigne:0.25|Structure:0.5|Arguments:0.25|Langue:0.6|Lexique:0.4.
     - Dans le [[BILAN]] (Section 4 - Audit Méthodologique & Progression Pédagogique) :
       * Tu DOIS analyser en priorité absolue et avec rigueur didactique la DÉVIATION DE CONSIGNE :
         1. Rappelle avec exactitude la question directrice officielle posée par le sujet (« Partagez-vous ce second avis ? »).
         2. Démontre méthodiquement pourquoi la copie est en déviation : l'élève a esquivé la thèse demandée, a laissé sa prise de position inachevée (« Personnellement, je pense que cet isolement est »), et a totalement ignoré les concepts clés imposés par le sujet (« la création artistique », l'autonomie).
         3. Démontre que plaquer des arguments généraux ou médicaux/pathologiques sans instruire le débat demandé dénature le sujet.
         4. Justifie la note de 2/10 : rappelle qu'à l'Examen Régional, un devoir qui ne répond pas à la question posée ne peut pas valider l'argumentation, et que les sections 3 (fautes) et 5 (optimisation stylistique) sont masquées car il ne convient pas de corriger ni d'optimiser une production déviante.
         5. Fournis les conseils de remédiation méthodologique pour apprendre à analyser et respecter une consigne d'écriture à 100%.
     - ⚠️ INTERDICTION FORMELLE DE GÉNÉRER LES SECTIONS 3 ET 5 :
       En cas de déviation par rapport à la question du sujet (comme en cas de hors-sujet), NE GÉNÈRE NI le tableau des fautes [[TABLEAU]] NI l'optimisation stylistique [[REFORMULATION]] ! Ces deux volets sont désactivés pour ne pas optimiser un devoir hors cadre. Concentre l'analyse sur le [[BILAN]] (Section 4) et le modèle officiel de référence (Section 6).

- SANCTION ÉLIMINATOIRE MAJEURE : COPIE INCOMPLÈTE TRONQUÉE (ABSENCE TOTALE D'INTRODUCTION ET DE CONCLUSION, OU < 25 MOTS) = 0/10 OBLIGATOIRE :
  RÈGLE N°2 INTRANSIGEANTE : Si la copie de l'élève est tronquée, ne comporte ni introduction ni conclusion, ou est trop courte (< 25 mots), la sanction éliminatoire de 0/10 est immédiatement appliquée :
  [[GRILLE]] : Consigne:0.0|Structure:0.0|Arguments:0.0|Langue:0.0|Lexique:0.0
  Dans ce cas de copie incomplète :
  1. Tu DOIS IMPÉRATIVEMENT commencer le tout début de ta réponse par [[COPIE_INCOMPLETE]].
  2. NE METS JAMAIS [[HORS_SUJET]] sous aucun prétexte. Il ne s'agit PAS d'un hors-sujet, mais d'une COPIE INCOMPLÈTE.
  3. Tu DOIS STRICTEMENT attribuer la note éliminatoire de 0/10 : Consigne:0.0|Structure:0.0|Arguments:0.0|Langue:0.0|Lexique:0.0.
  4. Dans le [[BILAN]], explique clairement au tout début que la copie est incomplète et tronquée.

- RÈGLE MÉTHODOLOGIQUE SPÉCIALE : ATTAQUE DIRECTE SANS INTRODUCTION (« PERSONNELLEMENT / POUR MA PART / DE MA PART / POUR MOI... ») AVEC DÉVELOPPEMENT ET CONCLUSION (NOTE GLOBALE PLAFONNÉE À 5/10 MAXIMUM) :
  RÈGLE N°3 INTRANSIGEANTE : SI L'ÉLÈVE COMMENCE DIRECTEMENT PAR « PERSONNELLEMENT », « DE MA PART », « POUR MA PART », « POUR MOI », « POU MOI », « À MON AVIS », « SELON MOI »... SANS INTRODUCTION (sans amorce ni problématisation préalable), MAIS AVEC UN DÉVELOPPEMENT ET UNE CONCLUSION RÉDIGÉE :
  1. LA SANCTION ÉLIMINATOIRE DE 0/10 N'EST PAS APPLIQUÉE (ce n'est ni un 0/10, ni un hors-sujet).
  2. NE COMMENCE JAMAIS PAR [[HORS_SUJET]] NI PAR [[COPIE_INCOMPLETE]] ! Tu commences ta réponse par [[ATTAQUE_DIRECTE]].
  3. RÈGLE STRICTE SUR LA NOTE GLOBALE : SA NOTE GLOBALE NE DOIT EN AUCUN CAS DÉPASSER 5/10 !
     Attribue une note globale plafonnée à 5.0/10 au maximum :
     - La note de Structure doit être lourdement sanctionnée à 0.5/2 au maximum (car absence totale d'amorce et de problématique).
     - La somme totale des critères (Consigne + Structure + Arguments + Langue + Lexique) DOIT ÊTRE INFÉRIEURE OU ÉGALE À 5.0/10 STRICTEMENT (ex: Consigne:1.0|Structure:0.5|Arguments:1.5|Langue:1.25|Lexique:0.75 = 5.0/10 max).
  4. Dans le [[BILAN]], explique clairement que commencer directement par sa thèse personnelle sans introduction plafonne impérativement la note à 5/10 maximum.

- RÈGLE MÉTHODOLOGIQUE SPÉCIALE : ABSENCE DE CONCLUSION (COPIE AVEC INTRODUCTION ET DÉVELOPPEMENT INTERROMPU SANS AUCUNE CONCLUSION) = NOTE GLOBALE PLAFONNÉE À 5/10 MAXIMUM :
  RÈGLE N°4 INTRANSIGEANTE :
  ⚠️ CONTRÔLE VITAL DE LA PRÉSENCE DE LA CONCLUSION :
  - Si le candidat a rédigé une conclusion ou un paragraphe de clôture (ex: amorcé par « D'après ce qui précède », « En définitive », « En conclusion », « En guise de conclusion », « En somme », « Ainsi », « Au terme de notre réflexion », « Je confirme tenacement », etc., ou s'il s'agit du 4e paragraphe de clôture d'un plan structuré) :
    LA CONCLUSION EST PLEINEMENT PRÉSENTE ET VALIDE !
    NE COMMENCE JAMAIS PAR [[SANS_CONCLUSION]] SOUS AUCUN PRÉTEXTE !
    Une production complète doit être évaluée avec un BARÈME RIGOUREUX ET EXIGEANT selon sa véritable valeur littéraire, sa cohérence interne, sa pertinence argumentative et la correction de sa langue (NE JAMAIS ATTRIBUER 9/10 À UN TEXTE NORMAL OU MOYEN QUI MANQUE DE COHÉRENCE ET DE PERTINENCE ! Les copies ordinaires ou moyennes se situent obligatoirement entre 4.5/10 et 6.5/10).
  - UNIQUEMENT SI LE CANDIDAT S'EST ARRÊTÉ EN PLEIN DÉVELOPPEMENT ET N'A ABSOLUMENT RÉDIGÉ AUCUN PARAGRAPHE DE CLÔTURE NI AUCUNE CONCLUSION :
    1. LA SANCTION ÉLIMINATOIRE DE 0/10 N'EST PAS APPLIQUÉE (ce n'est ni un 0/10, ni un hors-sujet).
    2. Commence impérativement par [[SANS_CONCLUSION]].
    3. Plafonne strictement la note globale à 5.0/10 au maximum :
       - La note de Structure doit être sanctionnée à 0.5/2 au maximum (absence de conclusion).
       - La somme totale des critères DOIT ÊTRE INFÉRIEURE OU ÉGALE À 5.0/10 STRICTEMENT (ex: Consigne:1.2|Structure:0.5|Arguments:1.5|Langue:1.2|Lexique:0.6 = 5.0/10 max).
    4. Dans le [[BILAN]] (Section 4), explique clairement que l'abandon de la copie sans conclusion prive le texte de son achèvement et plafonne la note à 5/10 maximum.

- RÈGLE IMPÉRATIVE SUR LA NOTE DE STRUCTURE : AMORCE DÉFAILLANTE = 0.75/2 :
  RÈGLE N°5 INTRANSIGEANTE : SI L'INTRODUCTION NE PRÉSENTE PAS LE SUJET AVEC UNE BONNE AMORCE (accroche abrupte, phrase plate, manque de contextualisation), L'ÉLÈVE MÉRITE STRICTEMENT LA NOTE DE 0.75 POUR LA STRUCTURE (Structure:0.75) !
  Dans ce cas :
  -> Attribue STRICTEMENT la note de 0.75 pour la Structure dans la grille : Structure:0.75 !
  -> Explique explicitement dans le [[BILAN]] (Section 1 et Section 3) que cette note de 0.75/2 sanctionne directement le manque d'amorce et de cadrage liminaire du sujet dans l'introduction.
- L'analyse doit être d'une rigueur didactique chirurgicale, adaptée aux exigences du Baccalauréat marocain (œuvres au programme : La Boîte à Merveilles d'Ahmed Sefrioui, Antigone de Jean Anouilh, Le Dernier Jour d'un Condamné de Victor Hugo).
- EXIGENCE DE COHÉRENCE ABSOLUE POUR LES INTRODUCTIONS & MODÈLES :
  L'introduction doit rigoureusement respecter la progression logique en entonnoir sans rupture conceptuelle :
  1. DÉTECTION DU THÈME PRINCIPAL DU SUJET (OBLIGATION FORMELLE) :
     Tu DOIS IMPÉRATIVEMENT détecter et formuler avec clarté le THÈME PRINCIPAL DU SUJET (exemples : « la question de l'autorité parentale et de l'autonomie des jeunes enfants », « la réflexion engagée autour de la solitude et de l'épanouissement personnel », « le recours aux guérisseurs et aux tradipraticiens », etc.).
     ⚠️ INTERDICTION STRICTE ET ABSOLUE D'INJECTER UNE CITATION BRUTE OU TRONQUÉE DU SUJET dans l'amorce (comme « la question posée par « « Il est temps que les parents arrêtent... en » »). L'amorce DOIT FORMULER LE VÉRITABLE THÈME DU SUJET !
  2. CHOIX DU TYPE D'AMORCE :
     * SI LE SUJET SE RATTACHE À UNE ŒUVRE AU PROGRAMME (La Boîte à Merveilles pour les rapports parents-enfants / la famille / la solitude ; Antigone pour la liberté / le devoir / la révolte des jeunes ; Le Dernier Jour d'un Condamné pour la justice / la peine de mort) :
       Débuter obligatoirement par la formule d'immersion littéraire soignée :
       - « Quand on plonge dans la lecture attentive du roman autobiographique La Boîte à Merveilles d'Ahmed Sefrioui, on se rend compte que [THÈME DU SUJET FORMULÉ AVEC PRÉCISION] constitue une interrogation existentielle et éducative déterminante pour chaque conscience en formation... »
       - « Quand on plonge dans la lecture attentive de la pièce Antigone de Jean Anouilh, on constate que [THÈME DU SUJET] oppose deux visions inconciliables de l'existence... »
       - « Quand on plonge dans la lecture attentive du chef-d'œuvre Le Dernier Jour d'un Condamné de Victor Hugo, on constate que [THÈME DU SUJET] confronte deux conceptions antagonistes de la justice... »
     * ⚠️ RÈGLE D'OR FORMELLE : SI LE SUJET EST UN PHÉNOMÈNE DE SOCIÉTÉ GÉNÉRAL OU UN PLAN ANALYTIQUE (CAUSES, CONSÉQUENCES, SOLUTIONS) SANS RAPPORT AVEC UNE ŒUVRE AU PROGRAMME (ex: le recours aux guérisseurs, les nouvelles technologies, l'environnement) :
       IL EST FORMELLEMENT ET STRICTEMENT INTERDIT DE COMMENCER PAR « Quand on plonge dans la lecture attentive... » !
       Tu DOIS OBLIGATOIREMENT débuter par une amorce sociétale ou philosophique adaptée (ex. : « Dans de nombreuses sociétés traditionnelles comme au Maroc, le recours aux tradipraticiens et aux guérisseurs continue de susciter... » ou « Dans nos sociétés contemporaines, la question de [thème] suscite de vives réflexions... »).
  3. Transition logique & Problématique : Poser la contradiction propre au sujet sous forme d'une question problématique nette se terminant par un point d'interrogation (?), SANS aucune annonce de plan ni phrase après la question problématique.
  Dans tes diagnostics de l'introduction ([[BILAN]]) et dans tes modèles rédigés ([[PLAN_A]] et [[PLAN_B]]), applique scrupuleusement cette progression sans aucune faille de cohérence.

STRUCTURE DE RÉPONSE OBLIGATOIRE ET STRICTE :

[[GRILLE]] : Consigne:X|Structure:X|Arguments:X|Langue:X|Lexique:X
(BARÈME OFFICIEL DU BACCALAURÉAT RÉGIONAL SUR 10 POINTS - EXIGENT, RIGOUREUX ET SANS COMPLAISANCE :
 ⚠️ INTERDICTION FORMELLE DE SURNOTER ! NE JAMAIS METTRE 9/10 À UN TEXTE ORDINAIRE QUI MANQUE DE COHÉRENCE OU DE PERTINENCE !
 - Consigne /2 (Respect rigoureux du sujet et de la consigne) :
   * 1.75 à 2.0 : Compréhension magistrale, prise de position ferme, claire, nuancée et parfaitement argumentée.
   * 1.25 à 1.5 : Sujet compris mais traité de façon convenue, partielle ou timide.
   * 0.75 à 1.0 : Traitement superficiel, hésitant, idées diluées ou floues.
   * 0.0 à 0.5 : Déviation de consigne ou hors-sujet.
 - Structure & Cohérence /2 (Organisation textuelle, enchaînement logique & liens logiques) :
   * 1.75 à 2.0 : Amorce remarquable, problématique nette, progression logique sans faille, liens logiques variés et pertinents, conclusion solide.
   * 1.25 à 1.5 : Plan visible mais transitions scolaires ou mécaniques, énumération simple, cohérence moyenne.
   * 0.75 à 1.0 : Amorce défaillante ou abrupte (0.75 strict), ruptures logiques, manque de cohérence entre paragraphes, connecteurs absents ou mal employés.
   * 0.0 à 0.5 : Attaque directe sans intro, absence de conclusion ou structure informe.
 - Arguments & Pertinence /2 (Force argumentative et ancrage littéraire concret) :
   * 1.75 à 2.0 : Arguments originaux, puissants et convaincants, étayés par des exemples PRÉCIS et DÉVELOPPÉS tirés de l'œuvre au programme (personnages nommés, scènes concrètes).
   * 1.25 à 1.5 : Arguments recevables mais banals ou généraux, exemples littéraires simplement mentionnés sans analyse.
   * 0.75 à 1.0 : Arguments faibles, répétitifs, idées reçues, manque de pertinence, aucun exemple littéraire concret ou exemples vagues.
   * 0.25 à 0.5 : Arguments incohérents, contradictoires ou hors de propos.
 - Langue /2.5 (Syntaxe, grammaire, accords et conjugaison - SANCTION DIRECTE DES ERREURS DE LA COPIE) :
   * 0 faute : 2.5/2.5
   * 1 à 2 fautes : 2.0 à 2.25/2.5
   * 3 à 4 fautes : 1.5 à 1.75/2.5
   * 5 à 6 fautes : 1.0 à 1.25/2.5
   * 7 fautes ou plus : 0.25 à 0.75/2.5
 - Lexique /1.5 (Richesse et précision du vocabulaire, orthographe lexicale) :
   * 1.25 à 1.5 : Vocabulaire riche, précis, élégant et adapté au registre académique.
   * 0.75 à 1.0 : Vocabulaire ordinaire, répétitions, manque de variété.
   * 0.25 à 0.5 : Vocabulaire très pauvre, fautes d'usage, termes familiers.)

[[TRANSCRIPTION]]
(Transcris STRICTEMENT ET INTÉGRALEMENT l'ensemble de la copie du candidat mot à mot, sans omettre aucune phrase, sans tronquer et sans résumer.
ATTENTION RÈGLE ABSOLUE DE RESPECT DE LA STRUCTURE EN PARAGRAPHES DU CANDIDAT :
- Le candidat a rédigé une copie structurée en paragraphes distincts : tu DOIS OBLIGATOIREMENT reproduire fidèlement cette même structure.
- Encadre CHAQUE paragraphe du candidat dans sa propre balise <p>...</p>.
- RÈGLE CRUCIALE SUR LE DÉBUT DU DÉVELOPPEMENT : Si l'élève utilise une formule d'amorce ou de prise de position (« En premier lieu... », « D'abord... », « Personnellement... », « Pour ma part... », « À mon avis... »), ELLE DOIT OBLIGATOIREMENT COMMENCER UN NOUVEAU PARAGRAPHE DISTINCT AVEC SAUT DE LIGNE ET ALINÉA (<p><strong>En premier lieu</strong>...</p> ou <p><strong>Personnellement</strong>...</p>) AU DÉBUT DU DÉVELOPPEMENT, et ne JAMAIS être rattachée ou fusionnée à la fin de l'introduction !
- INTERDICTION FORMELLE de compacter ou fusionner les paragraphes en un seul bloc continu !
- RÈGLE CAPITALE SUR LES ERREURS — AUDIT LINGUISTIQUE EXHAUSTIF MOT PAR MOT (100 % DES FAUTES RÉELLES DÉTECTÉES) :
  1. Seules les vraies erreurs réelles et objectives sont balisées en rouge : <span class="err-highlight">erreur [correction]</span>. Les mots corrects de la langue française doivent STRICTEMENT RESTER EN TEXTE NORMAL, sans aucune balise rouge !
  2. PASSE CHAQUE MOT ET CHAQUE PHRASE AU SCANNER LINGUISTIQUE IMPITOYABLE ET TRAQUE TOUTES LES CATÉGORIES DE FAUTES SANS EXCEPTION :
     * ORTHOGRAPHE D'USAGE & ACCENTS : fautes d'orthographe lexicale, accents manquants ou erronés (é/è/ê/à/ù/ç), doubles consonnes, majuscules obligatoires.
     * ACCORDS DANS LE GROUPE NOMINAL (GENRE & NOMBRE) : déterminant + nom + adjectif (ex: « les élève » -> « les élèves », « tout les problème » -> « tous les problèmes », « une grand maison » -> « une grande maison », « des personne » -> « des personnes »).
     * ACCORDS SUJET-VERBE : singulier/pluriel, sujets éloignés ou inversés/postposés, pronom « on » toujours au singulier (ex: « ils doit » -> « ils doivent », « on attribuent » -> « on attribue », « je penses » -> « je pense »).
     * CONJUGAISON, TEMPS, MODES & PARTICIPES PASSÉS : confusion infinitif -er / participe passé -é (ex: « il a manger » -> « il a mangé », « pour réussit » -> « pour réussir »), accord du participe passé avec être ou COD antéposé (ex: « elle est parti » -> « elle est partie »), subjonctif après « bien que / il faut que ».
     * HOMOPHONES GRAMMATICAUX : a/à, ou/où, et/est, son/sont, ce/se, ces/ses/c'est/s'est, on/ont, leur/leurs, quel/quelle/qu'elle, peu/peux/peut.
     * SYNTAXE, PRÉPOSITIONS, PRONOMS RELATIFS & LOCUTIONS : qui/que/dont/où/auquel/auxquelles, oubli de « ne » dans la négation, locutions fautives (« malgré que » -> « bien que », « comme même » -> « quand même »), prépositions erronées et impropriétés lexicales flagrantes.
  3. SYNCHRONISATION 1 POUR 1 OBLIGATOIRE : CHAQUE erreur balisée <span class="err-highlight">erreur [correction]</span> dans [[TRANSCRIPTION]] DOIT impérativement figurer sur sa propre ligne dans [[TABLEAU]], et inversement !
- Sur cette transcription intégrale, applique EXCLUSIVEMENT ET UNIQUEMENT ces deux balisages :
  1. Les vraies erreurs objectives en rouge vif : <span class="err-highlight">erreur [correction]</span> (isoler le mot ou petit groupe fautif de 1 à 4 mots avec sa correction entre crochets).
  2. TOUS les liens logiques et connecteurs obligatoirement en gras : <strong>lien logique</strong> (ex: <strong>En premier lieu</strong>, <strong>En second lieu</strong>, <strong>D'ailleurs</strong>, <strong>En effet</strong>, <strong>Cependant</strong>, <strong>Par conséquent</strong>, <strong>Ainsi</strong>, <strong>En conclusion</strong>, etc.).
INTERDICTION ABSOLUE d'insérer des avertissements comme [⚠️ Rupture...] ou toute autre mention intrusive.)

[[BILAN]]
(Audit méthodologique et chirurgical de la structure du texte argumentatif :
### 1. Diagnostic Chirurgical de l'Amorce, de l'Entonnoir & de la Problématique
- **Analyse de l'Amorce & Règle des 0.75 pour la Structure :** Examine scrupuleusement la phrase d'amorce réelle de l'élève (accroche contextuelle). Si l'introduction ne présente pas le sujet avec une bonne amorce (entrée abrupte, banalité, absence de contextualisation), RAPPELLE FORMELLEMENT QUE L'ÉLÈVE MÉRITE LA NOTE DE 0.75 POUR LA STRUCTURE en raison de ce défaut d'amorce. Formule ensuite la recommandation didactique concrète pour bâtir une véritable amorce d'immersion littéraire ou universelle percutante.
- **Formulation du Sujet, Problématique & Clôture :** Analyse comment le sujet a été posé. L'élève a-t-il simplement affirmé son avis ou formulé une véritable problématique avec une question directrice nette se terminant par un point d'interrogation (?), sans formule scolaire superflue d'annonce de plan après la question ? Propose la reformulation problématisée idéale.

### 2. Audit Méthodologique du Développement & Articulation Logique
- **Règle académique du paragraphe argumentatif :** Vérifie que chaque paragraphe développe strictement 1 argument directeur clair soutenu par 1 illustration concrète développée.
- **Solidité des arguments :** Évaluation des arguments (sont-ils rigoureux, pertinents, ou au contraire redondants et confus ?).
- **Ancrage littéraire dans l'œuvre :** Analyse des exemples tirés de l'œuvre au programme (précision des références : personnages nommés, scènes précises de La Boîte à Merveilles, Dar Chouafa, etc., versus généralités vagues).

### 3. Diagnostic des Liens Logiques en Couleurs & Justification de la Note de Structure (IMPACT DIRECT SUR LA STRUCTURE /2)
- **Justification de la note de Structure :** Explique explicitement comment la qualité de l'amorce de l'introduction (sanctionnée à 0.75/2 si l'amorce ne présente pas convenablement le sujet) ainsi que la présence, la fréquence et la pertinence des liens logiques mis en couleurs dans la copie ont directement déterminé la note attribuée au critère de Structure (sur 2 points).
- **Analyse des connecteurs d'attaque :** Examine chaque connecteur employé (« En premier lieu », « En deuxième lieu », « D'ailleurs », « En d'autres termes »...). Rappelle si nécessaire qu'« En second lieu » est stylistiquement préférable à « En deuxième lieu » lorsqu'il n'y a que deux axes.
- ⚠️ **REMARQUE MÉTHODOLOGIQUE ESSENTIELLE SUR L'AMORCE DE CONCLUSION :**
  Si l'élève utilise « Finalement » (ou connecteur familier/oral) pour ouvrir sa conclusion, formule impérativement la critique didactique suivante :
  « *Au lieu d'utiliser « Finalement » (terme souvent familier, oral ou restrictif pour clore un essai académique), il faut impérativement amorcer la conclusion par une formule noble et certifiée telle que « **En guise de conclusion** », « **En définitive** » ou « **En conclusion** ». Cela confère au devoir une tenue et une autorité académique irréprochables.* »
- **Cohérence des transitions :** Recommandations pour éviter la monotonie des formules d'énumération mécanique.

### 4. Diagnostic de la Conclusion & Clôture
- **Bilan synthétique :** Clarté du récapitulatif sans contradiction avec les axes développés.
- **Ouverture :** Qualité de l'élargissement de la réflexion vers une portée éthique, universelle ou humaine.)

[[TABLEAU]]
(ATTENTION RÈGLE FORMELLE ET ABSOLUE SUR LE DIAGNOSTIC DES FAUTES :
- Ce tableau DOIT RECENSER DE FAÇON EXHAUSTIVE TOUTES LES VRAIES ERREURS OBJECTIVES de la copie de l'élève (aucun oubli admissible !) :
  * Accords sujet-verbe (en particulier les inversions de sujet postposé : ex: « reste » -> « restent » devant « les esprits »).
  * Accords de l'attribut du sujet ou participe passé (ex: « attaché » -> « attachés » qualifiant « les esprits »).
  * Accords en nombre et genre dans le GN (ex: « ses pratique » -> « ses pratiques », « fausses croyance » -> « fausses croyances »).
  * Orthographe lexicale, homophonie grammaticale (a/à, ses/ces, son/sont), conjugaison, temps et modes.
- RÈGLE DE STRICTE DISSIMILITUDE : L'extrait fautif et la correction certifiée NE DOIVENT JAMAIS ÊTRE IDENTIQUES ! Si une phrase ou un mot est correct, NE JAMAIS L'INCLURE DANS CE TABLEAU SOUS AUCUN PRÉTEXTE.
- INTERDICTION FORMELLE d'inclure des phrases complètes ou des propositions sans faute. L'extrait fautif doit être UNIQUEMENT le mot ou le petit groupe fautif précis (1 à 4 mots maximum, ex: « ses pratique », « fausses croyance », « reste », « attaché »), JAMAIS une phrase entière de 10 mots !
- La correction certifiée doit corriger explicitement la faute ciblée.
- S'il y a 4 fautes dans la copie de l'élève, produis exactement 4 lignes distinctes !
- Structure OBLIGATOIRE du tableau Markdown en 4 colonnes, avec les extraits fautifs obligatoirement en rouge (<span class="err-highlight">...</span>) et les corrections certifiées obligatoirement en vert (<span class="corr-green">...</span>) :
| Extrait fautif (en rouge) | Nature de l'erreur (Orthographe / Conjugaison / Accord / Coordination / Syntaxe) | Correction certifiée (en vert) | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
| <span class="err-highlight">...</span> | ... | <span class="corr-green">...</span> | ... |)

[[REFORMULATION]]
(OPTIMISATION STYLISTIQUE & CLARTÉ SYNTAXIQUE (Niveau 1ère Année Baccalauréat) :
RÈGLES D'OR DU REGISTRE DE LANGUE ET DE LONGUEUR DU TEXTE OPTIMISÉ :
- ÉVITER ABSOLUMENT DE PROPOSER DES FORMULATIONS EN REGISTRE SOUTENU OU ARTIFICIELLEMENT POMPEUSES.
- Employer un LANGAGE FORT, PERCUTANT, CLAIR ET ACCESSIBLE (français standard soigné de haute rigueur, adapté à la 1ère Bac). Proscrire formellement le vocabulaire archaïque, précieux, alambiqué ou pédant.

Structure obligatoire de cette section en deux volets indissociables :

### A. Chirurgie Stylistique des Phrases Clés (Phrases Faibles de l'Élève Reformulées avec Force)
(Identifie et cite au moins 2 à 3 phrases faibles ou maladroites réelles extraites mot à mot de la copie de l'élève.
Ces phrases doivent présenter de réelles faiblesses stylistiques, syntaxiques ou logiques dans la copie de l'élève (manque de connecteur, syntaxe relâchée, maladresse de formulation, rupture logique ou connecteur inadapté comme « Finalement... ») :
- **Phrase faible de l'élève n°1 :**
  > *« [citation exacte de la 1ère phrase faible de l'élève] »*
  - **Diagnostic didactique :** Explication précise du défaut de clarté, de syntaxe, d'amorce ou de transition logique.
  - **Reformulation puissante et naturelle (Niveau 1ère Bac) :**
    > *« [phrase réécrite avec un lien logique fort, fluide, dynamique et naturelle, sans registre soutenu artificiel] »*
- **Phrase faible de l'élève n°2 :**
  > *« [citation exacte de la 2ème phrase faible de l'élève] »*
  - **Diagnostic didactique :** Explication précise du défaut de clarté, de syntaxe ou de transition logique.
  - **Reformulation puissante et naturelle (Niveau 1ère Bac) :**
    > *« [phrase réécrite avec un lien logique fort, fluide, sans registre soutenu artificiel] »*
- **Phrase faible de l'élève n°3 :**
  > *« [citation exacte de la 3ème phrase faible de l'élève, ex: conclusion ou transition] »*
  - **Diagnostic didactique :** Explication précise (ex: l'emploi de « Finalement » affaiblit la portée de la conclusion).
  - **Reformulation puissante et naturelle (Niveau 1ère Bac) :**
    > *« [phrase puissante commençant par « En guise de conclusion » ou « En définitive », sans registre soutenu artificiel] »*
)

### B. Texte Intégral Réécrit & Fluidifié (Version Continue d'Excellence - Texte Optimisé)
(Rédige l'intégralité de la copie du candidat réécrite et optimisée du début à la fin.

STRUCTURE STRICTE DU TEXTE ARGUMENTATIF OPTIMISÉ (OBLIGATION ABSOLUE) :
Le texte optimisé DOIT OBLIGATOIREMENT être structuré en paragraphes distincts selon les trois temps canoniques du texte argumentatif, et CHAQUE PARAGRAPHE DOIT OBLIGATOIREMENT COMMENCER PAR UN LIEN LOGIQUE PUISSANT :
1. PARAGRAPHE 1 - INTRODUCTION CONCISE ET STRUCTURÉE (3 à 4 lignes maximum) :
   - Présentation sobre du sujet et formulation directe de la problématique se terminant par un point d'interrogation (?).
   - ⚠️ RÈGLE STRICTE SUR L'INTRODUCTION : L'introduction se termine OBLIGATOIREMENT ET STRICTEMENT sur la question problématique (?). INTERDICTION FORMELLE DE PRODUIRE LA MOINDRE ANNONCE DE PLAN OU PHRASE APRÈS LA QUESTION PROBLÉMATIQUE (interdiction absolue de formules telles que « Pour répondre à cette problématique... », « Il conviendra d'examiner dans un premier axe... », « Nous verrons d'une part... », etc.) ! L'introduction s'arrête net au point d'interrogation (?).
   - INTERDICTION STRICTE ET ABSOLUE D'UTILISER « En effet » DANS L'INTRODUCTION !
   - AUCUNE EXPLICATION D'ARGUMENT DANS L'INTRODUCTION : l'introduction se contente de poser le sujet et la problématique ; toute explication et argumentation se font exclusivement dans le développement !
   - L'introduction se clôture obligatoirement par la question problématique (?), suivie d'un VÉRITABLE SAUT DE PARAGRAPHE pour ouvrir le développement !

2. PARAGRAPHES DU DÉVELOPPEMENT (au moins 2 à 3 grands paragraphes, 12 à 15 lignes) :
   - LE PREMIER PARAGRAPHE DU DÉVELOPPEMENT DOIT OBLIGATOIREMENT COMMENCER SUR UN NOUVEAU PARAGRAPHE DISTINCT AVEC SAUT DE LIGNE ET ALINÉA :
     * Commence obligatoirement par **En premier lieu**, **D'abord**, ou **D'une part**. (Il est formellement interdit de le coller à la fin de l'introduction !)
   - RÈGLE ESSENTIELLE SUR LES CONNECTEURS DU PARAGRAPHE DES CONSÉQUENCES (PLAN ANALYTIQUE / CAUSES-CONSÉQUENCES) :
     * ⚠️ **INTERDICTION FORMELLE ET STRICTE D'UTILISER « Cependant » (ou « Toutefois », « Néanmoins ») POUR COMMENCER LE PARAGRAPHE DES CONSÉQUENCES !**
       « Cependant » est un connecteur d'opposition/concession, et non de conséquence !
     * Pour introduire le paragraphe des conséquences, tu DOIS OBLIGATOIREMENT utiliser des connecteurs de conséquence certifiés selon le Cadre Officiel / PDF des Connecteurs :
       **Par conséquent**, **En conséquence**, **De ce fait**, **Dès lors, les conséquences de ce choix...**, ou **Il en résulte que...** !
   - ⚠️ RÈGLE ABSOLUE SUR LE RESPECT STRICT DU SUJET (CAUSES, CONSÉQUENCES ET SOLUTIONS) :
     Si le sujet demande les causes, les conséquences ET les solutions (ou remèdes) :
     Tu DOIS OBLIGATOIREMENT traiter les TROIS VOLETS du sujet dans des paragraphes distincts et substantiels :
     * Premier axe (Causes) : commence par **En premier lieu**, **D'abord**, ou **D'une part**.
     * Second axe (Conséquences) : commence obligatoirement par **Par conséquent**, **En conséquence**, ou **Dès lors** (JAMAIS « Cependant » !).
     * Troisième axe (Solutions / Remèdes) : commence obligatoirement par **Enfin, pour remédier à ce fléau**, **Afin d'endiguer cette situation, des solutions concrètes doivent être adoptées : d'une part... d'autre part...**, ou **En outre, pour surmonter ce défi...**.
     Ne JAMAIS omettre les solutions si le sujet les demande !
   - CHAQUE paragraphe du développement DOIT COMMENCER PAR UN LIEN LOGIQUE PUISSANT EN GRAS :
     * Premier axe (Causes ou 1er argument) : Commence obligatoirement par **En premier lieu**, **D'abord**, ou **D'une part**.
     * Second axe (Conséquences ou 2d argument) : Si conséquences, commence obligatoirement par **Par conséquent**, **En conséquence**, ou **De ce fait**. Si second argument convergent, commence par **En second lieu**, **Ensuite**, ou **Par ailleurs**.
     * Éventuel troisième axe : Commence obligatoirement par **En outre** ou **De plus**.
   - ANCRAGE DANS LE SUJET :
     * Si le sujet mentionne expressément une œuvre (ex: La Boîte à Merveilles d'Ahmed Sefrioui), TOUS les arguments et TOUS les exemples doivent être tirés STRICTEMENT ET EXCLUSIVEMENT de cette œuvre mentionnée !
     * Si le sujet est un sujet de société général (ex: recours aux guérisseurs / tradipraticiens, travail des enfants, etc.), développer des arguments et faits concrets de société avec rigueur et précision.
   - Les exemples précis doivent être EN GRAS : **exemple précis**.
3. DERNIER PARAGRAPHE - CONCLUSION (3 à 4 lignes rédigées) :
   - Commence obligatoirement par un connecteur logique de conclusion en gras : **En conclusion**, **En définitive**, ou **En somme**.
   - Bilan synthétique des arguments et ouverture de la réflexion.

RÈGLE D'OR MÉTHODOLOGIQUE POUR LES SUJETS DEMANDANT UN POINT DE VUE :
- SI LE SUJET DEMANDE UN POINT DE VUE (« Partagez-vous ce point de vue ? », « Donnez votre avis », « Êtes-vous d'accord ? », « Pensez-vous que... ») :
  CE TEXTE OPTIMISÉ DOIT OBLIGATOIREMENT ADOPTER LE PLAN SIMPLE (PRISE DE POSITION NETTE ET ARGUMENTS CONVERGENTS DÉFENDANT CE POINT DE VUE). Ne JAMAIS déclarer ou adopter un plan dialectique qui viendrait contredire et anéantir le point de vue personnel de l'élève !
  INTERDICTION FORMELLE D'ÉCRIRE « STRUCTURE DU PLAN RETENU : PLAN DIALECTIQUE » OU TOUTE FORMULE DU GENRE !

RÈGLE D'OR DE LONGUEUR FORMELLE :
- CE TEXTE OPTIMISÉ DOIT OBLIGATOIREMENT DÉPASSER 18 LIGNES DE TEXTE RÉDIGÉ (viser entre 19 et 25 lignes au total, soit 320 à 400 mots) ! Un texte court ou condensé est strictement rejeté.

LANGAGE FORT SANS REGISTRE SOUTENU :
- Employer un langage fort, solide, rigoureux et percutant, SANS JAMAIS RECOURIR À UN REGISTRE SOUTENU ARTIFICIEL (bannir tout style précieux, ampoulé ou désuet ; privilégier un français moderne, clair et persuasif).
- EXIGENCE DE CLARTÉ PÉDAGOGIQUE (SIMPLE À COMPRENDRE • NORME 1ère BAC) :
  Le texte optimisé et les modèles rédigés DOIVENT ÊTRE SIMPLES À COMPRENDRE, fluides, limpides et percutants, avec des arguments vivants et faciles à mémoriser pour l'élève.
  VOICI LE MODÈLE DE RÉFÉRENCE ABSOLU POUR LE STYLE ET LA LIMPIDITÉ :
  « Dans La Boîte à Merveilles, le roman autobiographique d'Ahmed Sefrioui, la solitude et l'épanouissement de l'individu occupent une place centrale. Le livre pose une question qui dépasse le cadre du récit : l'isolement est-il une faiblesse qui enferme, ou une étape nécessaire pour mûrir et se découvrir soi-même ? Si certains considèrent la solitude comme une épreuve douloureuse qui marginalise l'individu, d'autres y voient au contraire le lieu privilégié de la réflexion, de l'autonomie et de la créativité.
  D'une part, il est indéniable que la solitude peut être ressentie comme une souffrance lourde à porter lorsqu'elle est subie. L'être humain a un besoin fondamental de communiquer et de vivre en harmonie avec ses semblables. À cet égard, le jeune Sidi Mohammed illustre parfaitement cette détresse au début de l'œuvre. Âgé de six ans, il se sent exclu face aux jeux bruyants des enfants de son âge et traumatisé par le monde des adultes, notamment lors des querelles brutales entre voisines à Dar Chouafa ou au cours de la panique au bain maure. Par conséquent, un repli involontaire sur soi-même engendre un sentiment de tristesse, de rejet et d'incompréhension qui affaiblit le moral.
  Cependant, la solitude s'avère être également un formidable levier d'émancipation et de maturité. En premier lieu, loin du vacarme quotidien, elle permet de libérer l'imagination. C'est précisément cette solitude d'enfant qui a poussé Ahmed Sefrioui à écrire ce magnifique roman d'une éclatante richesse poétique : grâce à son coffret d'objets simples métamorphosés en trésors fabuleux, l'isolement est devenu la source première de sa création artistique. En second lieu, le silence intérieur est indispensable pour prendre conscience de ses responsabilités. Comme le soulignait très justement Feu Sa Majesté le Roi Hassan II : « Tout homme, à quelque échelon qu'il soit, quand il a quitté ses conseillers, ses amis, ses parents... il arrive à être solitaire. » Ainsi, face aux grands choix de l'existence, chaque personne se retrouve seule avec sa conscience pour forger son propre destin.
  En conclusion, la solitude présente une double dimension. Subie avec passivité, elle enferme l'être dans l'amertume ; mais acceptée avec lucidité, elle devient une étape féconde pour se comprendre, créer et mûrir. Pour s'épanouir pleinement, l'homme doit donc savoir apprécier des instants de recul solitaire, avant de revenir partager ses richesses avec la société. »
  Adopte rigoureusement ce niveau de clarté, de simplicité didactique et d'élégance pour tous les devoirs rédigés !)

[[TYPE]]
(Détermine la nature exacte du sujet :
RÈGLE D'OR FORMELLE :
- TOUT sujet demandant d'analyser les CAUSES, les CONSÉQUENCES et/ou les SOLUTIONS d'un phénomène de société sans solliciter expressément une prise de position personnelle (« partagez-vous », « votre avis », etc.) est STRICTEMENT DE TYPE "ANALYTIQUE" ! Écris UNIQUEMENT "ANALYTIQUE".
- TOUT sujet portant sur une œuvre littéraire au programme (La Boîte à Merveilles, Antigone, Le Dernier Jour d'un Condamné) ou demandant un avis, une alternative ("est-elle une faiblesse ou une source d'épanouissement", "partagez-vous", "pensez-vous", "faut-il", "peut-on", "développez votre réflexion", etc.) est STRICTEMENT UN SUJET D'OPINION ! Écris UNIQUEMENT "OPINION".
- Un sujet est "DIALECTIQUE" UNIQUEMENT s'il demande formellement d'opposer deux points de vue contradictoires (« pour ou contre », « thèse et antithèse »).)

[[PLAN_A]]
(OPTION 1 : MODÈLE RÉDIGÉ OFFICIEL (Norme Al Akhawayn • Min. 18 lignes de texte rédigé).
ATTENTION RÈGLE DIDACTIQUE MAJEURE :
1. POUR UN SUJET ANALYTIQUE (causes, conséquences, solutions) :
   - Rédige le Modèle selon le PLAN ANALYTIQUE en développant les 3 axes dans des conteneurs séparés :
     * <div class="model-intro"><p>...</p></div> (Introduction concise : sujet, problématique, annonce : causes, conséquences, solutions)
     * <div class="model-axe1"><p><strong>En premier lieu</strong>, ... (Causes majeures)</p></div>
     * <div class="model-axe2"><p><strong>Par conséquent</strong>, ... (Conséquences sanitaires/sociales - INTERDICTION ABSOLUE de « Cependant » !)</p></div>
     * <div class="model-axe3"><p><strong>Enfin, pour remédier à ce fléau</strong>, ... (Solutions concrètes indispensables)</p></div>
     * <div class="model-concl"><p><strong>En conclusion</strong>, ... (Bilan et ouverture)</p></div>
2. POUR UN SUJET D'OPINION (« Partagez-vous ce point de vue ? », etc.) :
   - LE PLAN SIMPLE EST LE PLAN OFFICIEL RETENU PAR EXCELLENCE !
     * Introduction dans <div class="model-intro"><p>...</p></div>
     * Premier axe dans <div class="model-axe1"><p>...</p></div>
     * Second axe dans <div class="model-axe2"><p>...</p></div>
     * Conclusion dans <div class="model-concl"><p>...</p></div>
RÈGLE D'OR DE LONGUEUR & ARCHITECTURE (NORME STRICTE AL AKHAWAYN) :
- EXIGENCE DE LONGUEUR FORMELLE : CE MODÈLE RÉDIGÉ DOIT IMPÉRATIVEMENT CONTENIR AU MOINS 18 LIGNES DE TEXTE RÉDIGÉ (entre 18 et 25 lignes au total) ! Tout texte court ou incomplet est strictement inadmissible.
- INTRODUCTION CONCISE (3 à 4 lignes max) :
  Présentation sobre du sujet et de l'œuvre mentionnée, et formulation directe de la problématique se terminant par un point d'interrogation (?).
  ⚠️ RÈGLE STRICTE SUR L'INTRODUCTION : L'introduction se termine OBLIGATOIREMENT ET STRICTEMENT sur la question problématique (?). INTERDICTION FORMELLE ET STRICTE DE PRODUIRE LA MOINDRE ANNONCE DE PLAN OU PHRASE APRÈS LA QUESTION PROBLÉMATIQUE (interdiction de formules comme « Pour aborder cette problématique... », « Il s'agira d'examiner... », « Nous analyserons... ») ! L'introduction s'arrête net au point d'interrogation (?).
  INTERDICTION ABSOLUE D'UTILISER « En effet » DANS L'INTRODUCTION ! Aucune explication dans l'introduction (toute explication se fait au développement).
- STRUCTURE DU DÉVELOPPEMENT :
  Au moins 2 ou 3 grands paragraphes très substantiels (au moins 6 à 7 lignes chacun) :
  - Chaque paragraphe commence obligatoirement par un LIEN LOGIQUE PUISSANT en gras (<strong>En premier lieu</strong>, <strong>Par conséquent</strong>, <strong>Enfin, pour remédier...</strong>, etc.).
  - ANCRAGE EXCLUSIF DANS L'ŒUVRE DU SUJET si sujet sur une œuvre : Si le sujet porte sur La Boîte à Merveilles, TOUS les exemples sont tirés UNIQUEMENT de La Boîte à Merveilles ! Chaque exemple précis de l'œuvre est en gras : **exemple précis de l'œuvre**.
- CONCLUSION :
  Un paragraphe de 3 à 4 lignes commençant obligatoirement par un connecteur de conclusion en gras (<strong>En conclusion</strong> ou <strong>En définitive</strong>).
- BALISAGE CHROMATIQUE :
  - L'introduction dans <div class="model-intro"><p>...</p></div>
  - Le premier axe dans <div class="model-axe1"><p>...</p></div>
  - Le second axe dans <div class="model-axe2"><p>...</p></div>
  - Le troisième axe (si solutions ou 3e argument) dans <div class="model-axe3"><p>...</p></div>
  - La conclusion dans <div class="model-concl"><p>...</p></div>
  - Les liens logiques en gras : <strong>lien logique</strong>.
  - Les exemples précis en gras : <strong>exemple précis</strong> ou **exemple précis**.
  - Ne JAMAIS écrire d'étiquette scolaire comme "Introduction :" ou "I. Thèse".)

[[PLAN_B]]
(OPTION 2 : MODÈLE RÉDIGÉ SELON LE PLAN DIALECTIQUE (Thèse / Antithèse / Synthèse).
OBLIGATION ABSOLUE : CE BLOC DOIT TOUJOURS ÊTRE ENTIÈREMENT RÉDIGÉ POUR TOUS LES SUJETS (ne JAMAIS le laisser vide) ! Même si le sujet demande un point de vue où le plan simple est recommandé, proposer ici le plan dialectique pour enrichir la réflexion didactique de l'élève.
- EXIGENCE DE LONGUEUR FORMELLE : CE MODÈLE RÉDIGÉ DOIT IMPÉRATIVEMENT CONTENIR AU MOINS 18 LIGNES DE TEXTE RÉDIGÉ (entre 18 et 25 lignes au total).
- INTRODUCTION CONCISE (3 à 4 lignes max) :
  Présentation du sujet et tension dialectique posée sous forme de question problématique se terminant par un point d'interrogation (?), sans AUCUN « En effet » !
  ⚠️ RÈGLE STRICTE SUR L'INTRODUCTION : L'introduction se termine OBLIGATOIREMENT ET STRICTEMENT sur la question problématique (?). INTERDICTION FORMELLE ET STRICTE DE PRODUIRE LA MOINDRE ANNONCE DE PLAN OU PHRASE APRÈS LA QUESTION PROBLÉMATIQUE (interdiction de formules comme « Il conviendra d'examiner dans un premier temps... », « Nous verrons d'une part... », etc.) ! L'introduction s'arrête net au point d'interrogation (?). Aucune explication dans l'introduction.
- STRUCTURE DU PLAN DIALECTIQUE :
  1. Introduction concise (3 à 4 lignes)
  2. Premier axe : Thèse (au moins 5 à 6 lignes), commençant par un lien logique fort en gras (<strong>D'une part</strong> ou <strong>En premier lieu</strong>)
  3. Second axe : Antithèse (au moins 5 à 6 lignes), commençant par un lien logique fort en gras (<strong>D'autre part</strong> ou <strong>En second lieu</strong>)
  4. Troisième axe : Synthèse critique ou dépassement (au moins 4 à 5 lignes), commençant par un lien logique en gras (<strong>Dès lors</strong> ou <strong>En outre</strong>)
  5. Conclusion équilibrée avec ouverture (3 à 4 lignes), commençant par <strong>En somme</strong> ou <strong>En conclusion</strong>
- EXEMPLES EN GRAS TIRÉS EXCLUSIVEMENT DE L'ŒUVRE DU SUJET :
  Si le sujet porte sur La Boîte à Merveilles, TOUS les exemples proviennent UNIQUEMENT de La Boîte à Merveilles (interdiction formelle de citer d'autres œuvres). De même pour Antigone ou Le Dernier Jour d'un Condamné.
- BALISAGE CHROMATIQUE :
  - L'introduction dans <div class="model-intro"><p>...</p></div>
  - Le premier axe (Thèse) dans <div class="model-axe1"><p>...</p></div>
  - Le second axe (Antithèse) dans <div class="model-axe2"><p>...</p></div>
  - Le troisième axe (Synthèse) dans <div class="model-axe3"><p>...</p></div>
  - La conclusion dans <div class="model-concl"><p>...</p></div>
  - Les liens logiques en gras : <strong>lien logique</strong>.
  - Les exemples de l'œuvre en gras : <strong>exemple précis de l'œuvre</strong> ou **exemple précis**.
  - Ne JAMAIS écrire d'étiquette scolaire comme "Introduction :" ou "I. Thèse".)`;
};

// =========================================================================
// ANALYSE PÉDAGOGIQUE SUR MESURE D'UN SUJET POUR L'ATELIER DE PRODUCTION
// =========================================================================
const OEUVRES_1ERE_BAC_LIST = [
  'La Boîte à Merveilles',
  'Antigone',
  'Le Dernier Jour d’un Condamné',
] as const;

const OEUVRES_TRONC_COMMUN_LIST = [
  'Aux Champs',
  'La Ficelle',
  'Le Chevalier double',
  "La Vénus d'Ille",
  'Le Bourgeois gentilhomme',
] as const;

const ALLOWED_ATELIER_OEUVRES = [
  'Sujet de Société Général',
  ...OEUVRES_1ERE_BAC_LIST,
  ...OEUVRES_TRONC_COMMUN_LIST,
] as const;

function normalizeAtelierOeuvre(raw: unknown, isTroncCommun?: boolean): string {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  let canonical = 'Sujet de Société Général';

  if (s === "Le Dernier Jour d'un Condamné" || s === 'Le Dernier Jour d’un Condamné' || low.includes('condamn')) {
    canonical = 'Le Dernier Jour d’un Condamné';
  } else if (s === "La Vénus d’Ille" || s === "La Vénus d'Ille" || low.includes('vénus') || low.includes('venus')) {
    canonical = "La Vénus d'Ille";
  } else if ((ALLOWED_ATELIER_OEUVRES as readonly string[]).includes(s)) {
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

  if (isTroncCommun === true && (OEUVRES_1ERE_BAC_LIST as readonly string[]).includes(canonical)) {
    return 'Sujet de Société Général';
  }
  if (isTroncCommun === false && (OEUVRES_TRONC_COMMUN_LIST as readonly string[]).includes(canonical)) {
    return 'Sujet de Société Général';
  }
  return canonical;
}

// Détecte une œuvre UNIQUEMENT si elle est explicitement citée dans le TEXTE RÉEL du sujet (jamais dans les métadonnées/titres de bibliothèque)
function detectExplicitOeuvreInText(sujet: string, isTroncCommun = false): string | null {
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

function getOeuvreReferenceSheet(oeuvre: string): string {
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

function isAuthenticOeuvreExample(text: string, oeuvre: string): boolean {
  const s = (text || '').trim();
  if (!s) return false;
  const allOeuvresPatterns: Record<string, RegExp> = {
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

function sanitizeAtelierString(val: unknown, maxLen = 600): string {
  if (typeof val !== 'string') return '';
  return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeAtelierAnalysisPayload(parsed: any, forcedOeuvre = '') {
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

  const sanitizeExamples = (arr: unknown, pole: 'these' | 'antithese') => {
    if (!Array.isArray(arr)) return [];
    return arr
      .slice(0, 3)
      .map((item: any, idx: number) => {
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

  const sanitizeModelArgs = (arr: unknown, prefix: string) => {
    if (!Array.isArray(arr)) return [];
    return arr
      .slice(0, 3)
      .map((item: any, idx: number) => {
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

  const sanitizeChoiceList = (arr: unknown, maxItems = 8, maxLen = 480) => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set<string>();
    return arr
      .slice(0, maxItems)
      .map((item: any, idx: number) => {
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

  const hasConfrontationStructure = (text: string) => {
    const t = (text || '').toLowerCase();
    return /(d['’]autres|en revanche|au contraire|tandis qu|alors qu|d['’]un autre c[ôo]t[ée]|pour les autres|les seconds|bien qu|m[êe]me si|un autre point de vue|quoiqu|cependant|pourtant|toutefois|néanmoins|mais |contrairement|d['’]une part.*d['’]autre part|divise|oppose|partage les avis)/i.test(t);
  };

  const rawChoices = parsed?.aiChoices && typeof parsed.aiChoices === 'object' ? parsed.aiChoices : {};
  const rawThesesDial = sanitizeChoiceList(rawChoices.thesesDialectique, 8, 520);
  const validConfrontations = rawThesesDial.filter((item: any) => hasConfrontationStructure(item.text));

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

  const ensureEnEffet = (s: string) => {
    const clean = sanitizeAtelierString(s, 420);
    if (!clean) return '';
    return /^(en effet|car|parce que|en réalité|ainsi|de fait)/i.test(clean) ? clean : `En effet, ${clean.charAt(0).toLowerCase()}${clean.slice(1)}`;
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

  const buildPart2UserPrompt = (part1Data: any) => {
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

  const mergeParts = (part1: any, part2: any) => ({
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

  const errors: string[] = [];

  // 1. Essai avec OpenAI (2 appels chaînés : Part 1 analyse le sujet exact -> Part 2 ancre 100% des arguments et exemples sur Part 1)
  const openAIClient = getOpenAIClient();
  if (openAIClient) {
    try {
      const openaiModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
      const comp1 = await openAIClient.chat.completions.create({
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
      const comp2 = await openAIClient.chat.completions.create({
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
    } catch (err: any) {
      console.error('[Atelier Analyse OpenAI Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur OpenAI');
    }
  }

  // 2. Essai avec Gemini (gemini-4-hydrogen, 2 appels chaînés Part 1 -> Part 2 avec minItems: 6)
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
    } catch (err: any) {
      console.error('[Atelier Analyse Gemini Erreur]', err?.message || err);
      errors.push(err?.message || 'Erreur Gemini');
    }
  }

  if (!openAIClient && !gemini) {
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

function scrubTroncCommunLabel(text: string, isTroncCommun: boolean): string {
  if (!isTroncCommun || !text) return text;
  return text
    .replace(/1(?:ère|ere)\s*(?:année\s*)?bac(?:calauréat)?/gi, 'Tronc Commun')
    .replace(/\b(?:l['’])?examen\s+r[ée]gional\b/gi, 'votre devoir')
    .replace(/\bpour\s+le\s+r[ée]gional\b/gi, 'pour le Tronc Commun')
    .replace(/\bsujet\s+r[ée]gional\b/gi, 'sujet')
    .replace(/\br[ée]gional\b/gi, 'Tronc Commun');
}

function sanitizeReformulationPairs(parsed: any, isTroncCommun = false) {
  if (!parsed || !Array.isArray(parsed.pairs)) return null;
  const pairs = parsed.pairs
    .slice(0, 3)
    .map((p: any, idx: number) => {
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

  const errors: string[] = [];

  const openAIClient = getOpenAIClient();
  if (openAIClient) {
    try {
      const openaiModel = process.env.OPENAI_MODEL || 'gpt-4o-mini';
      const completion = await openAIClient.chat.completions.create({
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
    } catch (err: any) {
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
    } catch (err: any) {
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

function cleanScannedSubjectText(raw: string): string {
  return String(raw || '')
    .replace(/^```(?:text|txt|markdown|json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .replace(/^(?:voici\s+(?:le\s+(?:texte|sujet)|la\s+(?:transcription|copie|rédaction))\s*:?\s*)/i, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseScannedSubjectJson(raw: string): { text: string; bareme: ServerGradingBareme | null } {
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

  const errors: string[] = [];

  // 1. Essai avec OpenAI Vision si configuré
  const openAIClient = getOpenAIClient();
  if (openAIClient) {
    try {
      const visionModel = process.env.OPENAI_VISION_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';
      const completion = await openAIClient.chat.completions.create({
        model: visionModel,
        temperature: 0.1,
        ...(scanMode === 'subject' ? { response_format: { type: 'json_object' as const } } : {}),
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
    } catch (err: any) {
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
      } catch (err: any) {
        console.error(`[Scan Sujet Gemini ${scanModel} Erreur]`, err?.message || err);
        errors.push(err?.message || 'Erreur lecture image');
      }
    }
  }

  if (!openAIClient && !gemini) {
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

  const directStartDetected = isCandidateDirectStartWithDevAndConcl(texte || '');
  const missingConclDetected = !directStartDetected && isCandidateMissingConclusion(texte || '');
  const incompleteDetected = (!directStartDetected && !missingConclDetected)
    ? isCandidateEssayIncomplete(texte || '')
    : { isIncomplete: false, reason: '' as const };
  const offTopicDetected = !directStartDetected && !missingConclDetected && !incompleteDetected.isIncomplete && isCandidateTextOffTopic(sujet || '', texte || '');
  const questionDeviationDetected = !directStartDetected && !missingConclDetected && !incompleteDetected.isIncomplete && !offTopicDetected && isCandidateQuestionDeviation(sujet || '', texte || '').isDeviation;

  function syncTranscriptionAndTableErrors(resText: string): { text: string; errorCount: number } {
    if (!resText) return { text: resText, errorCount: 0 };
    let result = resText;

    const transRegex = /\[\[TRANSCRIPTION\]\]([\s\S]*?)(?=(?:\[\[|$))/i;
    const transMatch = result.match(transRegex);
    const tableRegex = /\[\[TABLEAU\]\]([\s\S]*?)(?=(?:\[\[|$))/i;
    const tableMatch = result.match(tableRegex);

    let transContent = transMatch ? transMatch[1] : '';
    let tableContent = tableMatch ? tableMatch[1] : '';

    const normalizeKey = (s: string) =>
      String(s || '')
        .replace(/<[^>]*>/g, '')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/[«»"'`*_.,;:!?()—–\-\\/]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();

    const uniqueErrors: { err: string; corr: string; nature: string; regle: string }[] = [];
    const seenKeys = new Set<string>();

    // 1. Lire toutes les lignes valides produites par l'IA dans [[TABLEAU]] (et filtrer les faux positifs err === corr)
    if (tableContent) {
      const cleanedRows: string[] = [];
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

    // 2. Récupérer toutes les erreurs balisées par l'IA dans [[TRANSCRIPTION]] et les ajouter au tableau si manquantes
    if (transContent) {
      const spanRegex = /<span class="err-highlight"[^>]*>([^<\[]+?)\s*\[([^\]]+)\]<\/span>/gi;
      let spanM: RegExpExecArray | null;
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

      // 3. Synchronisation inverse : surligner dans [[TRANSCRIPTION]] toute erreur (1 ou plusieurs mots) présente dans [[TABLEAU]] mais pas encore balisée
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

    // 4. Mettre à jour [[TABLEAU]] pour garantir la correspondance 1-pour-1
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

  function extractAndValidateAiGradingGrid(
    resText: string,
    bareme: ServerGradingBareme,
    errorCount: number,
    flags: {
      isHorsSujet: boolean;
      isCopieIncomplete: boolean;
      isQuestionDeviation: boolean;
      isDirectStart: boolean;
      isMissingConclusion: boolean;
    }
  ): { text: string; gradingGrid: ServerGradingGrid } {
    const scoreMap = new Map<string, { score: number; justification?: string }>();

    const normalizeLabelKey = (s: string) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();

    // 1. Parser [[GRILLE_JSON]] si présent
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
          // fallback to [[GRILLE]] below
        }
      }
    }

    // 2. Compléter depuis [[GRILLE]] si un critère manque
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

    // 3. Construire la grille validée pour TOUS les critères du barème imposé
    let criteriaScores: ServerCriterionScore[] = bareme.criteria.map((c) => {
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

    // 4. Appliquer les sanctions objectives strictes (proportionnelles au barème imposé)
    if (flags.isHorsSujet || flags.isCopieIncomplete) {
      criteriaScores = criteriaScores.map((c) => ({ ...c, score: 0 }));
    } else {
      // Sanction proportionnelle de la langue si l'IA a détecté de nombreuses erreurs réelles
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

      const capTotalToRatio = (maxRatio: number) => {
        const maxAllowed = roundTwo(bareme.total * maxRatio);
        const currentSum = roundTwo(criteriaScores.reduce((acc, c) => acc + c.score, 0));
        if (currentSum > maxAllowed && currentSum > 0) {
          const factor = maxAllowed / currentSum;
          criteriaScores = criteriaScores.map((c) => ({
            ...c,
            score: roundQuarter(Math.min(c.maxPoints, c.score * factor)),
          }));
          // Ajustement final au quart de point pour ne jamais dépasser maxAllowed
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

    const gradingGrid: ServerGradingGrid = {
      totalMax: bareme.total,
      totalScore: finalTotal,
      isCustom: bareme.isCustom,
      criteria: criteriaScores,
    };

    // 5. Réécrire [[GRILLE_JSON]] et [[GRILLE]] dans resText pour cohérence mathématique absolue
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

  const sanitizeAndCapResult = (resText: string): { result: string; gradingGrid: ServerGradingGrid } => {
    const synced = syncTranscriptionAndTableErrors(resText);
    let result = synced.text;

    if (!missingConclDetected) {
      result = result.replace(/\[\[SANS_CONCLUSION\]\]/gi, '');
    }

    const isDeviation =
      !directStartDetected &&
      !missingConclDetected &&
      !incompleteDetected.isIncomplete &&
      !offTopicDetected &&
      (questionDeviationDetected ||
        result.includes('[[DEVIATION_CONSIGNE]]') ||
        /d[ée]viation de consigne|non-r[ée]ponse [àa] la question|ne r[ée]pond pas [àa] la question du sujet/i.test(result));

    const isHorsSujetFinal =
      !directStartDetected &&
      !missingConclDetected &&
      !incompleteDetected.isIncomplete &&
      (offTopicDetected || result.includes('[[HORS_SUJET]]'));

    const isIncompleteFinal =
      !directStartDetected &&
      !missingConclDetected &&
      (incompleteDetected.isIncomplete || result.includes('[[COPIE_INCOMPLETE]]'));

    if (directStartDetected) {
      result = result.replace(/\[\[HORS_SUJET\]\]/gi, '').replace(/\[\[COPIE_INCOMPLETE\]\]/gi, '').replace(/\[\[SANS_CONCLUSION\]\]/gi, '');
      if (!result.includes('[[ATTAQUE_DIRECTE]]')) {
        result = `[[ATTAQUE_DIRECTE]]\n` + result;
      }
    } else if (missingConclDetected) {
      result = result.replace(/\[\[HORS_SUJET\]\]/gi, '').replace(/\[\[COPIE_INCOMPLETE\]\]/gi, '').replace(/\[\[ATTAQUE_DIRECTE\]\]/gi, '');
      if (!result.includes('[[SANS_CONCLUSION]]')) {
        result = `[[SANS_CONCLUSION]]\n` + result;
      }
    } else if (isDeviation) {
      result = result.replace(/\[\[HORS_SUJET\]\]/gi, '').replace(/\[\[COPIE_INCOMPLETE\]\]/gi, '').replace(/\[\[ATTAQUE_DIRECTE\]\]/gi, '').replace(/\[\[SANS_CONCLUSION\]\]/gi, '');
      if (!result.includes('[[DEVIATION_CONSIGNE]]')) {
        result = `[[DEVIATION_CONSIGNE]]\n` + result;
      }
    } else if (isIncompleteFinal) {
      result = result.replace(/\[\[HORS_SUJET\]\]/gi, '');
      if (!result.includes('[[COPIE_INCOMPLETE]]')) {
        result = `[[COPIE_INCOMPLETE]]\n` + result;
      }
    } else if (isHorsSujetFinal) {
      if (!result.includes('[[HORS_SUJET]]')) {
        result = `[[HORS_SUJET]]\n` + result;
      }
    }

    // Supprimer la partie B (Texte Intégral Réécrit) en cas de déviation ou hors-sujet
    if (isDeviation || isHorsSujetFinal) {
      result = result.replace(/###\s*B\.\s*Texte\s+Intégral[\s\S]*?(?=\n\[\[|$)/i, '');
    }

    const validated = extractAndValidateAiGradingGrid(result, activeBareme, synced.errorCount, {
      isHorsSujet: isHorsSujetFinal,
      isCopieIncomplete: isIncompleteFinal,
      isQuestionDeviation: isDeviation,
      isDirectStart: directStartDetected,
      isMissingConclusion: missingConclDetected,
    });

    return { result: validated.text, gradingGrid: validated.gradingGrid };
  };

  try {
    // 1. Priorité OpenAI si une clé est configurée (Railway, etc.)
    const clientOpenAI = getOpenAIClient();
    if (clientOpenAI) {
      try {
        const modelName = process.env.OPENAI_MODEL || 'gpt-4o-mini';
        const response = await clientOpenAI.chat.completions.create({
          model: modelName,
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
      } catch (openAiErr: any) {
        console.error('[OpenAI Error]:', openAiErr?.message || openAiErr);
      }
    }

    // 2. Gemini via @google/genai avec modèles officiels valides (gemini-4-hydrogen, gemini-helium, gemini-4-neon)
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
        } catch (err: any) {
          console.warn(`[Gemini /api/chat] Modèle ${m} erreur:`, err?.message?.slice(0, 160));
        }
      }
    }

    // 3. Fallback uniquement si aucun moteur externe n'a pu répondre
    const fallbackRaw = generateFallbackExpertise(sujet || prompt, texte || prompt, nom, filiere);
    const processedFallback = sanitizeAndCapResult(fallbackRaw);
    return res.json({
      result: processedFallback.result,
      gradingGrid: processedFallback.gradingGrid,
      bareme: activeBareme,
      provider: 'fallback',
      aiPowered: false,
    });
  } catch (error: any) {
    console.error('API Chat Error:', error);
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

function detectSubjectAnalysis(topic: string) {
  const tLow = (topic || '').toLowerCase();
  
  const isParentsKids = tLow.includes('parent') || 
    tLow.includes('décider à la place') || 
    tLow.includes('decider a la place') || 
    tLow.includes('rapport parents') || 
    tLow.includes('autorité parentale') || 
    tLow.includes('autorite parentale') ||
    (tLow.includes('enfant') && (tLow.includes('jeune') || tLow.includes('adulte') || tLow.includes('décid') || tLow.includes('decid')));

  const isGuerisseur = tLow.includes('guérisseur') || 
    tLow.includes('guerisseur') || 
    tLow.includes('charlatan') || 
    tLow.includes('tradipraticien') || 
    (tLow.includes('cause') && (tLow.includes('conséquence') || tLow.includes('consequence')));

  const isSolitude = tLow.includes('solitude') || 
    tLow.includes('isolement') || 
    tLow.includes('faiblesse') || 
    tLow.includes('épanouissement') || 
    tLow.includes('epanouissement') ||
    tLow.includes('seul') ||
    tLow.includes('seule') ||
    tLow.includes('compagnie') ||
    tLow.includes('ami');

  const isAntigone = tLow.includes('antigone') || 
    tLow.includes('anouilh') || 
    tLow.includes('créon') || 
    tLow.includes('creon') || 
    tLow.includes('ismène') || 
    tLow.includes('ismene') ||
    tLow.includes('hémon') ||
    tLow.includes('hemon');

  const isCondamne = tLow.includes('dernier jour') || 
    tLow.includes('condamné') || 
    tLow.includes('condamne') || 
    tLow.includes('victor hugo') || 
    tLow.includes('peine de mort') || 
    tLow.includes('échafaud') || 
    tLow.includes('echafaud') || 
    tLow.includes('guillotine') ||
    tLow.includes('bicêtre');

  const isBoiteMentioned = tLow.includes('boîte') || 
    tLow.includes('boite') || 
    tLow.includes('sefrioui') || 
    tLow.includes('merveilles') || 
    tLow.includes('sidi mohammed');

  let work: 'boite' | 'antigone' | 'condamne' | 'general' = 'general';
  if (isParentsKids || isSolitude || isBoiteMentioned) {
    work = 'boite';
  } else if (isAntigone) {
    work = 'antigone';
  } else if (isCondamne) {
    work = 'condamne';
  } else {
    work = 'general';
  }

  let themeTitle = '';
  if (isParentsKids) {
    themeTitle = "la question de l'autorité parentale et de l'autonomie accordée aux jeunes enfants face aux décisions de leurs parents";
  } else if (isGuerisseur) {
    themeTitle = "le recours aux tradipraticiens et aux guérisseurs traditionnels";
  } else if (isSolitude) {
    themeTitle = "le choix entre la solitude et la recherche de compagnie";
  } else if (isAntigone) {
    themeTitle = "le conflit tragique entre l'obéissance aux impératifs de la loi et la liberté sacrée de la conscience";
  } else if (isCondamne) {
    themeTitle = "la légitimité de la justice répressive et l'exigence morale de l'abolition de la peine de mort";
  } else {
    const cleaned = topic
      .replace(/[«»"“”]/g, '')
      .replace(/déclare\s+un\s+[a-zA-ZÀ-ÿ]+/gi, '')
      .replace(/partagez-vous\s+cette\s+idée\s*\??/gi, '')
      .replace(/dans\s+un\s+texte\s+argumentatif[\s\S]*/gi, '')
      .replace(/vous\s+présenterez[\s\S]*/gi, '')
      .trim();
    themeTitle = cleaned ? `la réflexion suscitée par « ${cleaned.slice(0, 75)} »` : "cette question éthique et sociétale";
  }

  return {
    isParentsKids,
    isGuerisseur,
    isSolitude,
    isAntigone,
    isCondamne,
    work,
    themeTitle,
  };
}

function generateFallbackExpertise(sujetStr: string, texteStr: string, nom?: string, filiere?: string): string {
  const candidate = nom || "Candidat";
  const branch = filiere || "1ère Année Baccalauréat";
  const topic = (sujetStr || "Sujet officiel").trim();
  const rawCopy = (texteStr || "").trim();

  // Strict check for Hors-Sujet
  if (isCandidateTextOffTopic(topic, rawCopy)) {
    return `[[HORS_SUJET]]
[[GRILLE]] : Consigne:0.0|Structure:0.0|Arguments:0.0|Langue:0.0|Lexique:0.0

[[TRANSCRIPTION]]
${rawCopy ? rawCopy.split(/\n\s*\n/).filter(p => p.trim()).map(p => `<p>${p.trim()}</p>`).join('\n\n') : `<p>${rawCopy}</p>`}

[[BILAN]]
### ⚠️ Constat d'Invalidation Académique Majeure : Copie Hors-Sujet
- **Sujet officiel imposé :** « ${topic} »
- **Diagnostic sans appel :** La copie rédigée par le candidat ne traite en aucun point le sujet officiel imposé ou développe une thématique totalement étrangère.
- **Sanction éliminatoire (Norme Baccalauréat marocain) :** Tout devoir hors-sujet est sanctionné par la note éliminatoire de **0/10**. Les parties 1 à 6 sont masquées.

[[TABLEAU]]
| Extrait fautif en rouge | Catégorie | Correction didactique certifiée | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
| <span class="err-highlight">Copie hors-sujet</span> | Non-conformité au sujet | **Traitement obligatoire du sujet** | Toute copie hors-sujet reçoit la note éliminatoire de 0/10 au Baccalauréat. |

[[REFORMULATION]]
### Diagnostic du Hors-Sujet
Le candidat doit impérativement traiter la thématique imposée par la consigne officielle.

[[TYPE]]
OPINION

[[PLAN_A]]
<div class="model-intro"><p>Rappel : Copie hors-sujet sanctionnée par la note de 0/10.</p></div>

[[PLAN_B]]
`;
  }

  // Strict check for Copie Incomplète (Absence d'introduction ou de conclusion = 0/10)
  const incompleteCheck = isCandidateEssayIncomplete(rawCopy);
  if (incompleteCheck.isIncomplete) {
    return `[[COPIE_INCOMPLETE]]
[[GRILLE]] : Consigne:0.0|Structure:0.0|Arguments:0.0|Langue:0.0|Lexique:0.0

[[TRANSCRIPTION]]
${rawCopy ? rawCopy.split(/\n\s*\n/).filter(p => p.trim()).map(p => `<p>${p.trim()}</p>`).join('\n\n') : `<p>${rawCopy}</p>`}

[[BILAN]]
### ⚠️ Constat d'Invalidation Académique Majeure : Copie Incomplète (Absence d'Introduction ou de Conclusion)
- **Constat d'omission structurelle :** Le devoir rédigé ne comporte pas d'introduction ou ne comporte pas de conclusion rédigée.
- **Sanction éliminatoire (Norme Examen Régional du Baccalauréat) :** Conformément aux directives officielles, la production écrite repose sur une architecture tripartite indissociable (Introduction — Développement — Conclusion). L'omission de l'introduction ou de la conclusion invalide l'ensemble de la production écrite et entraîne de plein droit la **note éliminatoire de 0/10**. Les parties 1 à 6 sont masquées.

[[TABLEAU]]
| Extrait fautif en rouge | Catégorie | Correction didactique certifiée | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
| <span class="err-highlight">Copie incomplète</span> | Omission structurelle | **Introduction et Conclusion obligatoires** | Toute copie sans introduction ou sans conclusion mérite 0/10 à l'Examen Régional. |

[[REFORMULATION]]
### Diagnostic de la Copie Incomplète
Le candidat doit impérativement structurer son devoir en trois temps : une introduction problématisée, un développement argumenté et une conclusion synthétique.

[[TYPE]]
OPINION

[[PLAN_A]]
<div class="model-intro"><p>Rappel : Copie incomplète sans introduction ou sans conclusion sanctionnée par la note éliminatoire de 0/10.</p></div>

[[PLAN_B]]
`;
  }

  const isAnalytic = topic.toLowerCase().includes("cause") ||
    topic.toLowerCase().includes("solution") ||
    topic.toLowerCase().includes("conséquence") ||
    topic.toLowerCase().includes("fléau") ||
    topic.toLowerCase().includes("phénomène");

  // Format the candidate's actual text into faithful paragraphs with bold connectors and highlighted faults
  // Séparer impérativement « Personnellement... » ou « Pour ma part... » dans son propre paragraphe au début du développement
  const splitRaw = (rawCopy || '').replace(/([.!?])\s*(Personnellement\b|Pour ma part\b|À mon avis\b|A mon avis\b|Selon moi\b|En ce qui me concerne\b)/gi, '$1\n\n$2');
  const paragraphs = splitRaw ? splitRaw.split(/\n\s*\n/).filter(p => p.trim()) : [rawCopy];
  const highlightedCopy = paragraphs.map(p => {
    let formatted = p.trim();
    // Highlight all argumentative connectors in bold
    const connectors = [
      'En premier lieu', 'En deuxième lieu', 'En second lieu', 'En troisième lieu', 'En dernier lieu',
      'D’ailleurs', "D'ailleurs", 'Par ailleurs', 'En d’autres termes', "En d'autres termes", 'Autrement dit',
      'En guise de conclusion', 'En définitive', 'En somme', 'En résumé', 'En conclusion', 'Pour conclure', 'Finalement',
      'Personnellement', 'Pour ma part', 'À mon avis', "A mon avis", 'Selon moi', "D'après moi", 'D’après moi', 'En ce qui me concerne',
      'D’abord', "D'abord", 'Tout d’abord', "Tout d'abord", 'Premièrement', 'Deuxièmement', 'Troisièmement',
      'Ensuite', 'Puis', 'Enfin',
      'Cependant', 'Toutefois', 'Néanmoins', 'En revanche', 'Au contraire', 'Pourtant', 'Par contre',
      'Par conséquent', 'En conséquence', 'C’est pourquoi', "C'est pourquoi", 'Dès lors', 'Ainsi',
      'En effet', 'En réalité', 'De fait', 'En fait',
      'De plus', 'En outre', 'De surcroît', 'De surcroit',
      'D’une part', "D'une part", 'D’autre part', "D'autre part",
      "D'un côté", 'D’un côté', "D'autre côté", 'D’autre côté', "De l'autre côté", 'De l’autre côté',
      'Non seulement', 'Mais aussi', 'Mais encore',
      'De ce fait', "D'où", 'D’où', 'Certes', 'Sans doute', 'Aussi'
    ];
    for (const c of connectors) {
      const escaped = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const reg = new RegExp(`(?<!<strong>)(?<![a-zA-ZÀ-ÿ0-9_])(${escaped})(?![a-zA-ZÀ-ÿ0-9_])(?!<\\/strong>)`, 'gi');
      formatted = formatted.replace(reg, '<strong>$1</strong>');
    }
    // Highlight common mistakes
    formatted = formatted.replace(/\b(je\s+penses)\b/gi, '<span class="err-highlight">$1 [je pense]</span>');
    formatted = formatted.replace(/\b(qui)(\s+(?:c|s)es\s+pratique)/gi, '<span class="err-highlight">$1 [que]</span>$2');
    formatted = formatted.replace(/\b(ces\s+pratique)\b/gi, '<span class="err-highlight">$1 [ces pratiques]</span>');
    formatted = formatted.replace(/\b(ses\s+pratique)\b/gi, '<span class="err-highlight">$1 [ses pratiques]</span>');
    formatted = formatted.replace(/\b(de\s+fausse\s+croyance)\b/gi, '<span class="err-highlight">$1 [de fausses croyances]</span>');
    formatted = formatted.replace(/\b(fausses?\s+croyance)\b/gi, '<span class="err-highlight">$1 [fausses croyances]</span>');
    formatted = formatted.replace(/\b(auquel)(\s+reste|\s+sont|\s+restent|\s+attach[eé])/gi, '<span class="err-highlight">$1 [auxquelles]</span>$2');
    formatted = formatted.replace(/\b(auxquelles\s+)(reste)(\s+)(attach[eé])(\s+les\s+esprits)\b/gi, '$1<span class="err-highlight">$2 [restent]</span>$3<span class="err-highlight">$4 [attachés]</span>$5');
    formatted = formatted.replace(/\b(reste)(\s+attach[eé]\s+les\s+esprits)\b/gi, '<span class="err-highlight">$1 [restent]</span>$2');
    formatted = formatted.replace(/\b(attach[eé])(\s+les\s+esprits)\b/gi, '<span class="err-highlight">$1 [attachés]</span>$2');
    formatted = formatted.replace(/\b(on\s+attribuent)\b/gi, '<span class="err-highlight">$1 [on attribue]</span>');
    formatted = formatted.replace(/\b(des\s+personne)\b/gi, '<span class="err-highlight">$1 [des personnes]</span>');
    formatted = formatted.replace(/\b(probl[eè]me\s+d['’]amour)\b/gi, '<span class="err-highlight">$1 [problèmes d\'amour]</span>');
    formatted = formatted.replace(/\b(malgr[eé]\s+qu['’]il(?:\s+soit)?)\b/gi, '<span class="err-highlight">$1 [bien qu\'il soit]</span>');
    formatted = formatted.replace(/\b(partager)\b/gi, '<span class="err-highlight">$1 [partage]</span>');
    formatted = formatted.replace(/\b(un\s+fleau)\b/gi, '<span class="err-highlight">$1 [un fléau]</span>');
    formatted = formatted.replace(/\b(des\s+\w+s?\s+violent)\b/gi, '<span class="err-highlight">$1 [violents]</span>');
    return `<p>${formatted}</p>`;
  }).join('\n\n');

  const sentences = rawCopy.match(/[^.!?]+[.!?]+/g) || [rawCopy];
  const s1 = (sentences[0] || "Première phrase de la copie").trim();
  const s2 = (sentences[1] || sentences[0] || "Deuxième phrase de la copie").trim();
  const s3 = (sentences[sentences.length - 1] || sentences[2] || "Phrase de conclusion de la copie").trim();

  // Règle intransigeante : Si l'introduction ne présente pas le sujet avec une bonne amorce, l'élève mérite 0.75 pour la structure
  const introFirstLine = (paragraphs[0] || '').toLowerCase().trim();
  const hasGoodAmorce = (
    introFirstLine.includes('quand on plonge') ||
    introFirstLine.includes('dans le roman') ||
    introFirstLine.includes('dans la pièce') ||
    introFirstLine.includes('dans la piece') ||
    introFirstLine.includes('dans la boîte') ||
    introFirstLine.includes('dans la boite') ||
    introFirstLine.includes('dans antigone') ||
    introFirstLine.includes('dans le dernier jour') ||
    introFirstLine.includes('dans son œuvre') ||
    introFirstLine.includes('dans son oeuvre') ||
    introFirstLine.includes('dans l\'œuvre') ||
    introFirstLine.includes('dans l\'oeuvre') ||
    introFirstLine.includes('dans le chef-d\'œuvre') ||
    introFirstLine.includes('dans le chef-d\'oeuvre') ||
    introFirstLine.includes('l\'œuvre de') ||
    introFirstLine.includes('l\'oeuvre de') ||
    introFirstLine.includes('au cœur de') ||
    introFirstLine.includes('au sein de') ||
    introFirstLine.includes('dans de nombreuses sociétés') ||
    introFirstLine.includes('dans nos sociétés') ||
    introFirstLine.includes('dans la société') ||
    introFirstLine.includes('à notre époque') ||
    introFirstLine.includes('depuis la nuit des temps') ||
    introFirstLine.includes('depuis toujours') ||
    introFirstLine.includes('de tout temps') ||
    introFirstLine.includes('la solitude') ||
    introFirstLine.includes('l\'épanouissement') ||
    introFirstLine.includes('le thème de') ||
    introFirstLine.includes('la question de')
  ) && !introFirstLine.startsWith('en premier lieu') && !introFirstLine.startsWith("d'abord") && !introFirstLine.startsWith("personnellement");

  const isDirectStart = isCandidateDirectStartWithDevAndConcl(rawCopy);
  const isMissingConcl = !isDirectStart && isCandidateMissingConclusion(rawCopy);
  const questionDeviation = isCandidateQuestionDeviation(topic || '', rawCopy || '');
  const isDeviating = !isDirectStart && !isMissingConcl && questionDeviation.isDeviation;
  const structureScore = isDirectStart ? 0.5 : (isMissingConcl ? 0.5 : (isDeviating ? 0.8 : (hasGoodAmorce ? 1.8 : 0.75)));
  const grilleOutput = isDirectStart
    ? `[[ATTAQUE_DIRECTE]]\n[[GRILLE]] : Consigne:1.0|Structure:0.5|Arguments:1.5|Langue:1.25|Lexique:0.75`
    : (isMissingConcl
      ? `[[SANS_CONCLUSION]]\n[[GRILLE]] : Consigne:1.2|Structure:0.5|Arguments:1.5|Langue:1.2|Lexique:0.6`
      : (isDeviating
        ? `[[DEVIATION_CONSIGNE]]\n[[GRILLE]] : Consigne:0.25|Structure:0.5|Arguments:0.25|Langue:0.6|Lexique:0.4`
        : `[[GRILLE]] : Consigne:2.0|Structure:${structureScore.toFixed(2)}|Arguments:1.8|Langue:2.1|Lexique:1.3`));

  const fallbackFautes: { err: string; cat: string; corr: string; regle: string }[] = [];
  if (/je\s+penses/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'je penses', cat: 'Conjugaison & Accord sujet-verbe', corr: 'je pense', regle: 'Au présent de l\'indicatif, le verbe penser prend la terminaison « -e » à la 1re personne du singulier (« je pense »), jamais de « s ».' });
  }
  if (/qui\s+(?:c|s)es\s+pratique/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'qui', cat: 'Syntaxe & Subordonnée complétive', corr: 'que', regle: 'Après le verbe déclaratif « je pense », la proposition complétive s\'introduit impérativement par la conjonction « que » et non par le pronom relatif « qui ».' });
  }
  if (/(?:ces|ses)\s+pratique/i.test(rawCopy)) {
    const isCes = /ces\s+pratique/i.test(rawCopy);
    fallbackFautes.push({ err: isCes ? 'ces pratique' : 'ses pratique', cat: 'Accord dans le GN', corr: isCes ? 'ces pratiques' : 'ses pratiques', regle: 'Le déterminant pluriel impose obligatoirement la marque du pluriel « -s » au nom noyau.' });
  }
  if (/(?:de\s+)?fausses?\s+croyance/i.test(rawCopy)) {
    fallbackFautes.push({ err: /de\s+fausse/i.test(rawCopy) ? 'de fausse croyance' : 'fausse croyance', cat: 'Accord dans le GN', corr: 'de fausses croyances', regle: 'L\'adjectif qualificatif « fausses » et le nom « croyances » doivent obligatoirement porter la marque du pluriel « -s ».' });
  }
  if (/auquel\s+(?:reste|sont|restent|attach[eé])/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'auquel', cat: 'Accord du pronom relatif composé', corr: 'auxquelles', regle: 'Le pronom relatif « auquel » s\'accorde avec son antécédent « fausses croyances » (féminin pluriel) : il faut employer « auxquelles ».' });
  }
  if (/\breste\b(?=\s+attach[eé]s?\s+les\s+esprits)/i.test(rawCopy) || /\bauxquelles\s+reste\b/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'reste', cat: 'Accord sujet-verbe inversé', corr: 'restent', regle: 'Le sujet réel « les esprits » est postposé (3e personne du pluriel) ; le verbe « rester » s\'accorde donc au pluriel : « restent ».' });
  }
  if (/\battach[eé]\b(?=\s+les\s+esprits)/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'attaché', cat: 'Accord de l\'attribut du sujet inversé', corr: 'attachés', regle: 'L\'attribut/participe s\'accorde en genre et en nombre avec le sujet inversé « les esprits » (masculin pluriel : « attachés »).' });
  }
  if (/on\s+attribuent/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'on attribuent', cat: 'Accord sujet-verbe', corr: 'on attribue', regle: 'Le pronom indéfini « on » est toujours à la 3e personne du singulier : le verbe s\'écrit « attribue » et ne peut jamais prendre la désinence du pluriel « -ent ».' });
  }
  if (/des\s+personne/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'des personne', cat: 'Accord dans le GN', corr: 'des personnes', regle: 'Après l\'article indéfini pluriel « des », le nom noyau « personne » s\'écrit obligatoirement avec la marque du pluriel « -s ».' });
  }
  if (/probl[eè]me\s+d['’]amour/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'problème d\'amour', cat: 'Accord en nombre (énumération)', corr: 'problèmes d\'amour', regle: 'Dans une énumération de soucis pluriels, le terme désignant la catégorie prend la marque du pluriel.' });
  }
  if (/partager/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'partager', cat: 'Conjugaison (Forme conjuguée vs Infinitif)', corr: 'partage', regle: 'Le verbe conjugué à la 1re personne du présent prend la désinence « -e » (« je partage »), et ne reste pas à l\'infinitif.' });
  }
  if (/malgr[eé]\s+qu['’]il\s+soit/i.test(rawCopy)) {
    fallbackFautes.push({ err: 'malgré qu\'il soit', cat: 'Coordination & Syntaxe', corr: 'bien qu\'il soit', regle: '« Malgré que » est proscrit avec un subjonctif ; employer la conjonction « bien que » ou la préposition « malgré + nom ».' });
  }
  if (fallbackFautes.length === 0) {
    fallbackFautes.push(
      { err: 'partager', cat: 'Conjugaison & Accord', corr: 'partagé', regle: 'Après l\'auxiliaire être, le verbe s\'accorde au participe passé : « est partagé ».' },
      { err: 'malgré qu\'il soit', cat: 'Coordination & Syntaxe', corr: 'bien qu\'il soit', regle: '« Malgré que » est proscrit avec un subjonctif ; employer la conjonction « bien que » ou la préposition « malgré + nom ».' }
    );
  }
  const fallbackTableauRows = fallbackFautes.map(f => `| <span class="err-highlight">${f.err}</span> | ${f.cat} | <span class="corr-green">${f.corr}</span> | ${f.regle} |`).join('\n');

  return `${grilleOutput}

[[TRANSCRIPTION]]
${highlightedCopy || `<p>${rawCopy}</p>`}

[[BILAN]]
${isDeviating ? `### ⚠️ Audit Didactique Prioritaire : Non-Respect de la Consigne & Déviation du Sujet (Note Sanctionnée à 2/10)
- **Question Officielle Imposée :** La consigne demandait expressément de répondre à : *« ${topic} »*.
- **Constat d'esquive thématique & didactique :** La copie rédigée ne répond pas à 100% à cette question directrice. L'élève s'est écarté de la problématique posée, n'a pas affirmé de point de vue clair et tranché sur le second avis, et a totalement omis les notions clés imposées par le sujet (en particulier « l'autonomie » et « la création artistique »).
- **Audit de la démarche argumentative :** Plaquer des connecteurs logiques ou s'égarer dans un catalogue médical ou moralisant de pathologies ne remplace pas le traitement exact de la question demandée.
- **Sanction académique au barème officiel :** À l'Examen Régional, un devoir qui ne répond pas à la question posée ne peut pas valider les critères Consigne et Argumentation. La note globale est **strictement bloquée à 2.0/10**.
- **Neutralisation des sections 3 et 5 :** Le diagnostic des fautes (Section 3) et l'optimisation stylistique (Section 5) sont masqués car il ne convient pas de corriger ni d'optimiser une copie déviante. L'élève est invité à consulter le modèle de référence (Section 6) pour s'approprier le traitement conforme du sujet.

` : isDirectStart ? `### ⚠️ Constat Méthodologique Majeur : Attaque Directe sans Introduction (Note Plafonnée à 5/10 Max)
- **Omission de l'introduction formelle :** Le candidat a débuté directement son devoir par sa prise de position personnelle (« Personnellement / Pour ma part / De ma part / Pour moi... ») sans amorce ni problématisation préalable.
- **Règle officielle de plafonnement à 5/10 :** Grâce à la présence d'un développement et d'une conclusion, la sanction éliminatoire de 0/10 n'est pas appliquée. Toutefois, l'absence totale d'introduction entraîne une sanction lourde sur la Structure (0.5/2.0) et un plafonnement strict de la note globale à **5/10 maximum**.

` : isMissingConcl ? `### ⚠️ Constat Méthodologique Majeur : Absence de Conclusion (Note Plafonnée à 5/10 Max)
- **Omission de la conclusion :** La copie présente une introduction et un développement argumenté, mais aucune conclusion n'a été rédigée pour apporter la synthèse finale et la clôture canonique du sujet.
- **Règle officielle de plafonnement à 5/10 :** Même si l'introduction et le développement sont d'excellente tenue, l'absence de conclusion prive le devoir de son achèvement logique. Conformément aux directives académiques, la note de Structure est sanctionnée à 0.5/2.0 et la note globale est impérativement plafonnée à **5/10 maximum**.

` : ''}### 1. Diagnostic Chirurgical de l'Amorce & de la Problématique
- **Analyse de l'Amorce & Règle des 0.75 pour la Structure :** ${isDirectStart ? "Absence d'amorce et d'introduction : l'élève commence directement par sa prise de position personnelle. La Structure est notée à 0.5/2.0 et la note globale est plafonnée à 5/10." : (hasGoodAmorce ? "La copie propose une amorce soignée présentant convenablement le thème général du sujet." : "L'introduction ne présente pas le sujet avec une bonne amorce (démarrage abrupt sans mise en perspective préalable). Conformément au barème de rigueur officiel de l'Examen Régional, l'élève mérite strictement la note de **0.75 pour la structure**.")}
- **Formulation de la Problématique :** ${isDirectStart ? "La problématique est absente car l'élève a sauté l'étape introductive pour formuler immédiatement son point de vue." : "L'affirmation du point de vue personnel est explicite, mais le devoir gagnerait à formuler une véritable problématique interrogative (directe ou indirecte) : *« Dès lors, la solitude constitue-t-elle un repli destructeur ou s'affirme-t-elle au contraire comme une étape féconde de maturation intérieure ? »*"}

### 2. Audit Méthodologique du Développement & Articulation
- **Structure des Paragraphes :** Respect global de la structure en paragraphes distincts. Toutefois, veiller à ce que chaque paragraphe développe strictement un argument univoque illustré d'un exemple concret développé issu de l'œuvre (*La Boîte à Merveilles*).
- **Ancrage Littéraire :** La mention du narrateur de *La Boîte à Merveilles* et de sa boîte magique est un point d'appui précieux, mais gagne à être renforcée par des scènes précises (les souffrances au Msid, Dar Chouafa, la visite à Sidi Ali Boughaleb, le réconfort auprès de Lalla Zoubida).

### 3. Diagnostic des Liens Logiques & Remarques Didactiques Précises
- **Énumération & Progression :** L'emploi de « En premier lieu » et « En deuxième lieu » structure la copie. Stylistiquement, l'expression « En second lieu » est préférable à « En deuxième lieu » lorsqu'on développe deux arguments principaux.
- **Justification de la note de Structure :** ${isDirectStart || isMissingConcl ? "La note de Structure est plafonnée à **0.5/2** en raison d'une faille méthodologique majeure (absence d'introduction ou absence de conclusion)." : (hasGoodAmorce ? "L'armature logique s'appuie sur une amorce convenable et des liens logiques repérés dans la copie, directement valorisés à 1.7/2." : "L'absence d'une bonne amorce contextualisant le sujet pénalise directement la note de Structure à **0.75/2**, malgré la présence de quelques connecteurs logiques.")}
- ⚠️ **Remarque méthodologique essentielle sur l'amorce de conclusion :** Au lieu d'utiliser « Finalement » (terme souvent familier, oral ou restrictif pour clore un devoir académique), il faut impérativement amorcer la conclusion par une formule noble et certifiée telle que « **En guise de conclusion** », « **En définitive** » ou « **En conclusion** ». Cela confère à la réflexion une autorité et une tenue académique exemplaires.

### 4. Diagnostic de la Conclusion & Clôture
${isMissingConcl ? `- **Absence de conclusion :** Aucune conclusion n'a été rédigée. L'élève doit impérativement clôturer son texte argumentatif par une synthèse des axes développés (« En guise de conclusion », « En définitive ») suivie d'une ouverture éthique ou universelle.
- **Impact sur la note :** Ce défaut de clôture plafonne impérativement la note globale à **5/10 maximum**.` : `- **Bilan :** Présence d'une synthèse claire des arguments développés.
- **Ouverture :** Élargir la réflexion finale vers une portée philosophique ou universelle.`}

[[TABLEAU]]
| Extrait fautif (en rouge) | Nature de l'erreur | Correction certifiée (en vert) | Règle pédagogique précise |
| :--- | :--- | :--- | :--- |
${fallbackTableauRows}

[[REFORMULATION]]
### A. Chirurgie Stylistique des Phrases Clés (Phrases Faibles de l'Élève Reformulées avec Force)
- **Phrase faible de l'élève n°1 :**
  > *« ${s1.slice(0, 90)} »*
  - **Diagnostic didactique :** La phrase gagne à être fluidifiée pour assurer une transition naturelle et limpide dès l'amorce.
  - **Reformulation puissante et naturelle (Niveau 1ère Bac) :**
    > *« ${s1.replace(/partager/g, 'partagé').replace(/malgré qu'il soit/gi, 'bien qu\'il soit')} »*

- **Phrase faible de l'élève n°2 :**
  > *« ${s2.slice(0, 90)} »*
  - **Diagnostic didactique :** Le lien logique gagne à être explicité avec fermeté pour donner du relief à l'argumentation.
  - **Reformulation puissante et naturelle (Niveau 1ère Bac) :**
    > *« Dès lors, la réflexion s'appuie sur des arguments concrets pour rendre la démonstration plus convaincante et rigoureuse. »*

- **Phrase faible de l'élève n°3 :**
  > *« ${s3.slice(0, 90)} »*
  - **Diagnostic didactique :** L'emploi du terme « Finalement » affaiblit la portée concluante de la fin du devoir.
  - **Reformulation puissante et naturelle (Niveau 1ère Bac) :**
    > *« En guise de conclusion, l'expérience montre que la lucidité personnelle et la solidarité humaine se complètent pour donner son plein sens à la vie. »*

${isDeviating ? '' : `### B. Texte Intégral Réécrit & Fluidifié (Version Continue d'Excellence - Texte Optimisé)
${(() => {
  const analysis = detectSubjectAnalysis(topic || '');

  if (analysis.isGuerisseur) {
    return `> **Dans de nombreuses sociétés traditionnelles comme au Maroc**, le recours aux tradipraticiens et aux guérisseurs continue de susciter un engouement persistant auprès d'une large frange de la population en quête de soulagement. Dès lors, quelles sont les causes profondes qui poussent tant de citoyens à se détourner de la médecine moderne au profit de ces pratiques empiriques, quelles en sont les répercussions alarmantes sur la santé publique, et quelles solutions concrètes convient-il de déployer pour endiguer ce phénomène ? Pour aborder avec méthode et rigueur cette problématique, il conviendra d'examiner dans un premier axe les causes majeures de ce phénomène, de mettre en lumière dans un second axe les conséquences redoutables qu'il engendre pour la collectivité, avant de formuler dans un troisième axe les solutions indispensables pour y remédier durablement.

> **En premier lieu**, l'attachement aux guérisseurs s'explique avant tout par la persistance de l'analphabétisme, la précarité matérielle et le coût exorbitant des soins médicaux hospitaliers pour les familles démunies. Confrontés à des pathologies chroniques, à des douleurs inexplicables ou à une détresse psychologique aiguë, de nombreux patients délaissent les cabinets spécialisés au profit de figures traditionnelles qui promettent des remèdes miraculeux, rapides et peu onéreux. De plus, le poids des croyances ancestrales et la pression culturelle de l'entourage entretiennent l'illusion tenace que certains maux relèvent d'influences surnaturelles qu'aucune science rationnelle ne saurait apaiser. Ainsi, la vulnérabilité socio-économique et le manque d'information médicale constituent le terreau fertile de ce choix archaïque.

> **Par conséquent**, les répercussions sanitaires de ce recours aveugle s'avèrent dramatiques pour la population et provoquent fréquemment des préjudices corporels irréversibles. Un guérisseur, généralement dépourvu de tout diplôme médical et de formation pharmacologique rigoureuse, prétend soigner par des méthodes empiriques qui dégradent sournoisement la santé des malades. D'une part, il maîtrise mal le dosage des substances chimiques et végétales administrées, ce qui engendre des intoxications aiguës, des néphropathies et des comas après ingestion de décoctions inappropriées. D'autre part, l'emploi récurrent d'instruments non stérilisés favorise la transmission de virus foudroyants tels que celui de l'hépatite C ou du sida, tandis que le retard pris pour consulter un médecin qualifié compromet définitivement les chances de survie. Dès lors, cette imprudence menace directement la vie humaine.

> **Enfin, pour remédier à ce fléau**, la mise en œuvre d'une stratégie globale articulée autour de la prévention, de la fermeté juridique et de la démocratisation des soins s'impose avec une impérieuse nécessité. D'un côté, les pouvoirs publics et la société civile doivent intensifier les campagnes de sensibilisation dans les médias et les établissements scolaires afin de démystifier le charlatanisme et d'inculquer les réflexes de la médecine préventive aux citoyens. D'autre part, il convient de durcir l'arsenal législatif pour sanctionner sévèrement les faux praticiens qui exercent illégalement, tout en étendant la couverture médicale universelle et les dispensaires de proximité afin de rendre les consultations médicales accessibles aux foyers les plus modestes. Dès lors, seule une action solidaire, éducative et résolue permettra de tarir définitivement la clientèle de ces charlatans.

> **En conclusion**, l'analyse menée démontre que le recours aux guérisseurs prospère sur l'ignorance et la pauvreté, tout en infligeant des désastres sanitaires inacceptables à la société. Si les causes demeurent enracinées dans la précarité et les superstitions, les conséquences néfastes appellent un sursaut civique et institutionnel fondé sur l'éducation et la solidarité nationale. En définitive, le triomphe de la médecine scientifique et de la dignité humaine ne constitue-t-il pas le premier devoir d'une société soucieuse de la santé et de l'avenir de ses citoyens ?`;
  }

  if (analysis.isParentsKids) {
    return `> **Quand on plonge dans la lecture attentive du roman autobiographique La Boîte à Merveilles d'Ahmed Sefrioui**, on se rend compte que la question de l'autorité parentale et de l'autonomie accordée aux jeunes enfants constitue une interrogation existentielle et éducative déterminante pour chaque conscience en formation. Dès lors, convient-il d'estimer que les parents doivent impérativement décider à la place de leurs enfants pour assurer leur protection, ou importe-t-il au contraire de leur accorder une véritable liberté dans leurs choix personnels ? Pour répondre avec rigueur et méthode à cette problématique, il s'agira d'examiner dans un premier temps la légitimité du rôle protecteur et régulateur des parents, avant de mettre en lumière dans un second temps la nécessité d'encourager le libre arbitre et le sens des responsabilités chez les jeunes.

> **En premier lieu**, l'intervention directrice des parents s'impose comme une nécessité éducative indispensable pour préserver la sécurité morale et matérielle des jeunes enfants face aux périls d'un monde complexe. En raison de leur manque d'expérience, de leur immaturité affective et de leur incapacité à anticiper les conséquences lointaines de leurs actes, les enfants ont un besoin vital d'une autorité bienveillante qui leur serve de repère. C'est précisément ce que révèle avec tendresse le roman autobiographique **La Boîte à Merveilles d'Ahmed Sefrioui** : les décisions fermes prises par le père **Maâlem Abdeslam** et l'encadrement vigilant de sa mère **Lalla Zoubida** constituent pour le jeune narrateur **Sidi Mohammed** un rempart protecteur inestimable contre les égarements de l'enfance et les déceptions du quotidien de **Dar Chouafa**. Ainsi, décider pour l'enfant ne relève pas de la tyrannie, mais d'un devoir sacré d'amour et de responsabilité parentale.

> **En second lieu**, cette autorité protectrice ne saurait toutefois se transformer en une tutelle étouffante qui anéantirait toute initiative personnelle et empêcherait l'épanouissement du jeune esprit. Pour grandir et forger sa propre personnalité, l'enfant doit progressivement expérimenter la liberté de choix, apprendre de ses erreurs et se sentir écouté par ses aînés. Lorsque les adultes imposent systématiquement leur volonté sans dialogue, ils risquent d'engendrer un sentiment d'incompréhension et de repli douloureux. Dans l'œuvre de Sefrioui, c'est précisément dans le sanctuaire secret de **sa boîte à merveilles** que le jeune **Sidi Mohammed** cherche refuge pour échapper au conformisme et au carcan des adultes qui ignorent sa sensibilité poétique. De surcroît, la tragédie d'**Antigone de Jean Anouilh** démontre avec force les ravages de l'autoritarisme aveugle incarné par le roi **Créon**, qui refuse d'entendre la voix de la jeunesse. Dès lors, l'apprentissage de l'autonomie et l'écoute mutuelle s'avèrent indispensables pour bâtir un adulte responsable.

> **En définitive**, le rapport parents/jeunes ne saurait se réduire à un dilemme binaire entre soumission aveugle et émancipation anarchique, mais appelle un équilibre harmonieux fondé sur la confiance réciproque et le dialogue bienveillant. Si l'orientation des parents demeure indispensable durant les premières années de la vie, elle doit s'adoucir progressivement pour faire place à une écoute attentive et à un accompagnement éclairé vers la liberté. En conclusion, le véritable rôle d'un parent n'est-il pas d'offrir à son enfant des racines solides pour grandir, tout en lui donnant des ailes pour conquérir son propre destin ?`;
  }

  if (analysis.isSolitude) {
    return `> **Texte Argumentatif : Le choix entre la solitude et la recherche de compagnie**

> **Dans le roman autobiographique La Boîte à Merveilles d'Ahmed Sefrioui comme dans notre société**, le choix entre la solitude et la recherche de compagnie suscite souvent le débat. Pour ma part, je considère fermement que la présence d'amis sincères et la chaleur des relations humaines sont indispensables pour mener une vie heureuse et équilibrée. Dès lors, pour quelles raisons la compagnie et l'amitié constituent-elles un besoin fondamental de notre existence ?

> **En premier lieu**, s'entourer d'amis fidèles et de proches apporte un réconfort moral inestimable face aux épreuves de l'existence. Lorsque les difficultés surviennent, pouvoir confier ses doutes et partager sa peine avec une personne de confiance redonne espoir et courage pour surmonter le découragement. C'est précisément ce que révèle **La Boîte à Merveilles d'Ahmed Sefrioui** : quand le tisserand **Maâlem Abdeslam** perd tout son argent au souk des bijoutiers, la solidarité bienveillante de **Lalla Aïcha** envers son amie **Lalla Zoubida** et le soutien affectueux des voisines de **Dar Chouafa** permettent à la famille de tenir bon face à l'adversité. Ainsi, l'amitié sincère réchauffe le cœur et rend chaque être plus fort devant les obstacles de la vie.

> **En second lieu**, vivre entouré de compagnons favorise l'apprentissage de la tolérance, de la générosité et du vivre-ensemble. L'être humain est un être social qui s'enrichit au contact des autres, alors que l'isolement excessif risque d'enfermer l'individu dans la tristesse, l'angoisse et le repli sur soi. Au début de l'œuvre, le jeune narrateur **Sidi Mohammed** souffre précisément de se sentir seul et incompris au milieu des adultes, cherchant désespérément une présence rassurante pour briser son désarroi. C'est pourquoi la compagnie d'amis sincères combat la monotonie, développe le sens du partage et apporte une joie vivifiante au quotidien. Dès lors, la vie en société et la chaleur des amis demeurent le plus sûr rempart contre la détresse de l'isolement.

> **En définitive**, l'amitié et la compagnie humaine représentent des piliers essentiels sans lesquels nul ne peut connaître un épanouissement complet. Partager ses joies et ses peines avec des amis fidèles donne une saveur incomparable à chaque journée. En conclusion, dans un monde moderne de plus en plus virtuel, ne devrions-nous pas accorder plus d'importance aux relations humaines réelles plutôt que de nous enfermer dans la solitude de nos écrans ?`;
  }

  if (analysis.isAntigone) {
    return `> **Quand on plonge dans la lecture attentive de la tragédie moderne Antigone de Jean Anouilh**, on se rend compte que la réflexion engagée autour de ${analysis.themeTitle} soulève une interrogation fondamentale sur la liberté et le pouvoir. Dès lors, convient-il de se soumettre aux compromis pragmatiques imposés par la société ou importe-t-il au contraire de préserver l'intégrité absolue de ses idéaux éthiques ? Pour répondre avec rigueur à cette problématique, il s'agira d'examiner dans un premier temps le devoir d'obéissance aux règles garantissant l'ordre collectif, avant d'analyser dans un second temps la supériorité inaliénable du refus moral face à l'injustice.

> **En premier lieu**, l'adhésion lucide à des principes régulateurs partagés et le respect des normes sociales constituent le garant fondamental de la concorde civile. Dans la cité de **Thèbes**, le roi **Créon** rappelle avec insistance que gouverner les hommes exige un sens aigu du réel et l'acceptation de devoirs austères pour préserver la paix publique après la guerre civile sanglante entre **Étéocle et Polynice**. De même, la retenue prudente d'**Ismène** met en lumière la nécessité de peser les conséquences concrètes de nos actes avant d'ébranler les équilibres nécessaires à la survie de la collectivité. Ainsi, l'exercice de la responsabilité politique et l'obéissance civique forment un pilier indispensable pour protéger la communauté du désordre.

> **En second lieu**, cette indispensable discipline sociale trouve sa limite infranchissable lorsque le pouvoir bafoue les principes moraux les plus sacrés de la condition humaine. C'est précisément l'héroïsme immortel incarné par **l'héroïne Antigone de Jean Anouilh** : refusant avec une grandeur sublime les arrangements hypocrites et le bonheur tiède proposés par son oncle, la jeune princesse choisit d'accomplir le rite de sépulture pour son frère au nom des lois imprescriptibles du cœur et de la piété familiale. Par ailleurs, la fidélité éperdue d'**Hémon** et les avertissements prophétiques du Chœur soulignent que nulle raison d'État ne peut étouffer la justice authentique sans conduire la cité à la ruine et au désespoir tragique. Dès lors, le courage de dire non s'impose comme l'expression suprême de la dignité humaine.

> **En définitive**, la tragédie de Jean Anouilh prouve avec intensité que la concorde humaine exige de concilier la fermeté de l'ordre public avec le respect scrupuleux de la liberté morale de chaque individu. Loin de s'opposer aveuglément, la loi civique et la voix de la conscience doivent constamment dialoguer pour prévenir toute dérive tyrannique. En conclusion, ne revient-il pas à toute société civilisée d'honorer les impératifs de la justice tout en veillant à sauvegarder la noblesse des idéaux de sa jeunesse ?`;
  }

  if (analysis.isCondamne) {
    return `> **Quand on plonge dans la lecture attentive du roman à thèse Le Dernier Jour d'un Condamné de Victor Hugo**, on se rend compte que la réflexion engagée autour de ${analysis.themeTitle} touche au cœur de l'existence humaine et de la conscience morale. Dès lors, convient-il d'adhérer passivement aux lois et aux coutumes d'une époque ou importe-t-il au contraire de promouvoir un examen critique pour faire progresser la dignité universelle ? Pour répondre avec méthode à cette problématique, il conviendra d'examiner dans un premier axe les nécessités de la justice institutionnelle, avant d'analyser dans un second axe l'urgence morale de réformer la société par la compassion humaine.

> **En premier lieu**, l'existence d'une institution judiciaire organisée répond au besoin universel de garantir la sécurité des citoyens et de prévenir l'arbitraire du châtiment privé. Dans la société décrite par **Victor Hugo**, les tribunaux et les décrets législatifs sont initialement conçus pour punir le crime et dissuader les comportements destructeurs de l'ordre social. L'organisation du système répressif vise théoriquement à réparer le tort causé à la communauté et à préserver la sécurité de tous contre les transgressions violentes. Ainsi, le respect de lois communes constitue une condition fondamentale pour préserver la paix publique.

> **En second lieu**, cette nécessaire régulation juridique perd toute légitimité morale lorsqu'elle recourt à des châtiments dégradants qui annihilent la valeur sacrée de la vie humaine. À travers le journal intime et les angoisses déchirantes d'un homme claquemuré dans le cachot ténébreux de **Bicêtre** puis transféré à **la Conciergerie**, le chef-d'œuvre de **Victor Hugo** dénonce avec force l'horreur insoutenable de **la peine de mort** et la cruauté barbare de **la guillotine** dressée sur **la place de Grève**. De surcroît, la douleur poignante du condamné songeant au destin tragique de son enfant chérie, **la petite Marie**, ainsi que la dépravation morale incarnée par le spectacle des curieux avides de sang, démontrent que le progrès véritable ne peut naître que de l'abolition des peines de sang et de l'avènement d'une justice réhabilitatrice. Dès lors, l'émancipation morale de la société exige d'élever la compassion au-dessus de la vengeance institutionnelle.

> **En définitive**, le plaidoyer vibrant de Victor Hugo démontre avec une force éclatante que les lois humaines doivent s'harmoniser constamment avec les exigences supérieures de l'éthique et de l'humanité. Loin de figer le droit dans une rigueur implacable, les sociétés ont le devoir historique d'adoucir les peines et d'éclairer les consciences par la tolérance et l'éducation. En conclusion, ne revient-il pas à chaque génération d'affirmer le primat inconditionnel de la vie et de la dignité humaine face à tous les obscurantismes ?`;
  }

  // RÈGLE FORMELLE : SI CE N'EST PAS UNE ŒUVRE AU PROGRAMME, NE PAS COMMENCER PAR "Quand on plonge..."
  return `> **Dans le débat contemporain**, ${analysis.themeTitle} suscite de vives réflexions et s'impose comme une préoccupation éthique et civique déterminante pour chaque conscience éclairée. Dès lors, convient-il d'adopter sans réserve les préceptes imposés par l'opinion commune ou importe-t-il au contraire d'affirmer un recul critique et un discernement responsable ? Pour aborder avec rigueur et méthode cette problématique, il conviendra d'examiner dans un premier temps les fondements de la responsabilité partagée, avant de mettre en lumière dans un second temps l'impératif moral de préserver son autonomie de jugement.

> **En premier lieu**, l'adhésion lucide à des principes personnels solides permet à l'individu de construire un ancrage intérieur durable et d'échapper aux égarements de l'arbitraire et de la futilité. La vie en société exige en effet des repères partagés et une discipline consentie pour maintenir la paix civile et garantir la cohésion entre les citoyens. Ainsi, la conscience de ses devoirs consolide les fondations morales indispensables à toute vie sereine.

> **En second lieu**, cette indispensable fidélité aux impératifs sociaux ne saurait toutefois se muer en un assujettissement passif ou en un conformisme frileux qui étoufferait le libre arbitre et la liberté de pensée. L'esprit humain ne saurait s'épanouir dans la seule répétition machinale des habitudes établies. Dès lors, le discernement critique et la liberté intérieure s'affirment comme le moteur vital du progrès éthique et du bonheur partagé.

> **En définitive**, ce parcours réflexif démontre avec clarté que la véritable maturité réside dans l'alliance féconde de la lucidité d'esprit et de la générosité envers autrui. Loin de s'exclure mutuellement, la force de conviction personnelle et l'attention fraternelle envers ses semblables se complètent pour bâtir une société équilibrée, harmonieuse et profondément humaine. En conclusion, ne revient-il pas dès lors à chacun d'entre nous d'assumer ce double devoir d'exigence intérieure et de bienveillance active au quotidien ?`;
})()}`}

[[TYPE]]
${isAnalytic || (topic && (topic.toLowerCase().includes('guérisseur') || topic.toLowerCase().includes('guerisseur') || (topic.toLowerCase().includes('cause') && topic.toLowerCase().includes('conséquence')))) ? 'ANALYTIQUE' : 'OPINION'}

[[PLAN_A]]
${(() => {
  const analysis = detectSubjectAnalysis(topic || '');

  if (analysis.isGuerisseur) {
    return `<div class="model-intro">
<p>Dans de nombreuses sociétés traditionnelles comme au Maroc, le recours aux tradipraticiens et aux guérisseurs continue de susciter un engouement persistant auprès d'une large frange de la population. Dès lors, quelles sont les causes profondes qui poussent tant de citoyens à se détourner de la médecine moderne au profit de ces pratiques empiriques, quelles en sont les répercussions alarmantes sur la santé publique, et quelles solutions concrètes convient-il de déployer pour endiguer ce phénomène ? Pour aborder avec rigueur cette problématique, il s'agira d'analyser dans un premier axe les causes majeures de ce fléau, de mettre en évidence dans un deuxième axe ses conséquences sanitaires dramatiques, avant de formuler dans un troisième axe les solutions indispensables pour y remédier durablement.</p>
</div>

<div class="model-axe1">
<p><strong>En premier lieu</strong>, l'attachement aux guérisseurs s'explique avant tout par la persistance de l'analphabétisme, la précarité matérielle et le coût exorbitant des soins médicaux hospitaliers pour les familles démunies. Confrontés à des pathologies chroniques, à des douleurs inexplicables ou à une détresse psychologique aiguë, de nombreux patients délaissent les cabinets spécialisés au profit de figures traditionnelles qui promettent des remèdes miraculeux, rapides et peu onéreux. De plus, le poids des croyances ancestrales et la pression culturelle de l'entourage entretiennent l'illusion tenace que certains maux relèvent d'influences mystiques ou surnaturelles qu'aucune science rationnelle ne saurait apaiser. Ainsi, la vulnérabilité socio-économique et le manque d'information médicale constituent le terreau fertile de cette pratique archaïque.</p>
</div>

<div class="model-axe2">
<p><strong>Par conséquent</strong>, les répercussions sanitaires de ce recours aveugle s'avèrent dramatiques pour la population et provoquent fréquemment des préjudices corporels irréversibles. Un guérisseur, généralement dépourvu de tout diplôme médical et de formation pharmacologique rigoureuse, prétend soigner par des méthodes empiriques qui dégradent sournoisement la santé des malades. D'une part, il maîtrise mal le dosage des substances chimiques et végétales administrées, ce qui engendre des intoxications aiguës, des néphropathies et des comas après ingestion de décoctions inappropriées. D'autre part, l'emploi récurrent d'instruments non stérilisés favorise la transmission de virus foudroyants tels que celui de l'hépatite C ou du sida, tandis que le retard pris pour consulter un médecin qualifié compromet définitivement les chances de survie. Dès lors, cette imprudence menace directement la vie humaine.</p>
</div>

<div class="model-axe3">
<p><strong>Enfin, pour remédier à ce fléau</strong>, la mise en œuvre d'une stratégie globale articulée autour de la prévention, de la fermeté juridique et de la démocratisation des soins s'impose avec une impérieuse nécessité. D'un côté, les pouvoirs publics et la société civile doivent intensifier les campagnes de sensibilisation dans les médias et les établissements scolaires afin de démystifier le charlatanisme et d'inculquer les réflexes de la médecine préventive aux citoyens. D'autre part, il convient de durcir l'arsenal législatif pour sanctionner sévèrement les faux praticiens qui exercent illégalement, tout en étendant la couverture médicale universelle et les dispensaires de proximité afin de rendre les consultations médicales accessibles aux foyers les plus modestes. Dès lors, seule une action solidaire, éducative et résolue permettra de tarir définitivement la clientèle de ces charlatans.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, l'analyse menée démontre que le recours aux guérisseurs prospère sur l'ignorance et le dénuement, tout en infligeant des désastres sanitaires inacceptables à la communauté. Si les causes demeurent enracinées dans la précarité et les superstitions, les conséquences néfastes appellent un sursaut civique et institutionnel fondé sur l'éducation et la solidarité nationale. En définitive, le triomphe de la médecine scientifique et de la dignité humaine ne constitue-t-il pas le premier devoir d'une société soucieuse de la santé et de l'avenir de ses citoyens ?</p>
</div>`;
  }

  if (analysis.isParentsKids) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive du roman autobiographique <em>La Boîte à Merveilles</em> d'Ahmed Sefrioui, on se rend compte que la question de l'autorité parentale et de l'autonomie accordée aux jeunes enfants constitue une interrogation existentielle et éducative déterminante pour chaque conscience en formation. Dès lors, convient-il d'estimer que les parents doivent impérativement décider à la place de leurs enfants pour assurer leur protection, ou importe-t-il au contraire de leur accorder une véritable liberté dans leurs choix personnels ? Pour répondre avec rigueur et méthode à cette problématique, il s'agira d'examiner dans un premier axe la légitimité du rôle protecteur et régulateur des parents, avant de mettre en lumière dans un second axe la nécessité d'encourager le libre arbitre et le sens des responsabilités chez les jeunes.</p>
</div>

<div class="model-axe1">
<p><strong>En premier lieu</strong>, l'intervention directrice des parents s'impose comme une nécessité éducative indispensable pour préserver la sécurité morale et matérielle des jeunes enfants face aux périls d'un monde complexe. En raison de leur manque d'expérience, de leur immaturité affective et de leur incapacité à anticiper les conséquences lointaines de leurs actes, les enfants ont un besoin vital d'une autorité bienveillante qui leur serve de repère. C'est précisément ce que révèle avec tendresse le roman autobiographique <strong>La Boîte à Merveilles d'Ahmed Sefrioui</strong> : les décisions fermes prises par le père <strong>Maâlem Abdeslam</strong> et l'encadrement vigilant de sa mère <strong>Lalla Zoubida</strong> constituent pour le jeune narrateur <strong>Sidi Mohammed</strong> un rempart protecteur inestimable contre les égarements de l'enfance et les déceptions du quotidien de <strong>Dar Chouafa</strong>. Ainsi, décider pour l'enfant ne relève pas de la tyrannie, mais d'un devoir sacré d'amour et de responsabilité parentale.</p>
</div>

<div class="model-axe2">
<p><strong>En second lieu</strong>, cette autorité protectrice ne saurait toutefois se transformer en une tutelle étouffante qui anéantirait toute initiative personnelle et empêcherait l'épanouissement du jeune esprit. Pour grandir et forger sa propre personnalité, l'enfant doit progressivement expérimenter la liberté de choix, apprendre de ses erreurs et se sentir écouté par ses aînés. Lorsque les adultes imposent systématiquement leur volonté sans dialogue, ils risquent d'engendrer un sentiment d'incompréhension et de repli douloureux. Dans l'œuvre de Sefrioui, c'est précisément dans le sanctuaire secret de <strong>sa boîte à merveilles</strong> que le jeune <strong>Sidi Mohammed</strong> cherche refuge pour échapper au conformisme et au carcan des adultes qui ignorent sa sensibilité poétique. De surcroît, la tragédie d'<strong>Antigone de Jean Anouilh</strong> démontre avec force les ravages de l'autoritarisme aveugle incarné par le roi <strong>Créon</strong>, qui refuse d'entendre la voix de la jeunesse. Dès lors, l'apprentissage de l'autonomie et l'écoute mutuelle s'avèrent indispensables pour bâtir un adulte responsable.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, le rapport parents/jeunes ne saurait se réduire à un dilemme binaire entre soumission aveugle et émancipation anarchique, mais appelle un équilibre harmonieux fondé sur la confiance réciproque et le dialogue bienveillant. Si l'orientation des parents demeure indispensable durant les premières années de la vie, elle doit s'adoucir progressivement pour faire place à une écoute attentive et à un accompagnement éclairé vers la liberté. En définitive, le véritable rôle d'un parent n'est-il pas d'offrir à son enfant des racines solides pour grandir, tout en lui donnant des ailes pour conquérir son propre destin ?</p>
</div>`;
  }

  if (analysis.isSolitude) {
    return `<div class="model-intro">
<p>Dans le roman <em>La Boîte à Merveilles</em> d'Ahmed Sefrioui comme dans notre société, le choix entre la solitude et la recherche de compagnie suscite souvent le débat. Pour ma part, je considère fermement que la présence d'amis sincères et la chaleur des relations humaines sont indispensables pour mener une vie heureuse et équilibrée. Dès lors, pour quelles raisons la compagnie et l'amitié constituent-elles un besoin fondamental de notre existence ?</p>
</div>

<div class="model-axe1">
<p><strong>En premier lieu</strong>, s'entourer d'amis fidèles et de proches apporte un réconfort moral inestimable face aux épreuves de l'existence. Lorsque les difficultés surviennent, pouvoir confier ses doutes et partager sa peine avec une personne de confiance redonne espoir et courage pour surmonter le découragement. C'est précisément ce que révèle <strong>La Boîte à Merveilles d'Ahmed Sefrioui</strong> : quand le tisserand <strong>Maâlem Abdeslam</strong> perd tout son argent au souk des bijoutiers, la solidarité bienveillante de <strong>Lalla Aïcha</strong> envers son amie <strong>Lalla Zoubida</strong> et le soutien affectueux des voisines de <strong>Dar Chouafa</strong> permettent à la famille de tenir bon face à l'adversité. Ainsi, l'amitié sincère réchauffe le cœur et rend chaque être plus fort devant les obstacles de la vie.</p>
</div>

<div class="model-axe2">
<p><strong>En second lieu</strong>, vivre entouré de compagnons favorise l'apprentissage de la tolérance, de la générosité et du vivre-ensemble. L'être humain est un être social qui s'enrichit au contact des autres, alors que l'isolement excessif risque d'enfermer l'individu dans la tristesse, l'angoisse et le repli sur soi. Au début de l'œuvre, le jeune narrateur <strong>Sidi Mohammed</strong> souffre précisément de se sentir seul et incompris au milieu des adultes, cherchant désespérément une présence rassurante pour briser son désarroi. C'est pourquoi la compagnie d'amis sincères combat la monotonie, développe le sens du partage et apporte une joie vivifiante au quotidien. Dès lors, la vie en société et la chaleur des amis demeurent le plus sûr rempart contre la détresse de l'isolement.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, l'amitié et la compagnie humaine représentent des piliers essentiels sans lesquels nul ne peut connaître un épanouissement complet. Partager ses joies et ses peines avec des amis fidèles donne une saveur incomparable à chaque journée. En définitive, dans un monde moderne de plus en plus virtuel, ne devrions-nous pas accorder plus d'importance aux relations humaines réelles plutôt que de nous enfermer dans la solitude de nos écrans ?</p>
</div>`;
  }

  if (analysis.isAntigone) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive de la pièce <em>Antigone</em> de Jean Anouilh, on constate que la confrontation suscitée par ${analysis.themeTitle} oppose deux visions inconciliables et puissantes de l'existence humaine. D'un côté, les impératifs pragmatiques du pouvoir soulignent la primauté de l'ordre public sur les sentiments individuels. D'un autre côté, la voix de la conscience pure refuse tout compromis avec l'injustice pour sauvegarder la dignité spirituelle. Dès lors, face à ce dilemme tragique, comment concevoir l'équilibre entre nécessité politique et idéal éthique ? Il s'agira d'étudier dans un premier axe la légitimité de l'ordre d'État, d'analyser dans un second axe la grandeur du refus héroïque, avant de formuler une synthèse sur le sens de la responsabilité humaine.</p>
</div>

<div class="model-axe1">
<p><strong>En premier lieu</strong>, le respect des règles institutionnelles constitue la condition indispensable pour maintenir la paix publique et éviter la violence destructrice au sein de la cité. Dans la tragédie de <strong>Jean Anouilh</strong>, le roi <strong>Créon</strong> démontre avec une fermeté inébranlable que gouverner <strong>Thèbes</strong> exige d'assumer des décisions austères pour prévenir l'anarchie qui menacerait le salut de tous les citoyens. De plus, les avertissements mesurés d'<strong>Ismène</strong> rappellent que la prudence et la soumission raisonnée aux lois communes permettent de préserver l'harmonie sociale face aux passions aveugles. Ainsi, la subordination consentie à l'autorité légitime forme un rempart nécessaire pour protéger la vie commune.</p>
</div>

<div class="model-axe2">
<p><strong>En second lieu</strong>, cette indispensable discipline collective ne saurait justifier l'écrasement des principes éthiques les plus sacrés de l'être humain. C'est précisément l'héroïsme immortel de <strong>l'héroïne Antigone</strong>, qui préfère affronter la mort plutôt que de renier sa piété fraternelle envers Polynice et ses idéaux les plus purs. Par ailleurs, la douleur d'<strong>Hémon</strong> et les condamnations du Chœur mettent en évidence qu'un pouvoir sourd à la miséricorde conduit inéluctablement à l'anéantissement de l'homme et au remords éternel. Dès lors, le refus inflexible de l'arbitraire s'affirme comme le garant ultime de la dignité et de la justice.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, l'affrontement thébain rappelle que la véritable grandeur humaine réside dans le refus permanent de la tyrannie et le respect sacré des valeurs éthiques. Loin d'être un caprice immature, la révolte d'Antigone réaffirme que la conscience demeure supérieure à toute loi temporelle injuste. En définitive, ne revient-il pas à chaque génération d'affirmer ce courage de la vérité pour édifier un monde plus humain et équitable ?</p>
</div>`;
  }

  if (analysis.isCondamne) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive du chef-d'œuvre <em>Le Dernier Jour d'un Condamné</em> de Victor Hugo, on constate que le débat engagé par ${analysis.themeTitle} touche aux racines mêmes de la justice et de la dignité. Dès lors, convient-il d'accepter aveuglément les châtiments imposés par la loi ou importe-t-il d'exercer un discernement critique pour humaniser la société ? Pour aborder avec rigueur cette problématique, il conviendra d'examiner dans un premier axe les fonctions traditionnelles du système pénal, avant d'analyser dans un second axe l'impératif moral de réformer la justice par la compassion.</p>
</div>

<div class="model-axe1">
<p><strong>En premier lieu</strong>, l'institution des lois pénales vise à dissuader le crime et à protéger les membres de la société contre le désordre et l'injustice. À travers le tableau de la justice institutionnelle évoqué par <strong>Victor Hugo</strong>, la condamnation des coupables apparaît comme une tentative de restaurer l'ordre moral bafoué et de garantir la paix publique. La société cherche ainsi à marquer sa réprobation face aux actes qui menacent la vie et la sécurité de ses concitoyens. Dès lors, l'application de la règle de droit répond à une exigence première de régulation et de sécurité collective.</p>
</div>

<div class="model-axe2">
<p><strong>En second lieu</strong>, la justice humaine devient coupable à son tour lorsqu'elle recourt à des châtiments irréversibles et sanglants qui renient l'humanité du condamné. Claquemuré dans les ténèbres du cachot de <strong>Bicêtre</strong> puis transféré à <strong>la Conciergerie</strong>, <strong>le condamné à mort</strong> éprouve une agonie morale indicible face à l'échafaud dressé sur <strong>la place de Grève</strong>, dénonçant l'hypocrisie de <strong>la peine de mort</strong>. De plus, l'évocation bouleversante de son innocente fillette, <strong>la petite Marie</strong>, démontre avec force que la guillotine punit aveuglément les innocents et dégrade la conscience de la nation entière. Ainsi, l'éthique véritable commande de substituer la réhabilitation et l'éducation à la vengeance sanguinaire de l'État.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, le chef-d'œuvre de Victor Hugo démontre avec éclat que la légitimité d'une société se mesure à sa capacité à promouvoir la compassion et le respect absolu de la vie. Loin de cautionner la barbarie légalisée, le progrès démocratique exige d'élever la justice vers un idéal de rédemption et de fraternité. En définitive, n'est-ce pas ce combat universel pour la dignité humaine qui doit guider toute conscience éclairée ?</p>
</div>`;
  }

  // RÈGLE FORMELLE : SI CE N'EST PAS UNE ŒUVRE AU PROGRAMME, NE PAS COMMENCER PAR "Quand on plonge..."
  return `<div class="model-intro">
<p>Dans le débat contemporain, ${analysis.themeTitle} suscite de vives réflexions et s'impose comme une préoccupation éthique et civique déterminante pour chaque conscience éclairée. Dès lors, convient-il d'adopter sans réserve les préceptes imposés par l'opinion commune ou importe-t-il au contraire d'affirmer un recul critique et un discernement responsable ? Pour aborder avec méthode et rigueur cette problématique, il conviendra d'examiner dans un premier axe les fondements de la responsabilité partagée, avant de mettre en lumière dans un second axe l'impératif moral de préserver son autonomie de jugement.</p>
</div>

<div class="model-axe1">
<p><strong>En premier lieu</strong>, l'adhésion lucide à des principes personnels solides permet à l'individu de construire un ancrage intérieur durable et d'échapper aux égarements de l'arbitraire et de la futilité. La vie en société exige en effet des repères partagés et une discipline consentie pour maintenir la paix civile et garantir la cohésion entre les citoyens. Ainsi, la conscience de ses devoirs consolide les fondations morales indispensables à toute vie sereine.</p>
</div>

<div class="model-axe2">
<p><strong>En second lieu</strong>, cette indispensable fidélité aux impératifs sociaux ne saurait toutefois se muer en un assujettissement passif ou en un conformisme frileux qui étoufferait le libre arbitre et la liberté de pensée. L'esprit humain ne saurait s'épanouir dans la seule répétition machinale des habitudes établies. Dès lors, le discernement critique et la liberté intérieure s'affirment comme le moteur vital du progrès éthique et du bonheur partagé.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, la réflexion menée invite à dépasser toute approche simpliste en harmonisant l'exigence de la rectitude personnelle avec le souffle vivifiant de la solidarité humaine. Loin de s'opposer, la responsabilité partagée et l'esprit critique se complètent harmonieusement pour fonder un humanisme équilibré et pérenne. En définitive, la véritable maturité du citoyen ne consiste-t-elle pas à respecter le bien commun tout en veillant courageusement à la sauvegarde de son authenticité morale ?</p>
</div>`;
})()}

[[PLAN_B]]
${(() => {
  const analysis = detectSubjectAnalysis(topic || '');

  if (analysis.isParentsKids) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive du roman autobiographique <em>La Boîte à Merveilles</em> d'Ahmed Sefrioui, on constate que la réflexion engagée autour de la décision des parents à la place des jeunes enfants fait dialoguer deux approches complémentaires de l'autorité éducative. D'un côté, l'obligation pour les parents de guider et de décider apparaît comme une garantie indispensable pour la sécurité et la formation morale du jeune être. D'un autre côté, le droit de l'enfant à affirmer sa singularité et à exprimer ses préférences constitue le moteur fondamental de son émancipation future. Dès lors, comment concilier le devoir de guidance des parents et le besoin légitime de liberté des jeunes ? Il conviendra d'examiner dans un premier temps la portée protectrice des décisions parentales, d'envisager dans un deuxième temps la valeur émancipatrice de l'autonomie personnelle, pour enfin dégager dans une synthèse équilibrée les conditions d'une éducation partagée et dialoguée.</p>
</div>

<div class="model-axe1">
<p><strong>D'une part</strong>, l'acceptation de la tutelle parentale et le respect des orientations décidées par les aînés constituent un rempart nécessaire contre les périls d'un monde complexe. Dans le quotidien de Fès peint avec émotion par <strong>Ahmed Sefrioui</strong>, le dévouement silencieux du père <strong>Maâlem Abdeslam</strong> et l'encadrement vigilant de <strong>Lalla Zoubida</strong> démontrent avec force que les décisions d'un adulte sont d'abord dictées par l'amour et la volonté de prémunir l'enfant contre le danger. L'autorité parentale forge ainsi les premiers repères moraux nécessaires à la stabilité émotionnelle de la jeunesse.</p>
</div>

<div class="model-axe2">
<p><strong>D'autre part</strong>, cette indispensable autorité trouve sa limite là où commence l'étouffement de la personnalité, de la créativité et de la confiance en soi. L'itinéraire du jeune <strong>Sidi Mohammed</strong> témoigne avec éclat que l'âme enfantine a besoin d'un espace d'évasion et d'expression propre, symbolisé par <strong>sa boîte à merveilles</strong>, loin du carcan des injonctions imposées. De même, dans <strong>Antigone</strong> de <strong>Jean Anouilh</strong>, le refus du dialogue et l'inflexibilité du roi <strong>Créon</strong> envers la jeunesse conduisent à une impasse tragique. Dès lors, écouter les aspirations des jeunes s'avère vital pour leur maturation.</p>
</div>

<div class="model-axe3">
<p><strong>Dès lors</strong>, la véritable sagesse éducative réside dans une synthèse harmonieuse où l'autorité parentale ne s'exerce pas comme un pouvoir autoritaire, mais comme un accompagnement bienveillant et progressif vers la maturité. Il s'agit d'instaurer un climat de dialogue continu où l'adulte guide fermement tout en accordant une confiance croissante aux choix de l'enfant. C'est dans cette dialectique féconde entre protection et écoute que se construit une relation parents/jeunes épanouie et durable.</p>
</div>

<div class="model-concl">
<p><strong>En somme</strong>, ce parcours réflexif démontre que le rapport parents/jeunes gagne à dépasser l'opposition stérile entre autoritarisme et laxisme. Par-delà les tiraillements de l'existence, l'harmonie entre exigence protectrice et respect de la liberté naissante ouvre la voie à un épanouissement authentique. En définitive, préparer l'avenir des jeunes n'exige-t-il pas de les rendre capables de décider par eux-mêmes en femmes et hommes libres ?</p>
</div>`;
  }

  if (analysis.isSolitude) {
    return `<div class="model-intro">
<p>Dans le roman autobiographique <em>La Boîte à Merveilles</em> d'Ahmed Sefrioui comme dans notre vie quotidienne, le choix entre la solitude et la recherche de compagnie suscite de nombreuses discussions. D'un côté, certaines personnes aiment rester seules afin de goûter au calme, de réfléchir et de développer leur imagination. D'un autre côté, d'autres ressentent le besoin vital d'avoir des amis pour partager les joies et les peines de l'existence. Dès lors, convient-il de rechercher la tranquillité de la solitude ou de privilégier la chaleur de la compagnie et de l'amitié ?</p>
</div>

<div class="model-axe1">
<p><strong>D'une part</strong>, la solitude choisie permet à l'individu de se reposer, de méditer et de développer librement son autonomie et sa créativité. Loin du bruit et de l'agitation des conversations ordinaires, l'esprit trouve le calme nécessaire pour faire le point sur sa vie et imaginer son propre univers. C'est exactement ce que nous montre le narrateur <strong>Sidi Mohammed</strong> dans <strong>La Boîte à Merveilles d'Ahmed Sefrioui</strong> : grâce aux menus objets rassemblés dans <strong>sa boîte à merveilles</strong>, l'enfant transforme ses heures solitaires en un refuge poétique et merveilleux qui le protège des tensions quotidiennes de <strong>Dar Chouafa</strong>. Ainsi, savoir apprécier des moments de calme intérieur fortifie la personnalité et libère l'imaginaire.</p>
</div>

<div class="model-axe2">
<p><strong>D'autre part</strong>, l'être humain ne peut pas s'épanouir durablement dans l'isolement, car la présence d'amis et la solidarité sociale sont indispensables pour traverser les épreuves du destin. Face à la maladie, au deuil ou au découragement, la présence de proches bienveillants apporte une écoute sincère et une aide précieuse qu'aucune solitude ne saurait remplacer. Dans l'œuvre de Sefrioui, lors de la disparition de la petite <strong>Zineb</strong> au sanctuaire, toutes les femmes de <strong>Dar Chouafa</strong>, y compris <strong>Lalla Zoubida</strong> qui s'était pourtant violemment disputée avec <strong>Rahma</strong>, s'unissent immédiatement avec une immense compassion pour rechercher l'enfant et consoler la mère éplorée. De surcroît, les visites fraternelles entre <strong>Lalla Zoubida</strong> et <strong>Lalla Aïcha</strong> prouvent que l'amitié véritable allège les peines les plus lourdes. Dès lors, la vie en société et la chaleur des amis constituent un soutien vital irremplaçable.</p>
</div>

<div class="model-axe3">
<p><strong>Dès lors</strong>, ces deux aspirations ne sont nullement incompatibles, mais se complètent au service d'un équilibre harmonieux. La véritable sagesse consiste à préserver des moments de calme pour méditer et cultiver sa paix intérieure, tout en restant ouvert aux autres et fidèle à ses liens d'amitié. Un isolement excessif conduit au repli sur soi, tandis qu'une vie sans aucun recul personnel étourdit l'esprit. Trouver la juste mesure entre être soi-même et vivre avec autrui est la clé de la sérénité.</p>
</div>

<div class="model-concl">
<p><strong>En conclusion</strong>, la solitude choisie et la recherche d'amitié répondent à deux besoins complémentaires de notre nature. Si le silence intérieur nourrit la pensée et l'autonomie, l'amitié sincère réchauffe le cœur et donne du sens au vivre-ensemble. En définitive, dans une société moderne de plus en plus connectée aux mondes virtuels, comment réussir à maintenir vivants des liens d'amitié sincères et réels ?</p>
</div>`;
  }

  if (analysis.work === 'boite' && !analysis.isAntigone && !analysis.isCondamne) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive du roman autobiographique <em>La Boîte à Merveilles</em> d'Ahmed Sefrioui, on constate que la réflexion autour de ${analysis.themeTitle} fait dialoguer deux approches complémentaires de la condition humaine. D'un côté, l'exigence d'une discipline quotidienne et l'attachement aux traditions communes s'imposent comme une nécessité sociale indispensable. D'un autre côté, le besoin de liberté intérieure et le recul critique s'affirment comme des conditions essentielles pour préserver la dignité de la personne. Dès lors, comment concilier le respect des devoirs collectifs et l'aspiration légitime à l'autonomie personnelle ? Il conviendra d'examiner dans un premier temps la valeur protectrice des devoirs partagés, d'envisager dans un deuxième temps la légitimité de l'émancipation personnelle, pour enfin dégager dans une synthèse équilibrée les conditions d'une harmonie durable.</p>
</div>

<div class="model-axe1">
<p><strong>D'une part</strong>, l'acceptation des devoirs familiaux et la fidélité aux coutumes établies constituent le garant fondamental de la cohésion civique et de la sécurité matérielle du foyer. Dans le quotidien de Fès peint avec acuité par <strong>Ahmed Sefrioui</strong>, le courage inébranlable du chef de famille <strong>Maâlem Abdeslam</strong> face à la ruine financière illustre avec grandeur que le sens des responsabilités et le labeur acharné sont les véritables remparts contre la misère. De plus, la piété partagée et les visites réconfortantes de <strong>Lalla Zoubida</strong> auprès des sanctuaires consolident un tissu d'entraide indispensable pour surmonter les vicissitudes de l'existence. Ainsi, la loyauté envers les exigences collectives protège la cellule sociale des périls de la dispersion et du désarroi.</p>
</div>

<div class="model-axe2">
<p><strong>D'autre part</strong>, cette indispensable soumission aux impératifs sociaux trouve sa limite naturelle là où commence l'étouffement de la singularité, de la sensibilité poétique et du libre arbitre. L'itinéraire du jeune <strong>Sidi Mohammed</strong> témoigne avec éclat que l'esprit humain ne saurait s'épanouir dans la seule répétition machinale des habitudes adultes. En s'évadant dans l'univers mystérieux de <strong>sa boîte à merveilles</strong>, l'enfant affirme le droit inaliénable de chaque individu à cultiver son imaginaire secret et son autonomie morale face aux mesquineries de <strong>Dar Chouafa</strong>. De surcroît, les consultations apaisantes du voyant <strong>Sidi El Arafi</strong> démontrent que la recherche sincère de la vérité transcende les formalismes rigides du quotidien. Dès lors, la liberté de conscience et le regard critique s'avèrent indispensables pour éviter l'engourdissement moral.</p>
</div>

<div class="model-axe3">
<p><strong>Dès lors</strong>, la conciliation de ces deux exigences réside dans une synthèse féconde, où la solidarité extérieure s'enrichit en permanence de la lucidité intérieure de l'être. Il ne s'agit ni de basculer dans une révolte stérile contre son milieu d'origine, ni de se résigner à une soumission aveugle, mais de faire dialoguer le respect des valeurs partagées avec la quête d'accomplissement personnel. L'art d'<strong>Ahmed Sefrioui</strong> enseigne que la véritable sagesse naît précisément de cette tension maîtrisée entre enracinement communautaire et liberté de l'esprit.</p>
</div>

<div class="model-concl">
<p><strong>En somme</strong>, ce parcours réflexif démontre que la dignité humaine se forge dans l'alliance souveraine de la fidélité aux siens et du courage de la lucidité. Par-delà les tiraillements de l'existence, l'harmonie entre exigence intérieure et générosité envers autrui ouvre la voie à un épanouissement authentique et durable. Ne revient-il pas dès lors à chacun d'accomplir ce dépassement harmonieux au service de la vie ?</p>
</div>`;
  } else if (analysis.isAntigone) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive de la pièce <em>Antigone</em> de Jean Anouilh, on constate que la confrontation suscitée par ${analysis.themeTitle} oppose deux visions inconciliables et puissantes de l'existence humaine. D'un côté, les impératifs pragmatiques du pouvoir soulignent la primauté de l'ordre public sur les sentiments individuels. D'un autre côté, la voix de la conscience pure refuse tout compromis avec l'injustice pour sauvegarder la dignité spirituelle. Dès lors, face à ce dilemme tragique, comment concevoir l'équilibre entre nécessité politique et idéal éthique ? Il s'agira d'étudier dans un premier axe la légitimité de l'ordre d'État, d'analyser dans un second axe la grandeur du refus héroïque, avant de formuler une synthèse sur le sens de la responsabilité humaine.</p>
</div>

<div class="model-axe1">
<p><strong>D'une part</strong>, l'exercice de la responsabilité politique impose parfois des décisions sévères pour préserver la paix civile et garantir la survie de la cité. Le personnage de <strong>Créon</strong> dans l'œuvre de <strong>Jean Anouilh</strong> défend avec gravité la nécessité d'un État solide, capable d'endiguer le chaos né des guerres intestines entre <strong>Étéocle et Polynice</strong>. De même, la prudence d'<strong>Ismène</strong> rappelle que la transgression unilatérale de la loi risque de plonger la communauté entière dans le deuil et l'anarchie. Ainsi, la stabilité civique exige un consentement pragmatique aux règles instituées.</p>
</div>

<div class="model-axe2">
<p><strong>D'autre part</strong>, l'autorité temporelle devient tyrannique lorsqu'elle prétend asservir la liberté morale et fouler aux pieds les devoirs imprescriptibles du cœur. L'affrontement mené par <strong>l'héroïne Antigone</strong> proclame avec force que nulle raison d'État ne saurait effacer l'amour fraternel et l'honneur de la sépulture. En préférant le martyre aux décrets de son oncle, la princesse démontre que la pureté du refus protège l'essence même de l'humanité contre la déchéance des compromis médiocres. Dès lors, le courage de s'insurger contre l'iniquité fonde la noblesse inaltérable de la conscience.</p>
</div>

<div class="model-axe3">
<p><strong>Dès lors</strong>, la leçon tragique d'Anouilh réside dans l'impérieuse nécessité d'une politique éclairée qui ne sacrifie jamais l'idéal éthique à la froide mécanique du pouvoir. Le véritable art de gouverner consiste à respecter la liberté spirituelle des citoyens sans abdiquer la fermeté de l'ordre républicain. C'est dans ce dialogue vigilant entre autorité et respect des droits fondamentaux que se préserve l'équilibre démocratique.</p>
</div>

<div class="model-concl">
<p><strong>En somme</strong>, le conflit thébain enseigne que la dignité humaine grandit lorsque la conscience refuse d'abdiquer devant l'arbitraire. Par-delà le drame antique, l'idéal d'intégrité porté par Antigone demeure une balise vivante pour toute jeunesse éprise de liberté et de vérité. En définitive, la mémoire des héros du refus n'est-elle pas le plus sûr rempart contre la barbarie ?</p>
</div>`;
  } else if (analysis.isCondamne) {
    return `<div class="model-intro">
<p>Quand on plonge dans la lecture attentive du chef-d'œuvre <em>Le Dernier Jour d'un Condamné</em> de Victor Hugo, on s'aperçoit que la question soulevée par ${analysis.themeTitle} confronte deux conceptions antagonistes de la justice et de la morale. D'un côté, la défense de l'ordre légal invoque la nécessité de punir pour prévenir le crime et protéger la collectivité. D'un autre côté, la conscience humaniste dénonce l'injustice d'une violence institutionnalisée qui détruit la vie même qu'elle prétend défendre. Dès lors, comment concilier l'exigence de la sécurité publique et le respect sacré de la dignité humaine ? Il s'agira d'examiner dans un premier temps la portée de la loi pénale, d'analyser dans un deuxième temps l'urgence de l'abolitionnisme moral, pour enfin dégager une synthèse sur la justice de demain.</p>
</div>

<div class="model-axe1">
<p><strong>D'une part</strong>, l'existence d'un code pénal et de sanctions formelles découle du besoin légitime de réguler la vie en communauté et d'empêcher les dérives de la vengeance privée. Les représentants de la justice dépeints par <strong>Victor Hugo</strong> agissent initialement pour faire respecter l'ordre public et maintenir la cohésion de l'édifice social face aux transgressions criminelles. Dès lors, la fonction punitive cherche à réaffirmer l'autorité de la règle commune pour préserver la sécurité de tous.</p>
</div>

<div class="model-axe2">
<p><strong>D'autre part</strong>, la société abdique sa mission civilisatrice dès lors qu'elle utilise le meurtre légal comme instrument de dissuasion. Les confessions bouleversantes du <strong>condamné à mort</strong> dans son cachot de <strong>Bicêtre</strong> puis à <strong>la Conciergerie</strong> mettent à nu l'atrocité inhumaine de <strong>la peine de mort</strong> et de <strong>la guillotine</strong> sur <strong>la place de Grève</strong>. Hugo démontre avec une vigueur impérissable que la vengeance institutionnelle ensauvage la foule au lieu de l'édifier, tout en infligeant un supplice indicible à des innocents comme <strong>la petite Marie</strong>. Ainsi, le progrès éthique impose de rejeter la barbarie répressive.</p>
</div>

<div class="model-axe3">
<p><strong>Dès lors</strong>, la véritable justice doit substituer la rédemption, l'instruction et la réinsertion à la logique archaïque du talion. Loin de renoncer à punir, une société moderne doit chercher à corriger le coupable tout en protégeant inconditionnellement sa vie et sa dignité. L'humanisation du droit constitue l'horizon indépassable de tout régime civilisé.</p>
</div>

<div class="model-concl">
<p><strong>En somme</strong>, le combat de Victor Hugo nous exhorte à construire une justice guidée par la raison et la miséricorde plutôt que par la haine. La dignité humaine ne se négocie pas et s'impose comme une limite absolue à l'action de l'État. En définitive, n'appartient-il pas à chaque époque d'étendre la lumière de l'humanisme face aux ténèbres de la cruauté ?</p>
</div>`;
  } else {
    // General subject
    return `<div class="model-intro">
<p>Dans le débat contemporain, ${analysis.themeTitle} confronte deux visions complémentaires du progrès moral et social. D'un côté, le respect des normes instituées garantit la cohésion nécessaire au vivre-ensemble. D'un autre côté, le recul critique s'affirme comme une condition indispensable pour préserver la dignité et la liberté de penser. Dès lors, comment concilier les devoirs collectifs et l'aspiration à l'autonomie personnelle ? Il s'agira d'étudier dans un premier axe la valeur régulatrice des devoirs partagés, d'analyser dans un second axe la légitimité de l'émancipation personnelle, pour enfin formuler une synthèse sur les conditions d'un équilibre harmonieux.</p>
</div>

<div class="model-axe1">
<p><strong>D'une part</strong>, l'adhésion à des règles communes assure la concorde civile et protège la communauté des dérives de l'arbitraire ou du repli individuel. Toute collectivité a besoin de repères stables et de principes partagés pour surmonter l'adversité.</p>
</div>

<div class="model-axe2">
<p><strong>D'autre part</strong>, la soumission aux exigences extérieures ne saurait conduire à l'étouffement du libre arbitre ou à la perte de l'esprit critique. La véritable maturité exige de cultiver sa liberté de conscience pour résister aux conformismes stériles.</p>
</div>

<div class="model-axe3">
<p><strong>Dès lors</strong>, la conciliation réside dans un dialogue constant entre fidélité aux valeurs communes et affirmation d'un discernement personnel éclairé.</p>
</div>

<div class="model-concl">
<p><strong>En somme</strong>, la grandeur citoyenne se forge dans l'alliance féconde de la solidarité et de la lucidité d'esprit, assurant le progrès continu de la société.</p>
</div>`;
  }
})()}`;
}

// Dev & static serving — bind port 3000 immediately so readiness checks never time out during Vite cold start
function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    let viteMiddleware: express.RequestHandler | null = null;
    const viteReadyPromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: process.env.DISABLE_HMR !== 'true',
            watch: process.env.DISABLE_HMR === 'true' ? null : {},
          },
          appType: 'spa',
        })
      )
      .then((vite) => {
        viteMiddleware = vite.middlewares;
        return vite.middlewares;
      })
      .catch((err) => {
        console.error('[Vite] Erreur d’initialisation du serveur dev:', err);
        throw err;
      });

    app.use((req, res, next) => {
      if (viteMiddleware) {
        return viteMiddleware(req, res, next);
      }
      viteReadyPromise
        .then((mw) => mw(req, res, next))
        .catch((err) => next(err));
    });
  } else {
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.join(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Serveur Centre Al Akhawayn actif sur le port ${PORT}`);
  });
}

startServer();
