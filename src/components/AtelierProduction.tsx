import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  BookOpen,
  CheckCircle,
  HelpCircle,
  Scale,
  AlignLeft,
  Columns,
  ArrowRight,
  RotateCcw,
  Plus,
  Check,
  ChevronDown,
  ChevronUp,
  X,
  FileCheck2,
  Lightbulb,
  Copy,
  PenTool,
  Layers,
  Info,
  Target,
  Wrench,
  RefreshCw,
} from 'lucide-react';
import {
  CONNECTORS_BY_ROLE,
  OEUVRES_DATA,
  OEUVRES_1ERE_BAC,
  OEUVRES_TRONC_COMMUN,
  OeuvreExample,
  findExamplesMatchingArgument,
  getModelArgumentsForTheme,
  ModelArgument,
} from '../data/oeuvreExamples';
import { RegionalSubject } from '../data/regionalSubjects';

interface AtelierProductionProps {
  sujet: string;
  isSubjectValidated: boolean;
  activeSubjectItem?: RegionalSubject | null;
  initialPlanType?: 'DIALECTIQUE' | 'SIMPLE' | 'ANALYTIQUE' | '';
  filiere?: string;
  isTroncCommun?: boolean;
  precomputedAiAnalysis?: SubjectAnalysis | null;
  isPrecomputingAi?: boolean;
  precomputedAiError?: string | null;
  onRequestReanalyze?: () => void;
  onInjectContent: (content: string, mode?: 'replace' | 'append' | 'insert') => void;
  onClose: () => void;
}

export type PlanType = 'DIALECTIQUE' | 'SIMPLE';
export type EtapeId = 'PLAN' | 'INTRO' | 'DEV_AXE1' | 'DEV_AXE2' | 'CONCL' | 'FINAL';

export interface AtelierChoiceItem {
  label: string;
  text: string;
}

export interface AtelierAiChoices {
  accroches?: AtelierChoiceItem[];
  thesesDialectique?: AtelierChoiceItem[];
  prisesDePositionSimple?: AtelierChoiceItem[];
  prisesDePositionSimpleAlt?: AtelierChoiceItem[];
  problematiquesDialectique?: AtelierChoiceItem[];
  problematiquesSimple?: AtelierChoiceItem[];
  annoncesPlanDialectique?: AtelierChoiceItem[];
  annoncesPlanSimple?: AtelierChoiceItem[];
  dev1ArgsDialectique?: AtelierChoiceItem[];
  dev1ExpsDialectique?: AtelierChoiceItem[];
  dev2ArgsDialectique?: AtelierChoiceItem[];
  dev2ExpsDialectique?: AtelierChoiceItem[];
  dev1ArgsSimple?: AtelierChoiceItem[];
  dev1ExpsSimple?: AtelierChoiceItem[];
  dev2ArgsSimple?: AtelierChoiceItem[];
  dev2ExpsSimple?: AtelierChoiceItem[];
  conclSynthesesDialectique?: AtelierChoiceItem[];
  conclSynthesesSimple?: AtelierChoiceItem[];
  conclOuvertures?: AtelierChoiceItem[];
}

export interface AtelierReformulationPair {
  titleA: string;
  descA: string;
  textA: string;
  titleB: string;
  descB: string;
  textB: string;
}

// Analyseur intelligent du sujet régional pour ancrer les reformulations à 100% sur le sujet
export interface SubjectAnalysis {
  cleanSubject: string;
  themeName: string;
  these1: string;
  these2: string;
  these1Explication: string;
  these2Explication: string;
  questionCentrale: string;
  oeuvreProbable: string;
  // Spécifique pour le Plan Simple (défense résolue d'une seule thèse avec 2 arguments convergents)
  theseSimpleAvis: string;
  arg1Simple: string;
  arg1SimpleExplication: string;
  arg2Simple: string;
  arg2SimpleExplication: string;
  questionSimple: string;
  conclusionFerme: string;

  // Option alternative pour sujet à deux avis (ex: Solitude vs Compagnie)
  hasDualOptions?: boolean;
  optionAName?: string;
  optionBName?: string;
  theseSimpleAvisAlt?: string;
  arg1SimpleAlt?: string;
  arg1SimpleExplicationAlt?: string;
  arg2SimpleAlt?: string;
  arg2SimpleExplicationAlt?: string;
  questionSimpleAlt?: string;
  conclusionFermeAlt?: string;
  syntheseDialectique?: string;
  ouvertureDialectique?: string;
  // Exemples, arguments modèles et choix complets générés sur mesure pour le sujet exact
  exemplesAxe1?: OeuvreExample[];
  exemplesAxe2?: OeuvreExample[];
  modelArgsAxe1?: ModelArgument[];
  modelArgsAxe2?: ModelArgument[];
  modelArgsAxe1Simple?: ModelArgument[];
  modelArgsAxe2Simple?: ModelArgument[];
  aiChoices?: AtelierAiChoices;
  isAiAnalyzed?: boolean;
}

// Cache mémoire partagé des analyses par sujet validé pour éviter tout appel réseau redondant
export const atelierAiAnalysisCache = new Map<string, SubjectAnalysis>();
const atelierReformulationCache = new Map<string, AtelierReformulationPair[]>();

export function buildAtelierAnalysisCacheKey(
  sujet: string,
  titre?: string,
  oeuvre?: string,
  level?: string
): string {
  return `${(sujet || '').trim()}||${(titre || '').trim()}||${(oeuvre || '').trim()}||${(level || '').trim()}`;
}

// Fonction de contraction grammaticale française irréprochable (ex: "de + le choix" -> "du choix", "à + le choix" -> "au choix")
function contractPreposition(prep: 'de' | 'à', text: string): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  if (prep === 'de') {
    if (trimmed.startsWith('le ')) return 'du ' + trimmed.slice(3);
    if (trimmed.startsWith('les ')) return 'des ' + trimmed.slice(4);
    if (trimmed.startsWith("l'") || trimmed.startsWith('l’')) return "de l'" + trimmed.slice(2);
    if (/^[aeiouyhéèêàâôûîï]/i.test(trimmed)) return "d'" + trimmed;
    return 'de ' + trimmed;
  } else {
    // prep === 'à'
    if (trimmed.startsWith('le ')) return 'au ' + trimmed.slice(3);
    if (trimmed.startsWith('les ')) return 'aux ' + trimmed.slice(4);
    if (trimmed.startsWith("l'") || trimmed.startsWith('l’')) return "à l'" + trimmed.slice(2);
    return 'à ' + trimmed;
  }
}

