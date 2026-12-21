import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Check,
  Crop,
  Image as ImageIcon,
  Maximize2,
  RotateCcw,
  RotateCw,
  ScanLine,
  Upload,
  X,
  AlertCircle,
} from 'lucide-react';
import type { GradingBareme } from '../types/bareme';

interface CropRect {
  x: number; // 0..1
  y: number; // 0..1
  width: number; // 0..1
  height: number; // 0..1
}

type DragHandle =
  | 'move'
  | 'nw'
  | 'ne'
  | 'sw'
  | 'se'
  | 'n'
  | 's'
  | 'e'
  | 'w';

interface SubjectScannerModalProps {
  isOpen: boolean;
  mode?: 'subject' | 'essay';
  hasExistingText?: boolean;
  targetLabel?: string;
  getAuthHeaders: () => Record<string, string>;
  onClose: () => void;
  onTextExtracted: (
    extractedText: string,
    insertMode?: 'replace' | 'append',
    extractedBareme?: GradingBareme | null
  ) => void;
  onSessionExpired?: (message?: string) => void;
}

const MIN_CROP_SIZE = 0.08;
const DEFAULT_CROP: CropRect = { x: 0.05, y: 0.1, width: 0.9, height: 0.8 };

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

async function renderOrientedImage(
  sourceUrl: string,
  rotationDeg: number,
  maxDimension = 2000
): Promise<{ dataUrl: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const normalizedRot = ((rotationDeg % 360) + 360) % 360;
      const swapAxes = normalizedRot === 90 || normalizedRot === 270;
      const rawW = swapAxes ? img.naturalHeight : img.naturalWidth;
      const rawH = swapAxes ? img.naturalWidth : img.naturalHeight;

      const scale = Math.min(1, maxDimension / Math.max(rawW, rawH));
      const outW = Math.max(1, Math.round(rawW * scale));
      const outH = Math.max(1, Math.round(rawH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Impossible de préparer le canevas de rognage.'));
        return;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.translate(outW / 2, outH / 2);
      ctx.rotate((normalizedRot * Math.PI) / 180);

      const drawW = Math.round(img.naturalWidth * scale);
      const drawH = Math.round(img.naturalHeight * scale);
      ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);

      resolve({
        dataUrl: canvas.toDataURL('image/jpeg', 0.92),
        width: outW,
        height: outH,
      });
    };
    img.onerror = () => reject(new Error("Impossible de lire le fichier image sélectionné."));
    img.src = sourceUrl;
  });
}

async function cropImageToJpeg(
  orientedDataUrl: string,
  crop: CropRect,
  maxOutputDimension = 1600,
  jpegQuality = 0.88
): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const sx = Math.max(0, Math.round(crop.x * img.naturalWidth));
      const sy = Math.max(0, Math.round(crop.y * img.naturalHeight));
      const sw = Math.max(10, Math.min(img.naturalWidth - sx, Math.round(crop.width * img.naturalWidth)));
      const sh = Math.max(10, Math.min(img.naturalHeight - sy, Math.round(crop.height * img.naturalHeight)));

      const scale = Math.min(1, maxOutputDimension / Math.max(sw, sh));
      const targetW = Math.max(1, Math.round(sw * scale));
      const targetH = Math.max(1, Math.round(sh * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Impossible de rogner l’image.'));
        return;
      }

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);

      resolve(canvas.toDataURL('image/jpeg', jpegQuality));
    };
    img.onerror = () => reject(new Error('Erreur lors de la préparation de la zone rognée.'));
    img.src = orientedDataUrl;
  });
}

