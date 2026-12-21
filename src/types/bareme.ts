export interface GradingCriterion {
  id: string;
  label: string;
  maxPoints: number;
  description?: string;
}

export interface GradingBareme {
  total: number;
  isCustom: boolean;
  sourceLabel?: string;
  criteria: GradingCriterion[];
}

export interface CriterionScoreResult {
  id: string;
  label: string;
  score: number;
  maxPoints: number;
  justification?: string;
}

export interface GradingGridResult {
  totalMax: number;
  totalScore: number;
  isCustom: boolean;
  criteria: CriterionScoreResult[];
}

export const DEFAULT_BAREME: GradingBareme = {
  total: 10,
  isCustom: false,
  sourceLabel: 'Barème officiel standard',
  criteria: [
    {
      id: 'consigne',
      label: 'Consigne',
      maxPoints: 2,
      description: 'Respect du sujet et de la consigne',
    },
    {
      id: 'structure',
      label: 'Structure',
      maxPoints: 2,
      description: 'Organisation, cohérence et connecteurs logiques',
    },
    {
      id: 'arguments',
      label: 'Arguments',
      maxPoints: 2,
      description: 'Pertinence des arguments et des exemples',
    },
    {
      id: 'langue',
      label: 'Langue',
      maxPoints: 2.5,
      description: 'Syntaxe, grammaire, accords et conjugaison',
    },
    {
      id: 'lexique',
      label: 'Lexique',
      maxPoints: 1.5,
      description: 'Richesse et précision du vocabulaire',
    },
  ],
};

export function formatBaremeNumber(val: number): string {
  if (!Number.isFinite(val)) return '0';
  const rounded = Math.round(val * 100) / 100;
  if (Number.isInteger(rounded)) return String(rounded);
  return String(rounded).replace(/\.0+$/, '');
}

export function slugifyCriterionId(label: string, idx: number): string {
  const base = (label || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return base || `critere_${idx + 1}`;
}

/**
 * Détecte un éventuel barème écrit directement dans un énoncé collé/saisi manuellement.
 * Ne se déclenche que si au moins 2 critères chiffrés explicites sont détectés.
 */
export function parseBaremeFromSubjectText(rawText: string): GradingBareme | null {
  const text = (rawText || '').trim();
  if (!text) return null;

  // Chercher des lignes de type "- Respect de la consigne : 2 pts" ou "Langue (4 points)"
  const lines = text.split(/\r?\n/);
  const extracted: GradingCriterion[] = [];
  const seenLabels = new Set<string>();

  const criterionLineRe =
    /^(?:[-•*–—\d.)]+\s*)?([A-Za-zÀ-ÿ][^:\n()]{2,70}?)\s*(?::|\(|-|–)\s*(\d+(?:[.,]\d+)?)\s*(?:pts?|points?)\b\)?/i;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.length > 120) continue;
    // Ignorer les lignes de titre global "Production écrite (10 pts)" ou "Barème : 10 pts"
    if (/^(?:production\s+[eé]crite|bar[eè]me|note|total|crit[eè]res\s+d['’][eé]valuation|notation)\b/i.test(line)) {
      continue;
    }
    const m = line.match(criterionLineRe);
    if (!m) continue;
    const label = m[1].trim().replace(/[:\-–—\s]+$/, '');
    const pts = parseFloat(m[2].replace(',', '.'));
    if (!label || !Number.isFinite(pts) || pts <= 0 || pts > 20) continue;
    const normKey = label.toLowerCase();
    if (seenLabels.has(normKey)) continue;
    seenLabels.add(normKey);
    extracted.push({
      id: slugifyCriterionId(label, extracted.length),
      label,
      maxPoints: Math.round(pts * 100) / 100,
    });
  }

  if (extracted.length >= 2) {
    const sum = Math.round(extracted.reduce((acc, c) => acc + c.maxPoints, 0) * 100) / 100;
    if (sum >= 2 && sum <= 40) {
      return {
        total: sum,
        isCustom: true,
        sourceLabel: 'Barème imposé par le sujet',
        criteria: extracted,
      };
    }
  }

  return null;
}

/**
 * Valide et nettoie un objet GradingBareme selon les bornes strictes
 * synchronisées avec firebase-blueprint.json et firestore.rules.
 */
export function sanitizeBareme(raw: unknown): GradingBareme | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.criteria) || obj.criteria.length === 0) return undefined;

  const cleanCriteria: GradingCriterion[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < Math.min(obj.criteria.length, 12); i++) {
    const item = obj.criteria[i];
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    const label = typeof c.label === 'string' ? c.label.trim().slice(0, 120) : '';
    const maxPtsNum = Number(c.maxPoints);
    if (!label || !Number.isFinite(maxPtsNum) || maxPtsNum <= 0 || maxPtsNum > 100) continue;

    const rawId = typeof c.id === 'string' ? c.id.trim() : '';
    let safeId = (rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || slugifyCriterionId(label, i)).slice(0, 64);
    if (!safeId) safeId = `critere_${i + 1}`;
    while (usedIds.has(safeId)) {
      safeId = `${safeId.slice(0, 58)}_${i + 1}`;
    }
    usedIds.add(safeId);

    const entry: GradingCriterion = {
      id: safeId,
      label,
      maxPoints: Math.round(maxPtsNum * 100) / 100,
    };
    if (typeof c.description === 'string' && c.description.trim()) {
      entry.description = c.description.trim().slice(0, 240);
    }
    cleanCriteria.push(entry);
  }

  if (cleanCriteria.length === 0) return undefined;

  const sumCriteria = Math.round(cleanCriteria.reduce((acc, c) => acc + c.maxPoints, 0) * 100) / 100;
  const rawTotal = Number(obj.total);
  const total =
    Number.isFinite(rawTotal) && rawTotal >= 1 && rawTotal <= 100 && Math.abs(rawTotal - sumCriteria) <= 0.5
      ? Math.round(rawTotal * 100) / 100
      : sumCriteria;

  if (!Number.isFinite(total) || total < 1 || total > 100) return undefined;

  const sanitized: GradingBareme = {
    total,
    isCustom: Boolean(obj.isCustom ?? true),
    criteria: cleanCriteria,
  };
  if (typeof obj.sourceLabel === 'string' && obj.sourceLabel.trim()) {
    sanitized.sourceLabel = obj.sourceLabel.trim().slice(0, 150);
  }
  return sanitized;
}