// Nettoyage rigoureux des clauses de thèse pour éliminer tout bégaiement ou double connecteur (« d'autres en revanche estiment au contraire que d'autres en revanche... »)
function cleanThesisClause(text: string): string {
  if (!text) return '';
  let s = text.trim();
  // Nettoyer ponctuations finales si présentes
  s = s.replace(/[.;:?!]+$/, '').trim();
  // Supprimer les connecteurs d'opposition ou d'amorce déjà insérés
  s = s
    .replace(/^(d'autres\s+(en\s+revanche|au\s+contraire|pour\s+leur\s+part)?\s*(estiment|ressentent|pensent|affirment|considèrent|jugent|soutiennent|font\s+valoir)?\s*(au\s+contraire\s+)?que\s*)/i, '')
    .replace(/^(d'autres\s+(en\s+revanche|au\s+contraire)\s*)/i, '')
    .replace(/^(en\s+revanche\s*,?\s*|au\s+contraire\s*,?\s*|néanmoins\s*,?\s*|cependant\s*,?\s*|toutefois\s*,?\s*)/i, '')
    .replace(/^(si\s+(certains|d'aucuns|une\s+partie\s+de\s+l'opinion)\s+(affirment|soutiennent|pensent|estiment|jugent)\s+(avec\s+conviction\s+)?que\s*)/i, '')
    .replace(/^(certains\s+(affirment|soutiennent|pensent|estiment|jugent)\s+(avec\s+conviction\s+)?que\s*)/i, '')
    .replace(/^(certaines\s+personnes\s+(aiment|préfèrent|estiment|pensent|choisissent)\s*)/i, (_match, verb) => {
      const v = (verb || '').toLowerCase();
      if (v === 'aiment' || v === 'préfèrent') return 'le fait de ';
      return '';
    })
    .replace(/^(il\s+est\s+vrai\s+que\s*)/i, '')
    .replace(/^(tandis\s+que\s*|alors\s+que\s*)/i, '')
    .trim();

  // Minuscule sur la première lettre sauf si nom propre (ex: Sidi Mohammed, Antigone)
  const properNouns = ['Sidi', 'Antigone', 'Créon', 'Creon', 'Ismène', 'Ismene', 'Polynice', 'Hémon', 'Hemon', 'Victor', 'Hugo', 'Ahmed', 'Sefrioui'];
  const firstWord = s.split(/\s+/)[0] || '';
  if (!properNouns.includes(firstWord) && s.length > 0) {
    s = s.charAt(0).toLowerCase() + s.slice(1);
  }
  return s;
}

// Nettoyage d'une question problématique pour éviter les doubles ponctuations
function cleanQuestionSentence(q: string): string {
  if (!q) return '';
  let s = q.trim();
  s = s.replace(/^[,\s;:]+/, '').replace(/[?!.\s]+$/, '').trim();
  if (s.length > 0) {
    s = s.charAt(0).toLowerCase() + s.slice(1);
  }
  return s;
}

function analyzeSubjectText(
  rawSubject: string,
  subjectItem?: RegionalSubject | null,
  isTroncCommun = false
): SubjectAnalysis {
  const clean = (rawSubject || '')
    .replace(/^Sujet\s*:\s*/i, '')
    .replace(/^Consigne\s*:\s*/i, '')
    .trim();

  // On analyse UNIQUEMENT le texte réel du sujet saisi (jamais les métadonnées/titres de la bibliothèque)
  const lower = clean.toLowerCase();

  // Détection stricte de l'œuvre selon le niveau scolaire :
  // - Par défaut : "Sujet de Société Général"
  // - En Tronc Commun : on détecte uniquement les œuvres du programme du Tronc Commun si citées dans le sujet.
  // - En 1ère Bac : on détecte uniquement les œuvres du programme de 1ère Bac si citées dans le sujet.
  let oeuvre = 'Sujet de Société Général';
  if (isTroncCommun) {
    if (
      lower.includes('aux champs') ||
      lower.includes('tuvache') ||
      lower.includes('vallin') ||
      lower.includes("d'hubières") ||
      lower.includes("d'hubieres")
    ) {
      oeuvre = 'Aux Champs';
    } else if (
      lower.includes('la ficelle') ||
      lower.includes('hauchecorne') ||
      lower.includes('malandain') ||
      lower.includes('houlbrèque') ||
      lower.includes('houlbreque')
    ) {
      oeuvre = 'La Ficelle';
    } else if (
      lower.includes('chevalier double') ||
      lower.includes('théophile gautier') ||
      lower.includes('theophile gautier') ||
      /\boluf\b/.test(lower) ||
      lower.includes('étoile rouge') ||
      lower.includes('etoile rouge')
    ) {
      oeuvre = 'Le Chevalier double';
    } else if (
      lower.includes("vénus d'ille") ||
      lower.includes("venus d'ille") ||
      lower.includes('mérimée') ||
      lower.includes('merimee') ||
      lower.includes('peyrehorade')
    ) {
      oeuvre = "La Vénus d'Ille";
    } else if (
      lower.includes('bourgeois gentilhomme') ||
      lower.includes('molière') ||
      lower.includes('moliere') ||
      lower.includes('jourdain') ||
      lower.includes('mamamouchi') ||
      lower.includes('cléonte') ||
      lower.includes('cleonte') ||
      lower.includes('dorante')
    ) {
      oeuvre = 'Le Bourgeois gentilhomme';
    }
  } else {
    if (
      lower.includes('antigone') ||
      lower.includes('créon') ||
      lower.includes('creon') ||
      lower.includes('anouilh') ||
      lower.includes('ismène') ||
      lower.includes('ismene') ||
      lower.includes('polynice') ||
      lower.includes('thèbes')
    ) {
      oeuvre = 'Antigone';
    } else if (
      lower.includes('condamné') ||
      lower.includes('condamne') ||
      lower.includes('victor hugo') ||
      lower.includes('bicêtre') ||
      lower.includes('bicetre') ||
      lower.includes('conciergerie') ||
      lower.includes('friauche')
    ) {
      oeuvre = 'Le Dernier Jour d’un Condamné';
    } else if (
      lower.includes('boîte à merveilles') ||
      lower.includes('boite a merveilles') ||
      lower.includes('boite à merveilles') ||
      lower.includes('sefrioui') ||
      lower.includes('chouafa') ||
      lower.includes('zoubida') ||
      lower.includes('sidi mohammed') ||
      lower.includes('dar chouafa') ||
      lower.includes('maâlem') ||
      lower.includes('abdeslem') ||
      lower.includes('abdeslam') ||
      lower.includes('abdelkader') ||
      lower.includes('moulay larbi')
    ) {
      oeuvre = 'La Boîte à Merveilles';
    }
  }

  // Extraction thématique précise avec arguments clairs et explications simples
  let themeName = 'cette question majeure de société';
  let these1 = 'cette idée comporte une part indéniable de vérité';
  let these1Explication = 'En effet, cela permet de préserver des repères essentiels et d\'assurer la stabilité collective.';
  let these2 = 'cette vision mérite d\'être nuancée et complétée par d\'autres réalités';
  let these2Explication = 'En effet, une application trop rigide risque de restreindre la liberté individuelle et d\'ignorer la diversité des situations.';
  let questionCentrale = 'dans quelle mesure peut-on considérer cette affirmation comme légitime';
  let theseSimpleAvis = 'cette conviction se révèle pleinement fondée et légitime';
  let arg1Simple = 'elle répond à une exigence éthique et humaine fondamentale';
  let arg1SimpleExplication = 'En effet, elle permet à l\'individu de rester fidèle à ses valeurs et de protéger sa dignité.';
  let arg2Simple = 'elle favorise la cohésion et le respect mutuel au sein de la société';
  let arg2SimpleExplication = 'En effet, une communauté qui s\'appuie sur ce principe garantit la paix et l\'épanouissement partagé.';
  let questionSimple = 'en quoi cette prise de position constitue-t-elle une évidence incontestable';
  let conclusionFerme = 'ce principe s\'impose avec force comme une vérité fondamentale à préserver';
  let syntheseDialectique = '';
  let ouvertureDialectique = '';

  let hasDualOptions = false;
  let optionAName = '';
  let optionBName = '';
  let theseSimpleAvisAlt = '';
  let arg1SimpleAlt = '';
  let arg1SimpleExplicationAlt = '';
  let arg2SimpleAlt = '';
  let arg2SimpleExplicationAlt = '';
  let questionSimpleAlt = '';
  let conclusionFermeAlt = '';

  // 1. CAS PARTICULIER FONDAMENTAL : LA SOLITUDE FACE AU BESOIN DE COMPAGNIE ET D'AMITIÉ
  if (
    (lower.includes('compagnie') && (lower.includes('seul') || lower.includes('solitude'))) ||
    lower.includes('solitude versus compagnie') ||
    (lower.includes('rester seule') && lower.includes('ami'))
  ) {
    themeName = 'le choix entre la solitude et la recherche de compagnie';
    these1 = 'le recueillement solitaire permet de cultiver la paix intérieure et l\'autonomie';
    these1Explication = 'En effet, le recueillement solitaire offre un havre protecteur pour réfléchir et rêver en profondeur, à l\'image de Sidi Mohammed dans son univers secret.';
    these2 = 'la présence d\'amis et la vie en communauté demeurent indispensables au bonheur et à l\'épanouissement';
    these2Explication = 'En effet, l\'être humain a un besoin fondamental d\'écoute, de dialogue sincère et d\'entraide pour s\'épanouir harmonieusement au milieu des siens.';
    questionCentrale = 'convient-il de rechercher la tranquillité de la solitude ou de privilégier la chaleur de la compagnie et de l\'amitié';
    syntheseDialectique = "l'épanouissement humain réside dans une harmonie féconde entre le ressourcement solitaire et la chaleur indispensable de la vie sociale et de l'amitié";
    ouvertureDialectique = "comment préserver des espaces d'authenticité et de paix intérieure dans un monde contemporain hyperconnecté ?";

    // Option A : Préférer avoir de la compagnie (défense de la sociabilité et des amis)
    hasDualOptions = true;
    optionAName = 'Préférer avoir de la compagnie (l\'amitié, la vie sociale)';
    optionBName = 'Préférer rester seul(e) (le calme, l\'autonomie, l\'imagination)';

    theseSimpleAvis = 'la recherche de la compagnie et l\'attachement à des amis sincères sont indispensables pour s\'épanouir et briser l\'isolement';
    arg1Simple = 's\'entourer d\'amis et de proches apporte un réconfort moral inestimable face aux épreuves de l\'existence';
    arg1SimpleExplication = 'En effet, pouvoir confier ses doutes et partager ses peines avec des personnes de confiance réchauffe le cœur et rend plus fort face aux difficultés.';
    arg2Simple = 'la compagnie et la vie en société favorisent l\'ouverture d\'esprit, la solidarité et l\'apprentissage du vivre-ensemble';
    arg2SimpleExplication = 'En effet, le repli sur soi enferme l\'individu dans l\'égoïsme, tandis que le contact d\'autrui forge la tolérance et la générosité.';
    questionSimple = 'pour quelles raisons la présence d\'amis et la chaleur humaine sont-elles indispensables à notre bonheur';
    conclusionFerme = 'la présence d\'amis fidèles et la chaleur des relations humaines constituent le plus précieux des trésors pour mener une vie équilibrée et heureuse';

    // Option B : Préférer rester seul(e)
    theseSimpleAvisAlt = 'la solitude choisie et le recueillement constituent un espace précieux pour forger son autonomie et stimuler sa créativité';
    arg1SimpleAlt = 'la solitude choisie offre un refuge calme et protecteur pour laisser libre cours à son imagination';
    arg1SimpleExplicationAlt = 'En effet, loin du bruit et de l\'agitation du monde extérieur, l\'esprit trouve le silence nécessaire pour méditer et inventer son propre univers, à l\'image de Sidi Mohammed.';
    arg2SimpleAlt = 'apprendre à vivre avec soi-même fortifie l\'indépendance morale et la paix intérieure';
    arg2SimpleExplicationAlt = 'En effet, l\'isolement volontaire permet de prendre du recul sur ses choix et d\'agir selon ses propres convictions sans dépendre du regard des autres.';
    questionSimpleAlt = 'en quoi la solitude choisie constitue-t-elle un espace privilégié de réflexion, d\'autonomie et d\'épanouissement personnel';
    conclusionFermeAlt = 'la solitude choisie n\'est nullement un fardeau, mais un refuge fécond qui permet à l\'esprit de s\'épanouir et de cultiver sa véritable liberté';
  } else if (lower.includes('solitude') || lower.includes('seul')) {
    themeName = 'la solitude et son impact sur l\'individu';
    these1 = 'la solitude choisie permet à l\'individu de se recueillir et d\'affirmer son autonomie';
    these1Explication = 'En effet, loin du bruit et du regard des autres, l\'esprit trouve le calme nécessaire pour réfléchir et créer son propre monde.';
    these2 = 'la solitude subie isole l\'être humain et le prive de la chaleur des liens fraternels';
    these2Explication = 'En effet, l\'être humain a un besoin vital de dialogue et d\'affection fraternelle pour se sentir compris et aimé.';
    questionCentrale = 'doit-on percevoir la solitude comme un refuge fécond ou comme une douloureuse épreuve';
    syntheseDialectique = "la solitude ne devient féconde que lorsqu'elle est un choix serein de recueillement, sans jamais rompre les liens de bienveillance et d'amitié avec autrui";
    ouvertureDialectique = "dans une société vouée au tumulte permanent, comment réapprendre à habiter sereinement sa propre solitude sans sombrer dans l'isolement ?";
    theseSimpleAvis = 'la solitude constitue le lieu privilégié de la réflexion, de l\'autonomie et de la création artistique';
    arg1Simple = 'la solitude choisie offre un refuge indispensable pour stimuler l\'imagination et féconder la création artistique';
    arg1SimpleExplication = 'En effet, loin du tumulte extérieur et de la banalité des conversations, l\'esprit s\'évade et invente un univers féerique et protecteur.';
    arg2Simple = 'l\'isolement volontaire permet de prendre du recul sur soi-même et de forger une véritable indépendance d\'esprit';
    arg2SimpleExplication = 'En effet, apprendre à vivre sereinement avec soi-même apprend à assumer ses choix sans dépendre constamment du regard d\'autrui.';
    questionSimple = 'en quoi la solitude choisie constitue-t-elle un espace privilégié de réflexion, d\'autonomie et de réalisation de soi';
    conclusionFerme = 'la solitude choisie constitue le sanctuaire fécond de l\'autonomie, de la méditation et de la création artistique';
  } else if (lower.includes('peine de mort') || lower.includes('condamn') || lower.includes('guillotine')) {
    themeName = 'la peine de mort et la justice humaine';
    these1 = 'la justice des hommes n\'a moralement pas le droit d\'ôter la vie et doit abolir la peine de mort';
    these1Explication = 'En effet, la justice humaine n\'étant pas infaillible, le risque d\'exécuter un innocent est irréparable, et le châtiment suprême supprime toute chance de rédemption.';
    these2 = 'certains partisans de l\'ordre estiment que la sévérité absolue est indispensable pour dissuader les crimes';
    these2Explication = 'En effet, ils considèrent que la peur de mourir protège les innocents et offre une punition exemplaire proportionnée à la gravité de l\'acte.';
    questionCentrale = 'la société a-t-elle le droit moral d\'ôter la vie à un condamné ou doit-elle plutôt privilégier la dignité humaine';
    theseSimpleAvis = 'l\'abolition définitive de la peine de mort est un impératif moral absolu pour toute société civilisée';
    arg1Simple = 'la vie humaine est inviolable et la loi ne peut imiter le crime qu\'elle prétend châtier';
    arg1SimpleExplication = 'En effet, exécuter un être humain froidement au nom de la loi constitue un meurtre d\'État indigne de la dignité humaine.';
    arg2Simple = 'la justice des hommes n\'étant jamais infaillible, le risque de guillotiner un innocent est une faute irréparable';
    arg2SimpleExplication = 'En effet, lorsqu\'une tête tombe, aucun repentir ni aucun témoignage tardif ne peut lui redonner la vie.';
    questionSimple = 'en quoi l\'abolition de la peine de mort demeure-t-elle une exigence morale indiscutable';
    conclusionFerme = 'l\'abolition de la peine de mort s\'impose comme un devoir sacré au nom de l\'inviolabilité de la vie humaine';
  } else if (lower.includes('superstition') || lower.includes('voyante') || lower.includes('chouafa') || lower.includes('marabout') || lower.includes('saints')) {
    themeName = 'le recours aux superstitions et aux croyances traditionnelles';
    these1 = 'le recours aux marabouts procure aux personnes angoissées un réconfort moral passager';
    these1Explication = 'En effet, face à la douleur et à la précarité, ces pratiques rassurent les esprits fragiles en leur redonnant un sentiment d\'espoir immédiat.';
    these2 = 'la superstition enferme les esprits dans l\'ignorance et retarde les solutions médicales rationnelles';
    these2Explication = 'En effet, allumer des cierges ou consulter des charlatans ne soigne aucune maladie et appauvrit ceux qui souffrent au lieu de les guérir.';
    questionCentrale = 'le recours aux marabouts constitue-t-il un remède réconfortant ou une dangereuse illusion';
    theseSimpleAvis = 'les superstitions et les pratiques maraboutiques représentent une dangereuse illusion qui aliène les esprits';
    arg1Simple = 'ces pratiques exploitent la crédulité et la détresse financière des familles vulnérables';
    arg1SimpleExplication = 'En effet, des voyantes et des charlatans s\'enrichissent sur le dos des souffrants sans jamais apporter la moindre guérison.';
    arg2Simple = 'elles détournent les malades des remèdes scientifiques et de la médecine moderne';
    arg2SimpleExplication = 'En effet, préférer les talismans aux consultations médicales aggrave l\'état de santé et met des vies en péril.';
    questionSimple = 'en quoi la lutte contre la superstition est-elle indispensable pour l\'émancipation et le progrès social';
    conclusionFerme = 'la raison et la science doivent triompher des superstitions archaïques qui freinent l\'épanouissement de la société';
  } else if (
    lower.includes('dignité') ||
    lower.includes('dignite') ||
    lower.includes('honneur') ||
    lower.includes('ruine') ||
    lower.includes('moissonneur') ||
    lower.includes('abdeslam') ||
    lower.includes('abdeslem') ||
    lower.includes("s'abaisser") ||
    (lower.includes('survie') && (lower.includes('matériel') || lower.includes('financier')))
  ) {
    themeName = 'la préservation de la dignité et de l\'honneur face aux difficultés matérielles';
    these1 = 'il faut préserver sa dignité et son honneur par le travail honnête, même lorsque la situation matérielle devient très difficile';
    these1Explication = 'En effet, refuser de s\'abaisser ou de dépendre des autres permet de garder le respect de soi et de donner un exemple de courage à sa famille.';
    these2 = 'face à la pauvreté ou à la ruine, la survie et les besoins matériels essentiels de la famille doivent passer avant l\'orgueil';
    these2Explication = 'En effet, demander ou accepter de l\'aide dans un moment de détresse n\'est pas une honte lorsqu\'il s\'agit de nourrir et protéger ses proches.';
    questionCentrale = 'faut-il préserver sa dignité et son honneur à tout prix ou privilégier d\'abord la survie et les besoins matériels';
    syntheseDialectique = 'il est essentiel de défendre sa dignité par un travail honnête tout en acceptant avec humilité la solidarité de ses proches dans les moments critiques';
    ouvertureDialectique = 'dans notre société actuelle, comment concilier la fierté personnelle et le recours légitime à l\'entraide face aux crises économiques ?';

    hasDualOptions = true;
    optionAName = 'Préserver sa dignité et son honneur avant tout';
    optionBName = 'Privilégier la survie et les besoins matériels de la famille';

    theseSimpleAvis = 'la préservation de la dignité et de l\'honneur par un travail honnête passe avant les facilités matérielles';
    arg1Simple = 'gagner son pain par son propre effort protège l\'indépendance morale et évite l\'humiliation de la dépendance';
    arg1SimpleExplication = 'En effet, un individu qui refuse de tendre la main garde la tête haute devant ses voisins et reste maître de sa destinée.';
    arg2Simple = 'le courage et l\'honnêteté dans l\'épreuve forgent un modèle moral durable pour les enfants et l\'entourage';
    arg2SimpleExplication = 'En effet, l\'argent perdu peut être regagné par le travail, mais la dignité et l\'honneur perdus se réparent difficilement.';
    questionSimple = 'pour quelles raisons faut-il défendre sa dignité et son honneur même face aux difficultés financières';
    conclusionFerme = 'la dignité et l\'honneur acquis par le travail courageux représentent des valeurs supérieures aux simples intérêts matériels';

    theseSimpleAvisAlt = 'dans une situation de ruine ou de grande précarité, assurer la survie et les besoins de sa famille doit passer avant tout';
    arg1SimpleAlt = 'nourrir, loger et protéger sa famille constitue une responsabilité urgente qui ne peut attendre';
    arg1SimpleExplicationAlt = 'En effet, laisser ses proches souffrir de la faim ou de l\'absence du chef de famille par pure fierté peut aggraver leur détresse.';
    arg2SimpleAlt = 'accepter l\'entraide de ses voisins ou de ses proches dans l\'épreuve n\'enlève rien à la dignité humaine';
    arg2SimpleExplicationAlt = 'En effet, la solidarité existe précisément pour soutenir les familles honnêtes frappées par un malheur imprévu.';
    questionSimpleAlt = 'pourquoi les besoins matériels et la survie de la famille passent-ils parfois avant la fierté personnelle';
    conclusionFermeAlt = 'face à la misère, répondre aux besoins vitaux de sa famille et accepter une entraide sincère relève du bon sens et de la responsabilité';
  } else if (
    lower.includes('parent') ||
    lower.includes('génération') ||
    lower.includes('generation') ||
    lower.includes('autorité') ||
    lower.includes('autorite') ||
    (lower.includes('jeune') && (lower.includes('aîné') || lower.includes('aine') || lower.includes('obéir') || lower.includes('obeir') || lower.includes('famille') || lower.includes('tradition')))
  ) {
    themeName = 'l\'autorité des parents et le dialogue avec la jeunesse';
    these1 = 'l\'expérience et les conseils des parents constituent un guide précieux pour protéger les jeunes';
    these1Explication = 'En effet, les aînés ont vécu les épreuves de l\'existence et transmettent des valeurs solides pour éviter les faux pas.';
    these2 = 'la jeunesse a un besoin légitime d\'autonomie et d\'écoute pour forger ses propres convictions';
    these2Explication = 'En effet, une autorité trop rigide étouffe la créativité et empêche les jeunes d\'apprendre par leurs propres expériences.';
    questionCentrale = 'convient-il de se conformer strictement aux directives des aînés ou de revendiquer son autonomie';
    theseSimpleAvis = 'le dialogue bienveillant et l\'écoute mutuelle entre parents et jeunes sont indispensables pour forger des adultes épanouis';
    arg1Simple = 'les conseils paternels et maternels transmettent une boussole morale indispensable face aux dérives du monde';
    arg1SimpleExplication = 'En effet, l\'amour des parents et leur expérience vécue évitent aux enfants de commettre des erreurs fatales.';
    arg2Simple = 'accorder une liberté progressive aux enfants développe leur sens des responsabilités et leur maturité';
    arg2SimpleExplication = 'En effet, l\'autonomie ne s\'apprend pas dans l\'obéissance aveugle, mais dans la confiance et le respect réciproque.';
    questionSimple = 'en quoi l\'écoute et le respect filial permettent-ils d\'harmoniser les relations entre générations';
    conclusionFerme = 'le dialogue familial fondé sur l\'amour et la confiance mutuelle constitue le garant suprême de l\'équilibre individuel';
  } else if (lower.includes('réseau') || lower.includes('virtuel') || lower.includes('écran') || lower.includes('téléphone') || lower.includes('internet')) {
    themeName = 'l\'impact du monde virtuel et des réseaux sociaux';
    these1 = 'les outils numériques offrent des opportunités exceptionnelles d\'apprentissage et de communication instantanée';
    these1Explication = 'En effet, ils permettent d\'accéder facilement à la connaissance et de maintenir le contact par-delà les frontières géographiques.';
    these2 = 'l\'abus des écrans affaiblit les véritables relations humaines et accentue l\'isolement individuel';
    these2Explication = 'En effet, accumuler des amis virtuels ne remplace jamais les échanges chaleureux dans la réalité et peut enfermer dans l\'anxiété du regard d\'autrui.';
    questionCentrale = 'le monde virtuel favorise-t-il l\'ouverture sur autrui ou conduit-il à un nouvel isolement moderne';
    theseSimpleAvis = 'l\'invasion du virtuel menace l\'authenticité des liens humains et précipite l\'isolement affectif';
    arg1Simple = 'les relations virtuelles sont superficielles et ne remplaceront jamais la présence chaleureuse d\'autrui';
    arg1SimpleExplication = 'En effet, les écrans masquent la réalité des émotions et créent une illusion trompeuse de popularité.';
    arg2Simple = 'la dépendance aux réseaux sociaux fragilise la concentration et nuit à la santé psychologique des jeunes';
    arg2SimpleExplication = 'En effet, la course aux likes et la comparaison permanente engendrent du stress et une sensation de vide intérieur.';
    questionSimple = 'en quoi l\'addiction aux mondes virtuels affaiblit-elle la sociabilité véritable et le bien-être individuel';
    conclusionFerme = 'le retour à des échanges humains réels et sincères est une nécessité urgente face à l\'illusion du tout-virtuel';
  } else if (lower.includes('argent') || lower.includes('riche') || lower.includes('bonheur')) {
    themeName = 'la place de l\'argent dans la quête du bonheur';
    these1 = 'l\'argent est indispensable pour répondre aux besoins fondamentaux et assurer la sécurité de sa famille';
    these1Explication = 'En effet, avoir de quoi se loger, se soigner et se nourrir décemment évite l\'angoisse de la misère au quotidien.';
    these2 = 'la richesse financière ne suffit pas à elle seule pour être heureux et trouver la paix de l\'esprit';
    these2Explication = 'En effet, la santé, l\'amour sincère, l\'amitié et la dignité humaine ne peuvent s\'acheter avec de l\'argent.';
    questionCentrale = 'l\'argent constitue-t-il la véritable clé du bonheur ou une simple condition matérielle d\'existence';
    theseSimpleAvis = 'le véritable bonheur réside dans la richesse du cœur, l\'amitié et la sérénité morale bien plus que dans l\'argent';
    arg1Simple = 'les biens matériels ne peuvent combler le besoin de tendresse, de paix intérieure et d\'amour';
    arg1SimpleExplication = 'En effet, la fortune accumulée n\'achète ni une santé de fer, ni une amitié fidèle, ni la délivrance des remords.';
    arg2Simple = 'l\'obsession de s\'enrichir engendre la cupidité, la méfiance et la division entre les proches';
    arg2SimpleExplication = 'En effet, vivre dans la quête perpétuelle de l\'argent empoisonne les relations humaines et détruit le sens du partage.';
    questionSimple = 'en quoi les richesses spirituelles et affectives surpassent-elles infiniment la fortune matérielle';
    conclusionFerme = 'le bonheur authentique ne se mesure jamais à l\'abondance des richesses matérielles, mais à la pureté des relations humaines';
  } else if (
    lower.includes('abdelkader') ||
    lower.includes('moulay larbi') ||
    lower.includes('ingrat') ||
    lower.includes('mal récompens') ||
    lower.includes('mal recompens') ||
    lower.includes('refuser toute aide') ||
    ((lower.includes('bonté') || lower.includes('générosité')) && (lower.includes('aide') || lower.includes('autrui')))
  ) {
    themeName = 'la bonté et l\'entraide face à l\'ingratitude';
    these1 = 'il faut continuer à aider les autres même si certaines personnes se montrent ingrates';
    these1Explication = 'En effet, on fait le bien par bonté et par devoir humain, pas seulement pour être remercié, et la faute d\'un seul ingrat ne doit pas punir les gens honnêtes.';
    these2 = 'une trahison ou une grande ingratitude peut blesser une personne généreuse et la pousser à devenir méfiante';
    these2Explication = 'En effet, lorsqu\'on tend la main à quelqu\'un et qu\'il nous trahit en retour, on souffre beaucoup et on hésite avant d\'accorder sa confiance à nouveau.';
    questionCentrale = 'l\'ingratitude de certaines personnes est-elle une raison suffisante pour refuser toute aide aux autres';
    syntheseDialectique = 'il ne faut jamais cesser d\'aider les autres à cause de quelques ingrats, mais il est sage de faire preuve de prudence avant d\'accorder sa confiance';
    ouvertureDialectique = 'comment apprendre à rester généreux et solidaire sans se laisser tromper par les personnes malhonnêtes ?';

    hasDualOptions = true;
    optionAName = 'Continuer à aider les autres malgré l\'ingratitude';
    optionBName = 'Limiter son aide et rester méfiant par peur d\'être trahi';

    theseSimpleAvis = 'l\'ingratitude de certaines personnes n\'est pas une raison suffisante pour refuser d\'aider les autres';
    arg1Simple = 'la majorité des gens sont honnêtes et ne doivent pas payer pour la faute d\'une seule personne ingrate';
    arg1SimpleExplication = 'En effet, si l\'on arrête d\'aider à cause d\'une mauvaise expérience, ce sont les personnes sincères et en difficulté qui en souffrent le plus.';
    arg2Simple = 'faire le bien est une valeur noble qui rend la société plus humaine et apporte une vraie paix du cœur';
    arg2SimpleExplication = 'En effet, la vraie générosité ne cherche pas une récompense immédiate ; elle naît du désir sincère de soulager la peine d\'autrui.';
    questionSimple = 'pour quelles raisons doit-on continuer à aider les autres malgré le risque d\'être mal récompensé';
    conclusionFerme = 'malgré les déceptions causées par l\'ingratitude, la bonté et l\'entraide restent des valeurs essentielles qu\'il ne faut jamais abandonner';

    theseSimpleAvisAlt = 'les mauvaises expériences d\'ingratitude expliquent pourquoi il vaut mieux se montrer très prudent avant d\'aider quelqu\'un';
    arg1SimpleAlt = 'aider sans réfléchir expose les personnes trop gentilles à l\'abus et à la ruine';
    arg1SimpleExplicationAlt = 'En effet, certaines personnes malhonnêtes profitent de la bonté des autres et finissent par leur causer de graves problèmes.';
    arg2SimpleAlt = 'une trahison brise la confiance et pousse naturellement à se protéger soi-même et sa famille';
    arg2SimpleExplicationAlt = 'En effet, après avoir été trompé par quelqu\'un qu\'on a soutenu, il devient très difficile de tendre la main sans crainte.';
    questionSimpleAlt = 'pourquoi l\'ingratitude pousse-t-elle parfois les gens à se méfier et à refuser d\'aider les autres';
    conclusionFermeAlt = 'la prudence reste nécessaire face aux personnes malhonnêtes, car la bonté aveugle peut mener à de douloureuses déceptions';
  } else if (lower.includes('solidarité') || lower.includes('entraide') || lower.includes('voisin')) {
    themeName = 'la solidarité et l\'entraide entre les gens';
    these1 = 'l\'entraide et la bienveillance rendent la vie en société plus juste et plus chaleureuse';
    these1Explication = 'En effet, se soutenir dans les moments difficiles donne du courage à ceux qui souffrent et renforce les liens entre les gens.';
    these2 = 'l\'égoïsme et la méfiance affaiblissent parfois cet esprit d\'entraide au quotidien';
    these2Explication = 'En effet, beaucoup de personnes pensent d\'abord à leur propre intérêt ou craignent d\'être déçues en aidant les autres.';
    questionCentrale = 'dans quelle mesure la solidarité reste-t-elle essentielle pour bien vivre ensemble';
    theseSimpleAvis = 'la solidarité et l\'entraide sont indispensables pour construire une société juste et humaine';
    arg1Simple = 'aider son prochain protège les personnes les plus fragiles face aux difficultés de la vie';
    arg1SimpleExplication = 'En effet, devant la maladie ou la pauvreté, le soutien des voisins et des proches aide à retrouver espoir et courage.';
    arg2Simple = 'l\'entraide combat l\'égoïsme et crée un climat de confiance et de respect mutuel';
    arg2SimpleExplication = 'En effet, partager ce que l\'on a et se soucier des autres rapproche les gens et apaise les tensions.';
    questionSimple = 'pourquoi la solidarité est-elle indispensable pour lutter contre l\'isolement et les difficultés du quotidien';
    conclusionFerme = 'l\'entraide entre les hommes reste une valeur essentielle qui donne tout son sens à la vie en société';
  } else if (lower.includes('désobé') || lower.includes('desobe') || lower.includes('loi') || lower.includes('révolte') || lower.includes('revolte') || lower.includes('devoir moral') || lower.includes('créon') || lower.includes('creon')) {
    themeName = 'le devoir de désobéissance morale face à une loi injuste';
    these1 = 'la fidélité à sa conscience et aux devoirs sacrés autorise à refuser les lois tyranniques des hommes';
    these1Explication = 'En effet, la dignité morale exige de s\'insurger contre les ordres arbitraires, quitte à en payer le prix fort.';
    these2 = 'le respect de la loi et de l\'ordre public est indispensable pour préserver la paix civile et éviter l\'anarchie';
    these2Explication = 'En effet, si chaque citoyen décidait d\'obéir uniquement à ses propres règles, la vie en société deviendrait impossible.';
    questionCentrale = 'doit-on privilégier la fidélité absolue à sa conscience ou la soumission aux règles de la cité';
    theseSimpleAvis = 'la conscience morale et la fidélité aux valeurs sacrées surpassent impérativement l\'obéissance aveugle aux lois humaines';
    arg1Simple = 'la dignité d\'un être libre se mesure à sa capacité de refuser l\'injustice et l\'oppression d\'État';
    arg1SimpleExplication = 'En effet, dire « non » face à l\'arbitraire permet de sauvegarder l\'honneur de l\'esprit humain.';
    arg2Simple = 'l\'histoire humaine progresse grâce aux actes de courage qui dénoncent les dérives de l\'autorité';
    arg2SimpleExplication = 'En effet, l\'obéissance passive légitime la tyrannie, alors que l\'insoumission morale réveille les consciences endormies.';
    questionSimple = 'en quoi le refus de la soumission servile constitue-t-il la plus haute preuve de grandeur morale';
    conclusionFerme = 'la voix sacrée de la conscience morale doit toujours prévaloir sur les décrets arbitraires du pouvoir';
  } else if (lower.includes('enfance') || lower.includes('souvenir') || lower.includes('adulte') || lower.includes('nostalgie')) {
    themeName = 'l\'enfance et la nostalgie de l\'innocence perdue';
    these1 = 'l\'enfance représente le paradis de l\'innocence, de la liberté d\'imaginer et de l\'émerveillement spontané';
    these1Explication = 'En effet, l\'enfant n\'est pas encore aliéné par les calculs, les hypocrisies et les soucis matériels qui accablent les adultes.';
    these2 = 'l\'enfance comporte aussi sa part de fragilité, de peurs irrationnelles et de dépendance douloureuse face au monde des grands';
    these2Explication = 'En effet, l\'enfant souffre souvent de ne pas être compris et subit des angoisses qu\'il ne parvient pas toujours à verbaliser.';
    questionCentrale = 'l\'enfance constitue-t-elle l\'âge d\'or de l\'existence ou une étape jalonnée de vulnérabilités méconnues';
    theseSimpleAvis = 'l\'enfance demeure le sanctuaire sacré de l\'innocence et la plus pure période de la vie humaine';
    arg1Simple = 'le regard poétique de l\'enfant enchante le réel et le préserve de la mesquinerie des adultes';
    arg1SimpleExplication = 'En effet, la capacité d\'émerveillement de l\'enfance transforme le moindre objet en trésor et rend le quotidien magique.';
    arg2Simple = 'les souvenirs lumineux forgés durant l\'enfance constituent le socle inaltérable qui réconforte l\'adulte à jamais';
    arg2SimpleExplication = 'En effet, puiser dans la tendresse de ses premières années apporte une force morale indispensable pour affronter les épreuves futures.';
    questionSimple = 'en quoi l\'enfance s\'impose-t-elle comme le refuge le plus précieux de notre mémoire affective';
    conclusionFerme = 'l\'innocence de l\'enfance demeure la boussole lumineuse qui préserve l\'humanité dans le cœur de chaque adulte';
  } else if (lower.includes('campagne') || lower.includes('village') || lower.includes('ville') || lower.includes('nature') || lower.includes('rural')) {
    themeName = 'le choix entre la quiétude de la campagne et les opportunités de la ville';
    these1 = 'la campagne offre une vie saine, paisible et harmonieuse, loin de la pollution et du stress moderne';
    these1Explication = 'En effet, le contact direct avec la nature et la simplicité des rapports humains procurent une véritable sérénité d\'esprit.';
    these2 = 'la grande ville offre des infrastructures médicales, éducatives et culturelles indispensables au progrès individuel';
    these2Explication = 'En effet, l\'accès aux universités, aux emplois qualifiés et aux services publics s\'avère bien plus aisé en milieu urbain.';
    questionCentrale = 'vaut-il mieux privilégier la tranquillité rurale ou s\'orienter vers le dynamisme citadin';
    theseSimpleAvis = 'la vie en milieu naturel et rural offre les conditions les plus favorables à un bonheur authentique et durable';
    arg1Simple = 'le calme de la nature préserve la santé physique et libère l\'esprit des agressions du monde urbain';
    arg1SimpleExplication = 'En effet, respirer un air pur et vivre à un rythme humain évite les angoisses et les maladies générées par la vie citadine.';
    arg2Simple = 'la proximité fraternelle et la solidarité sont bien plus vivantes dans un village que dans l\'anonymat urbain';
    arg2SimpleExplication = 'En effet, les liens de voisinage ruraux reposent sur la sincérité et l\'entraide, loin de l\'individualisme des métropoles.';
    questionSimple = 'en quoi le retour à la terre et à la simplicité rurale constitue-t-il la réponse la plus sage au mal-être contemporain';
    conclusionFerme = 'la sérénité de la vie simple au contact de la nature surpasse de loin les mirages artificiels des grandes villes';
  } else if (lower.includes('travail') || lower.includes('métier') || lower.includes('effort') || lower.includes('dignité') || lower.includes('pauvret')) {
    themeName = 'la dignité par le travail et le refus de la déchéance morale';
    these1 = 'le travail honnête et acharné est le seul moyen de préserver son honneur et son indépendance financière';
    these1Explication = 'En effet, gagner sa subsistance à la sueur de son front protège l\'homme de la mendicité et lui confère le respect de ses pairs.';
    these2 = 'la dureté du labeur manuel peut parfois user prématurément le corps et priver l\'être de loisirs essentiels';
    these2Explication = 'En effet, des conditions de travail pénibles ou mal rémunérées peuvent engendrer une fatigue épuisante qui pèse sur l\'épanouissement personnel.';
    questionCentrale = 'le travail manuel doit-il être envisagé comme la source suprême de la dignité ou comme un fardeau aliénant';
    theseSimpleAvis = 'le travail honnête constitue le pilier fondamental de la fierté individuelle et de l\'honneur familial';
    arg1Simple = 'l\'effort personnel et le métier traditionnel garantissent l\'autonomie morale sans dépendre de quiconque';
    arg1SimpleExplication = 'En effet, refuser la facilité et travailler dignement préserve la famille de la honte de l\'endettement.';
    arg2Simple = 'le labeur confère à l\'homme une stature morale respectable au sein de sa communauté';
    arg2SimpleExplication = 'En effet, celui qui gagne sa vie honnêtement s\'attire l\'estime sincère de ses semblables et transmet un exemple lumineux à ses enfants.';
    questionSimple = 'en quoi l\'attachement au travail digne demeure-t-il le plus sûr rempart contre la déchéance et l\'humiliation';
    conclusionFerme = 'la dignité acquise par l\'effort honnête et le travail courageux reste la plus inaliénable des richesses';
  } else if (lower.includes('pardon') || lower.includes('vengeance') || lower.includes('haine') || lower.includes('rancune')) {
    themeName = 'le pardon face à la soif de vengeance et de haine';
    these1 = 'le pardon et la réconciliation permettent d\'apaiser les cœurs et de briser le cycle infini de la violence';
    these1Explication = 'En effet, pardonner n\'est pas un signe de faiblesse, mais une force morale supérieure qui libère l\'être de l\'amertume destructrice.';
    these2 = 'le sentiment de justice blessée exige parfois une sanction exemplaire pour réparer le tort subi';
    these2Explication = 'En effet, laisser un affront impuni peut encourager la récidive et créer une frustration légitime chez la victime.';
    questionCentrale = 'le pardon constitue-t-il la plus haute preuve de grandeur d\'âme ou une faiblesse face à l\'injustice';
    theseSimpleAvis = 'la noblesse du pardon et le refus de la haine surpassent infiniment les dérives amères de la vengeance';
    arg1Simple = 'la vengeance détruit celui qui l\'exerce en l\'enfermant dans une spirale d\'animosité stérile';
    arg1SimpleExplication = 'En effet, céder à la rancune ronge la paix intérieure et n\'efface jamais la douleur du mal déjà commis.';
    arg2Simple = 'le pardon élève la conscience humaine et restaure la fraternité indispensable à la vie collective';
    arg2SimpleExplication = 'En effet, savoir pardonner désamorce les conflits et ouvre la voie à une réconciliation durable et digne.';
    questionSimple = 'en quoi le choix du pardon s\'impose-t-il comme le chemin le plus lumineux vers la paix de l\'esprit';
    conclusionFerme = 'la grandeur de l\'âme humaine réside dans sa capacité souveraine à préférer le pardon à la vengeance aveugle';
  } else if (lower.includes('femme') || lower.includes('mariage') || lower.includes('épous') || lower.includes('fille')) {
    themeName = 'la condition de la femme et la liberté du choix matrimonial';
    these1 = 'la femme a le droit inaliénable de décider de son destin et de consentir librement à son mariage';
    these1Explication = 'En effet, imposer une union sans amour ni consentement mutuel viole la dignité de la personne et hypothèque son bonheur futur.';
    these2 = 'le respect des coutumes familiales et des alliances traditionnelles vise souvent à préserver la réputation du clan';
    these2Explication = 'En effet, les aînés cherchent fréquemment à assurer la sécurité financière de leur fille selon les codes ancestraux.';
    questionCentrale = 'faut-il subordonner le mariage aux intérêts de la famille ou consacrer le libre choix de la femme';
    theseSimpleAvis = 'l\'émancipation de la femme et son plein droit au libre choix constituent un impératif éthique et social indiscutable';
    arg1Simple = 'le consentement sincère des époux est le seul fondement solide d\'un foyer harmonieux et épanoui';
    arg1SimpleExplication = 'En effet, un mariage forcé engendre l\'amertume, la solitude morale et la dislocation progressive de la famille.';
    arg2Simple = 'l\'épanouissement de toute société moderne exige la reconnaissance de la pleine dignité féminine';
    arg2SimpleExplication = 'En effet, une communauté qui prive ses femmes d\'autonomie et d\'éducation se condamne à la stagnation et à l\'injustice.';
    questionSimple = 'en quoi le respect des droits de la femme est-il indispensable pour bâtir une société équitable et moderne';
    conclusionFerme = 'la liberté de conscience et l\'autonomie des femmes représentent le pilier inviolable du progrès et de la justice humaine';
  } else if (lower.includes('fête') || lower.includes('achoura') || lower.includes('joie') || lower.includes('célébr')) {
    themeName = 'la célébration des fêtes traditionnelles et la joie partagée';
    these1 = 'les fêtes comme l\'Achoura illuminent le quotidien modeste et renforcent les liens fraternels et familiaux';
    these1Explication = 'En effet, les préparatifs joyeux, les cadeaux offerts et les chants dissipent les soucis ordinaires et réchauffent les foyers.';
    these2 = 'les dépenses occasionnées par ces festivités peuvent parfois fragiliser le budget des familles démunies';
    these2Explication = 'En effet, la pression sociale pousse certains parents à s\'endetter lourdement pour sauver les apparences au détriment de l\'essentiel.';
    questionCentrale = 'les fêtes traditionnelles représentent-elles une source pure de bonheur collectif ou une charge financière pesante';
    theseSimpleAvis = 'les moments de fête et de partage constituent un trésor inestimable qui transcende les difficultés de l\'existence';
    arg1Simple = 'la joie des fêtes insuffle un élan d\'espoir et d\'émerveillement indispensable à l\'équilibre moral des enfants';
    arg1SimpleExplication = 'En effet, les souvenirs lumineux d\'une fête réussie illuminent la mémoire et forgent un attachement affectif ineffaçable.';
    arg2Simple = 'ces célébrations raniment les traditions de générosité, de pardon mutuel et d\'entraide chaleureuse';
    arg2SimpleExplication = 'En effet, partager des douceurs et visiter ses proches abolit les rancunes et resserre la communauté humaine.';
    questionSimple = 'en quoi la ferveur des fêtes traditionnelles revitalise-t-elle le lien social et la mémoire affective';
    conclusionFerme = 'la magie des fêtes collectives demeure le refuge le plus précieux de notre patrimoine culturel et émotionnel';
  } else if (lower.includes('amitié') || lower.includes('ami') || lower.includes('trahison') || lower.includes('confiance')) {
    themeName = 'la valeur de l\'amitié véritable et l\'épreuve de la confiance';
    these1 = 'une amitié sincère et désintéressée est le plus précieux des réconforts face aux épreuves de la vie';
    these1Explication = 'En effet, pouvoir confier ses doutes et ses joies à un ami fidèle brise la solitude et double le courage.';
    these2 = 'la déception amicale ou la trahison peut causer des blessures affectives plus cruelles que l\'hostilité déclarée';
    these2Explication = 'En effet, voir sa confiance trahie par un proche ébranle durablement la foi en l\'humanité et incite au repli sur soi.';
    questionCentrale = 'l\'amitié authentique est-elle le refuge le plus sûr ou expose-t-elle à des déceptions douloureuses';
    theseSimpleAvis = 'l\'amitié véritable et la loyauté morale représentent le plus noble des trésors de l\'existence humaine';
    arg1Simple = 'un véritable ami offre un soutien moral inconditionnel qui transcende les vicissitudes matérielles';
    arg1SimpleExplication = 'En effet, dans la maladie ou le revers de fortune, la présence loyale d\'un ami fidèle vaut tous les biens du monde.';
    arg2Simple = 'la sincérité partagée permet de s\'élever mutuellement par des conseils lucides et bienveillants';
    arg2SimpleExplication = 'En effet, un ami authentique n\'hésite pas à dire la vérité avec tendresse pour aider l\'autre à progresser.';
    questionSimple = 'en quoi la fidélité en amitié constitue-t-elle le rempart le plus solide contre l\'isolement moral';
    conclusionFerme = 'la loyauté et l\'amour fraternel en amitié demeurent le sommet de la noblesse d\'âme et de l\'éthique humaine';
  } else if (clean.length > 5) {
    // Extraction dynamique ultra-précise de la consigne pour éviter tout "Hors-Sujet"
    const quoteMatch = clean.match(/«([^»]+)»/) || clean.match(/"([^"]+)"/);
    const explicitQuote = quoteMatch ? quoteMatch[1].trim() : '';

    const cleanedTopic = explicitQuote || clean
      .replace(/^sujet\s*:\s*/i, '')
      .replace(/^consigne\s*:\s*/i, '')
      .replace(/partagez-vous (ce|cet) (point de vue|avis)\s*\??/gi, '')
      .replace(/qu['’]en pensez-vous\s*\??/gi, '')
      .replace(/êtes-vous d['’]accord avec cette affirmation\s*\??/gi, '')
      .replace(/dans quelle mesure\s*\??/gi, '')
      .replace(/rédigez un texte argumentatif[^\n.]*?[.:?]/gi, '')
      .replace(/à l['’]aide d['’]arguments pertinents[^\n.]*?[.:?]/gi, '')
      .trim();

    const shortExcerpt = cleanedTopic.length > 12 ? cleanedTopic : clean;
    const coreClaim = shortExcerpt.replace(/[.?!\s]+$/, '').trim();

    themeName = `la question de savoir si « ${coreClaim} »`;
    these1 = `l'affirmation selon laquelle « ${coreClaim} » repose sur des fondements solides et légitimes`;
    these1Explication = `En effet, souscrire à cette idée permet d'éclairer nos choix quotidiens et de préserver un cap moral en parfaite adéquation avec le sujet imposé.`;
    these2 = `concernant la réflexion sur « ${coreClaim} », il convient de nuancer ce jugement face à d'autres réalités complémentaires`;
    these2Explication = `En effet, ériger cette seule vision en vérité exclusive sans examiner ses limites concrètes risque d'occulter des aspects déterminants du problème.`;
    questionCentrale = `dans quelle mesure l'affirmation selon laquelle « ${coreClaim} » s'impose-t-elle comme une vérité indiscutable`;
    theseSimpleAvis = `l'affirmation affirmant que « ${coreClaim} » constitue une certitude inébranlable et salutaire`;
    arg1Simple = `défendre résolument que « ${coreClaim} » répond à une exigence éthique et humaine fondamentale directement ancrée dans le sujet`;
    arg1SimpleExplication = `En effet, rester fidèle à ce principe protège la dignité de l'individu et donne un sens rigoureux à son engagement personnel.`;
    arg2Simple = `en outre, considérer que « ${coreClaim} » favorise l'harmonie et l'équilibre individuel face aux pressions extérieures`;
    arg2SimpleExplication = `En effet, une telle conviction prémunit contre les compromissions faciles et consolide l'autonomie morale de chacun.`;
    questionSimple = `en quoi soutenir avec force que « ${coreClaim} » s'impose-t-il comme une évidence méthodologique et morale`;
    conclusionFerme = `l'idée selon laquelle « ${coreClaim} » triomphe avec éclat et doit guider nos convictions avec une détermination sans faille`;
  }

  if (!syntheseDialectique) {
    syntheseDialectique = `le juste équilibre conciliant les vertus de ${cleanThesisClause(these1)} et les bienfaits de ${cleanThesisClause(these2)} constitue la voie de la sagesse`;
  }
  if (!ouvertureDialectique) {
    ouvertureDialectique = `comment les générations futures sauront-elles concilier durablement ces exigences au sein de la société contemporaine ?`;
  }

  return {
    cleanSubject: clean,
    themeName,
    these1,
    these2,
    these1Explication,
    these2Explication,
    questionCentrale,
    oeuvreProbable: oeuvre,
    theseSimpleAvis,
    arg1Simple,
    arg1SimpleExplication,
    arg2Simple,
    arg2SimpleExplication,
    questionSimple,
    conclusionFerme,
    hasDualOptions,
    optionAName,
    optionBName,
    theseSimpleAvisAlt,
    arg1SimpleAlt,
    arg1SimpleExplicationAlt,
    arg2SimpleAlt,
    arg2SimpleExplicationAlt,
    questionSimpleAlt,
    conclusionFermeAlt,
    syntheseDialectique,
    ouvertureDialectique,
  };
}

export const AtelierProduction: React.FC<AtelierProductionProps> = ({
  sujet,
  isSubjectValidated,
  activeSubjectItem,
  initialPlanType,
  filiere = '1ère BAC - Sciences Expérimentales',
  isTroncCommun = false,
  precomputedAiAnalysis,
  isPrecomputingAi = false,
  precomputedAiError = null,
  onRequestReanalyze,
  onInjectContent,
  onClose,
}) => {
  const effectiveLevel = isTroncCommun ? 'Tronc Commun' : filiere;
  const availableOeuvres = useMemo(
    () => (isTroncCommun ? OEUVRES_TRONC_COMMUN : OEUVRES_1ERE_BAC),
    [isTroncCommun]
  );

  // Analyse locale de secours (utilisée uniquement si le serveur est indisponible)
  const localAnalysis = useMemo(
    () => analyzeSubjectText(sujet, activeSubjectItem, isTroncCommun),
    [sujet, activeSubjectItem, isTroncCommun]
  );

  // Analyse approfondie du sujet validé (prioritaire sur toute détection locale)
  const [internalAiAnalysis, setInternalAiAnalysis] = useState<SubjectAnalysis | null>(null);
  const [internalAnalyzing, setInternalAnalyzing] = useState<boolean>(false);
  const [internalAiError, setInternalAiError] = useState<string | null>(null);
  const [aiReanalyzeTick, setAiReanalyzeTick] = useState<number>(0);
  const [userOeuvreOverride, setUserOeuvreOverride] = useState<string | null>(null);

  const shouldUseOverrideAnalysis = Boolean(
    userOeuvreOverride && userOeuvreOverride !== precomputedAiAnalysis?.oeuvreProbable
  );

  const effectiveAiAnalysis = shouldUseOverrideAnalysis
    ? internalAiAnalysis
    : precomputedAiAnalysis || internalAiAnalysis;
  const isAnalyzingSubject = Boolean(
    shouldUseOverrideAnalysis ? internalAnalyzing : isPrecomputingAi || internalAnalyzing
  );
  const aiAnalysisError = shouldUseOverrideAnalysis
    ? internalAiError
    : precomputedAiError || internalAiError;

  const subjectAnalysis = useMemo<SubjectAnalysis>(() => {
    if (effectiveAiAnalysis) {
      const safeOeuvre = availableOeuvres.includes(effectiveAiAnalysis.oeuvreProbable)
        ? effectiveAiAnalysis.oeuvreProbable
        : 'Sujet de Société Général';
      return {
        ...localAnalysis,
        ...effectiveAiAnalysis,
        oeuvreProbable: safeOeuvre,
        cleanSubject: localAnalysis.cleanSubject,
        isAiAnalyzed: true,
      };
    }
    return localAnalysis;
  }, [localAnalysis, effectiveAiAnalysis, availableOeuvres]);

  // Par défaut dans l'atelier : "Sujet de Société Général" (sauf si le texte du sujet cite explicitement une œuvre du niveau)
  const [selectedOeuvre, setSelectedOeuvre] = useState<string>(() => {
    if (
      effectiveAiAnalysis?.oeuvreProbable &&
      availableOeuvres.includes(effectiveAiAnalysis.oeuvreProbable)
    ) {
      return effectiveAiAnalysis.oeuvreProbable;
    }
    if (availableOeuvres.includes(localAnalysis.oeuvreProbable)) {
      return localAnalysis.oeuvreProbable;
    }
    return 'Sujet de Société Général';
  });

  // Synchroniser l'œuvre lorsqu'on change de niveau (Tronc Commun <-> 1ère Bac) ou lorsque l'analyse du sujet arrive
  useEffect(() => {
    if (!availableOeuvres.includes(selectedOeuvre)) {
      setUserOeuvreOverride(null);
      setInternalAiAnalysis(null);
      setSelectedOeuvre('Sujet de Société Général');
      return;
    }
    if (
      !userOeuvreOverride &&
      effectiveAiAnalysis?.oeuvreProbable &&
      availableOeuvres.includes(effectiveAiAnalysis.oeuvreProbable)
    ) {
      setSelectedOeuvre(effectiveAiAnalysis.oeuvreProbable);
    }
  }, [availableOeuvres, selectedOeuvre, effectiveAiAnalysis?.oeuvreProbable, userOeuvreOverride]);

  useEffect(() => {
    // Si App.tsx gère déjà l'analyse du sujet validé et que l'élève n'a pas changé d'œuvre manuellement, ne pas lancer de doublon
    if (!shouldUseOverrideAnalysis && (precomputedAiAnalysis || isPrecomputingAi)) {
      setInternalAnalyzing(false);
      setInternalAiError(null);
      return;
    }

    const cleanSujet = (sujet || '').trim();
    if (!isSubjectValidated || cleanSujet.length < 10) {
      setInternalAiAnalysis(null);
      setInternalAnalyzing(false);
      setInternalAiError(null);
      return;
    }

    const targetOeuvre = userOeuvreOverride && availableOeuvres.includes(userOeuvreOverride)
      ? userOeuvreOverride
      : '';
    const cacheKey = buildAtelierAnalysisCacheKey(cleanSujet, '', targetOeuvre, effectiveLevel);
    if (aiReanalyzeTick === 0 && atelierAiAnalysisCache.has(cacheKey)) {
      const cached = atelierAiAnalysisCache.get(cacheKey)!;
      setInternalAiAnalysis(cached);
      setInternalAnalyzing(false);
      setInternalAiError(null);
      return;
    }

    const controller = new AbortController();
    let active = true;

    const timer = setTimeout(async () => {
      if (!active) return;
      setInternalAnalyzing(true);
      setInternalAiError(null);
      try {
        const res = await fetch('/api/analyze-atelier-subject', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            sujet: cleanSujet,
            titre: '',
            oeuvre: targetOeuvre,
            level: effectiveLevel,
          }),
        });
        const data = await res.json().catch(() => null);
        if (!active) return;

        if (res.ok && data?.success && data?.analysis) {
          const safeOeuvre = availableOeuvres.includes(data.analysis.oeuvreProbable)
            ? data.analysis.oeuvreProbable
            : 'Sujet de Société Général';
          const mergedResult: SubjectAnalysis = {
            ...analyzeSubjectText(sujet, activeSubjectItem, isTroncCommun),
            ...data.analysis,
            oeuvreProbable: safeOeuvre,
            cleanSubject: cleanSujet,
            isAiAnalyzed: true,
          };
          atelierAiAnalysisCache.set(cacheKey, mergedResult);
          setInternalAiAnalysis(mergedResult);
          setInternalAiError(null);
        } else {
          setInternalAiAnalysis(null);
          setInternalAiError(data?.error || 'Analyse du sujet momentanément indisponible.');
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || !active) return;
        setInternalAiAnalysis(null);
        setInternalAiError('Connexion au serveur d’analyse interrompue.');
      } finally {
        if (active) {
          setInternalAnalyzing(false);
        }
      }
    }, 200);

    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    sujet,
    isSubjectValidated,
    isTroncCommun,
    effectiveLevel,
    availableOeuvres,
    userOeuvreOverride,
    shouldUseOverrideAnalysis,
    precomputedAiAnalysis,
    isPrecomputingAi,
    aiReanalyzeTick,
  ]);

  const handleTriggerReanalyze = () => {
    if (shouldUseOverrideAnalysis || !onRequestReanalyze) {
      setAiReanalyzeTick((t) => t + 1);
    } else {
      onRequestReanalyze();
    }
  };

  const [currentStep, setCurrentStep] = useState<EtapeId>('PLAN');
  const [selectedPlan, setSelectedPlan] = useState<PlanType>(() => {
    return (activeSubjectItem?.typePlanSuggere === 'Plan Simple' || initialPlanType === 'SIMPLE')
      ? 'SIMPLE'
      : 'DIALECTIQUE';
  });

  const [selectedStance, setSelectedStance] = useState<'A' | 'B'>('A');

  // Champs de l'Introduction (avec les 4 étapes exactes demandées pour le plan dialectique)
  // 1. Accroche / Sujet amené
  const [introAccroche, setIntroAccroche] = useState('');
  // 2. Confrontation des thèses : "Certains... d'autres en revanche estiment..."
  const [introTheses, setIntroTheses] = useState('');
  // 3. Problématique / Sujet posé
  const [introProblematique, setIntroProblematique] = useState('');
  // 4. Annonce du Plan / Sujet divisé
  const [introAnnoncePlan, setIntroAnnoncePlan] = useState('');
  const [introValidatedText, setIntroValidatedText] = useState('');

  // Champs du Développement Axe 1
  const [dev1Amorce, setDev1Amorce] = useState('En premier lieu, ');
  const [dev1Argument, setDev1Argument] = useState('');
  const [dev1Explication, setDev1Explication] = useState('En effet, ');
  const [dev1Exemple, setDev1Exemple] = useState('');
  const [dev1ValidatedText, setDev1ValidatedText] = useState('');

  // Champs du Développement Axe 2
  const [dev2Amorce, setDev2Amorce] = useState(
    selectedPlan === 'DIALECTIQUE' ? 'Cependant, ' : 'D\'autre part, '
  );
  const [dev2Argument, setDev2Argument] = useState('');
  const [dev2Explication, setDev2Explication] = useState('En effet, ');
  const [dev2Exemple, setDev2Exemple] = useState('');
  const [dev2ValidatedText, setDev2ValidatedText] = useState('');

  // Champs de la Conclusion
  const [conclBilan, setConclBilan] = useState('En définitive, ');
  const [conclPointDeVue, setConclPointDeVue] = useState('');
  const [conclOuverture, setConclOuverture] = useState('');
  const [conclValidatedText, setConclValidatedText] = useState('');

  // Synchronisation dynamique dès que le sujet change (toujours "Sujet de Société Général" par défaut sauf mention explicite dans le texte)
  useEffect(() => {
    setUserOeuvreOverride(null);
    setInternalAiAnalysis(null);
    const detectedFromText = analyzeSubjectText(sujet, activeSubjectItem, isTroncCommun).oeuvreProbable;
    if (availableOeuvres.includes(detectedFromText)) {
      setSelectedOeuvre(detectedFromText);
    } else {
      setSelectedOeuvre('Sujet de Société Général');
    }

    const planToSet: PlanType = (activeSubjectItem?.typePlanSuggere === 'Plan Simple' || initialPlanType === 'SIMPLE')
      ? 'SIMPLE'
      : 'DIALECTIQUE';
    setSelectedPlan(planToSet);

    if (planToSet === 'SIMPLE') {
      setDev2Amorce("D'autre part, ");
      setConclBilan("En conclusion, ");
    } else {
      setDev2Amorce("Cependant, ");
      setConclBilan("En définitive, ");
    }

    // Réinitialiser les champs pour suivre à 100% le nouveau sujet chargé
    setIntroAccroche('');
    setIntroTheses('');
    setIntroProblematique('');
    setIntroAnnoncePlan('');
    setDev1Argument('');
    setDev1Explication('En effet, ');
    setDev1Exemple('');
    setDev2Argument('');
    setDev2Explication('En effet, ');
    setDev2Exemple('');
    setConclPointDeVue('');
    setConclOuverture('');
    setShowReformulations(false);
    setSelectedStance('A');
  }, [sujet, activeSubjectItem, initialPlanType, isTroncCommun, availableOeuvres]);

  // Valeurs de Plan Simple selon le choix de position de l'élève (Option A ou Option B)
  const currentSimpleAvis = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.theseSimpleAvisAlt) {
      return subjectAnalysis.theseSimpleAvisAlt;
    }
    return subjectAnalysis.theseSimpleAvis;
  }, [selectedStance, subjectAnalysis]);

  const currentArg1Simple = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.arg1SimpleAlt) {
      return subjectAnalysis.arg1SimpleAlt;
    }
    return subjectAnalysis.arg1Simple;
  }, [selectedStance, subjectAnalysis]);

  const currentArg1SimpleExplication = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.arg1SimpleExplicationAlt) {
      return subjectAnalysis.arg1SimpleExplicationAlt;
    }
    return subjectAnalysis.arg1SimpleExplication;
  }, [selectedStance, subjectAnalysis]);

  const currentArg2Simple = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.arg2SimpleAlt) {
      return subjectAnalysis.arg2SimpleAlt;
    }
    return subjectAnalysis.arg2Simple;
  }, [selectedStance, subjectAnalysis]);

  const currentArg2SimpleExplication = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.arg2SimpleExplicationAlt) {
      return subjectAnalysis.arg2SimpleExplicationAlt;
    }
    return subjectAnalysis.arg2SimpleExplication;
  }, [selectedStance, subjectAnalysis]);

  const currentQuestionSimple = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.questionSimpleAlt) {
      return subjectAnalysis.questionSimpleAlt;
    }
    return subjectAnalysis.questionSimple;
  }, [selectedStance, subjectAnalysis]);

  const currentConclusionFerme = useMemo(() => {
    if (selectedStance === 'B' && subjectAnalysis.hasDualOptions && subjectAnalysis.conclusionFermeAlt) {
      return subjectAnalysis.conclusionFermeAlt;
    }
    return subjectAnalysis.conclusionFerme;
  }, [selectedStance, subjectAnalysis]);

  const isGeneralSociety = useMemo(() => {
    return selectedOeuvre === 'Sujet de Société Général' || !OEUVRES_DATA[selectedOeuvre];
  }, [selectedOeuvre]);

  const oeuvreFullLabel = useMemo(() => {
    if (selectedOeuvre === 'La Boîte à Merveilles') return `le roman La Boîte à Merveilles d'Ahmed Sefrioui`;
    if (selectedOeuvre === 'Antigone') return `la pièce Antigone de Jean Anouilh`;
    if (selectedOeuvre === 'Le Dernier Jour d’un Condamné') return `le roman Le Dernier Jour d'un Condamné de Victor Hugo`;
    if (selectedOeuvre === 'Aux Champs') return `la nouvelle Aux Champs de Guy de Maupassant`;
    if (selectedOeuvre === 'La Ficelle') return `la nouvelle La Ficelle de Guy de Maupassant`;
    if (selectedOeuvre === 'Le Chevalier double') return `la nouvelle Le Chevalier double de Théophile Gautier`;
    if (selectedOeuvre === "La Vénus d'Ille") return `la nouvelle La Vénus d'Ille de Prosper Mérimée`;
    if (selectedOeuvre === 'Le Bourgeois gentilhomme') return `la comédie Le Bourgeois gentilhomme de Molière`;
    return `la vie quotidienne`;
  }, [selectedOeuvre]);

  const oeuvreReadingLabel = useMemo(() => {
    if (selectedOeuvre === 'La Boîte à Merveilles') return `La Boîte à Merveilles d'Ahmed Sefrioui`;
    if (selectedOeuvre === 'Antigone') return `la pièce Antigone de Jean Anouilh`;
    if (selectedOeuvre === 'Le Dernier Jour d’un Condamné') return `Le Dernier Jour d'un Condamné de Victor Hugo`;
    if (selectedOeuvre === 'Aux Champs') return `Aux Champs de Guy de Maupassant`;
    if (selectedOeuvre === 'La Ficelle') return `La Ficelle de Guy de Maupassant`;
    if (selectedOeuvre === 'Le Chevalier double') return `Le Chevalier double de Théophile Gautier`;
    if (selectedOeuvre === "La Vénus d'Ille") return `La Vénus d'Ille de Prosper Mérimée`;
    if (selectedOeuvre === 'Le Bourgeois gentilhomme') return `Le Bourgeois gentilhomme de Molière`;
    return `la vie quotidienne`;
  }, [selectedOeuvre]);

  const oeuvreIntroPhrase = useMemo(() => {
    if (selectedOeuvre === 'La Boîte à Merveilles') return `Dans le roman La Boîte à Merveilles d'Ahmed Sefrioui`;
    if (selectedOeuvre === 'Antigone') return `Dans la pièce Antigone de Jean Anouilh`;
    if (selectedOeuvre === 'Le Dernier Jour d’un Condamné') return `Dans le roman Le Dernier Jour d'un Condamné de Victor Hugo`;
    if (selectedOeuvre === 'Aux Champs') return `Dans la nouvelle Aux Champs de Guy de Maupassant`;
    if (selectedOeuvre === 'La Ficelle') return `Dans la nouvelle La Ficelle de Guy de Maupassant`;
    if (selectedOeuvre === 'Le Chevalier double') return `Dans la nouvelle Le Chevalier double de Théophile Gautier`;
    if (selectedOeuvre === "La Vénus d'Ille") return `Dans la nouvelle La Vénus d'Ille de Prosper Mérimée`;
    if (selectedOeuvre === 'Le Bourgeois gentilhomme') return `Dans la comédie Le Bourgeois gentilhomme de Molière`;
    return `Dans notre société actuelle`;
  }, [selectedOeuvre]);

  // État des variantes de reformulation (3 séries de 2 variantes = 6 choix par étape)
  const [showReformulations, setShowReformulations] = useState<boolean>(false);
  const [reformulationStep, setReformulationStep] = useState<EtapeId | null>(null);
  const [reformulationBatch, setReformulationBatch] = useState<number>(0);
  const [varianteA, setVarianteA] = useState('');
  const [varianteB, setVarianteB] = useState('');
  const [varianteMeta, setVarianteMeta] = useState<{
    titleA: string;
    descA: string;
    titleB: string;
    descB: string;
  }>({
    titleA: 'Variante 1 : « Clarté & Simplicité Directe »',
    descA: 'Style limpide, argument direct et bien expliqué, vocabulaire simple et fort.',
    titleB: 'Variante 2 : « Style Fluide & Équilibré »',
    descB: 'Formulation claire, fluide et bien structurée, sans lourdeur inutile.',
  });
  const [selectedVariante, setSelectedVariante] = useState<'A' | 'B' | null>(null);
  const [isLoadingReformulations, setIsLoadingReformulations] = useState<boolean>(false);
  const reformulationReqIdRef = useRef<number>(0);

  // Notification toast
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  // État du menu déroulant personnalisé "Œuvre liée" (garantit une lisibilité parfaite sur tous les navigateurs)
  const [showOeuvreDropdown, setShowOeuvreDropdown] = useState<boolean>(false);
  const oeuvreDropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        oeuvreDropdownRef.current &&
        !oeuvreDropdownRef.current.contains(event.target as Node)
      ) {
        setShowOeuvreDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Banque de 5 reformulations riches et naturelles pour chacune des 4 étapes de l'Introduction
  const [introChoiceIdx, setIntroChoiceIdx] = useState<{
    accroche: number;
    theses: number;
    problematique: number;
    plan: number;
  }>({ accroche: 0, theses: 0, problematique: 0, plan: 0 });

  const [openIntroBank, setOpenIntroBank] = useState<
    'accroche' | 'theses' | 'problematique' | 'plan' | null
  >(null);

  const introBanks = useMemo(() => {
    const ai = subjectAnalysis.aiChoices;
    const isIngratitude =
      subjectAnalysis.themeName.includes('ingratitude') ||
      sujet.toLowerCase().includes('abdelkader') ||
      sujet.toLowerCase().includes('moulay larbi');
    const t1 = cleanThesisClause(subjectAnalysis.these1);
    const t2 = cleanThesisClause(subjectAnalysis.these2);
    const qDial = subjectAnalysis.questionCentrale;
    const qSimple = currentQuestionSimple;

    const fallbackAccroche = isGeneralSociety
      ? [
          {
            label: 'Constat d’évidence',
            text: `Nul ne peut nier que la question liée ${contractPreposition('à', subjectAnalysis.themeName)} occupe aujourd'hui une place prépondérante au sein de notre société et suscite un vif intérêt.`,
          },
          {
            label: 'Regard lucide',
            text: `Force est de constater qu'à l'heure actuelle, le sujet ${contractPreposition('de', subjectAnalysis.themeName)} s'impose au cœur des préoccupations contemporaines et ne laisse personne indifférent.`,
          },
          {
            label: 'Enjeu majeur',
            text: `Il est indéniable que ${subjectAnalysis.themeName} constitue l'un des défis essentiels de notre époque, touchant directement nos choix quotidiens ainsi que l'avenir de la jeunesse.`,
          },
          {
            label: 'Perspective temporelle',
            text: `Depuis toujours — et plus encore face aux mutations du monde moderne —, la problématique ${contractPreposition('de', subjectAnalysis.themeName)} nourrit des réflexions profondes et passionnées.`,
          },
          {
            label: 'Dimension sociale',
            text: `Au cœur de la vie en communauté et des aspirations humaines, ${subjectAnalysis.themeName} occupe une place centrale qui appelle une réflexion sérieuse et nuancée.`,
          },
          {
            label: 'Évolution actuelle',
            text: `Dans une société en constante évolution où les attentes individuelles et collectives se transforment, la question ${contractPreposition('de', subjectAnalysis.themeName)} mérite d'être examinée avec lucidité.`,
          },
        ]
      : isIngratitude && selectedOeuvre === 'La Boîte à Merveilles'
      ? [
          {
            label: 'Événements marquants',
            text: `D'après les événements marquants de La Boîte à Merveilles, Ahmed Sefrioui nous invite à méditer sur la noblesse de la solidarité humaine, hélas parfois trahie par l'ingratitude, comme le vit douloureusement Moulay Larbi face à Abdelkader.`,
          },
          {
            label: 'Constat d’évidence',
            text: `Nul ne peut nier que l'entraide et la reconnaissance occupent une place prépondérante au sein de notre société, tout comme dans l'univers de La Boîte à Merveilles où la trahison d'Abdelkader met la générosité à rude épreuve.`,
          },
          {
            label: 'Miroir littéraire',
            text: `Il est indéniable que la littérature éclaire les réalités humaines les plus profondes : à travers la mésaventure de Moulay Larbi dans La Boîte à Merveilles, Ahmed Sefrioui expose le dilemme universel entre bonté et ingratitude.`,
          },
          {
            label: 'Immersion dans le récit',
            text: `En plongeant dans les pages de La Boîte à Merveilles, le lecteur découvre combien la solidarité forge les liens sociaux, même lorsque le bienfait se heurte à l'ingratitude de ceux qui oublient la main qui les a secourus.`,
          },
          {
            label: 'Regard lucide',
            text: `Force est de constater que la question de la générosité face à l'ingratitude traverse les époques ; déjà illustrée avec justesse dans La Boîte à Merveilles d'Ahmed Sefrioui, elle demeure aujourd'hui d'une brûlante actualité.`,
          },
          {
            label: 'Perspective humaine',
            text: `Depuis toujours, faire le bien autour de soi apparaît comme une vertu essentielle de la vie en société, bien que des trahisons marquantes — à l'image de celle d'Abdelkader dans La Boîte à Merveilles — invitent parfois à la prudence.`,
          },
        ]
      : [
          {
            label: 'Événements marquants',
            text: `D'après les événements marquants de ${oeuvreReadingLabel}, l'auteur nous invite à porter un regard lucide sur ${subjectAnalysis.themeName}, une réalité humaine qui résonne encore profondément dans notre société.`,
          },
          {
            label: 'Constat d’évidence',
            text: `Nul ne peut nier que la question liée ${contractPreposition('à', subjectAnalysis.themeName)} occupe une place prépondérante au sein de notre société, tout comme dans l'univers captivant de ${oeuvreFullLabel}.`,
          },
          {
            label: 'Miroir littéraire',
            text: `Il est indéniable que la littérature éclaire nos débats contemporains : à travers ${oeuvreFullLabel}, l'auteur met en lumière ${subjectAnalysis.themeName} avec une justesse qui interpelle chaque lecteur.`,
          },
          {
            label: 'Immersion dans le récit',
            text: `En plongeant dans les pages de ${oeuvreReadingLabel}, on mesure combien ${subjectAnalysis.themeName} façonne le parcours et les choix des personnages, tout en faisant écho aux réalités de notre propre époque.`,
          },
          {
            label: 'Regard lucide',
            text: `Force est de constater que la problématique ${contractPreposition('de', subjectAnalysis.themeName)} traverse les époques ; déjà perceptible dans ${oeuvreReadingLabel}, elle continue aujourd'hui de susciter de vives interrogations.`,
          },
          {
            label: 'Enjeu contemporain',
            text: `Au cœur de notre société actuelle comme dans les grandes œuvres littéraires telles que ${oeuvreReadingLabel}, la question ${contractPreposition('de', subjectAnalysis.themeName)} demeure un enjeu majeur qui mérite une réflexion approfondie.`,
          },
        ];

    const accroche =
      ai?.accroches && ai.accroches.length > 0 ? ai.accroches : fallbackAccroche;

    const fallbackTheses =
      selectedPlan === 'DIALECTIQUE'
        ? [
            {
              label: 'Opposition classique',
              text: `Si certains soutiennent avec conviction que ${t1}, d'autres estiment au contraire que ${t2}.`,
            },
            {
              label: 'Formule équilibrée',
              text: `Tandis qu'une partie de l'opinion défend l'idée que ${t1}, d'autres personnes pensent plutôt que ${t2}.`,
            },
            {
              label: 'Contraste direct',
              text: `En effet, beaucoup de gens affirment que ${t1} ; pourtant, d'autres soulignent que ${t2}.`,
            },
            {
              label: 'Débat partagé',
              text: `Ce sujet divise les avis : pour les uns, il est évident que ${t1}, alors que pour les autres, il faut reconnaître que ${t2}.`,
            },
            {
              label: 'Nuance fluide',
              text: `Alors que plusieurs personnes restent persuadées que ${t1}, un autre point de vue rappelle que ${t2}.`,
            },
          ]
        : [
            {
              label: 'Position claire',
              text: `Pour ma part, je pense clairement que ${cleanThesisClause(currentSimpleAvis)}.`,
            },
            {
              label: 'Avis personnel',
              text: `À mon avis, il est évident que ${cleanThesisClause(currentSimpleAvis)}.`,
            },
            {
              label: 'Conviction assumée',
              text: `Personnellement, je partage pleinement l'idée que ${cleanThesisClause(currentSimpleAvis)}.`,
            },
            {
              label: 'Prise de position directe',
              text: `En ce qui me concerne, je suis convaincu que ${cleanThesisClause(currentSimpleAvis)}.`,
            },
            {
              label: 'Affirmation réfléchie',
              text: `Face à cette question, mon point de vue est clair : ${cleanThesisClause(currentSimpleAvis)}.`,
            },
          ];

    const theses =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.thesesDialectique && ai.thesesDialectique.length > 0
          ? ai.thesesDialectique
          : fallbackTheses
        : selectedStance === 'B' && subjectAnalysis.hasDualOptions
        ? ai?.prisesDePositionSimpleAlt && ai.prisesDePositionSimpleAlt.length > 0
          ? ai.prisesDePositionSimpleAlt
          : fallbackTheses
        : ai?.prisesDePositionSimple && ai.prisesDePositionSimple.length > 0
        ? ai.prisesDePositionSimple
        : fallbackTheses;

    const fallbackProblematique =
      selectedPlan === 'DIALECTIQUE'
        ? [
            {
              label: 'Question directe',
              text: `Dès lors, ${qDial} ?`,
            },
            {
              label: 'Face au débat',
              text: `Face à ces deux points de vue, ${qDial} ?`,
            },
            {
              label: 'Interrogation réfléchie',
              text: `On est donc en droit de se demander : ${qDial} ?`,
            },
            {
              label: 'Alternative nuancée',
              text: `Dans quelle mesure faut-il donner raison aux premiers ou tenir compte des réserves des seconds ?`,
            },
            {
              label: 'Recherche d\'équilibre',
              text: `Dès lors, comment trouver un juste équilibre face à cette question sans tomber dans l'excès ?`,
            },
          ]
        : [
            {
              label: 'Question directe',
              text: `Dès lors, ${qSimple} ?`,
            },
            {
              label: 'Justifier son choix',
              text: `Pour quelles raisons cette position paraît-elle la plus juste et la plus raisonnable ?`,
            },
            {
              label: 'Formule fluide',
              text: `On peut alors se demander : ${qSimple} ?`,
            },
            {
              label: 'Appui argumentatif',
              text: `Sur quels arguments solides et quels exemples précis peut-on s'appuyer pour défendre ce point de vue ?`,
            },
            {
              label: 'Explication concrète',
              text: `Comment expliquer que ce choix s'impose avec autant de clarté dans notre vie quotidienne ?`,
            },
          ];

    const problematique =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.problematiquesDialectique && ai.problematiquesDialectique.length > 0
          ? ai.problematiquesDialectique
          : fallbackProblematique
        : selectedStance === 'A' && ai?.problematiquesSimple && ai.problematiquesSimple.length > 0
        ? ai.problematiquesSimple
        : fallbackProblematique;

    const fallbackPlan =
      selectedPlan === 'DIALECTIQUE'
        ? [
            {
              label: 'Annonce classique',
              text: `Dans un premier temps, nous présenterons les arguments qui défendent cette idée, avant d'examiner dans un second temps les limites et les nuances qu'elle soulève.`,
            },
            {
              label: 'Annonce équilibrée',
              text: `Pour répondre à cette question, nous verrons d'abord les raisons qui justifient le premier point de vue, puis nous analyserons les arguments qui invitent à la prudence.`,
            },
            {
              label: 'Annonce en 3 étapes',
              text: `Nous étudierons dans une première partie les avantages de cette attitude, avant de montrer dans une seconde partie ses risques et ses limites, pour dégager enfin un avis personnel équilibré.`,
            },
            {
              label: 'Annonce simple & fluide',
              text: `Après avoir exposé les arguments favorables à cette position, nous nous intéresserons aux contre-arguments afin de proposer une réflexion juste.`,
            },
            {
              label: 'Annonce soignée',
              text: `C'est ce que nous allons analyser en examinant d'abord les partisans de cette idée, puis les réserves qu'elle suscite, avant de formuler notre propre point de vue.`,
            },
          ]
        : [
            {
              label: 'Annonce des 2 axes',
              text: `Dans un premier temps, nous montrerons que ${cleanThesisClause(currentArg1Simple)}, avant d'expliquer dans un second temps que ${cleanThesisClause(currentArg2Simple)}.`,
            },
            {
              label: 'Annonce fluide',
              text: `Pour défendre ce point de vue, nous développerons d'abord le fait que ${cleanThesisClause(currentArg1Simple)}, puis nous verrons pourquoi ${cleanThesisClause(currentArg2Simple)}.`,
            },
            {
              label: 'Annonce structurée',
              text: `Nous justifierons cette position à travers deux arguments essentiels : d'une part le fait que ${cleanThesisClause(currentArg1Simple)}, et d'autre part l'idée que ${cleanThesisClause(currentArg2Simple)}.`,
            },
            {
              label: 'Annonce générale claire',
              text: `Pour répondre à cette question, nous présenterons les principales raisons qui confirment notre avis, en nous appuyant sur des arguments clairs et des exemples précis.`,
            },
            {
              label: 'Annonce personnelle',
              text: `Dans les lignes qui suivent, j'expliquerai d'abord pourquoi ${cleanThesisClause(currentArg1Simple)}, avant de montrer que ${cleanThesisClause(currentArg2Simple)}.`,
            },
          ];

    const plan =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.annoncesPlanDialectique && ai.annoncesPlanDialectique.length > 0
          ? ai.annoncesPlanDialectique
          : fallbackPlan
        : selectedStance === 'A' && ai?.annoncesPlanSimple && ai.annoncesPlanSimple.length > 0
        ? ai.annoncesPlanSimple
        : fallbackPlan;

    return { accroche, theses, problematique, plan };
  }, [
    isGeneralSociety,
    selectedOeuvre,
    selectedPlan,
    selectedStance,
    subjectAnalysis,
    sujet,
    oeuvreReadingLabel,
    oeuvreFullLabel,
    currentSimpleAvis,
    currentQuestionSimple,
    currentArg1Simple,
    currentArg2Simple,
  ]);

  const applyIntroBankChoice = (
    field: 'accroche' | 'theses' | 'problematique' | 'plan',
    index: number
  ) => {
    const items = introBanks[field];
    const safeIdx = ((index % items.length) + items.length) % items.length;
    const chosen = items[safeIdx];
    setIntroChoiceIdx((prev) => ({ ...prev, [field]: safeIdx }));
    if (field === 'accroche') setIntroAccroche(chosen.text + ' ');
    else if (field === 'theses') setIntroTheses(chosen.text + ' ');
    else if (field === 'problematique') setIntroProblematique(chosen.text + ' ');
    else if (field === 'plan') setIntroAnnoncePlan(chosen.text);
  };

  const cycleIntroBankChoice = (
    field: 'accroche' | 'theses' | 'problematique' | 'plan'
  ) => {
    const currentValue =
      field === 'accroche'
        ? introAccroche.trim()
        : field === 'theses'
        ? introTheses.trim()
        : field === 'problematique'
        ? introProblematique.trim()
        : introAnnoncePlan.trim();
    const items = introBanks[field];
    const currentIdx = items.findIndex((item) => item.text.trim() === currentValue);
    const nextIdx =
      currentIdx >= 0
        ? (currentIdx + 1) % items.length
        : (introChoiceIdx[field] + 1) % items.length;
    applyIntroBankChoice(field, nextIdx);
  };

  // 1. Détection dynamique des exemples adaptés à l'argument du candidat pour l'Axe 1
  const matchingAxe1 = useMemo(() => {
    const aiExamples = subjectAnalysis.exemplesAxe1 || [];
    if (aiExamples.length > 0 && selectedOeuvre === subjectAnalysis.oeuvreProbable) {
      return {
        bestMatch: aiExamples[0],
        exactMatches: aiExamples,
        otherExamples: [],
      };
    }
    return findExamplesMatchingArgument(
      dev1Argument || (selectedPlan === 'SIMPLE' ? currentArg1Simple : subjectAnalysis.these1),
      selectedOeuvre,
      'these'
    );
  }, [dev1Argument, selectedOeuvre, selectedPlan, currentArg1Simple, subjectAnalysis]);

  // 2. Détection dynamique des exemples adaptés à l'argument du candidat pour l'Axe 2 (en évitant de répéter l'exemple de l'Axe 1)
  const matchingAxe2 = useMemo(() => {
    const aiExamples =
      selectedPlan === 'DIALECTIQUE'
        ? subjectAnalysis.exemplesAxe2 || []
        : (subjectAnalysis.exemplesAxe2 || []).concat((subjectAnalysis.exemplesAxe1 || []).slice(1));

    if (aiExamples.length > 0 && selectedOeuvre === subjectAnalysis.oeuvreProbable) {
      const axe1Id = matchingAxe1.bestMatch?.id;
      const distinctAi = aiExamples.filter((e) => e.id !== axe1Id);
      const list = distinctAi.length > 0 ? distinctAi : aiExamples;
      return {
        bestMatch: list[0],
        exactMatches: list,
        otherExamples: [],
      };
    }

    const rawMatch = findExamplesMatchingArgument(
      dev2Argument || (selectedPlan === 'SIMPLE' ? currentArg2Simple : subjectAnalysis.these2),
      selectedOeuvre,
      selectedPlan === 'DIALECTIQUE' ? 'antithese' : 'these'
    );
    const axe1Id = matchingAxe1.bestMatch?.id;
    if (axe1Id && rawMatch.bestMatch && rawMatch.bestMatch.id === axe1Id) {
      const combined = [...rawMatch.exactMatches, ...rawMatch.otherExamples];
      const distinct = combined.find((ex) => ex.id !== axe1Id);
      if (distinct) {
        return {
          ...rawMatch,
          bestMatch: distinct,
          exactMatches: [distinct, ...rawMatch.exactMatches.filter((ex) => ex.id !== distinct.id && ex.id !== axe1Id)],
        };
      }
    }
    return rawMatch;
  }, [dev2Argument, selectedOeuvre, selectedPlan, currentArg2Simple, subjectAnalysis, matchingAxe1]);

  // Modèles d'arguments clairs et bien expliqués en langage simple pour l'Axe 1 et l'Axe 2
  const modelArgsAxe1 = useMemo(() => {
    if (
      selectedPlan === 'SIMPLE' &&
      selectedStance === 'A' &&
      subjectAnalysis.modelArgsAxe1Simple &&
      subjectAnalysis.modelArgsAxe1Simple.length > 0
    ) {
      return subjectAnalysis.modelArgsAxe1Simple;
    }
    if (subjectAnalysis.modelArgsAxe1 && subjectAnalysis.modelArgsAxe1.length > 0) {
      return subjectAnalysis.modelArgsAxe1;
    }
    return getModelArgumentsForTheme(
      subjectAnalysis.themeName,
      selectedOeuvre,
      'these',
      selectedPlan,
      selectedStance
    );
  }, [subjectAnalysis, selectedOeuvre, selectedPlan, selectedStance]);

  const modelArgsAxe2 = useMemo(() => {
    if (
      selectedPlan === 'SIMPLE' &&
      selectedStance === 'A' &&
      subjectAnalysis.modelArgsAxe2Simple &&
      subjectAnalysis.modelArgsAxe2Simple.length > 0
    ) {
      return subjectAnalysis.modelArgsAxe2Simple;
    }
    if (
      selectedPlan === 'DIALECTIQUE' &&
      subjectAnalysis.modelArgsAxe2 &&
      subjectAnalysis.modelArgsAxe2.length > 0
    ) {
      return subjectAnalysis.modelArgsAxe2;
    }
    return getModelArgumentsForTheme(
      subjectAnalysis.themeName,
      selectedOeuvre,
      selectedPlan === 'DIALECTIQUE' ? 'antithese' : 'these',
      selectedPlan,
      selectedStance
    );
  }, [subjectAnalysis, selectedOeuvre, selectedPlan, selectedStance]);

  // Banque de 5 reformulations claires et naturelles pour le Développement (Axe 1, Axe 2) et la Conclusion
  type DevConclField = 'dev1Arg' | 'dev1Exp' | 'dev2Arg' | 'dev2Exp' | 'conclPvd' | 'conclOuv';

  const [devConclChoiceIdx, setDevConclChoiceIdx] = useState<Record<DevConclField, number>>({
    dev1Arg: 0,
    dev1Exp: 0,
    dev2Arg: 0,
    dev2Exp: 0,
    conclPvd: 0,
    conclOuv: 0,
  });

  const [openDevConclBank, setOpenDevConclBank] = useState<DevConclField | null>(null);

  const devConclBanks = useMemo(() => {
    const ai = subjectAnalysis.aiChoices;
    const stripLeadConn = (text: string) =>
      text
        .trim()
        .replace(/^(d['’]une part|d['’]autre part|en premier lieu|en second lieu|cependant|en revanche|néanmoins|toutefois|par ailleurs|de plus)[,\s]*/i, '')
        .trim();

    const lowerFirstSafe = (text: string) => {
      const t = text.trim();
      if (!t) return t;
      if (/^(Sidi|Moulay|Lalla|Maâlem|Rahma|Zineb|Driss|Abdelkader|Antigone|Créon|Ismène|Hémon|Victor|Ahmed|Jean|La Boîte|Le Dernier)\b/.test(t)) {
        return t;
      }
      return t.charAt(0).toLowerCase() + t.slice(1);
    };

    const ensurePeriod = (text: string) => {
      const t = text.trim();
      if (!t) return t;
      return /[.!?]$/.test(t) ? t : `${t}.`;
    };

    const stripEnEffet = (text: string) =>
      lowerFirstSafe(
        text
          .trim()
          .replace(/^(en effet|car|parce que|c['’]est pourquoi|ainsi)[,\s]*/i, '')
          .trim()
      );

    const baseArg1 = cleanThesisClause(
      selectedPlan === 'DIALECTIQUE' ? subjectAnalysis.these1 : currentArg1Simple
    );
    const baseArg2 = cleanThesisClause(
      selectedPlan === 'DIALECTIQUE' ? subjectAnalysis.these2 : currentArg2Simple
    );
    const coreExp1 = ensurePeriod(
      stripEnEffet(
        selectedPlan === 'DIALECTIQUE'
          ? subjectAnalysis.these1Explication
          : currentArg1SimpleExplication
      )
    );
    const coreExp2 = ensurePeriod(
      stripEnEffet(
        selectedPlan === 'DIALECTIQUE'
          ? subjectAnalysis.these2Explication
          : currentArg2SimpleExplication
      )
    );

    const m1a = modelArgsAxe1[0]?.argumentClair ? ensurePeriod(lowerFirstSafe(stripLeadConn(modelArgsAxe1[0].argumentClair))) : '';
    const m1b = modelArgsAxe1[1]?.argumentClair ? ensurePeriod(lowerFirstSafe(stripLeadConn(modelArgsAxe1[1].argumentClair))) : '';
    const m1ExpA = modelArgsAxe1[0]?.explicationSimple ? ensurePeriod(modelArgsAxe1[0].explicationSimple) : '';
    const m1ExpB = modelArgsAxe1[1]?.explicationSimple ? ensurePeriod(modelArgsAxe1[1].explicationSimple) : '';

    const m2a = modelArgsAxe2[0]?.argumentClair ? ensurePeriod(lowerFirstSafe(stripLeadConn(modelArgsAxe2[0].argumentClair))) : '';
    const m2b = modelArgsAxe2[1]?.argumentClair ? ensurePeriod(lowerFirstSafe(stripLeadConn(modelArgsAxe2[1].argumentClair))) : '';
    const m2ExpA = modelArgsAxe2[0]?.explicationSimple ? ensurePeriod(modelArgsAxe2[0].explicationSimple) : '';
    const m2ExpB = modelArgsAxe2[1]?.explicationSimple ? ensurePeriod(modelArgsAxe2[1].explicationSimple) : '';

    const fallbackDev1Arg = [
      { label: 'Formule directe', text: `il est clair que ${baseArg1}.` },
      { label: 'Constat évident', text: `on constate facilement que ${baseArg1}.` },
      {
        label: modelArgsAxe1[0]?.titreCourt || 'Argument principal',
        text: m1a || `il faut rappeler avant tout que ${baseArg1}.`,
      },
      {
        label: modelArgsAxe1[1]?.titreCourt || 'Angle complémentaire',
        text: m1b || `cette idée se comprend bien, car ${baseArg1}.`,
      },
      { label: 'Formule nuancée', text: `de nombreuses personnes reconnaissent que ${baseArg1}.` },
    ];

    const dev1Arg =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.dev1ArgsDialectique && ai.dev1ArgsDialectique.length > 0
          ? ai.dev1ArgsDialectique
          : fallbackDev1Arg
        : selectedStance === 'A' && ai?.dev1ArgsSimple && ai.dev1ArgsSimple.length > 0
        ? ai.dev1ArgsSimple
        : fallbackDev1Arg;

    const fallbackDev1Exp = [
      { label: 'Avec « En effet »', text: `En effet, ${coreExp1}` },
      { label: 'Cause claire', text: `Cela s'explique facilement, car ${coreExp1}` },
      { label: 'Reformulation simple', text: `Autrement dit, ${coreExp1}` },
      {
        label: 'Explication détaillée 1',
        text:
          m1ExpA && m1ExpA.toLowerCase() !== `en effet, ${coreExp1}`.toLowerCase()
            ? m1ExpA
            : `C'est pourquoi cette valeur reste indispensable pour préserver le respect et la confiance entre les gens.`,
      },
      {
        label: 'Explication détaillée 2',
        text:
          m1ExpB && m1ExpB.toLowerCase() !== m1ExpA.toLowerCase()
            ? m1ExpB
            : `Ainsi, agir de cette manière contribue à rendre la vie en société plus juste et plus humaine.`,
      },
    ];

    const dev1Exp =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.dev1ExpsDialectique && ai.dev1ExpsDialectique.length > 0
          ? ai.dev1ExpsDialectique
          : fallbackDev1Exp
        : selectedStance === 'A' && ai?.dev1ExpsSimple && ai.dev1ExpsSimple.length > 0
        ? ai.dev1ExpsSimple
        : fallbackDev1Exp;

    const fallbackDev2Arg =
      selectedPlan === 'DIALECTIQUE'
        ? [
            { label: 'Nuance directe', text: `il faut aussi reconnaître que ${baseArg2}.` },
            { label: 'Réalité concrète', text: `on ne peut pas ignorer que ${baseArg2}.` },
            {
              label: modelArgsAxe2[0]?.titreCourt || 'Contre-argument clé',
              text: m2a || `l'expérience quotidienne montre bien que ${baseArg2}.`,
            },
            {
              label: modelArgsAxe2[1]?.titreCourt || 'Autre limite',
              text: m2b || `dans la pratique, il arrive souvent que ${baseArg2}.`,
            },
            { label: 'Prudence réaliste', text: `il convient de rester lucide, car ${baseArg2}.` },
          ]
        : [
            { label: 'Renforcement direct', text: `il est également important de souligner que ${baseArg2}.` },
            { label: 'Second constat', text: `on remarque aussi que ${baseArg2}.` },
            {
              label: modelArgsAxe2[0]?.titreCourt || '2ème argument clé',
              text: m2a || `cette position se confirme d'autant plus que ${baseArg2}.`,
            },
            {
              label: modelArgsAxe2[1]?.titreCourt || 'Preuve concrète',
              text: m2b || `dans la vie de tous les jours, on voit clairement que ${baseArg2}.`,
            },
            { label: 'Confirmation solide', text: `cette réalité prouve encore une fois que ${baseArg2}.` },
          ];

    const dev2Arg =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.dev2ArgsDialectique && ai.dev2ArgsDialectique.length > 0
          ? ai.dev2ArgsDialectique
          : fallbackDev2Arg
        : selectedStance === 'A' && ai?.dev2ArgsSimple && ai.dev2ArgsSimple.length > 0
        ? ai.dev2ArgsSimple
        : fallbackDev2Arg;

    const fallbackDev2Exp = [
      { label: 'Avec « En effet »', text: `En effet, ${coreExp2}` },
      { label: 'Cause claire', text: `Cela se comprend aisément, car ${coreExp2}` },
      { label: 'Reformulation simple', text: `Autrement dit, ${coreExp2}` },
      {
        label: 'Explication détaillée 1',
        text:
          m2ExpA && m2ExpA.toLowerCase() !== `en effet, ${coreExp2}`.toLowerCase()
            ? m2ExpA
            : `C'est pour cette raison qu'il faut tenir compte de la réalité concrète avant de porter un jugement.`,
      },
      {
        label: 'Explication détaillée 2',
        text:
          m2ExpB && m2ExpB.toLowerCase() !== m2ExpA.toLowerCase()
            ? m2ExpB
            : `Par conséquent, négliger cet aspect risque de provoquer des déceptions ou des erreurs évitables.`,
      },
    ];

    const dev2Exp =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.dev2ExpsDialectique && ai.dev2ExpsDialectique.length > 0
          ? ai.dev2ExpsDialectique
          : fallbackDev2Exp
        : selectedStance === 'A' && ai?.dev2ExpsSimple && ai.dev2ExpsSimple.length > 0
        ? ai.dev2ExpsSimple
        : fallbackDev2Exp;

    const baseSynth = cleanThesisClause(
      subjectAnalysis.syntheseDialectique ||
        'il faut trouver un juste équilibre entre ces deux points de vue'
    );
    const baseFerme = cleanThesisClause(currentConclusionFerme || currentSimpleAvis);

    const fallbackConclPvd =
      selectedPlan === 'DIALECTIQUE'
        ? [
            {
              label: 'Synthèse complète',
              text: `la réflexion sur ${subjectAnalysis.themeName} montre que ces deux points de vue se complètent. Pour ma part, je pense que ${baseSynth}.`,
            },
            {
              label: 'Avis personnel direct',
              text: `je pense personnellement que ${baseSynth}.`,
            },
            {
              label: 'Juste milieu',
              text: `il faut éviter les excès : la solution la plus sage consiste à reconnaître que ${baseSynth}.`,
            },
            {
              label: 'Bilan nuancé',
              text: `même si chaque avis repose sur des arguments valables, j'estime que ${baseSynth}.`,
            },
            {
              label: 'Formule concise',
              text: `après avoir examiné les deux côtés du débat, il apparaît clairement que ${baseSynth}.`,
            },
          ]
        : [
            {
              label: 'Confirmation ferme',
              text: `les arguments présentés confirment clairement que ${baseFerme}.`,
            },
            {
              label: 'Conviction personnelle',
              text: `je reste pleinement convaincu que ${baseFerme}.`,
            },
            {
              label: 'Bilan clair',
              text: `il ne fait aucun doute que ${baseFerme}.`,
            },
            {
              label: 'Synthèse des 2 axes',
              text: `tout ce qui précède montre sans hésitation que ${baseFerme}.`,
            },
            {
              label: 'Position assumée',
              text: `mon point de vue reste ferme : je suis persuadé que ${baseFerme}.`,
            },
          ];

    const conclPvd =
      selectedPlan === 'DIALECTIQUE'
        ? ai?.conclSynthesesDialectique && ai.conclSynthesesDialectique.length > 0
          ? ai.conclSynthesesDialectique
          : fallbackConclPvd
        : selectedStance === 'A' && ai?.conclSynthesesSimple && ai.conclSynthesesSimple.length > 0
        ? ai.conclSynthesesSimple
        : fallbackConclPvd;

    const rawOuv = (
      subjectAnalysis.ouvertureDialectique ||
      'comment transmettre ces valeurs essentielles aux jeunes générations ?'
    ).trim();
    const cleanOuv = rawOuv.endsWith('?') ? rawOuv : `${rawOuv.replace(/\.$/, '')} ?`;
    const ouvLower = lowerFirstSafe(
      cleanOuv.replace(/^(dès lors|ainsi|alors|on peut donc se demander)[,:\s]*/i, '')
    );

    const fallbackConclOuv = [
      {
        label: 'Question adaptée au sujet',
        text: `Dès lors, ${ouvLower}`,
      },
      {
        label: 'Rôle de l\'éducation',
        text: `Dès lors, quel rôle la famille et l'école doivent-elles jouer pour transmettre ces valeurs aux jeunes générations ?`,
      },
      {
        label: 'Société actuelle',
        text: `Dans un monde qui change rapidement, comment préserver l'importance ${contractPreposition('de', subjectAnalysis.themeName)} dans notre vie quotidienne ?`,
      },
      {
        label: 'Responsabilité individuelle',
        text: `Chacun de nous ne devrait-il pas réfléchir à ses propres choix quotidiens pour construire une société plus juste et plus humaine ?`,
      },
      {
        label: 'Regard vers l\'avenir',
        text: `On peut alors se demander si les générations futures sauront garder le bon équilibre face à ce défi.`,
      },
    ];

    const conclOuv =
      ai?.conclOuvertures && ai.conclOuvertures.length > 0 ? ai.conclOuvertures : fallbackConclOuv;

    return { dev1Arg, dev1Exp, dev2Arg, dev2Exp, conclPvd, conclOuv };
  }, [
    selectedPlan,
    selectedStance,
    subjectAnalysis,
    currentArg1Simple,
    currentArg2Simple,
    currentArg1SimpleExplication,
    currentArg2SimpleExplication,
    currentConclusionFerme,
    currentSimpleAvis,
    modelArgsAxe1,
    modelArgsAxe2,
  ]);

  const applyDevConclBankChoice = (field: DevConclField, index: number) => {
    const items = devConclBanks[field];
    const safeIdx = ((index % items.length) + items.length) % items.length;
    const chosen = items[safeIdx];
    setDevConclChoiceIdx((prev) => ({ ...prev, [field]: safeIdx }));
    if (field === 'dev1Arg') setDev1Argument(chosen.text);
    else if (field === 'dev1Exp') setDev1Explication(chosen.text);
    else if (field === 'dev2Arg') setDev2Argument(chosen.text);
    else if (field === 'dev2Exp') setDev2Explication(chosen.text);
    else if (field === 'conclPvd') setConclPointDeVue(chosen.text);
    else if (field === 'conclOuv') setConclOuverture(chosen.text);
  };

  const cycleDevConclBankChoice = (field: DevConclField) => {
    const currentValue =
      field === 'dev1Arg'
        ? dev1Argument.trim()
        : field === 'dev1Exp'
        ? dev1Explication.trim()
        : field === 'dev2Arg'
        ? dev2Argument.trim()
        : field === 'dev2Exp'
        ? dev2Explication.trim()
        : field === 'conclPvd'
        ? conclPointDeVue.trim()
        : conclOuverture.trim();
    const items = devConclBanks[field];
    const currentIdx = items.findIndex((item) => item.text.trim() === currentValue);
    const nextIdx =
      currentIdx >= 0
        ? (currentIdx + 1) % items.length
        : (devConclChoiceIdx[field] + 1) % items.length;
    applyDevConclBankChoice(field, nextIdx);
  };

  // Insertion d'un modèle d'argument complet et clair en un clic
  const handleApplyModelArgument = (model: ModelArgument, axe: 1 | 2) => {
    if (axe === 1) {
      setDev1Argument(model.argumentClair);
      setDev1Explication(model.explicationSimple);
      setDev1Exemple(model.exempleAssocie);
      showToast('Argument modèle clair, explication et exemple insérés dans l\'Axe 1 !');
    } else {
      setDev2Argument(model.argumentClair);
      setDev2Explication(model.explicationSimple);
      setDev2Exemple(model.exempleAssocie);
      showToast(
        selectedPlan === 'SIMPLE'
          ? '2ème Argument clair, explication et exemple insérés dans l\'Axe 2 !'
          : 'Contre-argument clair, explication et exemple insérés dans l\'Axe 2 !'
      );
    }
  };

  // Insertion directe d'un connecteur ou d'une étiquette dans le champ actif
  const handleInsertTag = (tagText: string) => {
    if (currentStep === 'INTRO') {
      if (!introAccroche) setIntroAccroche((prev) => prev + tagText);
      else if (!introTheses) setIntroTheses((prev) => prev + tagText);
      else if (!introProblematique) setIntroProblematique((prev) => prev + tagText);
      else setIntroAnnoncePlan((prev) => prev + tagText);
    } else if (currentStep === 'DEV_AXE1') {
      if (!dev1Argument) setDev1Argument((prev) => prev + tagText);
      else if (!dev1Exemple) setDev1Exemple((prev) => prev + tagText);
      else setDev1Explication((prev) => prev + tagText);
    } else if (currentStep === 'DEV_AXE2') {
      if (!dev2Argument) setDev2Argument((prev) => prev + tagText);
      else if (!dev2Exemple) setDev2Exemple((prev) => prev + tagText);
      else setDev2Explication((prev) => prev + tagText);
    } else if (currentStep === 'CONCL') {
      if (!conclPointDeVue) setConclPointDeVue((prev) => prev + tagText);
      else setConclOuverture((prev) => prev + tagText);
    } else {
      onInjectContent(' ' + tagText + ' ', 'insert');
    }
    showToast(`« ${tagText.slice(0, 28)}... » inséré avec succès !`);
  };

  // Construction du texte brut de l'introduction
  const buildCurrentIntroText = () => {
    const parts = [
      introAccroche.trim(),
      introTheses.trim(),
      introProblematique.trim(),
      introAnnoncePlan.trim(),
    ].filter(Boolean);
    return parts.join(' ');
  };

  // Réinitialiser les compteurs de choix lorsque les propositions du sujet ou le plan changent
  useEffect(() => {
    setIntroChoiceIdx({ accroche: 0, theses: 0, problematique: 0, plan: 0 });
    setDevConclChoiceIdx({
      dev1Arg: 0,
      dev1Exp: 0,
      dev2Arg: 0,
      dev2Exp: 0,
      conclPvd: 0,
      conclOuv: 0,
    });
  }, [selectedPlan, selectedStance, subjectAnalysis.aiChoices]);

  // Construction du brouillon actuel de l'étape pour alimenter la reformulation sur mesure
  const buildDraftTextForStep = (step: EtapeId): string => {
    if (step === 'INTRO') return buildCurrentIntroText();
    if (step === 'DEV_AXE1') {
      return [dev1Amorce.trim(), dev1Argument.trim(), dev1Explication.trim(), dev1Exemple.trim()]
        .filter(Boolean)
        .join(' ');
    }
    if (step === 'DEV_AXE2') {
      return [dev2Amorce.trim(), dev2Argument.trim(), dev2Explication.trim(), dev2Exemple.trim()]
        .filter(Boolean)
        .join(' ');
    }
    if (step === 'CONCL') {
      return [conclBilan.trim(), conclPointDeVue.trim(), conclOuverture.trim()]
        .filter(Boolean)
        .join(' ');
    }
    return '';
  };

  // Construction locale de secours (utilisée uniquement si le serveur est hors ligne)
  const buildLocalFallbackPairs = (step: EtapeId): AtelierReformulationPair[] => {
    const theme = subjectAnalysis.themeName;
    const t1 = cleanThesisClause(subjectAnalysis.these1);
    const t1Exp = subjectAnalysis.these1Explication;
    const t2 = cleanThesisClause(subjectAnalysis.these2);
    const t2Exp = subjectAnalysis.these2Explication;
    const qCentral = cleanQuestionSentence(subjectAnalysis.questionCentrale);

    const stripLeadingDevIntro = (text: string) =>
      text
        .trim()
        .replace(
          /^(il est clair que|on constate facilement que|il faut rappeler avant tout que|de nombreuses personnes reconnaissent que|il faut aussi reconnaître que|il faut aussi souligner que|on ne peut pas ignorer que|il est également important de souligner que|on remarque aussi que|il convient de rester lucide,?\s*car|cette idée se comprend bien,?\s*car)\s+/i,
          ''
        )
        .replace(/\.+$/, '')
        .trim();

    type VariantPair = {
      titleA: string;
      descA: string;
      textA: string;
      titleB: string;
      descB: string;
      textB: string;
    };

    let pairs: VariantPair[] = [];

    if (step === 'INTRO') {
      if (isGeneralSociety) {
        if (selectedPlan === 'DIALECTIQUE') {
          pairs = [
            {
              titleA: 'Claire & Simple : Amorce Soignée & Contexte Précis',
              descA: 'Style clair et naturel : bonne amorce, contextualisation précise et confrontation simple des deux avis.',
              textA: `Nul ne peut nier que la question ${contractPreposition('de', theme)} occupe aujourd'hui une place importante dans notre société. En effet, ce sujet suscite de nombreuses discussions dans la vie quotidienne. Si certains pensent que ${t1}, d'autres estiment au contraire que ${t2}. Dès lors, ${qCentral} ? Nous examinerons d'abord le premier avis avant d'étudier le point de vue opposé.`,
              titleB: 'Soutenue & Enrichie : Constat Actuel & Débat Nuancé',
              descB: 'Ouverture réflexive plus soutenue, double point de vue équilibré et annonce structurée du plan.',
              textB: `Force est de constater qu'à l'heure actuelle, la problématique ${contractPreposition('de', theme)} s'impose au cœur des préoccupations contemporaines. D'un côté, nombreux sont ceux qui affirment que ${t1} ; d'un autre côté, certains rappellent au contraire que ${t2}. On peut alors se demander : ${qCentral} ? Nous analyserons successivement ces deux points de vue.`,
            },
            {
              titleA: 'Claire & Simple : Enjeu Actuel & Débat Clair',
              descA: 'Phrases fluides et faciles à retenir avec une bonne amorce et une opposition claire.',
              textA: `Il est indéniable que ${theme} représente aujourd'hui un sujet essentiel pour chacun de nous. Pourtant, cette réalité ne fait pas l'unanimité. Tandis que les uns pensent que ${t1}, d'autres jugent plutôt que ${t2}. Face à ces deux avis, ${qCentral} ? Nous verrons d'abord les arguments en faveur de la première idée, puis ceux qui la nuancent.`,
              titleB: 'Soutenue & Enrichie : Regard Réflexif & Problématique Ouverte',
              descB: 'Formulation cultivée préparant avec élégance les deux axes du développement.',
              textB: `Depuis toujours — et plus encore dans le monde d'aujourd'hui —, la question ${contractPreposition('de', theme)} ne cesse de susciter de profondes réflexions. Ce sujet divise les opinions : pour les uns, ${t1}, alors que pour les autres, ${t2}. On est donc en droit de se demander : ${qCentral} ? Nous étudierons successivement ces deux positions.`,
            },
            {
              titleA: 'Claire & Simple : Regard Actuel & Plan Facile à Suivre',
              descA: 'Introduction complète, fluide et naturelle, sans lourdeur ni exemple.',
              textA: `Aujourd'hui, ${theme} est une question qui touche directement notre vie en société. Cependant, les avis restent très partagés sur ce sujet. D'un côté, plusieurs personnes affirment que ${t1} ; d'un autre côté, d'autres rappellent que ${t2}. Comment alors se positionner : ${qCentral} ? Nous présenterons d'abord la première thèse, puis nous analyserons ses limites.`,
              titleB: 'Soutenue & Enrichie : Synthèse Cultivée & Transition Fluide',
              descB: isTroncCommun
                ? 'Style soutenu niveau Tronc Commun avec confrontation claire des deux thèses.'
                : 'Style soutenu niveau 1ère Bac avec confrontation claire des deux thèses.',
              textB: `Dans une société en constante évolution, la question ${contractPreposition('de', theme)} apparaît comme un débat incontournable. Alors qu'une partie de l'opinion affirme que ${t1}, d'autres estiment au contraire que ${t2}. Dans quelle mesure faut-il partager l'un ou l'autre de ces points de vue ? C'est ce que nous analyserons à travers deux axes complémentaires.`,
            },
          ];
        } else {
          const avis = cleanThesisClause(currentSimpleAvis);
          const qSimple = cleanQuestionSentence(currentQuestionSimple);
          pairs = [
            {
              titleA: 'Claire & Simple : Amorce Soignée & Avis Direct',
              descA: 'Style clair et naturel : bonne amorce, contextualisation simple et prise de position nette.',
              textA: `Nul ne peut nier que la question ${contractPreposition('de', theme)} occupe aujourd'hui une place importante dans notre société. Ce sujet concerne directement notre quotidien et mérite une réflexion attentive. Pour ma part, je pense clairement que ${avis}. Dès lors, ${qSimple} ? C'est ce que nous allons montrer à travers deux arguments précis.`,
              titleB: 'Soutenue & Enrichie : Constat Actuel & Conviction Assumée',
              descB: 'Formulation plus soutenue et valorisante adaptée au plan simple.',
              textB: `Force est de constater qu'à l'heure actuelle, la problématique ${contractPreposition('de', theme)} suscite une réflexion incontournable. En ce qui me concerne, j'estime à juste titre que ${avis}. Dès lors, ${qSimple} ? Nous justifierons cette position à travers deux axes complémentaires.`,
            },
            {
              titleA: 'Claire & Simple : Enjeu Actuel & Position Claire',
              descA: 'Bonne amorce accessible suivie d\'un contexte simple et d\'une position assumée.',
              textA: `Il est indéniable que ${theme} constitue aujourd'hui un sujet essentiel. Face aux défis de notre époque, il est nécessaire de prendre position clairement. Personnellement, je partage l'idée que ${avis}. Sur quels arguments repose ce point de vue ? C'est ce que nous allons expliquer dans les paragraphes suivants.`,
              titleB: 'Soutenue & Enrichie : Regard Actuel & Annonce Structurée',
              descB: 'Introduction soutenue qui annonce clairement la démarche argumentative.',
              textB: `Depuis toujours — et plus encore aujourd'hui —, la question ${contractPreposition('de', theme)} mérite une attention particulière. À mon sens, il est évident que ${avis}. On peut alors se demander : ${qSimple} ? Nous développerons les raisons essentielles qui fondent cette conviction.`,
            },
            {
              titleA: 'Claire & Simple : Introduction Complète avec Plan',
              descA: 'Clarté maximale avec annonce naturelle des deux axes convergents.',
              textA: `Aujourd'hui, ${theme} est au cœur de nombreuses discussions dans notre société. Pour répondre à cette question, mon avis est simple et clair : je soutiens que ${avis}. Pourquoi cette position paraît-elle juste ? Nous montrerons d'abord que ${currentArg1Simple}, puis nous expliquerons que ${currentArg2Simple}.`,
              titleB: 'Soutenue & Enrichie : Style Soigné & Engagé',
              descB: isTroncCommun
                ? 'Expression soutenue et persuasive, prête pour votre rédaction.'
                : 'Expression soutenue et persuasive, prête pour la copie d\'examen.',
              textB: `Dans une société en constante évolution, réfléchir ${contractPreposition('à', theme)} demeure indispensable. Pour ma part, j'adhère entièrement à la thèse selon laquelle ${avis}. Comment justifier ce point de vue ? C'est ce que nous développerons dans les paragraphes suivants.`,
            },
          ];
        }
      } else {
        const isIngratitudeTopic =
          subjectAnalysis.themeName.includes('ingratitude') ||
          sujet.toLowerCase().includes('abdelkader') ||
          sujet.toLowerCase().includes('moulay larbi');

        const hooks =
          isIngratitudeTopic && selectedOeuvre === 'La Boîte à Merveilles'
            ? [
                `Dans La Boîte à Merveilles, Ahmed Sefrioui nous invite à réfléchir sur la générosité et l'ingratitude dans les relations humaines, un sujet toujours présent aujourd'hui.`,
                `À travers les pages de La Boîte à Merveilles, Ahmed Sefrioui met en lumière la fragilité de la reconnaissance face à l'intérêt personnel, une problématique d'une brûlante actualité.`,
                `Nul ne peut nier que l'entraide et la reconnaissance occupent une place essentielle dans notre société, tout comme dans La Boîte à Merveilles.`,
                `En découvrant le récit d'Ahmed Sefrioui dans La Boîte à Merveilles, le lecteur mesure combien la confiance et la loyauté sont mises à l'épreuve dans la vie quotidienne.`,
                `Il est indéniable que la question de la bonté face à l'ingratitude, déjà présente dans La Boîte à Merveilles, continue de nous interroger aujourd'hui.`,
                `Force est de constater que la générosité traverse les époques ; déjà perceptible dans La Boîte à Merveilles, elle continue aujourd'hui de susciter de vives interrogations.`,
              ]
            : [
                `Dans ${oeuvreReadingLabel}, l'auteur nous invite à réfléchir sur ${theme}, un sujet qui reste très présent dans notre société actuelle.`,
                `À travers les pages saisissantes de ${oeuvreReadingLabel}, l'auteur met en lumière les enjeux liés ${contractPreposition('à', theme)}, révélant une problématique d'une brûlante actualité.`,
                `Nul ne peut nier que la question ${contractPreposition('de', theme)} occupe aujourd'hui une place importante dans notre société, tout comme dans ${oeuvreReadingLabel}.`,
                `En découvrant l'univers de ${oeuvreReadingLabel}, le lecteur mesure combien ${theme} marque durablement l'expérience humaine et éclaire les débats de notre époque.`,
                `Il est indéniable que ${theme}, déjà au cœur de ${oeuvreReadingLabel}, demeure aujourd'hui un sujet qui suscite de nombreuses discussions.`,
                `Force est de constater que la question ${contractPreposition('de', theme)} traverse les époques ; déjà perceptible dans ${oeuvreReadingLabel}, elle continue aujourd'hui de susciter de vives réflexions.`,
              ];

        if (selectedPlan === 'DIALECTIQUE') {
          pairs = [
            {
              titleA: 'Claire & Simple : Lien Œuvre & Débat Clair',
              descA: 'Style clair et naturel : bonne amorce sur l\'œuvre, contexte simple et confrontation directe.',
              textA: `${hooks[0]} Si certains pensent que ${t1}, d'autres estiment au contraire que ${t2}. Dès lors, ${qCentral} ? Nous examinerons d'abord le premier avis avant d'étudier le point de vue opposé.`,
              titleB: 'Soutenue & Enrichie : Immersion Littéraire Fluide',
              descB: 'Entrée soutenue par la lecture de l\'œuvre et problématique nuancée.',
              textB: `${hooks[1]} D'un côté, certains défendent l'idée que ${t1} ; d'un autre côté, d'autres affirment que ${t2}. On peut alors se demander : ${qCentral} ? Nous analyserons successivement ces deux positions.`,
            },
            {
              titleA: 'Claire & Simple : Constat Actuel & Confrontation',
              descA: 'Phrases fluides et accessibles reliant naturellement l\'œuvre au débat.',
              textA: `${hooks[2]} Tandis que les uns soutiennent que ${t1}, d'autres pensent plutôt que ${t2}. Face à ces deux points de vue, ${qCentral} ? Nous verrons d'abord les arguments favorables à la première idée, puis ses limites.`,
              titleB: 'Soutenue & Enrichie : Entrée par le Récit & Nuance',
              descB: 'Tournure soutenue et variée qui prépare avec élégance le débat dialectique.',
              textB: `${hooks[3]} Ce sujet divise les avis : pour les uns, il est évident que ${t1}, alors que pour les autres, il faut reconnaître que ${t2}. On est donc en droit de se demander : ${qCentral} ?`,
            },
            {
              titleA: 'Claire & Simple : Introduction Complète avec Plan',
              descA: 'Les 4 étapes clés dans un français clair, naturel et bien contextualisé.',
              textA: `${hooks[4]} Alors que beaucoup affirment que ${t1}, d'autres soulignent au contraire que ${t2}. Dès lors, ${qCentral} ? Dans un premier temps, nous présenterons la première thèse, avant d'examiner ses limites dans un second temps.`,
              titleB: isTroncCommun
                ? 'Soutenue & Enrichie : Style Soigné Tronc Commun'
                : 'Soutenue & Enrichie : Style Soigné 1ère Bac',
              descB: isTroncCommun
                ? 'Paragraphe d\'introduction complet, soutenu et élégant pour le Tronc Commun.'
                : 'Paragraphe d\'introduction complet, soutenu et élégant pour le Régional.',
              textB: `${hooks[5]} En effet, si certains défendent avec conviction que ${t1}, d'autres rappellent avec prudence que ${t2}. Dès lors, comment trouver un juste équilibre face à cette question ? C'est ce que nous allons analyser en étudiant successivement les deux points de vue.`,
            },
          ];
        } else {
          const avis = cleanThesisClause(currentSimpleAvis);
          const qSimple = cleanQuestionSentence(currentQuestionSimple);
          pairs = [
            {
              titleA: 'Claire & Simple : Lien Œuvre & Position Claire',
              descA: 'Bonne amorce accessible sur l\'œuvre, contexte clair et avis assumé.',
              textA: `${hooks[0]} Pour ma part, je pense clairement que ${avis}. Dès lors, ${qSimple} ? C'est ce que nous allons montrer à travers deux arguments précis.`,
              titleB: 'Soutenue & Enrichie : Immersion Littéraire & Conviction',
              descB: 'Entrée soutenue par la lecture de l\'œuvre et affirmation personnelle valorisante.',
              textB: `${hooks[1]} En ce qui me concerne, je suis convaincu que ${avis}. Dès lors, ${qSimple} ? Nous justifierons cette position dans les paragraphes suivants.`,
            },
            {
              titleA: 'Claire & Simple : Constat Actuel & Avis Assumé',
              descA: 'Formulation simple et directe avec question centrée sur les raisons.',
              textA: `${hooks[2]} Personnellement, je partage pleinement l'idée que ${avis}. Pour quelles raisons cette position paraît-elle la plus juste ? C'est ce que nous allons expliquer clairement.`,
              titleB: 'Soutenue & Enrichie : Entrée par le Récit & Thèse Ferme',
              descB: 'Style soutenu et engagé adapté au plan simple.',
              textB: `${hooks[3]} À mon avis, il est évident que ${avis}. On peut alors se demander : ${qSimple} ?`,
            },
            {
              titleA: 'Claire & Simple : Introduction Complète avec Plan',
              descA: 'Intègre les 4 étapes du plan simple dans un style fluide et naturel.',
              textA: `${hooks[4]} Face à cette question, mon point de vue est clair : je soutiens que ${avis}. Sur quels arguments solides peut-on s'appuyer ? Dans un premier temps, nous montrerons que ${currentArg1Simple}, avant d'expliquer que ${currentArg2Simple}.`,
              titleB: 'Soutenue & Enrichie : Style Soigné & Persuasif',
              descB: isTroncCommun
                ? 'Introduction soutenue et naturelle prête pour votre rédaction.'
                : 'Introduction soutenue et naturelle prête pour l\'examen.',
              textB: `${hooks[5]} Pour ma part, je reste persuadé que ${avis}. Comment expliquer que ce choix s'impose avec autant de clarté ? C'est ce que nous allons démontrer à l'aide d'arguments précis.`,
            },
          ];
        }
      }
    } else if (step === 'DEV_AXE1') {
      const rawArg = dev1Argument.trim();
      const rawExpl = dev1Explication.trim();
      const rawEx = dev1Exemple.trim();

      const lowerFirstArg = (s: string) => {
        const t = (s || '').trim();
        if (!t) return '';
        const properNouns = ['Sidi', 'Lalla', 'Maâlem', 'Rahma', 'Zineb', 'Moulay', 'Abdelkader', 'Fatma', 'Antigone', 'Créon', 'Ismène', 'Hémon', 'Polynice', 'Victor', 'Hugo', 'Ahmed', 'Sefrioui', 'Marie', 'Maroc', 'Fès', 'Bicêtre', 'Tuvache', 'Vallin', 'Charlot', 'Jean', 'Hauchecorne', 'Malandain', 'Houlbrèque', 'Goderville', 'Oluf', 'Brenda', 'Lodbrog', 'Edwige', 'Alphonse', 'Peyrehorade', 'Puygarrig', 'Vénus', 'Jourdain', 'Cléonte', 'Dorante', 'Lucile', 'Covielle', 'Nicole', 'Molière', 'Maupassant', 'Gautier', 'Mérimée'];
        const firstWord = t.split(/[\s',]/)[0] || '';
        return properNouns.includes(firstWord) ? t : t.charAt(0).toLowerCase() + t.slice(1);
      };

      const coreArg = lowerFirstArg(
        stripLeadingDevIntro(rawArg || (selectedPlan === 'SIMPLE' ? currentArg1Simple : t1))
      );
      const finalExpl =
        rawExpl && rawExpl !== 'En effet,' && rawExpl !== 'En effet, '
          ? rawExpl
          : selectedPlan === 'SIMPLE'
          ? currentArg1SimpleExplication
          : t1Exp;
      const coreExpl = finalExpl
        .trim()
        .replace(/^(en effet|car|parce que|autrement dit|cela s['’]explique facilement,?\s*car)[,\s]*/i, '')
        .trim();
      const coreExplLower = coreExpl ? coreExpl.charAt(0).toLowerCase() + coreExpl.slice(1) : '';
      const explPeriod = coreExplLower.endsWith('.') ? coreExplLower : `${coreExplLower}.`;

      const defaultEx1 = isGeneralSociety
        ? `Comme on le voit souvent dans la vie de tous les jours`
        : `Comme l'illustre un épisode marquant de ${oeuvreReadingLabel}`;
      const altEx1 = matchingAxe1.exactMatches[1]?.phraseComplete || matchingAxe1.otherExamples[0]?.phraseComplete;
      const primaryEx1 = (rawEx || (matchingAxe1.bestMatch ? matchingAxe1.bestMatch.phraseComplete : defaultEx1))
        .replace(/[.,;:]+$/, '')
        .trim();
      const secondaryEx1 = (rawEx || altEx1 || primaryEx1).replace(/[.,;:]+$/, '').trim();

      const rawAmorce1Clean = (dev1Amorce || 'En premier lieu')
        .replace(/^(en\s+premier\s+lieu,?\s*)+/i, 'En premier lieu')
        .replace(/[,;:\s]+$/, '')
        .trim();
      const amorce1EndsWithQue = /\b(que|qu['’])$/i.test(rawAmorce1Clean);
      const openingSentence1A = amorce1EndsWithQue
        ? `${rawAmorce1Clean} ${coreArg}.`
        : `${rawAmorce1Clean}, il est clair que ${coreArg}.`;
      const openingSentence1F = amorce1EndsWithQue
        ? `${rawAmorce1Clean} ${coreArg}.`
        : `${rawAmorce1Clean}, on peut dire que ${coreArg}.`;

      pairs = [
        {
          titleA: 'Variante 1 : « Clarté & Simplicité Directe »',
          descA: 'Structure simple et directe : connecteur, argument clair, explication et exemple.',
          textA: `${openingSentence1A} En effet, ${explPeriod} ${primaryEx1}. Cela montre bien la justesse de cette idée.`,
          titleB: 'Variante 2 : « Style Fluide & Équilibré »',
          descB: 'Formulation naturelle et facile à lire avec mise en valeur de l\'exemple.',
          textB: `D'une part, on remarque facilement que ${coreArg}. Cela s'explique simplement, car ${explPeriod} ${primaryEx1}. Cet exemple confirme clairement cet argument.`,
        },
        {
          titleA: 'Variante 3 : « Progression Pédagogique »',
          descA: 'Reformule l\'explication avec « Autrement dit » pour plus de clarté.',
          textA: `Tout d'abord, il faut rappeler que ${coreArg}. Autrement dit, ${explPeriod} ${secondaryEx1}. Cet exemple montre concrètement pourquoi cette idée est importante.`,
          titleB: 'Variante 4 : « Approche Simple & Naturelle »',
          descB: 'Enchaînement fluide et accessible sans mots compliqués.',
          textB: `Pour commencer, beaucoup de personnes reconnaissent que ${coreArg}. En effet, ${explPeriod} C'est ce qu'on observe clairement : ${primaryEx1}.`,
        },
        {
          titleA: 'Variante 5 : « Argumentation Soignée »',
          descA: 'Paragraphe structuré avec phrase de bilan simple.',
          textA: `Il est évident que ${coreArg}. Car ${explPeriod} ${secondaryEx1}. Cela confirme donc la valeur de ce point de vue.`,
          titleB: 'Variante 6 : « Style Clair & Convaincant »',
          descB: 'Expression vivante, claire et bien structurée.',
          textB: `${openingSentence1F} En effet, ${explPeriod} ${primaryEx1}. On comprend ainsi toute l'importance de ce premier argument.`,
        },
      ];
    } else if (step === 'DEV_AXE2') {
      const rawArg = dev2Argument.trim();
      const rawExpl = dev2Explication.trim();
      const rawEx = dev2Exemple.trim();

      const lowerFirstArg2 = (s: string) => {
        const t = (s || '').trim();
        if (!t) return '';
        const properNouns = ['Sidi', 'Lalla', 'Maâlem', 'Rahma', 'Zineb', 'Moulay', 'Abdelkader', 'Fatma', 'Antigone', 'Créon', 'Ismène', 'Hémon', 'Polynice', 'Victor', 'Hugo', 'Ahmed', 'Sefrioui', 'Marie', 'Maroc', 'Fès', 'Bicêtre', 'Tuvache', 'Vallin', 'Charlot', 'Jean', 'Hauchecorne', 'Malandain', 'Houlbrèque', 'Goderville', 'Oluf', 'Brenda', 'Lodbrog', 'Edwige', 'Alphonse', 'Peyrehorade', 'Puygarrig', 'Vénus', 'Jourdain', 'Cléonte', 'Dorante', 'Lucile', 'Covielle', 'Nicole', 'Molière', 'Maupassant', 'Gautier', 'Mérimée'];
        const firstWord = t.split(/[\s',]/)[0] || '';
        return properNouns.includes(firstWord) ? t : t.charAt(0).toLowerCase() + t.slice(1);
      };

      let cleanAmorce2 = (dev2Amorce || (selectedPlan === 'DIALECTIQUE' ? 'Cependant' : "D'autre part")).trim();
      cleanAmorce2 = cleanAmorce2.replace(/^(cependant,?\s*en\s+revanche,?\s*|en\s+revanche,?\s*cependant,?\s*)/i, 'Cependant');
      cleanAmorce2 = cleanAmorce2.replace(/^(d'autre\s+part,?\s*en\s+second\s+lieu,?\s*)/i, "D'autre part");
      cleanAmorce2 = cleanAmorce2.replace(/^(d'autre\s+part,?\s*en\s+revanche,?\s*)/i, "D'autre part");
      cleanAmorce2 = cleanAmorce2.replace(/^(toutefois,?\s*cependant,?\s*)/i, 'Toutefois');
      cleanAmorce2 = cleanAmorce2.replace(/[,;:\s]+$/, '').trim();
      const amorce2EndsWithQue = /\b(que|qu['’])$/i.test(cleanAmorce2);
      const cleanAmorce2Comma = `${cleanAmorce2}, `;

      const coreArg2 = lowerFirstArg2(
        stripLeadingDevIntro(rawArg || (selectedPlan === 'DIALECTIQUE' ? t2 : currentArg2Simple))
      );
      const finalExpl2 =
        rawExpl && rawExpl !== 'En effet,' && rawExpl !== 'En effet, '
          ? rawExpl
          : selectedPlan === 'DIALECTIQUE'
          ? t2Exp
          : currentArg2SimpleExplication;
      const coreExpl2 = finalExpl2
        .trim()
        .replace(/^(en effet|car|parce que|autrement dit|cela se comprend aisément,?\s*car)[,\s]*/i, '')
        .trim();
      const coreExpl2Lower = coreExpl2 ? coreExpl2.charAt(0).toLowerCase() + coreExpl2.slice(1) : '';
      const expl2Period = coreExpl2Lower.endsWith('.') ? coreExpl2Lower : `${coreExpl2Lower}.`;

      const defaultEx2 = isGeneralSociety
        ? `À titre d'exemple, on observe souvent cette situation dans la vie courante`
        : `À cet égard, un passage précis de ${oeuvreReadingLabel} le montre bien`;
      const altEx2 = matchingAxe2.exactMatches[1]?.phraseComplete || matchingAxe2.otherExamples[0]?.phraseComplete;
      const primaryEx2 = (rawEx || (matchingAxe2.bestMatch ? matchingAxe2.bestMatch.phraseComplete : defaultEx2))
        .replace(/[.,;:]+$/, '')
        .trim();
      const secondaryEx2 = (rawEx || altEx2 || primaryEx2).replace(/[.,;:]+$/, '').trim();

      const opening2DialA = amorce2EndsWithQue
        ? `${cleanAmorce2} ${coreArg2}.`
        : `${cleanAmorce2Comma}il faut aussi souligner que ${coreArg2}.`;
      const opening2SimpleA = amorce2EndsWithQue
        ? `${cleanAmorce2} ${coreArg2}.`
        : `${cleanAmorce2Comma}il faut ajouter que ${coreArg2}.`;

      if (selectedPlan === 'DIALECTIQUE') {
        pairs = [
          {
            titleA: 'Variante 1 : « Nuance Directe & Claire »',
            descA: 'Transition d\'opposition nette suivie d\'un contre-argument simple et clair.',
            textA: `${opening2DialA} En effet, ${expl2Period} ${primaryEx2}. Cela montre qu'on ne peut pas voir les choses d'un seul côté.`,
            titleB: 'Variante 2 : « Style Fluide & Équilibré »',
            descB: 'Introduit la réserve avec simplicité et clarté.',
            textB: `En revanche, on ne peut pas oublier que ${coreArg2}. Cela se comprend facilement, car ${expl2Period} ${primaryEx2}. Il est donc important de tenir compte de cet autre avis.`,
          },
          {
            titleA: 'Variante 3 : « Regard Réaliste »',
            descA: 'Met en avant les limites concrètes avec un langage simple et juste.',
            textA: `Toutefois, l'expérience rappelle que ${coreArg2}. Autrement dit, ${expl2Period} ${secondaryEx2}. Cet exemple montre bien qu'il faut rester réaliste.`,
            titleB: 'Variante 4 : « Contre-Argument Structuré »',
            descB: 'Paragraphe équilibré qui fait bien contraste avec l\'Axe 1.',
            textB: `Néanmoins, il faut rester prudent, car ${coreArg2}. En effet, ${expl2Period} ${primaryEx2}. C'est ce qui explique la méfiance de certaines personnes.`,
          },
          {
            titleA: 'Variante 5 : « Nuance Claire »',
            descA: 'Enchaînement naturel avec conclusion partielle de l\'antithèse.',
            textA: `D'un autre côté, il faut reconnaître que ${coreArg2}. Car ${expl2Period} ${secondaryEx2}. On voit donc que ce sujet demande de la réflexion.`,
            titleB: 'Variante 6 : « Prudence & Équilibre »',
            descB: 'Transition douce qui prépare déjà la synthèse de la conclusion.',
            textB: `${cleanAmorce2Comma}dans la réalité, il arrive que ${coreArg2}. En effet, ${expl2Period} ${primaryEx2}. Cela montre qu'il faut toujours garder un peu de prudence.`,
          },
        ];
      } else {
        pairs = [
          {
            titleA: 'Variante 1 : « Renforcement Direct »',
            descA: 'Ajoute le 2ème argument en continuité logique avec le premier.',
            textA: `${opening2SimpleA} En effet, ${expl2Period} ${primaryEx2}. Cela renforce encore davantage notre point de vue.`,
            titleB: 'Variante 2 : « Preuve Complémentaire »',
            descB: 'Consolide la même thèse avec une articulation simple et fluide.',
            textB: `En second lieu, on remarque aussi que ${coreArg2}. Cela s'explique facilement, car ${expl2Period} ${primaryEx2}. Cela montre clairement la force de notre avis.`,
          },
          {
            titleA: 'Variante 3 : « Confirmation Concrète »',
            descA: 'Enchaînement clair avec « Par ailleurs » et exemple illustré.',
            textA: `Par ailleurs, il est aussi important de dire que ${coreArg2}. Autrement dit, ${expl2Period} ${secondaryEx2}. Cet exemple confirme pleinement notre position.`,
            titleB: 'Variante 4 : « Argumentation Claire »',
            descB: 'Style naturel et convaincant sans lourdeur.',
            textB: `De plus, l'expérience montre clairement que ${coreArg2}. En effet, ${expl2Period} ${primaryEx2}. Cela prouve une fois de plus la justesse de ce choix.`,
          },
          {
            titleA: 'Variante 5 : « Consolidation Simple »',
            descA: 'Développe le 2ème axe avec cohérence pour préparer une conclusion ferme.',
            textA: `En outre, cette première idée est confirmée par le fait que ${coreArg2}. Car ${expl2Period} ${secondaryEx2}. Notre avis devient ainsi encore plus clair.`,
            titleB: 'Variante 6 : « Clarté & Cohérence Totale »',
            descB: 'Formulation simple et bien reliée à l\'ensemble du devoir.',
            textB: `${cleanAmorce2Comma}on voit clairement que ${coreArg2}. En effet, ${expl2Period} ${primaryEx2}. Tous ces éléments vont donc exactement dans le même sens.`,
          },
        ];
      }
    } else if (step === 'CONCL') {
      const cleanPointDeVue = (raw: string) => {
        return raw
          .trim()
          .replace(/^d['’]après ce qui précède,?\s*/i, '')
          .replace(/^au terme de (cette réflexion|notre analyse|notre réflexion),?\s*/i, '')
          .replace(/^en définitive,?\s*/i, '')
          .replace(/^en somme,?\s*/i, '')
          .replace(/^pour conclure,?\s*/i, '')
          .replace(/^en conclusion,?\s*/i, '')
          .replace(/^à la lumière de (la démonstration|ce) qui précède,?\s*/i, '')
          .replace(/^je confirme tenacement (que\s*)?/i, '')
          .replace(/^je confirme (que\s*)?/i, '')
          .replace(/^je soutiens fermement (que\s*)?/i, '')
          .replace(/^je soutiens sans réserve (que\s*)?/i, '')
          .replace(/^il apparaît incontestable (que\s*)?/i, '')
          .replace(/^il est indéniable (que\s*)?/i, '')
          .replace(/^pour ma part,?\s*/i, '')
          .replace(/^en ce qui me concerne,?\s*/i, '')
          .replace(/^je pense personnellement (que\s*)?/i, '')
          .replace(/^j['’]estime (que\s*)?/i, '')
          .replace(/^je reste pleinement convaincu (que\s*)?/i, '')
          .replace(/^je demeure convaincu (que\s*)?/i, '')
          .replace(/^que\s+/i, '')
          .replace(/\.+$/, '')
          .trim();
      };

      const defaultPvdDialectique =
        subjectAnalysis.syntheseDialectique ||
        `un juste équilibre entre ces deux points de vue permet d'avancer de façon raisonnable`;
      const cleanPvdDialectique = cleanPointDeVue(conclPointDeVue.trim() || defaultPvdDialectique);
      const cleanPvdSimple = cleanPointDeVue(conclPointDeVue.trim() || currentConclusionFerme);

      const defaultOuv =
        selectedPlan === 'SIMPLE'
          ? subjectAnalysis.ouvertureDialectique ||
            `comment mettre cette valeur en pratique chaque jour autour de nous ?`
          : subjectAnalysis.ouvertureDialectique ||
            `comment trouver durablement ce juste équilibre dans notre vie quotidienne ?`;

      const rawOuv = conclOuverture.trim() || defaultOuv;
      const cleanOuv = rawOuv
        .replace(/^d['’]ailleurs,?\s*/i, '')
        .replace(/^dès lors,?\s*/i, '')
        .replace(/^en conclusion,?\s*/i, '')
        .replace(/^en définitive,?\s*/i, '')
        .trim();
      const formattedOuv = cleanOuv ? cleanOuv.charAt(0).toLowerCase() + cleanOuv.slice(1) : '';
      const altOuvEdu = `quel rôle la famille et l'école doivent-elles jouer pour transmettre ces valeurs aux jeunes générations ?`;
      const altOuvSoc = `dans un monde qui change vite, comment préserver l'importance ${contractPreposition('de', theme)} au quotidien ?`;

      const conclSourceText = isGeneralSociety
        ? `les exemples tirés de la vie quotidienne`
        : `les exemples tirés de ${oeuvreReadingLabel}`;

      if (selectedPlan === 'SIMPLE') {
        pairs = [
          {
            titleA: 'Variante 1 : « Bilan Clair & Confirmation Ferme »',
            descA: 'Réaffirme nettement la position défendue avec une ouverture directe.',
            textA: `En conclusion, je réaffirme clairement que ${cleanPvdSimple}. Les arguments développés et ${conclSourceText} montrent bien la justesse de ce point de vue. Dès lors, ${formattedOuv}`,
            titleB: 'Variante 2 : « Style Fluide & Convaincu »',
            descB: 'Clôture naturelle qui résume l\'ensemble du devoir sans contradiction.',
            textB: `En définitive, tout ce qui précède montre bien que ${cleanPvdSimple}. Pour ma part, je reste pleinement convaincu de la valeur de cette idée. Une question se pose alors : ${formattedOuv}`,
          },
          {
            titleA: 'Variante 3 : « Synthèse Directe + Ouverture Éducative »',
            descA: 'Ouvre la réflexion sur le rôle de la famille et de l\'école.',
            textA: `En somme, les deux arguments que nous avons analysés confirment sans hésitation que ${cleanPvdSimple}. Dès lors, ${altOuvEdu}`,
            titleB: 'Variante 4 : « Prise de Position Assumée »',
            descB: 'Formulation claire et personnelle qui marque le correcteur.',
            textB: `Au terme de cette réflexion, il ne fait aucun doute que ${cleanPvdSimple}. En ce qui me concerne, c'est cette attitude qui rend notre vie plus juste. On peut alors se demander : ${formattedOuv}`,
          },
          {
            titleA: 'Variante 5 : « Clôture Soignée + Perspective Actuelle »',
            descA: 'Relie le bilan personnel aux défis de notre époque.',
            textA: `Pour conclure, ${conclSourceText} confirment pleinement que ${cleanPvdSimple}. Aujourd'hui encore, ${altOuvSoc}`,
            titleB: isTroncCommun
              ? 'Variante 6 : « Conclusion Concise Tronc Commun »'
              : 'Variante 6 : « Conclusion Concise 1ère Bac »',
            descB: 'Courte, ferme, naturelle et parfaitement structurée.',
            textB: `D'après ce qui précède, je confirme que ${cleanPvdSimple}. Chacun de nous ne devrait-il pas appliquer ce principe dans ses choix de tous les jours ?`,
          },
        ];
      } else {
        pairs = [
          {
            titleA: 'Variante 1 : « Synthèse Complète & Équilibrée »',
            descA: 'Relie les deux axes avant de formuler un avis personnel mesuré.',
            textA: `En conclusion, la réflexion sur ${theme} montre que ces deux points de vue se complètent. Pour ma part, je pense que ${cleanPvdDialectique}. Dès lors, ${formattedOuv}`,
            titleB: 'Variante 2 : « Juste Milieu & Clarté »',
            descB: 'Conclusion fluide et nuancée avec ouverture naturelle.',
            textB: `En définitive, l'examen de cette question permet de trouver un juste équilibre. En ce qui me concerne, j'estime que ${cleanPvdDialectique}. Une question essentielle reste alors ouverte : ${formattedOuv}`,
          },
          {
            titleA: 'Variante 3 : « Bilan Nuancé + Rôle de l\'Éducation »',
            descA: 'Évite les extrêmes et ouvre sur la transmission des valeurs.',
            textA: `En somme, chaque avis repose sur des arguments valables, mais il faut éviter les excès. Personnellement, je considère que ${cleanPvdDialectique}. Dès lors, ${altOuvEdu}`,
            titleB: 'Variante 4 : « Avis Personnel Clair »',
            descB: isTroncCommun
              ? 'Clôture sobre, rigoureuse et facile à mémoriser.'
              : 'Clôture sobre, rigoureuse et facile à mémoriser pour le Régional.',
            textB: `Au terme de cette réflexion, après avoir examiné les deux côtés du débat, il apparaît clairement que ${cleanPvdDialectique}. On peut alors se demander : ${formattedOuv}`,
          },
          {
            titleA: 'Variante 5 : « Lien Œuvre & Société Actuelle »',
            descA: 'Rappelle la richesse des exemples et élargit vers le monde contemporain.',
            textA: `Pour conclure, ${conclSourceText} rappellent combien ce sujet touche chacun de nous. Pour ma part, je suis convaincu que ${cleanPvdDialectique}. Dès lors, ${altOuvSoc}`,
            titleB: 'Variante 6 : « Synthèse Soignée & Responsable »',
            descB: 'Achève le devoir sur une note humaine et réfléchie.',
            textB: `En définitive, concilier générosité et lucidité reste la voie la plus sage : je pense que ${cleanPvdDialectique}. Chacun de nous ne devrait-il pas réfléchir à ses propres choix quotidiens pour bâtir une société plus juste ?`,
          },
        ];
      }
    }

    return pairs;
  };

  // Génération de 3 séries de 2 variantes (6 paragraphes complets et naturels par étape),
  // rédigés sur mesure pour le sujet exact, l'œuvre et le plan choisi.
  const generateTwoVariants = async (step: EtapeId, forcedBatch?: number) => {
    const nextBatch =
      typeof forcedBatch === 'number'
        ? ((forcedBatch % 3) + 3) % 3
        : showReformulations && reformulationStep === step
        ? (reformulationBatch + 1) % 3
        : 0;

    setReformulationStep(step);
    setReformulationBatch(nextBatch);
    setShowReformulations(true);
    setSelectedVariante(null);

    const scrubTroncCommunMeta = (raw: string): string => {
      if (!isTroncCommun || !raw) return raw;
      return raw
        .replace(/1(?:ère|ere)\s*(?:année\s*)?bac(?:calauréat)?/gi, 'Tronc Commun')
        .replace(/\b(?:l['’])?examen\s+r[ée]gional\b/gi, 'votre devoir')
        .replace(/\bpour\s+le\s+r[ée]gional\b/gi, 'pour le Tronc Commun')
        .replace(/\bsujet\s+r[ée]gional\b/gi, 'sujet')
        .replace(/\br[ée]gional\b/gi, 'Tronc Commun');
    };

    const applyPair = (pairsList: AtelierReformulationPair[]) => {
      const activePair = pairsList[nextBatch] || pairsList[0];
      if (activePair) {
        setVarianteA(activePair.textA);
        setVarianteB(activePair.textB);
        setVarianteMeta({
          titleA: scrubTroncCommunMeta(activePair.titleA),
          descA: scrubTroncCommunMeta(activePair.descA),
          titleB: scrubTroncCommunMeta(activePair.titleB),
          descB: scrubTroncCommunMeta(activePair.descB),
        });
      }
    };

    const cleanSujet = (sujet || '').trim();
    const draftText = buildDraftTextForStep(step);
    const stanceLabel =
      selectedPlan === 'SIMPLE'
        ? selectedStance === 'B'
          ? subjectAnalysis.optionBName || currentSimpleAvis
          : subjectAnalysis.optionAName || currentSimpleAvis
        : '';

    const reformulateOeuvre = availableOeuvres.includes(selectedOeuvre)
      ? selectedOeuvre
      : 'Sujet de Société Général';
    const cacheKey = `${cleanSujet}||${effectiveLevel}||${reformulateOeuvre}||${selectedPlan}||${selectedStance}||${step}||${draftText}`;
    if (atelierReformulationCache.has(cacheKey)) {
      setIsLoadingReformulations(false);
      applyPair(atelierReformulationCache.get(cacheKey)!);
      return;
    }

    if (cleanSujet.length < 8) {
      setIsLoadingReformulations(false);
      applyPair(buildLocalFallbackPairs(step));
      return;
    }

    const reqId = ++reformulationReqIdRef.current;
    setIsLoadingReformulations(true);

    try {
      const res = await fetch('/api/reformulate-atelier-step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sujet: cleanSujet,
          oeuvre: reformulateOeuvre,
          level: effectiveLevel,
          planType: selectedPlan,
          step,
          draftText,
          stanceLabel,
        }),
      });
      const data = await res.json().catch(() => null);
      if (reqId !== reformulationReqIdRef.current) return;

      if (res.ok && data?.success && Array.isArray(data?.pairs) && data.pairs.length > 0) {
        atelierReformulationCache.set(cacheKey, data.pairs);
        applyPair(data.pairs);
      } else {
        applyPair(buildLocalFallbackPairs(step));
      }
    } catch {
      if (reqId !== reformulationReqIdRef.current) return;
      applyPair(buildLocalFallbackPairs(step));
    } finally {
      if (reqId === reformulationReqIdRef.current) {
        setIsLoadingReformulations(false);
      }
    }
  };

  // Actualiser les variantes si l'élève change d'œuvre ou de plan pendant que la modale est ouverte
  useEffect(() => {
    if (showReformulations && reformulationStep) {
      void generateTwoVariants(reformulationStep, reformulationBatch);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOeuvre, selectedPlan, selectedStance]);

  // Validation d'une variante choisie (ou du texte rédigé directement) et passage à l'étape suivante
  const handleApplyVariant = (chosenText: string, explicitStep?: EtapeId) => {
    const cleanText = String(chosenText || '').trim();
    if (!cleanText) return;
    const targetStep: EtapeId =
      explicitStep || (showReformulations && reformulationStep ? reformulationStep : currentStep);

    if (targetStep === 'INTRO') {
      setIntroValidatedText(cleanText);
      onInjectContent(cleanText + '\n\n', 'append');
      setCurrentStep('DEV_AXE1');
    } else if (targetStep === 'DEV_AXE1') {
      setDev1ValidatedText(cleanText);
      onInjectContent('  ' + cleanText + '\n\n', 'append');
      setCurrentStep('DEV_AXE2');
    } else if (targetStep === 'DEV_AXE2') {
      setDev2ValidatedText(cleanText);
      onInjectContent('  ' + cleanText + '\n\n', 'append');
      setCurrentStep('CONCL');
    } else if (targetStep === 'CONCL') {
      setConclValidatedText(cleanText);
      onInjectContent(cleanText, 'append');
      setCurrentStep('FINAL');
    }
    setShowReformulations(false);
    setReformulationStep(null);
    showToast('Étape validée et transférée dans votre manuscrit !');
  };

  const oeuvreActiveData = OEUVRES_DATA[selectedOeuvre] || OEUVRES_DATA['Sujet de Société Général'];

  return (
    <div className="mb-6 bg-white border-2 border-rose-300 rounded-2xl text-slate-800 shadow-xl transition-all animate-fade-in font-sans">
      {/* ======================================================== */}
      {/* 1. BARRE DE TITRE SUPÉRIEURE (COULEUR ROSE AVEC SYMBOLE D'ATELIER) */}
      {/* ======================================================== */}
      <div className="p-3.5 sm:p-4 bg-rose-50 border-b border-rose-200 rounded-t-2xl flex flex-wrap items-center justify-between gap-3 text-rose-950">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-rose-100 border border-rose-300 flex items-center justify-center text-rose-800 shadow-2xs">
            <Wrench className="w-5 h-5 text-rose-700" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold text-rose-950 font-outfit tracking-tight">
                Atelier de Production Écrite
              </h2>
              <span className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-rose-200/80 text-rose-950 border border-rose-300">
                {isTroncCommun ? 'Tronc Commun' : '1ère BAC Régional'}
              </span>
            </div>
            <p className="text-xs text-rose-900/80 font-medium">
              Méthodologie officielle pas à pas • Arguments clairs et expliqués • Exemples adaptés à l'argument
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Menu déroulant moderne filtré par niveau : Tronc Commun (œuvres du Tronc Commun) vs 1ère Bac (œuvres 1ère Bac), avec "Sujet de Société Général" par défaut */}
          <div ref={oeuvreDropdownRef} className="relative">
            <button
              type="button"
              onClick={() => setShowOeuvreDropdown((prev) => !prev)}
              className="flex items-center gap-1.5 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs shadow-2xs transition cursor-pointer"
              aria-haspopup="listbox"
              aria-expanded={showOeuvreDropdown}
            >
              <BookOpen className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              {selectedOeuvre !== 'Sujet de Société Général' && (
                <span className="font-semibold text-slate-700">Œuvre liée :</span>
              )}
              <span className="font-bold text-blue-950">{selectedOeuvre}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-slate-600 transition-transform ${
                  showOeuvreDropdown ? 'rotate-180' : ''
                }`}
              />
            </button>

            {showOeuvreDropdown && (
              <div
                role="listbox"
                className="absolute right-0 sm:left-0 mt-1.5 min-w-full w-72 bg-white border-2 border-slate-300 rounded-xl shadow-2xl py-1.5 z-50"
              >
                <div className="px-3 py-1.5 border-b border-slate-100 text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                  {isTroncCommun
                    ? 'Programme officiel • Tronc Commun'
                    : 'Programme officiel • 1ère Année Bac'}
                </div>
                {availableOeuvres.map((o) => {
                  const isSelected = o === selectedOeuvre;
                  const meta = OEUVRES_DATA[o];
                  const sublabel =
                    o === 'Sujet de Société Général'
                      ? 'Par défaut • Exemples de la vie actuelle'
                      : meta
                      ? `${meta.auteur}`
                      : '';
                  return (
                    <button
                      key={o}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => {
                        if (o !== selectedOeuvre) {
                          setInternalAiAnalysis(null);
                          setDev1Exemple('');
                          setDev2Exemple('');
                        }
                        setSelectedOeuvre(o);
                        setUserOeuvreOverride(o);
                        setAiReanalyzeTick(0);
                        setShowOeuvreDropdown(false);
                      }}
                      className={`w-full text-left px-3 py-2 text-xs flex items-center justify-between gap-2 transition cursor-pointer ${
                        isSelected
                          ? 'bg-blue-50 text-blue-950 font-bold'
                          : 'bg-white text-slate-900 hover:bg-slate-100'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{o}</div>
                        {sublabel && (
                          <div className="text-[10px] text-slate-500 font-normal truncate">
                            {sublabel}
                          </div>
                        )}
                      </div>
                      {isSelected && <Check className="w-3.5 h-3.5 text-blue-700 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer"
            title="Masquer l'Atelier"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Toast de confirmation / insertion */}
      {toastMessage && (
        <div className="bg-emerald-600 text-white text-xs px-4 py-2 flex items-center justify-between font-semibold shadow-inner animate-fade-in">
          <div className="flex items-center gap-2">
            <CheckCircle className="w-4 h-4" />
            <span>{toastMessage}</span>
          </div>
          <button type="button" onClick={() => setToastMessage(null)} className="opacity-80 hover:opacity-100">
            ✕
          </button>
        </div>
      )}

      {/* Rappel du Sujet analysé */}
      <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 max-w-2xl">
          <span className="font-bold text-slate-800 shrink-0">Sujet actif :</span>
          <span className="text-slate-700 italic truncate" title={subjectAnalysis.cleanSubject}>
            « {subjectAnalysis.cleanSubject || 'Aucun sujet saisi — rédigez ou collez votre consigne ci-dessus.'} »
          </span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[11px] font-bold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
            {selectedPlan === 'SIMPLE' ? 'Plan Simple' : 'Plan Dialectique'}
          </span>
          {isAnalyzingSubject ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-800 bg-amber-50 px-2.5 py-0.5 rounded border border-amber-300">
              <RefreshCw className="w-3 h-3 animate-spin" />
              <span>Préparation des propositions du sujet...</span>
            </span>
          ) : (
            <>
              <span className="text-[11px] font-semibold text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                Thème : {subjectAnalysis.themeName}
              </span>
              <button
                type="button"
                onClick={handleTriggerReanalyze}
                title="Relancer l'analyse du sujet validé"
                className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 hover:text-slate-950 bg-white hover:bg-slate-100 px-2 py-0.5 rounded border border-slate-300 transition cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Réanalyser</span>
              </button>
            </>
          )}
        </div>
      </div>

      {aiAnalysisError && (
        <div className="px-4 py-1.5 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-2 text-xs text-amber-900">
          <span>{aiAnalysisError}</span>
          <button
            type="button"
            onClick={handleTriggerReanalyze}
            className="px-2.5 py-0.5 rounded bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px] cursor-pointer shrink-0"
          >
            Réessayer
          </button>
        </div>
      )}

      {activeSubjectItem?.conseilsEnseignant && (
        <div className="px-4 py-1.5 bg-amber-50/90 border-b border-amber-200 flex items-center gap-2 text-xs text-amber-950 font-medium">
          <Lightbulb className="w-3.5 h-3.5 text-amber-600 shrink-0" />
          <span className="font-bold text-amber-900 shrink-0">Conseil enseignant :</span>
          <span className="truncate" title={activeSubjectItem.conseilsEnseignant}>{activeSubjectItem.conseilsEnseignant}</span>
        </div>
      )}

      {/* ======================================================== */}
      {/* 2. BARRE D'ÉTAPES DU PARCOURS PÉDAGOGIQUE                */}
      {/* ======================================================== */}
      <div className="px-4 py-3 bg-white border-b border-slate-200 overflow-x-auto">
        <div className="flex items-center gap-1.5 min-w-[700px]">
          {[
            { id: 'PLAN', label: '1. Plan', num: '1', desc: selectedPlan === 'DIALECTIQUE' ? 'Dialectique (Nuances)' : 'Simple (Thèse ferme)' },
            { id: 'INTRO', label: '2. Introduction', num: '2', desc: selectedPlan === 'DIALECTIQUE' ? '4 étapes (Débat)' : '4 étapes (Thèse affirmée)' },
            { id: 'DEV_AXE1', label: selectedPlan === 'DIALECTIQUE' ? '3. Axe 1 (Thèse)' : '3. Axe 1 (1er Argument)', num: '3', desc: selectedPlan === 'DIALECTIQUE' ? 'Thèse + Exemple lié' : '1er Argument + Exemple lié' },
            { id: 'DEV_AXE2', label: selectedPlan === 'DIALECTIQUE' ? '4. Axe 2 (Antithèse)' : '4. Axe 2 (2ème Argument)', num: '4', desc: selectedPlan === 'DIALECTIQUE' ? 'Nuance + Exemple lié' : '2ème Argument + Exemple lié' },
            { id: 'CONCL', label: '5. Conclusion', num: '5', desc: selectedPlan === 'DIALECTIQUE' ? 'Bilan + Point de vue' : 'Confirmation ferme (Sans nuance)' },
          ].map((step, idx) => {
            const isCurrent = currentStep === step.id;
            return (
              <React.Fragment key={step.id}>
                <button
                  type="button"
                  onClick={() => setCurrentStep(step.id as EtapeId)}
                  className={`flex-1 flex items-center gap-2 px-3 py-2 rounded-xl text-left transition cursor-pointer border ${
                    isCurrent
                      ? 'bg-blue-50/80 border-blue-500 shadow-xs'
                      : 'bg-white border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <div
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${
                      isCurrent
                        ? 'bg-blue-600 text-white'
                        : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {step.num}
                  </div>
                  <div className="truncate">
                    <div className={`text-xs font-bold leading-tight ${isCurrent ? 'text-blue-900' : 'text-slate-800'}`}>
                      {step.label}
                    </div>
                    <div className="text-[10px] text-slate-500 font-medium truncate">{step.desc}</div>
                  </div>
                </button>
                {idx < 4 && <ArrowRight className="w-3.5 h-3.5 text-slate-300 shrink-0" />}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      {/* ======================================================== */}
      {/* 3. BANDEAU DE CONNECTEURS COLORÉS PAR RÔLE STRUCTUREL     */}
      {/* ======================================================== */}
      <div className="p-3 bg-slate-50/70 border-b border-slate-200">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
            <Layers className="w-3.5 h-3.5 text-indigo-600" />
            <span>Connecteurs Logiques Structurés par Rôle (Cliquez pour insérer) :</span>
          </div>
          <span className="text-[10px] text-slate-500 font-semibold">
            Chaque structure possède son code couleur distinctif
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2">
          {CONNECTORS_BY_ROLE.map((cat) => (
            <div key={cat.id} className="p-2 bg-white rounded-lg border border-slate-200 shadow-2xs">
              <div className="flex items-center gap-1.5 mb-1.5">
                <span className={`w-2 h-2 rounded-full ${cat.dotClass}`}></span>
                <span className="text-[11px] font-bold text-slate-800 truncate" title={cat.role}>
                  {cat.role}
                </span>
              </div>
              <div className="flex flex-wrap gap-1">
                {cat.connecteurs.slice(0, 3).map((conn) => (
                  <button
                    key={conn.label}
                    type="button"
                    onClick={() => handleInsertTag(conn.amorce)}
                    className={`text-[10px] px-1.5 py-0.5 rounded border font-medium transition cursor-pointer truncate max-w-full ${cat.colorClass}`}
                    title={conn.exempleUsage}
                  >
                    {conn.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ======================================================== */}
      {/* 4. CORPS PRINCIPAL DE L'ÉTAPE ACTIVE                     */}
      {/* ======================================================== */}
      <div className="p-5 bg-white">
        {isAnalyzingSubject && (
          <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-amber-50 border border-amber-200 flex items-center gap-2.5 text-xs text-amber-950 font-medium animate-fade-in">
            <RefreshCw className="w-4 h-4 text-amber-600 animate-spin shrink-0" />
            <span>
              Analyse approfondie du sujet et rédaction des propositions personnalisées en cours... Les choix s'actualiseront automatiquement dans un instant.
            </span>
          </div>
        )}
        {/* ======================================================== */}
        {/* ÉTAPE 1 : CHOIX DU PLAN                                  */}
        {/* ======================================================== */}
        {currentStep === 'PLAN' && (
          <div className="space-y-4 animate-fade-in">
            <div className="border-b border-slate-200 pb-3">
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Scale className="w-4 h-4 text-blue-600" />
                <span>Étape 1 : Choix du Plan de Rédaction</span>
              </h3>
              <p className="text-xs text-slate-600 mt-0.5 font-medium">
                {isTroncCommun
                  ? 'Selon la consigne de votre sujet, sélectionnez le plan le plus adapté :'
                  : 'Selon la consigne de votre sujet régional, sélectionnez le plan le plus adapté :'}
              </p>
            </div>

            {/* Conseil de l'enseignant ou recommandation de l'examen */}
            {activeSubjectItem?.conseilsEnseignant && (
              <div className="p-3.5 rounded-xl bg-amber-50/80 border border-amber-200 text-amber-950 flex items-start gap-3 shadow-2xs">
                <Lightbulb className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-bold text-xs flex items-center gap-2">
                    <span>Conseil pédagogique officiel de l'enseignant :</span>
                    {activeSubjectItem.typePlanSuggere && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-200 text-amber-900 border border-amber-300 font-bold">
                        Plan préconisé : {activeSubjectItem.typePlanSuggere}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-amber-900 leading-relaxed font-medium">
                    {activeSubjectItem.conseilsEnseignant}
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Option Plan Dialectique */}
              <div
                onClick={() => {
                  setSelectedPlan('DIALECTIQUE');
                  setDev2Amorce('Cependant, ');
                  setConclBilan('En définitive, ');
                }}
                className={`p-4 rounded-xl border-2 transition cursor-pointer relative ${
                  selectedPlan === 'DIALECTIQUE'
                    ? 'border-blue-600 bg-blue-50/50 shadow-md ring-2 ring-blue-500/20'
                    : 'border-slate-200 bg-white hover:border-blue-300 hover:bg-slate-50'
                }`}
              >
                {activeSubjectItem?.typePlanSuggere === 'Plan Dialectique' && (
                  <span className="absolute -top-2.5 right-4 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-600 text-white shadow-xs">
                    ★ Recommandé pour ce sujet
                  </span>
                )}
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2 font-bold text-sm text-blue-950 font-outfit">
                    <Scale className="w-4 h-4 text-blue-600" />
                    <span>Plan Dialectique (Controverse / Thèse & Antithèse)</span>
                  </div>
                  {selectedPlan === 'DIALECTIQUE' && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-600 text-white">
                      Sélectionné
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed font-medium mb-3">
                  Idéal pour confronter deux points de vue opposés (« Certains pensent... d'autres estiment... »).
                  Vous examinez la thèse (Axe 1), puis l'antithèse (Axe 2), avant de dégager une synthèse équilibrée en conclusion.
                </p>
                <div className="text-[11px] font-semibold text-blue-900 bg-blue-100/60 p-2 rounded-lg border border-blue-200">
                  Structure : Accroche ➔ Débat (« Certains... d'autres en revanche... ») ➔ Problématique ➔ Thèse (Axe 1) ➔ Antithèse (Axe 2) ➔ Synthèse nuancée.
                </div>
              </div>

              {/* Option Plan Simple */}
              <div
                onClick={() => {
                  setSelectedPlan('SIMPLE');
                  setDev2Amorce('D\'autre part, ');
                  setConclBilan('En conclusion, ');
                }}
                className={`p-4 rounded-xl border-2 transition cursor-pointer relative ${
                  selectedPlan === 'SIMPLE'
                    ? 'border-blue-600 bg-blue-50/50 shadow-md ring-2 ring-blue-500/20'
                    : 'border-slate-200 bg-white hover:border-blue-300 hover:bg-slate-50'
                }`}
              >
                {activeSubjectItem?.typePlanSuggere === 'Plan Simple' && (
                  <span className="absolute -top-2.5 right-4 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-600 text-white shadow-xs">
                    ★ Recommandé pour ce sujet
                  </span>
                )}
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2 font-bold text-sm text-slate-900 font-outfit">
                    <AlignLeft className="w-4 h-4 text-indigo-600" />
                    <span>Plan Simple (Plaidoyer & Thèse Unique Sans Nuance)</span>
                  </div>
                  {selectedPlan === 'SIMPLE' && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-600 text-white">
                      Sélectionné
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-600 leading-relaxed font-medium mb-3">
                  Recommandé pour défendre fermement un seul avis (ex : approuver l'un des deux avis du sujet).
                  Vous développez deux arguments complémentaires (Axe 1 = 1er Argument, Axe 2 = 2ème Argument) sans contradiction, suivis d'une conclusion ferme sans nuance.
                </p>
                <div className="text-[11px] font-semibold text-indigo-900 bg-indigo-50 p-2 rounded-lg border border-indigo-200">
                  Structure : Accroche ➔ Prise de position claire ➔ Problématique ➔ 1er Argument (Axe 1) ➔ 2ème Argument (Axe 2) ➔ Bilan & Confirmation ferme sans nuance.
                </div>
              </div>
            </div>

            {/* Sélecteur de position pour le Plan Simple (Option A ou Option B) */}
            {selectedPlan === 'SIMPLE' && (
              <div className="p-4 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-3 shadow-2xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-indigo-950 flex items-center gap-1.5">
                    <Target className="w-4 h-4 text-indigo-600" />
                    <span>Prise de position de l'élève pour le Plan Simple :</span>
                  </span>
                  <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-indigo-200 text-indigo-900">
                    Avis sélectionné : {selectedStance === 'A' ? 'Position 1' : 'Position 2'}
                  </span>
                </div>
                <p className="text-[11px] text-indigo-900/80 leading-relaxed">
                  Le Plan Simple impose de soutenir résolument un seul parti pris. Choisissez ci-dessous la position que vous souhaitez développer :
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div
                    onClick={() => {
                      setSelectedStance('A');
                      setDev1Argument('');
                      setDev2Argument('');
                      setDev1Exemple('');
                      setDev2Exemple('');
                    }}
                    className={`p-3.5 rounded-xl border-2 transition cursor-pointer flex items-start gap-2.5 ${
                      selectedStance === 'A'
                        ? 'border-indigo-600 bg-white shadow-sm ring-1 ring-indigo-500'
                        : 'border-slate-200 bg-white/70 hover:bg-white hover:border-indigo-300'
                    }`}
                  >
                    <div className={`w-4 h-4 rounded-full mt-0.5 border flex items-center justify-center shrink-0 ${
                      selectedStance === 'A' ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-400 bg-white'
                    }`}>
                      {selectedStance === 'A' && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                    </div>
                    <div>
                      <div className="font-bold text-xs text-indigo-950">
                        {subjectAnalysis.optionAName || 'Position 1 : Premier point de vue'}
                      </div>
                      <p className="text-[11px] text-slate-600 mt-1 leading-snug">
                        {subjectAnalysis.theseSimpleAvis}
                      </p>
                    </div>
                  </div>

                  <div
                    onClick={() => {
                      setSelectedStance('B');
                      setDev1Argument('');
                      setDev2Argument('');
                      setDev1Exemple('');
                      setDev2Exemple('');
                    }}
                    className={`p-3.5 rounded-xl border-2 transition cursor-pointer flex items-start gap-2.5 ${
                      selectedStance === 'B'
                        ? 'border-indigo-600 bg-white shadow-sm ring-1 ring-indigo-500'
                        : 'border-slate-200 bg-white/70 hover:bg-white hover:border-indigo-300'
                    }`}
                  >
                    <div className={`w-4 h-4 rounded-full mt-0.5 border flex items-center justify-center shrink-0 ${
                      selectedStance === 'B' ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-400 bg-white'
                    }`}>
                      {selectedStance === 'B' && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                    </div>
                    <div>
                      <div className="font-bold text-xs text-indigo-950">
                        {subjectAnalysis.optionBName || 'Position 2 : Second point de vue'}
                      </div>
                      <p className="text-[11px] text-slate-600 mt-1 leading-snug">
                        {subjectAnalysis.theseSimpleAvisAlt || subjectAnalysis.these2}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setCurrentStep('INTRO')}
                className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs flex items-center gap-2 transition cursor-pointer shadow-md"
              >
                <span>Valider le Plan & Passer à l'Introduction</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* ÉTAPE 2 : INTRODUCTION DÉCOUPÉE SELON LES 4 ÉTAPES       */}
        {/* ======================================================== */}
        {currentStep === 'INTRO' && (
          <div className="space-y-4 animate-fade-in">
            <div className="border-b border-slate-200 pb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-blue-600" />
                  <span>
                    Étape 2 : L'Introduction {selectedPlan === 'DIALECTIQUE' ? '(Les 4 Étapes Officielles)' : '(Plan Simple)'}
                  </span>
                </h3>
                <p className="text-xs text-slate-600 mt-0.5 font-medium">
                  Remplissez chaque étape avec vos propres mots ou utilisez les amorces proposées pour un résultat irréprochable.
                </p>
              </div>

              <button
                type="button"
                onClick={() => generateTwoVariants('INTRO')}
                className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-xs active:scale-95"
              >
                <PenTool className="w-3.5 h-3.5 text-slate-950" />
                <span>
                  {showReformulations && reformulationStep === 'INTRO'
                    ? `Autres Reformulations (Série ${reformulationBatch + 1}/3)`
                    : 'Générer des Reformulations (Introduction • 6 choix)'}
                </span>
              </button>
            </div>

            {/* 1. ACCROCHE / SUJET AMENÉ */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-bold text-blue-900 flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-blue-600"></span>
                  <span>
                    {isGeneralSociety
                      ? '1. Accroche / Sujet amené (Amorce générale, souple et claire)'
                      : `1. Accroche / Sujet amené (Lien direct avec ${selectedOeuvre})`}
                  </span>
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => cycleIntroBankChoice('accroche')}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-blue-600 text-white hover:bg-blue-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                    title="Cliquez pour obtenir une autre reformulation d'accroche"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Autre reformulation ({Math.min(introChoiceIdx.accroche, Math.max(0, introBanks.accroche.length - 1)) + 1}/{introBanks.accroche.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenIntroBank((prev) => (prev === 'accroche' ? null : 'accroche'))}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-blue-50 text-blue-900 hover:bg-blue-100 border border-blue-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Voir les {introBanks.accroche.length} choix</span>
                    <ChevronDown className={`w-3 h-3 transition-transform ${openIntroBank === 'accroche' ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {openIntroBank === 'accroche' && (
                <div className="p-2.5 rounded-lg bg-blue-50/70 border border-blue-200 space-y-1.5">
                  <div className="text-[11px] font-bold text-blue-950">
                    Choisissez une formulation d'accroche parmi ces {introBanks.accroche.length} propositions :
                  </div>
                  {introBanks.accroche.map((opt, idx) => {
                    const isSelected = introAccroche.trim() === opt.text.trim();
                    return (
                      <button
                        key={opt.label + idx}
                        type="button"
                        onClick={() => {
                          applyIntroBankChoice('accroche', idx);
                          setOpenIntroBank(null);
                        }}
                        className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                          isSelected
                            ? 'bg-blue-100 border-blue-500 text-blue-950'
                            : 'bg-white border-slate-200 text-slate-800 hover:border-blue-400 hover:bg-blue-50/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-blue-700">
                            Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                          </span>
                          {isSelected && <Check className="w-3.5 h-3.5 text-blue-700 shrink-0" />}
                        </div>
                        <p className="leading-relaxed font-medium">{opt.text}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={introAccroche}
                onChange={(e) => setIntroAccroche(e.target.value)}
                placeholder={
                  isGeneralSociety
                    ? "Exemple : De nos jours, ce sujet revient souvent dans notre vie quotidienne..."
                    : `Exemple : Quand on plonge dans la lecture de ${oeuvreReadingLabel}, on remarque que...`
                }
                className="w-full p-3 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
              />
            </div>

            {/* 2. CONFRONTATION DES THÈSES OU PRISE DE POSITION FERME */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-amber-500"></span>
                  <span>
                    {selectedPlan === 'DIALECTIQUE'
                      ? '2. Confrontation des thèses : « Si certains... d\'autres estiment au contraire... »'
                      : '2. Prise de position claire dès l\'introduction (Thèse défendue)'}
                  </span>
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => cycleIntroBankChoice('theses')}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-amber-600 text-white hover:bg-amber-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                    title="Cliquez pour découvrir une autre formulation"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Autre reformulation ({Math.min(introChoiceIdx.theses, Math.max(0, introBanks.theses.length - 1)) + 1}/{introBanks.theses.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenIntroBank((prev) => (prev === 'theses' ? null : 'theses'))}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-amber-50 text-amber-950 hover:bg-amber-100 border border-amber-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Voir les {introBanks.theses.length} choix</span>
                    <ChevronDown className={`w-3 h-3 transition-transform ${openIntroBank === 'theses' ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {openIntroBank === 'theses' && (
                <div className="p-2.5 rounded-lg bg-amber-50/70 border border-amber-200 space-y-1.5">
                  <div className="text-[11px] font-bold text-amber-950">
                    Choisissez une formulation parmi ces {introBanks.theses.length} propositions :
                  </div>
                  {introBanks.theses.map((opt, idx) => {
                    const isSelected = introTheses.trim() === opt.text.trim();
                    return (
                      <button
                        key={opt.label + idx}
                        type="button"
                        onClick={() => {
                          applyIntroBankChoice('theses', idx);
                          setOpenIntroBank(null);
                        }}
                        className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                          isSelected
                            ? 'bg-amber-100 border-amber-500 text-amber-950'
                            : 'bg-white border-slate-200 text-slate-800 hover:border-amber-400 hover:bg-amber-50/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-amber-800">
                            Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                          </span>
                          {isSelected && <Check className="w-3.5 h-3.5 text-amber-700 shrink-0" />}
                        </div>
                        <p className="leading-relaxed font-medium">{opt.text}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={introTheses}
                onChange={(e) => setIntroTheses(e.target.value)}
                placeholder={
                  selectedPlan === 'DIALECTIQUE'
                    ? "Certains soutiennent que... tandis que d'autres en revanche estiment au contraire que..."
                    : `Pour ma part, je soutiens fermement que ${currentSimpleAvis}...`
                }
                className="w-full p-3 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-amber-600 focus:ring-2 focus:ring-amber-100 outline-none transition"
              />
            </div>

            {/* 3. PROBLÉMATIQUE / SUJET POSÉ */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-bold text-purple-900 flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-purple-600"></span>
                  <span>3. Problématique / Sujet posé (La question centrale reformulée)</span>
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => cycleIntroBankChoice('problematique')}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-purple-600 text-white hover:bg-purple-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                    title="Cliquez pour obtenir une autre problématique"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Autre reformulation ({Math.min(introChoiceIdx.problematique, Math.max(0, introBanks.problematique.length - 1)) + 1}/{introBanks.problematique.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenIntroBank((prev) => (prev === 'problematique' ? null : 'problematique'))}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-purple-50 text-purple-950 hover:bg-purple-100 border border-purple-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Voir les {introBanks.problematique.length} choix</span>
                    <ChevronDown className={`w-3 h-3 transition-transform ${openIntroBank === 'problematique' ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {openIntroBank === 'problematique' && (
                <div className="p-2.5 rounded-lg bg-purple-50/70 border border-purple-200 space-y-1.5">
                  <div className="text-[11px] font-bold text-purple-950">
                    Choisissez une problématique parmi ces {introBanks.problematique.length} propositions :
                  </div>
                  {introBanks.problematique.map((opt, idx) => {
                    const isSelected = introProblematique.trim() === opt.text.trim();
                    return (
                      <button
                        key={opt.label + idx}
                        type="button"
                        onClick={() => {
                          applyIntroBankChoice('problematique', idx);
                          setOpenIntroBank(null);
                        }}
                        className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                          isSelected
                            ? 'bg-purple-100 border-purple-500 text-purple-950'
                            : 'bg-white border-slate-200 text-slate-800 hover:border-purple-400 hover:bg-purple-50/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-purple-800">
                            Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                          </span>
                          {isSelected && <Check className="w-3.5 h-3.5 text-purple-700 shrink-0" />}
                        </div>
                        <p className="leading-relaxed font-medium">{opt.text}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={introProblematique}
                onChange={(e) => setIntroProblematique(e.target.value)}
                placeholder={
                  selectedPlan === 'DIALECTIQUE'
                    ? `Exemple : Dès lors, ${subjectAnalysis.questionCentrale} ?`
                    : `Exemple : Dès lors, ${currentQuestionSimple} ?`
                }
                className="w-full p-3 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-purple-600 focus:ring-2 focus:ring-purple-100 outline-none transition"
              />
            </div>

            {/* 4. ANNONCE DU PLAN / SUJET DIVISÉ */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-600"></span>
                  <span>4. Annonce du Plan (Selon le plan : {selectedPlan === 'DIALECTIQUE' ? 'Dialectique' : 'Simple'})</span>
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => cycleIntroBankChoice('plan')}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-emerald-600 text-white hover:bg-emerald-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                    title="Cliquez pour obtenir une autre annonce du plan"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Autre reformulation ({Math.min(introChoiceIdx.plan, Math.max(0, introBanks.plan.length - 1)) + 1}/{introBanks.plan.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenIntroBank((prev) => (prev === 'plan' ? null : 'plan'))}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-emerald-50 text-emerald-950 hover:bg-emerald-100 border border-emerald-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Voir les {introBanks.plan.length} choix</span>
                    <ChevronDown className={`w-3 h-3 transition-transform ${openIntroBank === 'plan' ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {openIntroBank === 'plan' && (
                <div className="p-2.5 rounded-lg bg-emerald-50/70 border border-emerald-200 space-y-1.5">
                  <div className="text-[11px] font-bold text-emerald-950">
                    Choisissez une annonce du plan parmi ces {introBanks.plan.length} propositions :
                  </div>
                  {introBanks.plan.map((opt, idx) => {
                    const isSelected = introAnnoncePlan.trim() === opt.text.trim();
                    return (
                      <button
                        key={opt.label + idx}
                        type="button"
                        onClick={() => {
                          applyIntroBankChoice('plan', idx);
                          setOpenIntroBank(null);
                        }}
                        className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                          isSelected
                            ? 'bg-emerald-100 border-emerald-500 text-emerald-950'
                            : 'bg-white border-slate-200 text-slate-800 hover:border-emerald-400 hover:bg-emerald-50/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-emerald-800">
                            Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                          </span>
                          {isSelected && <Check className="w-3.5 h-3.5 text-emerald-700 shrink-0" />}
                        </div>
                        <p className="leading-relaxed font-medium">{opt.text}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={introAnnoncePlan}
                onChange={(e) => setIntroAnnoncePlan(e.target.value)}
                placeholder={
                  selectedPlan === 'DIALECTIQUE'
                    ? "Exemple : Dans un premier temps, nous analyserons les arguments favorables, avant d'aborder les réserves légitimes..."
                    : "Exemple : Dans un premier temps, nous démontrerons que la solitude stimule la créativité, avant d'expliquer comment elle forge l'autonomie..."
                }
                className="w-full p-3 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 outline-none transition"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setCurrentStep('PLAN')}
                className="text-xs text-slate-500 hover:text-slate-800 font-semibold cursor-pointer"
              >
                ← Revenir au plan
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const full = buildCurrentIntroText();
                    if (!full) {
                      showToast('Veuillez compléter au moins une phrase avant de valider.');
                      return;
                    }
                    handleApplyVariant(full, 'INTRO');
                  }}
                  className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs flex items-center gap-2 transition cursor-pointer shadow-md"
                >
                  <Check className="w-4 h-4 stroke-[3]" />
                  <span>Valider mon introduction & passer au Développement</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* ÉTAPE 3 : DÉVELOPPEMENT AXE 1                            */}
        {/* ======================================================== */}
        {currentStep === 'DEV_AXE1' && (
          <div className="space-y-4 animate-fade-in">
            <div className="border-b border-slate-200 pb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Columns className="w-4 h-4 text-indigo-600" />
                  <span>
                    Étape 3 : Développement — Axe 1 {selectedPlan === 'DIALECTIQUE' ? '(Thèse : Premier point de vue)' : '(1er Argument pour votre thèse)'}
                  </span>
                </h3>
                <p className="text-xs text-slate-600 mt-0.5 font-medium">
                  Règle d'or : Amorce (🔵) ➔ 1er Argument clair (Pourquoi/Comment) ➔ Justification (🟣) ➔ Exemple adapté tiré de l'œuvre (🟢).
                </p>
              </div>

              <button
                type="button"
                onClick={() => generateTwoVariants('DEV_AXE1')}
                className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-xs active:scale-95"
              >
                <PenTool className="w-3.5 h-3.5 text-slate-950" />
                <span>
                  {showReformulations && reformulationStep === 'DEV_AXE1'
                    ? `Autres Reformulations (Série ${reformulationBatch + 1}/3)`
                    : 'Générer des Reformulations (Axe 1 • 6 choix)'}
                </span>
              </button>
            </div>

            {/* Suggestions d'arguments clairs et bien expliqués en langage simple */}
            <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-amber-950 flex items-center gap-1.5">
                  <Lightbulb className="w-4 h-4 text-amber-600" />
                  <span>
                    {selectedPlan === 'DIALECTIQUE'
                      ? 'Modèles d\'Arguments Pertinents (Thèse) :'
                      : 'Modèles du 1er Argument pour votre Thèse :'}
                  </span>
                </span>
                <span className="text-[10px] text-amber-800 font-semibold">Cliquer pour adopter un modèle</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {modelArgsAxe1.map((mod) => (
                  <div
                    key={mod.id}
                    onClick={() => handleApplyModelArgument(mod, 1)}
                    className="p-2.5 rounded-lg bg-white border border-amber-200 hover:border-amber-400 hover:bg-amber-50/50 transition cursor-pointer text-xs group shadow-2xs"
                  >
                    <div className="font-bold text-slate-900 group-hover:text-amber-900 flex items-center justify-between">
                      <span>{mod.titreCourt}</span>
                      <span className="text-[10px] text-amber-700 font-semibold underline">Choisir cet argument →</span>
                    </div>
                    <p className="text-[11px] text-slate-700 mt-1 line-clamp-2">
                      <span className="font-semibold text-slate-900">Argument :</span> {mod.argumentClair}
                    </p>
                    <p className="text-[10px] text-purple-700 mt-0.5 line-clamp-1 italic">
                      {mod.explicationSimple}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Colonne gauche : Saisie structurée de l'Axe 1 */}
              <div className="space-y-3">
                {/* 1. Amorce */}
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 shadow-2xs">
                  <label className="text-[11px] font-bold text-blue-900 flex items-center gap-1.5 mb-1.5">
                    <span className="w-2 h-2 rounded-full bg-blue-600"></span>
                    <span>1. Connecteur d'ouverture (Bleu Azur)</span>
                  </label>
                  <div className="flex items-center gap-1 flex-wrap">
                    {['En premier lieu, ', 'D\'une part, ', 'Tout d\'abord, ', 'Pour commencer, ', 'Il est indéniable que '].map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setDev1Amorce(c)}
                        className={`text-[11px] px-2.5 py-1 rounded-md border font-semibold transition cursor-pointer ${
                          dev1Amorce === c ? 'bg-blue-600 text-white border-blue-600 shadow-2xs' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {c.trim()}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 2. Argument de l'élève */}
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <label className="text-[11px] font-bold text-slate-800">
                      {selectedPlan === 'DIALECTIQUE' ? '2. Votre Thèse (Argument clair)' : '2. Votre 1er Argument (Clair et bien expliqué)'}
                    </label>
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={() => cycleDevConclBankChoice('dev1Arg')}
                        className="text-[10px] px-2 py-1 rounded-md bg-indigo-600 text-white hover:bg-indigo-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                        title="Cliquez pour obtenir une autre reformulation"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Autre ({Math.min(devConclChoiceIdx.dev1Arg, Math.max(0, devConclBanks.dev1Arg.length - 1)) + 1}/{devConclBanks.dev1Arg.length})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setOpenDevConclBank((prev) => (prev === 'dev1Arg' ? null : 'dev1Arg'))}
                        className="text-[10px] px-2 py-1 rounded-md bg-indigo-50 text-indigo-900 hover:bg-indigo-100 border border-indigo-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <span>{devConclBanks.dev1Arg.length} choix</span>
                        <ChevronDown className={`w-3 h-3 transition-transform ${openDevConclBank === 'dev1Arg' ? 'rotate-180' : ''}`} />
                      </button>
                    </div>
                  </div>

                  {openDevConclBank === 'dev1Arg' && (
                    <div className="p-2 rounded-lg bg-indigo-50/70 border border-indigo-200 space-y-1.5">
                      {devConclBanks.dev1Arg.map((opt, idx) => {
                        const isSelected = dev1Argument.trim() === opt.text.trim();
                        return (
                          <button
                            key={opt.label + idx}
                            type="button"
                            onClick={() => {
                              applyDevConclBankChoice('dev1Arg', idx);
                              setOpenDevConclBank(null);
                            }}
                            className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                              isSelected
                                ? 'bg-indigo-100 border-indigo-500 text-indigo-950'
                                : 'bg-white border-slate-200 text-slate-800 hover:border-indigo-400 hover:bg-indigo-50/40'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 mb-0.5">
                              <span className="text-[10px] font-bold uppercase tracking-wide text-indigo-700">
                                Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                              </span>
                              {isSelected && <Check className="w-3.5 h-3.5 text-indigo-700 shrink-0" />}
                            </div>
                            <p className="leading-relaxed font-medium">{opt.text}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <textarea
                    rows={2}
                    value={dev1Argument}
                    onChange={(e) => setDev1Argument(e.target.value)}
                    placeholder={`Exemple : ${selectedPlan === 'DIALECTIQUE' ? subjectAnalysis.these1 : currentArg1Simple}...`}
                    className="w-full p-2.5 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-indigo-600 focus:ring-2 focus:ring-indigo-100 outline-none transition"
                  />
                  <p className="text-[10px] text-slate-500">
                    Astuce : Les exemples de l'œuvre ci-contre s'actualisent automatiquement pour suivre votre argument !
                  </p>
                </div>

                {/* 3. Explication / Justification */}
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <label className="text-[11px] font-bold text-purple-900 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-purple-600"></span>
                      <span>3. Justification & Explication du « Pourquoi »</span>
                    </label>
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={() => cycleDevConclBankChoice('dev1Exp')}
                        className="text-[10px] px-2 py-1 rounded-md bg-purple-600 text-white hover:bg-purple-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                        title="Cliquez pour obtenir une autre justification"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Autre ({Math.min(devConclChoiceIdx.dev1Exp, Math.max(0, devConclBanks.dev1Exp.length - 1)) + 1}/{devConclBanks.dev1Exp.length})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setOpenDevConclBank((prev) => (prev === 'dev1Exp' ? null : 'dev1Exp'))}
                        className="text-[10px] px-2 py-1 rounded-md bg-purple-50 text-purple-900 hover:bg-purple-100 border border-purple-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <span>{devConclBanks.dev1Exp.length} choix</span>
                        <ChevronDown className={`w-3 h-3 transition-transform ${openDevConclBank === 'dev1Exp' ? 'rotate-180' : ''}`} />
                      </button>
                    </div>
                  </div>

                  {openDevConclBank === 'dev1Exp' && (
                    <div className="p-2 rounded-lg bg-purple-50/70 border border-purple-200 space-y-1.5">
                      {devConclBanks.dev1Exp.map((opt, idx) => {
                        const isSelected = dev1Explication.trim() === opt.text.trim();
                        return (
                          <button
                            key={opt.label + idx}
                            type="button"
                            onClick={() => {
                              applyDevConclBankChoice('dev1Exp', idx);
                              setOpenDevConclBank(null);
                            }}
                            className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                              isSelected
                                ? 'bg-purple-100 border-purple-500 text-purple-950'
                                : 'bg-white border-slate-200 text-slate-800 hover:border-purple-400 hover:bg-purple-50/40'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 mb-0.5">
                              <span className="text-[10px] font-bold uppercase tracking-wide text-purple-700">
                                Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                              </span>
                              {isSelected && <Check className="w-3.5 h-3.5 text-purple-700 shrink-0" />}
                            </div>
                            <p className="leading-relaxed font-medium">{opt.text}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <textarea
                    rows={2}
                    value={dev1Explication}
                    onChange={(e) => setDev1Explication(e.target.value)}
                    placeholder={`Exemple : ${selectedPlan === 'DIALECTIQUE' ? subjectAnalysis.these1Explication : currentArg1SimpleExplication}`}
                    className="w-full p-2.5 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-purple-600 focus:ring-2 focus:ring-purple-100 outline-none transition"
                  />
                </div>
              </div>

              {/* Colonne droite : Banque d'Exemples SUIVANT L'ARGUMENT de l'élève (Vert) */}
              <div className="p-4 rounded-xl bg-emerald-50/50 border border-emerald-200 space-y-2.5 shadow-2xs flex flex-col">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-emerald-950 flex items-center gap-1.5">
                    <BookOpen className="w-4 h-4 text-emerald-700" />
                    <span>Exemples adaptés à votre argument ({selectedOeuvre})</span>
                  </label>
                  <span className="text-[10px] text-emerald-800 font-bold bg-emerald-100 px-2 py-0.5 rounded border border-emerald-300">
                    Cliquer pour insérer
                  </span>
                </div>

                {/* Badge d'accord direct avec l'argument */}
                {dev1Argument.trim().length > 3 && (
                  <div className="text-[11px] font-semibold text-emerald-900 bg-white p-2 rounded-lg border border-emerald-300 flex items-center gap-2">
                    <Target className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>
                      Exemples classés pour suivre l'argument : <strong className="text-emerald-800">« {dev1Argument.slice(0, 40)}... »</strong>
                    </span>
                  </div>
                )}

                {/* Liste des exemples adaptés */}
                <div className="space-y-2 max-h-[250px] overflow-y-auto pr-1">
                  {matchingAxe1.exactMatches.map((ex, idx) => (
                    <div
                      key={ex.id}
                      onClick={() => setDev1Exemple(ex.phraseComplete)}
                      className={`p-3 rounded-lg bg-white border transition cursor-pointer text-xs group shadow-2xs ${
                        dev1Exemple === ex.phraseComplete
                          ? 'border-emerald-500 bg-emerald-50/80 ring-2 ring-emerald-300'
                          : 'border-emerald-200 hover:border-emerald-500 hover:bg-emerald-50/50'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[11px] font-bold text-emerald-950 mb-1">
                        <span className="flex items-center gap-1.5">
                          {idx === 0 && (
                            <span className="text-[9px] uppercase px-1.5 py-0.2 rounded bg-emerald-600 text-white font-bold">
                              Recommandé
                            </span>
                          )}
                          <span>{ex.theme}</span>
                        </span>
                        <span className="text-[10px] text-emerald-700 group-hover:underline font-semibold">
                          Insérer cet exemple →
                        </span>
                      </div>

                      <div className="text-[10px] text-slate-600 mb-1 font-medium bg-slate-50 p-1.5 rounded border border-slate-100">
                        <strong className="text-emerald-800">Lien avec l'argument :</strong> {ex.argumentLie}
                      </div>

                      <p className="text-[11px] text-slate-800 leading-relaxed font-newsreader italic">
                        « {ex.phraseComplete} »
                      </p>
                    </div>
                  ))}

                  {/* Autres exemples de l'œuvre disponibles */}
                  {matchingAxe1.otherExamples.length > 0 && (
                    <div className="pt-2">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                        Autres exemples de l'œuvre :
                      </div>
                      {matchingAxe1.otherExamples.map((ex) => (
                        <div
                          key={ex.id}
                          onClick={() => setDev1Exemple(ex.phraseComplete)}
                          className="p-2 mb-1.5 rounded-lg bg-white/70 border border-slate-200 hover:border-emerald-300 hover:bg-white transition cursor-pointer text-xs"
                        >
                          <div className="text-[10px] font-semibold text-slate-700">{ex.theme}</div>
                          <p className="text-[10px] text-slate-600 italic truncate">« {ex.phraseComplete} »</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Champ texte de l'exemple retenu */}
                <div className="mt-auto pt-2">
                  <label className="text-[11px] font-bold text-emerald-950 block mb-1">
                    Exemple sélectionné pour l'Axe 1 :
                  </label>
                  <textarea
                    rows={2}
                    value={dev1Exemple}
                    onChange={(e) => setDev1Exemple(e.target.value)}
                    placeholder="Cliquez sur un exemple recommandé ci-dessus ou rédigez votre propre référence à l'œuvre..."
                    className="w-full p-2.5 bg-white border border-emerald-300 rounded-lg text-xs font-medium text-emerald-950 focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 outline-none transition"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setCurrentStep('INTRO')}
                className="text-xs text-slate-500 hover:text-slate-800 font-semibold cursor-pointer"
              >
                ← Revenir à l'Introduction
              </button>

              <button
                type="button"
                onClick={() => {
                  if (!dev1Argument.trim()) {
                    showToast('Veuillez préciser votre argument avant de valider l\'Axe 1.');
                    return;
                  }
                  const cleanAmorce = dev1Amorce.trim();
                  let arg = dev1Argument.trim();
                  const alreadyHasConnector = /^(en premier lieu|d['’]une part|tout d['’]abord|pour commencer|il est indéniable que)/i.test(arg);
                  let prefix = '';
                  if (!alreadyHasConnector && cleanAmorce) {
                    if (/que$/i.test(cleanAmorce)) {
                      arg = arg.replace(/^(il est clair que|on constate facilement que|il faut rappeler avant tout que|de nombreuses personnes reconnaissent que|il est évident que)\s+/i, '');
                      prefix = `${cleanAmorce} `;
                    } else {
                      prefix = `${cleanAmorce.replace(/[,;:\s]+$/, '')}, `;
                    }
                  }
                  const argPunct = /[.!?]$/.test(arg) ? '' : '.';
                  const expPart = dev1Explication.trim() && dev1Explication.trim() !== 'En effet,' ? dev1Explication.trim() : '';
                  const full = `${prefix}${arg}${argPunct} ${expPart} ${dev1Exemple.trim()}`.replace(/\s+/g, ' ').trim();
                  handleApplyVariant(full, 'DEV_AXE1');
                }}
                className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs flex items-center gap-2 transition cursor-pointer shadow-md"
              >
                <Check className="w-4 h-4 stroke-[3]" />
                <span>Valider l'Axe 1 & passer à l'Axe 2</span>
              </button>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* ÉTAPE 4 : DÉVELOPPEMENT AXE 2                            */}
        {/* ======================================================== */}
        {currentStep === 'DEV_AXE2' && (
          <div className="space-y-4 animate-fade-in">
            <div className="border-b border-slate-200 pb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Columns className="w-4 h-4 text-amber-600" />
                  <span>
                    Étape 4 : Développement — Axe 2 {selectedPlan === 'DIALECTIQUE' ? '(Antithèse : Nuance / Contre-point)' : '(2ème Argument pour consolider votre thèse)'}
                  </span>
                </h3>
                <p className="text-xs text-slate-600 mt-0.5 font-medium">
                  {selectedPlan === 'DIALECTIQUE'
                    ? 'Opposition / Nuance (🟠) ➔ Contre-argument clair et expliqué ➔ Justification (🟣) ➔ Exemple de l\'œuvre (🟢).'
                    : 'Progression & Addition (🔵) ➔ 2ème Argument renforçant la même thèse ➔ Justification (🟣) ➔ Exemple de l\'œuvre (🟢).'}
                </p>
              </div>

              <button
                type="button"
                onClick={() => generateTwoVariants('DEV_AXE2')}
                className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-xs active:scale-95"
              >
                <PenTool className="w-3.5 h-3.5 text-slate-950" />
                <span>
                  {showReformulations && reformulationStep === 'DEV_AXE2'
                    ? `Autres Reformulations (Série ${reformulationBatch + 1}/3)`
                    : 'Générer des Reformulations (Axe 2 • 6 choix)'}
                </span>
              </button>
            </div>

            {/* Suggestions de contre-arguments ou de 2èmes arguments */}
            <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-amber-950 flex items-center gap-1.5">
                  <Lightbulb className="w-4 h-4 text-amber-600" />
                  <span>
                    {selectedPlan === 'DIALECTIQUE'
                      ? 'Modèles de Contre-Arguments Pertinents (Antithèse) :'
                      : 'Modèles du 2ème Argument pour consolider votre Thèse :'}
                  </span>
                </span>
                <span className="text-[10px] text-amber-800 font-semibold">Cliquer pour adopter un modèle</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {modelArgsAxe2.map((mod) => (
                  <div
                    key={mod.id}
                    onClick={() => handleApplyModelArgument(mod, 2)}
                    className="p-2.5 rounded-lg bg-white border border-amber-200 hover:border-amber-400 hover:bg-amber-50/50 transition cursor-pointer text-xs group shadow-2xs"
                  >
                    <div className="font-bold text-slate-900 group-hover:text-amber-900 flex items-center justify-between">
                      <span>{mod.titreCourt}</span>
                      <span className="text-[10px] text-amber-700 font-semibold underline">Choisir cet argument →</span>
                    </div>
                    <p className="text-[11px] text-slate-700 mt-1 line-clamp-2">
                      <span className="font-semibold text-slate-900">Argument :</span> {mod.argumentClair}
                    </p>
                    <p className="text-[10px] text-purple-700 mt-0.5 line-clamp-1 italic">
                      {mod.explicationSimple}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Colonne gauche : Saisie structurée de l'Axe 2 */}
              <div className="space-y-3">
                {/* 1. Amorce Axe 2 */}
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 shadow-2xs">
                  <label className="text-[11px] font-bold text-amber-900 flex items-center gap-1.5 mb-1.5">
                    <span className="w-2 h-2 rounded-full bg-amber-500"></span>
                    <span>
                      {selectedPlan === 'DIALECTIQUE'
                        ? '1. Connecteur de nuance / opposition (Orange Ambré)'
                        : '1. Connecteur de progression / addition (Bleu Azur)'}
                    </span>
                  </label>
                  <div className="flex items-center gap-1 flex-wrap">
                    {(selectedPlan === 'DIALECTIQUE'
                      ? ['Cependant, ', 'En revanche, ', 'Toutefois, ', 'Néanmoins, ', 'D\'autre part, ']
                      : ['D\'autre part, ', 'En second lieu, ', 'Par ailleurs, ', 'De surcroît, ', 'De plus, ']
                    ).map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setDev2Amorce(c)}
                        className={`text-[11px] px-2.5 py-1 rounded-md border font-semibold transition cursor-pointer ${
                          dev2Amorce === c ? 'bg-amber-600 text-white border-amber-600 shadow-2xs' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {c.trim()}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 2. Argument Axe 2 */}
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <label className="text-[11px] font-bold text-slate-800">
                      {selectedPlan === 'DIALECTIQUE'
                        ? '2. Votre Contre-Argument (Antithèse claire)'
                        : '2. Votre 2ème Argument (Complémentaire)'}
                    </label>
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={() => cycleDevConclBankChoice('dev2Arg')}
                        className="text-[10px] px-2 py-1 rounded-md bg-amber-600 text-white hover:bg-amber-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                        title="Cliquez pour obtenir une autre reformulation"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Autre ({Math.min(devConclChoiceIdx.dev2Arg, Math.max(0, devConclBanks.dev2Arg.length - 1)) + 1}/{devConclBanks.dev2Arg.length})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setOpenDevConclBank((prev) => (prev === 'dev2Arg' ? null : 'dev2Arg'))}
                        className="text-[10px] px-2 py-1 rounded-md bg-amber-50 text-amber-950 hover:bg-amber-100 border border-amber-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <span>{devConclBanks.dev2Arg.length} choix</span>
                        <ChevronDown className={`w-3 h-3 transition-transform ${openDevConclBank === 'dev2Arg' ? 'rotate-180' : ''}`} />
                      </button>
                    </div>
                  </div>

                  {openDevConclBank === 'dev2Arg' && (
                    <div className="p-2 rounded-lg bg-amber-50/70 border border-amber-200 space-y-1.5">
                      {devConclBanks.dev2Arg.map((opt, idx) => {
                        const isSelected = dev2Argument.trim() === opt.text.trim();
                        return (
                          <button
                            key={opt.label + idx}
                            type="button"
                            onClick={() => {
                              applyDevConclBankChoice('dev2Arg', idx);
                              setOpenDevConclBank(null);
                            }}
                            className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                              isSelected
                                ? 'bg-amber-100 border-amber-500 text-amber-950'
                                : 'bg-white border-slate-200 text-slate-800 hover:border-amber-400 hover:bg-amber-50/40'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 mb-0.5">
                              <span className="text-[10px] font-bold uppercase tracking-wide text-amber-800">
                                Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                              </span>
                              {isSelected && <Check className="w-3.5 h-3.5 text-amber-700 shrink-0" />}
                            </div>
                            <p className="leading-relaxed font-medium">{opt.text}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <textarea
                    rows={2}
                    value={dev2Argument}
                    onChange={(e) => setDev2Argument(e.target.value)}
                    placeholder={`Exemple : ${selectedPlan === 'DIALECTIQUE' ? subjectAnalysis.these2 : currentArg2Simple}...`}
                    className="w-full p-2.5 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-amber-600 focus:ring-2 focus:ring-amber-100 outline-none transition"
                  />
                  <p className="text-[10px] text-slate-500">
                    Astuce : Les exemples de l'œuvre ci-contre suivent automatiquement votre argument !
                  </p>
                </div>

                {/* 3. Justification */}
                <div className="p-3.5 rounded-xl bg-white border border-slate-200 shadow-2xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <label className="text-[11px] font-bold text-purple-900 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-purple-600"></span>
                      <span>3. Justification & Explication du « Pourquoi »</span>
                    </label>
                    <div className="flex items-center gap-1 flex-wrap">
                      <button
                        type="button"
                        onClick={() => cycleDevConclBankChoice('dev2Exp')}
                        className="text-[10px] px-2 py-1 rounded-md bg-purple-600 text-white hover:bg-purple-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                        title="Cliquez pour obtenir une autre justification"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Autre ({Math.min(devConclChoiceIdx.dev2Exp, Math.max(0, devConclBanks.dev2Exp.length - 1)) + 1}/{devConclBanks.dev2Exp.length})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setOpenDevConclBank((prev) => (prev === 'dev2Exp' ? null : 'dev2Exp'))}
                        className="text-[10px] px-2 py-1 rounded-md bg-purple-50 text-purple-900 hover:bg-purple-100 border border-purple-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <span>{devConclBanks.dev2Exp.length} choix</span>
                        <ChevronDown className={`w-3 h-3 transition-transform ${openDevConclBank === 'dev2Exp' ? 'rotate-180' : ''}`} />
                      </button>
                    </div>
                  </div>

                  {openDevConclBank === 'dev2Exp' && (
                    <div className="p-2 rounded-lg bg-purple-50/70 border border-purple-200 space-y-1.5">
                      {devConclBanks.dev2Exp.map((opt, idx) => {
                        const isSelected = dev2Explication.trim() === opt.text.trim();
                        return (
                          <button
                            key={opt.label + idx}
                            type="button"
                            onClick={() => {
                              applyDevConclBankChoice('dev2Exp', idx);
                              setOpenDevConclBank(null);
                            }}
                            className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                              isSelected
                                ? 'bg-purple-100 border-purple-500 text-purple-950'
                                : 'bg-white border-slate-200 text-slate-800 hover:border-purple-400 hover:bg-purple-50/40'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2 mb-0.5">
                              <span className="text-[10px] font-bold uppercase tracking-wide text-purple-700">
                                Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                              </span>
                              {isSelected && <Check className="w-3.5 h-3.5 text-purple-700 shrink-0" />}
                            </div>
                            <p className="leading-relaxed font-medium">{opt.text}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <textarea
                    rows={2}
                    value={dev2Explication}
                    onChange={(e) => setDev2Explication(e.target.value)}
                    placeholder={`Exemple : ${selectedPlan === 'DIALECTIQUE' ? subjectAnalysis.these2Explication : currentArg2SimpleExplication}`}
                    className="w-full p-2.5 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-purple-600 focus:ring-2 focus:ring-purple-100 outline-none transition"
                  />
                </div>
              </div>

              {/* Colonne droite : Banque d'Exemples SUIVANT L'ARGUMENT de l'Axe 2 */}
              <div className="p-4 rounded-xl bg-emerald-50/50 border border-emerald-200 space-y-2.5 shadow-2xs flex flex-col">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-emerald-950 flex items-center gap-1.5">
                    <BookOpen className="w-4 h-4 text-emerald-700" />
                    <span>Exemples adaptés à l'Axe 2 ({selectedOeuvre})</span>
                  </label>
                  <span className="text-[10px] text-emerald-800 font-bold bg-emerald-100 px-2 py-0.5 rounded border border-emerald-300">
                    Cliquer pour insérer
                  </span>
                </div>

                {dev2Argument.trim().length > 3 && (
                  <div className="text-[11px] font-semibold text-emerald-900 bg-white p-2 rounded-lg border border-emerald-300 flex items-center gap-2">
                    <Target className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>
                      Exemples classés pour suivre l'argument : <strong className="text-emerald-800">« {dev2Argument.slice(0, 40)}... »</strong>
                    </span>
                  </div>
                )}

                <div className="space-y-2 max-h-[250px] overflow-y-auto pr-1">
                  {matchingAxe2.exactMatches.map((ex, idx) => (
                    <div
                      key={ex.id}
                      onClick={() => setDev2Exemple(ex.phraseComplete)}
                      className={`p-3 rounded-lg bg-white border transition cursor-pointer text-xs group shadow-2xs ${
                        dev2Exemple === ex.phraseComplete
                          ? 'border-emerald-500 bg-emerald-50/80 ring-2 ring-emerald-300'
                          : 'border-emerald-200 hover:border-emerald-500 hover:bg-emerald-50/50'
                      }`}
                    >
                      <div className="flex items-center justify-between text-[11px] font-bold text-emerald-950 mb-1">
                        <span className="flex items-center gap-1.5">
                          {idx === 0 && (
                            <span className="text-[9px] uppercase px-1.5 py-0.2 rounded bg-emerald-600 text-white font-bold">
                              Recommandé
                            </span>
                          )}
                          <span>{ex.theme}</span>
                        </span>
                        <span className="text-[10px] text-emerald-700 group-hover:underline font-semibold">
                          Insérer cet exemple →
                        </span>
                      </div>

                      <div className="text-[10px] text-slate-600 mb-1 font-medium bg-slate-50 p-1.5 rounded border border-slate-100">
                        <strong className="text-emerald-800">Lien avec l'argument :</strong> {ex.argumentLie}
                      </div>

                      <p className="text-[11px] text-slate-800 leading-relaxed font-newsreader italic">
                        « {ex.phraseComplete} »
                      </p>
                    </div>
                  ))}

                  {matchingAxe2.otherExamples.length > 0 && (
                    <div className="pt-2">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">
                        Autres exemples de l'œuvre :
                      </div>
                      {matchingAxe2.otherExamples.map((ex) => (
                        <div
                          key={ex.id}
                          onClick={() => setDev2Exemple(ex.phraseComplete)}
                          className="p-2 mb-1.5 rounded-lg bg-white/70 border border-slate-200 hover:border-emerald-300 hover:bg-white transition cursor-pointer text-xs"
                        >
                          <div className="text-[10px] font-semibold text-slate-700">{ex.theme}</div>
                          <p className="text-[10px] text-slate-600 italic truncate">« {ex.phraseComplete} »</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mt-auto pt-2">
                  <label className="text-[11px] font-bold text-emerald-950 block mb-1">
                    Exemple sélectionné pour l'Axe 2 :
                  </label>
                  <textarea
                    rows={2}
                    value={dev2Exemple}
                    onChange={(e) => setDev2Exemple(e.target.value)}
                    placeholder="Cliquez sur un exemple recommandé ci-dessus ou rédigez votre propre illustration..."
                    className="w-full p-2.5 bg-white border border-emerald-300 rounded-lg text-xs font-medium text-emerald-950 focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100 outline-none transition"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setCurrentStep('DEV_AXE1')}
                className="text-xs text-slate-500 hover:text-slate-800 font-semibold cursor-pointer"
              >
                ← Revenir à l'Axe 1
              </button>

              <button
                type="button"
                onClick={() => {
                  if (!dev2Argument.trim()) {
                    showToast('Veuillez préciser votre argument avant de valider l\'Axe 2.');
                    return;
                  }
                  const cleanAmorce = dev2Amorce.trim().replace(/[,;:\s]+$/, '');
                  const arg = dev2Argument.trim();
                  const alreadyHasConnector = /^(cependant|en revanche|toutefois|néanmoins|d['’]autre part|en second lieu|par ailleurs|de surcroît|de plus)/i.test(arg);
                  const prefix = !alreadyHasConnector && cleanAmorce ? `${cleanAmorce}, ` : '';
                  const argPunct = /[.!?]$/.test(arg) ? '' : '.';
                  const expPart = dev2Explication.trim() && dev2Explication.trim() !== 'En effet,' ? dev2Explication.trim() : '';
                  const full = `${prefix}${arg}${argPunct} ${expPart} ${dev2Exemple.trim()}`.replace(/\s+/g, ' ').trim();
                  handleApplyVariant(full, 'DEV_AXE2');
                }}
                className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-2 transition cursor-pointer shadow-md"
              >
                <Check className="w-4 h-4 stroke-[3]" />
                <span>Valider l'Axe 2 & passer à la Conclusion</span>
              </button>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* ÉTAPE 5 : CONCLUSION GUIDÉE                              */}
        {/* ======================================================== */}
        {currentStep === 'CONCL' && (
          <div className="space-y-4 animate-fade-in">
            <div className="border-b border-slate-200 pb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <FileCheck2 className="w-4 h-4 text-rose-600" />
                  <span>
                    Étape 5 : La Conclusion {selectedPlan === 'DIALECTIQUE' ? '(Bilan Synthétique & Prise de Position Nuancée)' : '(Bilan Ferme & Confirmation Claire du Point de Vue)'}
                  </span>
                </h3>
                <p className="text-xs text-slate-600 mt-0.5 font-medium">
                  {selectedPlan === 'DIALECTIQUE'
                    ? 'La conclusion scelle votre note. Elle résume les deux axes sans contradiction et formule une synthèse équilibrée en langage clair.'
                    : 'Dans un plan simple, la conclusion ne nuance pas : elle dresse un bilan clair des 2 arguments et réaffirme avec fermeté votre position personnelle.'}
                </p>
              </div>

              <button
                type="button"
                onClick={() => generateTwoVariants('CONCL')}
                className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-xs active:scale-95"
              >
                <PenTool className="w-3.5 h-3.5 text-slate-950" />
                <span>
                  {showReformulations && reformulationStep === 'CONCL'
                    ? `Autres Reformulations (Série ${reformulationBatch + 1}/3)`
                    : 'Générer des Reformulations (Conclusion • 6 choix)'}
                </span>
              </button>
            </div>

            {/* 1. Connecteur de clôture */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <label className="text-xs font-bold text-rose-900 flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-rose-600"></span>
                <span>1. Connecteur de Bilan / Clôture (Rose Framboise)</span>
              </label>
              <div className="flex items-center gap-1 flex-wrap">
                {(selectedPlan === 'SIMPLE'
                  ? ['D\'après ce qui précède, je confirme que ', 'En définitive, ', 'Au terme de cette réflexion, ', 'En somme, ', 'En conclusion, ']
                  : ['En définitive, ', 'En somme, ', 'Au terme de cette réflexion, ', 'Pour conclure, ', 'En conclusion, ']
                ).map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setConclBilan(c)}
                    className={`text-[11px] px-2.5 py-1 rounded-md border font-semibold transition cursor-pointer ${
                      conclBilan === c ? 'bg-rose-600 text-white border-rose-600 shadow-2xs' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {c.trim()}
                  </button>
                ))}
              </div>
            </div>

            {/* 2. Point de vue personnel argumenté */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-bold text-slate-800">
                  {selectedPlan === 'DIALECTIQUE'
                    ? '2. Synthèse & Prise de position personnelle nuancée (Langage simple)'
                    : '2. Réaffirmation ferme de votre point de vue (Sans nuance)'}
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => cycleDevConclBankChoice('conclPvd')}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-rose-600 text-white hover:bg-rose-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                    title="Cliquez pour obtenir une autre synthèse de conclusion"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Autre reformulation ({Math.min(devConclChoiceIdx.conclPvd, Math.max(0, devConclBanks.conclPvd.length - 1)) + 1}/{devConclBanks.conclPvd.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenDevConclBank((prev) => (prev === 'conclPvd' ? null : 'conclPvd'))}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-rose-50 text-rose-950 hover:bg-rose-100 border border-rose-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Voir les {devConclBanks.conclPvd.length} choix</span>
                    <ChevronDown className={`w-3 h-3 transition-transform ${openDevConclBank === 'conclPvd' ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {openDevConclBank === 'conclPvd' && (
                <div className="p-2.5 rounded-lg bg-rose-50/70 border border-rose-200 space-y-1.5">
                  <div className="text-[11px] font-bold text-rose-950">
                    Choisissez une synthèse personnelle parmi ces {devConclBanks.conclPvd.length} propositions :
                  </div>
                  {devConclBanks.conclPvd.map((opt, idx) => {
                    const isSelected = conclPointDeVue.trim() === opt.text.trim();
                    return (
                      <button
                        key={opt.label + idx}
                        type="button"
                        onClick={() => {
                          applyDevConclBankChoice('conclPvd', idx);
                          setOpenDevConclBank(null);
                        }}
                        className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                          isSelected
                            ? 'bg-rose-100 border-rose-500 text-rose-950'
                            : 'bg-white border-slate-200 text-slate-800 hover:border-rose-400 hover:bg-rose-50/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-rose-800">
                            Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                          </span>
                          {isSelected && <Check className="w-3.5 h-3.5 text-rose-700 shrink-0" />}
                        </div>
                        <p className="leading-relaxed font-medium">{opt.text}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={conclPointDeVue}
                onChange={(e) => setConclPointDeVue(e.target.value)}
                placeholder={
                  selectedPlan === 'DIALECTIQUE'
                    ? `Exemple : pour ma part, j'estime que ${subjectAnalysis.syntheseDialectique || "l'harmonie réside dans un juste équilibre entre ces deux exigences..."}`
                    : `Exemple : ${currentConclusionFerme}...`
                }
                className="w-full p-3 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-rose-600 focus:ring-2 focus:ring-rose-100 outline-none transition"
              />
            </div>

            {/* 3. Ouverture */}
            <div className="p-4 rounded-xl bg-white border border-slate-200 space-y-2 shadow-2xs">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <label className="text-xs font-bold text-amber-900">
                  3. Éventuelle Ouverture (Question ou perspective d'avenir)
                </label>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => cycleDevConclBankChoice('conclOuv')}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-amber-600 text-white hover:bg-amber-700 transition font-semibold flex items-center gap-1 cursor-pointer shadow-2xs"
                    title="Cliquez pour obtenir une autre phrase d'ouverture"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Autre reformulation ({Math.min(devConclChoiceIdx.conclOuv, Math.max(0, devConclBanks.conclOuv.length - 1)) + 1}/{devConclBanks.conclOuv.length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenDevConclBank((prev) => (prev === 'conclOuv' ? null : 'conclOuv'))}
                    className="text-[11px] px-2.5 py-1 rounded-md bg-amber-50 text-amber-950 hover:bg-amber-100 border border-amber-200 transition font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <span>Voir les {devConclBanks.conclOuv.length} choix</span>
                    <ChevronDown className={`w-3 h-3 transition-transform ${openDevConclBank === 'conclOuv' ? 'rotate-180' : ''}`} />
                  </button>
                </div>
              </div>

              {openDevConclBank === 'conclOuv' && (
                <div className="p-2.5 rounded-lg bg-amber-50/70 border border-amber-200 space-y-1.5">
                  <div className="text-[11px] font-bold text-amber-950">
                    Choisissez une ouverture parmi ces {devConclBanks.conclOuv.length} propositions :
                  </div>
                  {devConclBanks.conclOuv.map((opt, idx) => {
                    const isSelected = conclOuverture.trim() === opt.text.trim();
                    return (
                      <button
                        key={opt.label + idx}
                        type="button"
                        onClick={() => {
                          applyDevConclBankChoice('conclOuv', idx);
                          setOpenDevConclBank(null);
                        }}
                        className={`w-full text-left p-2 rounded-lg border text-xs transition cursor-pointer ${
                          isSelected
                            ? 'bg-amber-100 border-amber-500 text-amber-950'
                            : 'bg-white border-slate-200 text-slate-800 hover:border-amber-400 hover:bg-amber-50/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-[10px] font-bold uppercase tracking-wide text-amber-800">
                            Choix {idx + 1}{opt.label && !/^choix\s*\d+$/i.test(opt.label.trim()) ? ` • ${opt.label}` : ''}
                          </span>
                          {isSelected && <Check className="w-3.5 h-3.5 text-amber-700 shrink-0" />}
                        </div>
                        <p className="leading-relaxed font-medium">{opt.text}</p>
                      </button>
                    );
                  })}
                </div>
              )}

              <textarea
                rows={2}
                value={conclOuverture}
                onChange={(e) => setConclOuverture(e.target.value)}
                placeholder={`Exemple : Dès lors, ${subjectAnalysis.ouvertureDialectique || "comment préserver cet équilibre face aux mutations contemporaines ?"}`}
                className="w-full p-3 bg-slate-50/70 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-amber-600 focus:ring-2 focus:ring-amber-100 outline-none transition"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setCurrentStep('DEV_AXE2')}
                className="text-xs text-slate-500 hover:text-slate-800 font-semibold cursor-pointer"
              >
                ← Revenir au Dév. Axe 2
              </button>

              <button
                type="button"
                onClick={() => {
                  const rawPvd = conclPointDeVue.trim() || (selectedPlan === 'SIMPLE' ? currentConclusionFerme : (subjectAnalysis.syntheseDialectique || `il faut trouver un juste équilibre entre ces deux exigences`));
                  let prefix = conclBilan.trim();
                  let cleanPvd = rawPvd
                    .replace(/^d['’]après ce qui précède,?\s*/i, '')
                    .replace(/^je confirme tenacement (que\s*)?/i, '')
                    .replace(/^je confirme (que\s*)?/i, '')
                    .replace(/^que\s+/i, '')
                    .trim();

                  if (/que$/i.test(prefix)) {
                    cleanPvd = cleanPvd
                      .replace(/^(les arguments présentés confirment clairement que|je reste pleinement convaincu que|il ne fait aucun doute que|tout ce qui précède montre sans hésitation que|mon point de vue reste ferme\s*:\s*je suis persuadé que)\s+/i, '')
                      .trim();
                    prefix += ' ';
                  } else if (!prefix.endsWith(',') && !prefix.endsWith('.')) {
                    prefix += ', ';
                  } else {
                    prefix += ' ';
                  }

                  const endPunct = /[.!?]$/.test(cleanPvd) ? '' : '.';
                  const full = `${prefix}${cleanPvd}${endPunct} ${conclOuverture.trim()}`.replace(/\s+/g, ' ').trim();
                  handleApplyVariant(full, 'CONCL');
                }}
                className="px-5 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs flex items-center gap-2 transition cursor-pointer shadow-md"
              >
                <Check className="w-4 h-4 stroke-[3]" />
                <span>Valider la Conclusion & Finaliser</span>
              </button>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* ÉTAPE FINALE : SYNTHÈSE & RETOUR AU MANUSCRIT           */}
        {/* ======================================================== */}
        {currentStep === 'FINAL' && (
          <div className="space-y-4 animate-fade-in text-center py-8">
            <div className="w-14 h-14 rounded-full bg-emerald-100 border-2 border-emerald-300 text-emerald-700 flex items-center justify-center mx-auto mb-2 shadow-xs">
              <CheckCircle className="w-7 h-7" />
            </div>

            <h3 className="text-lg font-bold text-slate-900 font-outfit">
              Félicitations ! Votre production écrite est entièrement structurée
            </h3>
            <p className="text-xs text-slate-600 max-w-lg mx-auto font-medium">
              Toutes les étapes (Introduction en 4 étapes, Axe 1, Axe 2 et Conclusion) sont validées et transférées dans votre zone de rédaction manuscrite avec des arguments clairs, des explications simples et des exemples fidèles à chaque étape.
            </p>

            <div className="flex flex-wrap items-center justify-center gap-3 pt-4">
              <button
                type="button"
                onClick={onClose}
                className="px-6 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-2 transition cursor-pointer shadow-md"
              >
                <PenTool className="w-4 h-4" />
                <span>Poursuivre la rédaction / Relecture dans le manuscrit</span>
              </button>

              <button
                type="button"
                onClick={() => setCurrentStep('PLAN')}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-semibold flex items-center gap-2 transition cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Recommencer un nouveau cycle</span>
              </button>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* MODALE LUMINEUSE DES VARIANTES DE REFORMULATION (6 CHOIX) */}
        {/* ======================================================== */}
        {showReformulations && (
          <div className="mt-5 p-5 rounded-2xl bg-white border-2 border-amber-400 shadow-2xl animate-fade-in space-y-4 text-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-amber-100 flex items-center justify-center text-amber-700">
                  <PenTool className="w-4 h-4 text-amber-600" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-slate-900 font-outfit">
                    Choisissez votre Variante de Reformulation (6 choix • Série {reformulationBatch + 1}/3)
                  </h4>
                  <p className="text-[11px] text-slate-500">
                    Cliquez sur « Autres reformulations » ou changez de série pour découvrir 6 formulations complètes différentes adaptées à votre sujet.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {[0, 1, 2].map((bIdx) => (
                  <button
                    key={bIdx}
                    type="button"
                    disabled={isLoadingReformulations}
                    onClick={() => reformulationStep && void generateTwoVariants(reformulationStep, bIdx)}
                    className={`text-[11px] px-2.5 py-1 rounded-md border font-semibold transition cursor-pointer disabled:opacity-50 ${
                      reformulationBatch === bIdx
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-50 text-slate-700 border-slate-300 hover:bg-slate-100'
                    }`}
                  >
                    Série {bIdx + 1}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={isLoadingReformulations}
                  onClick={() =>
                    reformulationStep &&
                    void generateTwoVariants(reformulationStep, (reformulationBatch + 1) % 3)
                  }
                  className="text-[11px] px-2.5 py-1 rounded-md bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-bold flex items-center gap-1 transition cursor-pointer shadow-2xs"
                >
                  <RotateCcw className={`w-3 h-3 ${isLoadingReformulations ? 'animate-spin' : ''}`} />
                  <span>Autres reformulations</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowReformulations(false)}
                  className="text-xs text-slate-500 hover:text-slate-800 font-bold p-1 rounded-md hover:bg-slate-100 cursor-pointer"
                >
                  ✕ Fermer
                </button>
              </div>
            </div>

            {isLoadingReformulations ? (
              <div className="py-10 flex flex-col items-center justify-center gap-3 text-center">
                <RefreshCw className="w-6 h-6 text-amber-600 animate-spin" />
                <div>
                  <p className="text-sm font-bold text-slate-800">
                    Rédaction de 6 propositions sur mesure pour votre sujet...
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Adaptation au plan choisi, à l'œuvre et à votre brouillon en cours.
                  </p>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* VARIANTE A */}
                <div
                  onClick={() => setSelectedVariante('A')}
                  className={`p-4 rounded-xl border-2 transition cursor-pointer ${
                    selectedVariante === 'A'
                      ? 'border-blue-500 bg-blue-50 shadow-md ring-2 ring-blue-400/40'
                      : 'border-slate-200 bg-slate-50/60 hover:border-blue-300 hover:bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="text-xs font-bold text-blue-900 flex items-center gap-1.5 leading-snug">
                      <span className="w-2.5 h-2.5 rounded-full bg-blue-600 shrink-0"></span>
                      <span>{varianteMeta.titleA}</span>
                    </span>
                    {selectedVariante === 'A' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-600 text-white shrink-0">Choisie</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-800 leading-relaxed font-newsreader italic mb-3">
                    « {varianteA} »
                  </p>
                  <div className="text-[10px] text-slate-500 font-medium">
                    {varianteMeta.descA}
                  </div>
                </div>

                {/* VARIANTE B */}
                <div
                  onClick={() => setSelectedVariante('B')}
                  className={`p-4 rounded-xl border-2 transition cursor-pointer ${
                    selectedVariante === 'B'
                      ? 'border-amber-500 bg-amber-50 shadow-md ring-2 ring-amber-400/40'
                      : 'border-slate-200 bg-slate-50/60 hover:border-amber-300 hover:bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="text-xs font-bold text-amber-950 flex items-center gap-1.5 leading-snug">
                      <span className="w-2.5 h-2.5 rounded-full bg-amber-500 shrink-0"></span>
                      <span>{varianteMeta.titleB}</span>
                    </span>
                    {selectedVariante === 'B' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-500 text-slate-950 shrink-0">Choisie</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-800 leading-relaxed font-newsreader italic mb-3">
                    « {varianteB} »
                  </p>
                  <div className="text-[10px] text-slate-500 font-medium">
                    {varianteMeta.descB}
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowReformulations(false)}
                className="text-xs text-slate-500 hover:text-slate-800 font-semibold cursor-pointer"
              >
                Garder mon texte tel quel
              </button>

              <button
                type="button"
                disabled={!selectedVariante || isLoadingReformulations}
                onClick={() => {
                  const activeStep = reformulationStep || currentStep;
                  if (selectedVariante === 'A') handleApplyVariant(varianteA, activeStep);
                  else if (selectedVariante === 'B') handleApplyVariant(varianteB, activeStep);
                }}
                className="px-5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition cursor-pointer shadow-md"
              >
                <Check className="w-4 h-4 stroke-[3]" />
                <span>Valider cette variante et l'insérer dans le manuscrit</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