export const SubjectScannerModal: React.FC<SubjectScannerModalProps> = ({
  isOpen,
  mode = 'subject',
  hasExistingText = false,
  targetLabel = 'Consigne du Sujet',
  getAuthHeaders,
  onClose,
  onTextExtracted,
  onSessionExpired,
}) => {
  const isEssayMode = mode === 'essay';
  const [sourceImageUrl, setSourceImageUrl] = useState<string | null>(null);
  const [orientedImageUrl, setOrientedImageUrl] = useState<string | null>(null);
  const [rotation, setRotation] = useState<number>(0);
  const [crop, setCrop] = useState<CropRect>(DEFAULT_CROP);
  const [insertMode, setInsertMode] = useState<'append' | 'replace'>('append');
  const [isPreparingImage, setIsPreparingImage] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const imageStageRef = useRef<HTMLDivElement | null>(null);

  const dragStateRef = useRef<{
    handle: DragHandle;
    startClientX: number;
    startClientY: number;
    startCrop: CropRect;
    stageWidth: number;
    stageHeight: number;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) {
      if (sourceImageUrl && sourceImageUrl.startsWith('blob:')) {
        URL.revokeObjectURL(sourceImageUrl);
      }
      setSourceImageUrl(null);
      setOrientedImageUrl(null);
      setRotation(0);
      setCrop(DEFAULT_CROP);
      setInsertMode('append');
      setIsPreparingImage(false);
      setIsScanning(false);
      setErrorMessage(null);
    } else {
      setInsertMode(hasExistingText ? 'append' : 'replace');
    }
  }, [isOpen, hasExistingText]);

  useEffect(() => {
    return () => {
      if (sourceImageUrl && sourceImageUrl.startsWith('blob:')) {
        URL.revokeObjectURL(sourceImageUrl);
      }
    };
  }, [sourceImageUrl]);

  useEffect(() => {
    if (!sourceImageUrl) return;
    let cancelled = false;
    setIsPreparingImage(true);
    setErrorMessage(null);

    renderOrientedImage(sourceImageUrl, rotation, 2000)
      .then(({ dataUrl }) => {
        if (cancelled) return;
        setOrientedImageUrl(dataUrl);
        setCrop(DEFAULT_CROP);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMessage(err?.message || 'Impossible de charger cette photo.');
      })
      .finally(() => {
        if (!cancelled) setIsPreparingImage(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sourceImageUrl, rotation]);

  if (!isOpen) return null;

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setErrorMessage('Veuillez sélectionner une image valide (photo JPG, PNG ou WebP).');
      return;
    }

    if (sourceImageUrl && sourceImageUrl.startsWith('blob:')) {
      URL.revokeObjectURL(sourceImageUrl);
    }

    const objectUrl = URL.createObjectURL(file);
    setErrorMessage(null);
    setRotation(0);
    setSourceImageUrl(objectUrl);
  };

  const handlePointerDown = (handle: DragHandle) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (!imageStageRef.current || isScanning) return;
    e.preventDefault();
    e.stopPropagation();

    const rect = imageStageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignorer si le pointeur n'est pas capturable
    }

    dragStateRef.current = {
      handle,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCrop: { ...crop },
      stageWidth: rect.width,
      stageHeight: rect.height,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag) return;
    e.preventDefault();

    const dx = (e.clientX - drag.startClientX) / drag.stageWidth;
    const dy = (e.clientY - drag.startClientY) / drag.stageHeight;
    const s = drag.startCrop;
    const right = s.x + s.width;
    const bottom = s.y + s.height;

    let next: CropRect = { ...s };

    switch (drag.handle) {
      case 'move': {
        next.x = clamp(s.x + dx, 0, 1 - s.width);
        next.y = clamp(s.y + dy, 0, 1 - s.height);
        break;
      }
      case 'n': {
        const newY = clamp(s.y + dy, 0, bottom - MIN_CROP_SIZE);
        next.y = newY;
        next.height = bottom - newY;
        break;
      }
      case 's': {
        const newBottom = clamp(bottom + dy, s.y + MIN_CROP_SIZE, 1);
        next.height = newBottom - s.y;
        break;
      }
      case 'w': {
        const newX = clamp(s.x + dx, 0, right - MIN_CROP_SIZE);
        next.x = newX;
        next.width = right - newX;
        break;
      }
      case 'e': {
        const newRight = clamp(right + dx, s.x + MIN_CROP_SIZE, 1);
        next.width = newRight - s.x;
        break;
      }
      case 'nw': {
        const newX = clamp(s.x + dx, 0, right - MIN_CROP_SIZE);
        const newY = clamp(s.y + dy, 0, bottom - MIN_CROP_SIZE);
        next.x = newX;
        next.y = newY;
        next.width = right - newX;
        next.height = bottom - newY;
        break;
      }
      case 'ne': {
        const newRight = clamp(right + dx, s.x + MIN_CROP_SIZE, 1);
        const newY = clamp(s.y + dy, 0, bottom - MIN_CROP_SIZE);
        next.y = newY;
        next.width = newRight - s.x;
        next.height = bottom - newY;
        break;
      }
      case 'sw': {
        const newX = clamp(s.x + dx, 0, right - MIN_CROP_SIZE);
        const newBottom = clamp(bottom + dy, s.y + MIN_CROP_SIZE, 1);
        next.x = newX;
        next.width = right - newX;
        next.height = newBottom - s.y;
        break;
      }
      case 'se': {
        const newRight = clamp(right + dx, s.x + MIN_CROP_SIZE, 1);
        const newBottom = clamp(bottom + dy, s.y + MIN_CROP_SIZE, 1);
        next.width = newRight - s.x;
        next.height = newBottom - s.y;
        break;
      }
    }

    setCrop(next);
  };

  const handlePointerUp = () => {
    dragStateRef.current = null;
  };

  const handleExtractFromCrop = async () => {
    if (!orientedImageUrl || isScanning) return;
    setIsScanning(true);
    setErrorMessage(null);

    try {
      const croppedDataUrl = await cropImageToJpeg(
        orientedImageUrl,
        crop,
        isEssayMode ? 1900 : 1600,
        isEssayMode ? 0.9 : 0.88
      );
      const res = await fetch('/api/scan-subject', {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          imageBase64: croppedDataUrl,
          mimeType: 'image/jpeg',
          scanMode: mode,
        }),
      });

      if (res.status === 401) {
        const errData = await res.json().catch(() => ({}));
        onClose();
        if (onSessionExpired) {
          onSessionExpired(
            errData?.error ||
              "Le mot de passe d'accès a été modifié par la direction. Veuillez saisir le nouveau mot de passe."
          );
        }
        return;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.text) {
        setErrorMessage(
          data?.error ||
            (isEssayMode
              ? 'Impossible de lire votre écriture dans la zone sélectionnée. Ajustez les bornes autour de votre copie (ou rapprochez la photo) puis réessayez.'
              : 'Impossible de lire le texte dans la zone sélectionnée. Ajustez les bornes autour du sujet puis réessayez.')
        );
        return;
      }

      const resolvedInsertMode: 'append' | 'replace' =
        isEssayMode && hasExistingText ? insertMode : 'replace';
      const detectedBareme: GradingBareme | null =
        !isEssayMode && data?.bareme && Array.isArray(data.bareme.criteria) && data.bareme.criteria.length > 0
          ? data.bareme
          : null;
      onTextExtracted(String(data.text).trim(), resolvedInsertMode, detectedBareme);
      onClose();
    } catch {
      setErrorMessage('Erreur de connexion lors de la lecture de la photo. Veuillez réessayer.');
    } finally {
      setIsScanning(false);
    }
  };

  const handleResetPhoto = () => {
    if (sourceImageUrl && sourceImageUrl.startsWith('blob:')) {
      URL.revokeObjectURL(sourceImageUrl);
    }
    setSourceImageUrl(null);
    setOrientedImageUrl(null);
    setRotation(0);
    setCrop(DEFAULT_CROP);
    setErrorMessage(null);
  };

  return (
    <div className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-xs flex items-center justify-center p-2.5 sm:p-5">
      <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[94vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden">
        {/* En-tête */}
        <div className="px-4 sm:px-5 py-3.5 bg-gradient-to-r from-[#0b1528] via-slate-900 to-[#1e293b] text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-teal-500/20 border border-teal-400/40 flex items-center justify-center shrink-0">
              <ScanLine className="w-5 h-5 text-teal-300" />
            </div>
            <div className="min-w-0">
              <h3 className="font-outfit font-bold text-sm sm:text-base leading-tight truncate">
                {isEssayMode ? 'Scanner ma copie manuscrite' : 'Scanner un sujet papier'}
              </h3>
              <p className="text-[11px] text-slate-300 truncate">
                {isEssayMode
                  ? `Insertion fidèle dans « ${targetLabel} » après rognage`
                  : `Insertion automatique dans « ${targetLabel} » après rognage`}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isScanning}
            onClick={onClose}
            className="text-slate-300 hover:text-white p-1.5 rounded-lg hover:bg-white/10 transition cursor-pointer disabled:opacity-40"
            title="Fermer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Inputs cachés pour Caméra & Galerie */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={handleFileSelected}
          className="hidden"
        />
        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*"
          onChange={handleFileSelected}
          className="hidden"
        />

        {/* Corps */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {!sourceImageUrl ? (
            /* ÉTAPE 1 : PRENDRE UNE PHOTO OU IMPORTER */
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-teal-50 border border-teal-200 text-xs text-teal-950 leading-relaxed">
                <p className="font-bold text-teal-900 mb-1 flex items-center gap-1.5">
                  <Crop className="w-4 h-4 text-teal-700 shrink-0" />
                  <span>Comment ça marche (2 étapes rapides) :</span>
                </p>
                <ol className="list-decimal list-inside space-y-1 text-teal-900/90">
                  {isEssayMode ? (
                    <>
                      <li>Prenez votre feuille manuscrite en photo (page par page si votre rédaction fait plusieurs pages) ou choisissez une image de votre galerie.</li>
                      <li>Déplacez les <strong>bornes de rognage</strong> pour encadrer votre texte : il s&apos;insère fidèlement (en gardant vos paragraphes et sans corriger vos fautes) pour une évaluation exacte.</li>
                    </>
                  ) : (
                    <>
                      <li>Prenez la feuille d&apos;examen en photo ou choisissez une image de votre galerie.</li>
                      <li>Déplacez les <strong>bornes de rognage</strong> pour encadrer uniquement le sujet, puis lancez le scan : le texte s&apos;insère automatiquement.</li>
                    </>
                  )}
                </ol>
              </div>

              {isEssayMode && hasExistingText && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                  <p className="text-xs font-bold text-slate-800">
                    Votre zone de rédaction contient déjà du texte :
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setInsertMode('append')}
                      className={`px-3 py-2 rounded-lg text-xs font-bold border transition text-left cursor-pointer ${
                        insertMode === 'append'
                          ? 'bg-teal-600 text-white border-teal-700 shadow-2xs'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      + Ajouter à la suite (page suivante)
                    </button>
                    <button
                      type="button"
                      onClick={() => setInsertMode('replace')}
                      className={`px-3 py-2 rounded-lg text-xs font-bold border transition text-left cursor-pointer ${
                        insertMode === 'replace'
                          ? 'bg-slate-900 text-white border-slate-900 shadow-2xs'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      Remplacer le texte actuel
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  className="group p-6 rounded-2xl border-2 border-dashed border-teal-400 bg-teal-50/50 hover:bg-teal-50 hover:border-teal-600 transition flex flex-col items-center justify-center text-center gap-3 cursor-pointer shadow-2xs active:scale-[0.99]"
                >
                  <div className="w-14 h-14 rounded-2xl bg-teal-600 text-white flex items-center justify-center shadow-md group-hover:scale-105 transition">
                    <Camera className="w-7 h-7" />
                  </div>
                  <div>
                    <span className="block font-outfit font-extrabold text-sm text-slate-900">
                      Prendre une photo
                    </span>
                    <span className="block text-xs text-slate-600 mt-0.5">
                      Ouvrir la caméra du téléphone
                    </span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => galleryInputRef.current?.click()}
                  className="group p-6 rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50 hover:bg-slate-100/80 hover:border-slate-500 transition flex flex-col items-center justify-center text-center gap-3 cursor-pointer shadow-2xs active:scale-[0.99]"
                >
                  <div className="w-14 h-14 rounded-2xl bg-[#0b1528] text-white flex items-center justify-center shadow-md group-hover:scale-105 transition">
                    <ImageIcon className="w-7 h-7" />
                  </div>
                  <div>
                    <span className="block font-outfit font-extrabold text-sm text-slate-900">
                      Choisir une image
                    </span>
                    <span className="block text-xs text-slate-600 mt-0.5">
                      Galerie photo ou fichier sur PC
                    </span>
                  </div>
                </button>
              </div>
            </div>
          ) : (
            /* ÉTAPE 2 : ROGNAGE & BORNES AJUSTABLES */
            <div className="space-y-3">
              {/* Barre d'outils d'ajustement */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-100 border border-slate-200 px-3 py-2 rounded-xl">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
                  <Crop className="w-4 h-4 text-teal-600 shrink-0" />
                  <span>
                    {isEssayMode
                      ? 'Ajustez les coins et les bords sur votre rédaction'
                      : 'Ajustez les coins et les bords sur le sujet'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isScanning || isPreparingImage}
                    onClick={() => setRotation((r) => (r - 90 + 360) % 360)}
                    className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-300 text-slate-800 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title="Pivoter à gauche (90°)"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">-90°</span>
                  </button>
                  <button
                    type="button"
                    disabled={isScanning || isPreparingImage}
                    onClick={() => setRotation((r) => (r + 90) % 360)}
                    className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-300 text-slate-800 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title="Pivoter à droite (90°)"
                  >
                    <RotateCw className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">+90°</span>
                  </button>
                  <button
                    type="button"
                    disabled={isScanning || isPreparingImage}
                    onClick={() => setCrop({ x: 0, y: 0, width: 1, height: 1 })}
                    className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-50 border border-slate-300 text-slate-800 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title="Sélectionner toute la photo"
                  >
                    <Maximize2 className="w-3.5 h-3.5" />
                    <span>Tout</span>
                  </button>
                  <button
                    type="button"
                    disabled={isScanning}
                    onClick={handleResetPhoto}
                    className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-rose-50 border border-slate-300 hover:border-rose-300 text-slate-700 hover:text-rose-700 text-xs font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title="Choisir une autre photo"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Autre photo</span>
                  </button>
                </div>
              </div>

              {/* Zone interactive de rognage */}
              <div className="relative bg-slate-950 rounded-xl p-2 sm:p-3 flex items-center justify-center min-h-[260px] max-h-[54vh] overflow-hidden select-none">
                {isPreparingImage || !orientedImageUrl ? (
                  <div className="flex flex-col items-center gap-2 py-12 text-slate-300 text-xs font-semibold">
                    <span className="w-7 h-7 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
                    <span>Préparation de l&apos;image...</span>
                  </div>
                ) : (
                  <div
                    ref={imageStageRef}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerUp}
                    className="relative inline-block max-w-full max-h-[50vh] touch-none select-none"
                  >
                    <img
                      src={orientedImageUrl}
                      alt="Aperçu du sujet à rogner"
                      draggable={false}
                      className="block max-w-full max-h-[50vh] w-auto h-auto object-contain pointer-events-none select-none rounded"
                    />

                    {/* 4 volets sombres autour de la zone sélectionnée */}
                    <div
                      className="absolute left-0 right-0 top-0 bg-slate-950/65 pointer-events-none"
                      style={{ height: `${crop.y * 100}%` }}
                    />
                    <div
                      className="absolute left-0 right-0 bottom-0 bg-slate-950/65 pointer-events-none"
                      style={{ height: `${(1 - crop.y - crop.height) * 100}%` }}
                    />
                    <div
                      className="absolute left-0 bg-slate-950/65 pointer-events-none"
                      style={{
                        top: `${crop.y * 100}%`,
                        height: `${crop.height * 100}%`,
                        width: `${crop.x * 100}%`,
                      }}
                    />
                    <div
                      className="absolute right-0 bg-slate-950/65 pointer-events-none"
                      style={{
                        top: `${crop.y * 100}%`,
                        height: `${crop.height * 100}%`,
                        width: `${(1 - crop.x - crop.width) * 100}%`,
                      }}
                    />

                    {/* Cadre de rognage déplaçable + 8 poignées (4 coins + 4 bords) */}
                    <div
                      onPointerDown={handlePointerDown('move')}
                      className="absolute border-2 border-amber-400 shadow-[0_0_0_1px_rgba(0,0,0,0.45)] cursor-move touch-none"
                      style={{
                        left: `${crop.x * 100}%`,
                        top: `${crop.y * 100}%`,
                        width: `${crop.width * 100}%`,
                        height: `${crop.height * 100}%`,
                      }}
                    >
                      {/* Grille de repère discrète */}
                      <div className="absolute inset-0 pointer-events-none">
                        <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/30" />
                        <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/30" />
                        <div className="absolute top-1/3 left-0 right-0 h-px bg-white/30" />
                        <div className="absolute top-2/3 left-0 right-0 h-px bg-white/30" />
                      </div>

                      {/* Poignées des 4 coins (grandes zones tactiles pour mobile) */}
                      <div
                        onPointerDown={handlePointerDown('nw')}
                        className="absolute -left-3 -top-3 w-7 h-7 flex items-center justify-center cursor-nwse-resize touch-none"
                        title="Ajuster le coin haut-gauche"
                      >
                        <span className="w-4 h-4 rounded-full bg-amber-400 border-2 border-slate-950 shadow-md" />
                      </div>
                      <div
                        onPointerDown={handlePointerDown('ne')}
                        className="absolute -right-3 -top-3 w-7 h-7 flex items-center justify-center cursor-nesw-resize touch-none"
                        title="Ajuster le coin haut-droit"
                      >
                        <span className="w-4 h-4 rounded-full bg-amber-400 border-2 border-slate-950 shadow-md" />
                      </div>
                      <div
                        onPointerDown={handlePointerDown('sw')}
                        className="absolute -left-3 -bottom-3 w-7 h-7 flex items-center justify-center cursor-nesw-resize touch-none"
                        title="Ajuster le coin bas-gauche"
                      >
                        <span className="w-4 h-4 rounded-full bg-amber-400 border-2 border-slate-950 shadow-md" />
                      </div>
                      <div
                        onPointerDown={handlePointerDown('se')}
                        className="absolute -right-3 -bottom-3 w-7 h-7 flex items-center justify-center cursor-nwse-resize touch-none"
                        title="Ajuster le coin bas-droit"
                      >
                        <span className="w-4 h-4 rounded-full bg-amber-400 border-2 border-slate-950 shadow-md" />
                      </div>

                      {/* Poignées des 4 bords (haut, bas, gauche, droite) */}
                      <div
                        onPointerDown={handlePointerDown('n')}
                        className="absolute left-1/2 -translate-x-1/2 -top-2.5 w-12 h-5 flex items-center justify-center cursor-ns-resize touch-none"
                        title="Ajuster la borne supérieure"
                      >
                        <span className="w-8 h-1.5 rounded-full bg-amber-400 border border-slate-950 shadow" />
                      </div>
                      <div
                        onPointerDown={handlePointerDown('s')}
                        className="absolute left-1/2 -translate-x-1/2 -bottom-2.5 w-12 h-5 flex items-center justify-center cursor-ns-resize touch-none"
                        title="Ajuster la borne inférieure"
                      >
                        <span className="w-8 h-1.5 rounded-full bg-amber-400 border border-slate-950 shadow" />
                      </div>
                      <div
                        onPointerDown={handlePointerDown('w')}
                        className="absolute top-1/2 -translate-y-1/2 -left-2.5 w-5 h-12 flex items-center justify-center cursor-ew-resize touch-none"
                        title="Ajuster la borne gauche"
                      >
                        <span className="h-8 w-1.5 rounded-full bg-amber-400 border border-slate-950 shadow" />
                      </div>
                      <div
                        onPointerDown={handlePointerDown('e')}
                        className="absolute top-1/2 -translate-y-1/2 -right-2.5 w-5 h-12 flex items-center justify-center cursor-ew-resize touch-none"
                        title="Ajuster la borne droite"
                      >
                        <span className="h-8 w-1.5 rounded-full bg-amber-400 border border-slate-950 shadow" />
                      </div>
                    </div>
                  </div>
                )}

                {isScanning && (
                  <div className="absolute inset-0 bg-slate-950/75 backdrop-blur-[2px] flex flex-col items-center justify-center gap-3 text-white p-4 text-center z-20">
                    <span className="w-9 h-9 border-3 border-teal-400 border-t-transparent rounded-full animate-spin" />
                    <div>
                      <p className="font-outfit font-bold text-sm">
                        {isEssayMode
                          ? 'Lecture fidèle de votre copie manuscrite...'
                          : 'Lecture du texte de la zone rognée...'}
                      </p>
                      <p className="text-xs text-slate-300 mt-1">
                        {isEssayMode
                          ? 'Votre rédaction va s’insérer automatiquement dans un instant.'
                          : 'Le sujet va s’insérer automatiquement dans un instant.'}
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {isEssayMode && hasExistingText && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                  <span className="font-bold text-slate-700">Mode d&apos;insertion :</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isScanning}
                      onClick={() => setInsertMode('append')}
                      className={`px-2.5 py-1 rounded-lg font-bold border transition cursor-pointer ${
                        insertMode === 'append'
                          ? 'bg-teal-600 text-white border-teal-700'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      Ajouter à la suite
                    </button>
                    <button
                      type="button"
                      disabled={isScanning}
                      onClick={() => setInsertMode('replace')}
                      className={`px-2.5 py-1 rounded-lg font-bold border transition cursor-pointer ${
                        insertMode === 'replace'
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      Remplacer
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {errorMessage && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        {/* Pied de page */}
        <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2.5 shrink-0">
          <button
            type="button"
            disabled={isScanning}
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 transition cursor-pointer disabled:opacity-40"
          >
            Annuler
          </button>

          {sourceImageUrl && (
            <button
              type="button"
              disabled={isScanning || isPreparingImage || !orientedImageUrl}
              onClick={handleExtractFromCrop}
              className="px-5 py-2.5 rounded-xl text-xs sm:text-sm font-extrabold bg-gradient-to-r from-teal-600 to-cyan-600 hover:from-teal-500 hover:to-cyan-500 text-white shadow-md transition flex items-center gap-2 cursor-pointer disabled:opacity-50 active:scale-[0.99]"
            >
              {isScanning ? (
                <>
                  <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span>Extraction en cours...</span>
                </>
              ) : (
                <>
                  <Check className="w-4 h-4 stroke-[3]" />
                  <span>
                    {isEssayMode
                      ? hasExistingText && insertMode === 'append'
                        ? 'Scanner et ajouter à la suite'
                        : 'Scanner et insérer ma copie'
                      : 'Scanner et insérer le sujet'}
                  </span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
