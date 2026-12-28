// SPDX-License-Identifier: GPL-2.0-only
/*
 * video-processor.js - Video upload & resilient frame-extraction pipeline for Gemini deck generation
 */

import { t } from './i18n.js';

export const VIDEO_EXTENSIONS = new Set([
    'mp4', 'webm', 'mov', 'mkv', 'avi', 'mpeg', 'mpg', 'm4v', '3gp', 'ogv'
]);

const VIDEO_MIME_MAP = {
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    avi: 'video/avi',
    mpeg: 'video/mpeg',
    mpg: 'video/mpeg',
    '3gp': 'video/3gpp',
    ogv: 'video/ogg'
};

// Videos <= 15 MB can be safely sent as inlineData (~20 MB base64 JSON payload).
const MAX_INLINE_VIDEO_BYTES = 15 * 1024 * 1024;
const MAX_FALLBACK_KEYFRAMES = 16;

function getExt(filename) {
    const parts = String(filename || '').toLowerCase().split('.');
    return parts.length > 1 ? parts.pop() : '';
}

function formatSizeShort(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Checks whether a File object is a supported video file.
 * @param {File} file
 * @returns {boolean}
 */
export function isVideoFile(file) {
    if (!file) return false;
    if (typeof file.type === 'string' && file.type.toLowerCase().startsWith('video/')) {
        return true;
    }
    return VIDEO_EXTENSIONS.has(getExt(file.name));
}

/**
 * Infers a Gemini-compatible video MIME type from File metadata.
 * @param {File} file
 * @returns {string}
 */
export function inferVideoMimeType(file) {
    if (file?.type && file.type.toLowerCase().startsWith('video/')) {
        return file.type;
    }
    const ext = getExt(file?.name);
    return VIDEO_MIME_MAP[ext] || 'video/mp4';
}

function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
            const result = String(reader.result || '');
            const commaIdx = result.indexOf(',');
            resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
        };
        reader.onerror = () => reject(new Error('Falha ao ler arquivo de vídeo.'));
        reader.readAsDataURL(file);
    });
}

/**
 * Uploads a video binary directly to the Cloudflare Worker `/api/ai/upload-media`
 * endpoint, which streams it to Google Gemini Files API and waits until ACTIVE.
 */
async function uploadVideoToBackendMediaEndpoint(file, mimeType, { backendUrl, authToken, turnstileToken }) {
    const headers = {
        'Content-Type': mimeType,
        'X-File-Name': encodeURIComponent(file.name || 'video.mp4')
    };
    if (authToken) {
        headers['Authorization'] = `Bearer ${authToken}`;
    } else if (turnstileToken) {
        headers['X-Turnstile-Token'] = turnstileToken;
    }

    const res = await fetch(`${backendUrl}/api/ai/upload-media`, {
        method: 'POST',
        headers,
        body: file
    });

    if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || `Upload media failed (${res.status})`);
    }

    const data = await res.json();
    if (!data?.fileUri) {
        throw new Error('Resposta inválida do serviço de upload de vídeo.');
    }

    return {
        fileData: {
            fileUri: data.fileUri,
            mimeType: data.mimeType || mimeType
        }
    };
}

/**
 * Resilient client-side fallback: extracts evenly-spaced compressed JPEG keyframes
 * from the video using HTMLVideoElement + Canvas so large videos still produce rich decks
 * even if the Gemini Files API upload is unavailable.
 */
async function extractVideoKeyframesAsParts(file, maxFrames = MAX_FALLBACK_KEYFRAMES) {
    if (typeof document === 'undefined' || typeof URL === 'undefined') {
        throw new Error('Ambiente sem suporte a extração de quadros de vídeo.');
    }

    if (!(file instanceof Blob)) {
        throw new Error('Arquivo de vídeo inválido.');
    }

    const objectUrl = URL.createObjectURL(file);
    if (typeof objectUrl !== 'string' || !objectUrl.startsWith('blob:')) {
        throw new Error('Falha ao criar URL local para o vídeo.');
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = objectUrl;

    try {
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Timeout carregando metadados do vídeo')), 15000);
            video.onloadedmetadata = () => {
                clearTimeout(timeout);
                resolve();
            };
            video.onerror = () => {
                clearTimeout(timeout);
                reject(new Error('Não foi possível decodificar este formato de vídeo no navegador.'));
            };
        });

        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        const srcW = video.videoWidth || 640;
        const srcH = video.videoHeight || 360;
        const scale = Math.min(1, 960 / Math.max(srcW, srcH));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(srcW * scale));
        canvas.height = Math.max(1, Math.round(srcH * scale));
        const ctx = canvas.getContext('2d');

        const frameCount = duration > 0
            ? Math.min(maxFrames, Math.max(4, Math.ceil(duration / 15)))
            : 4;

        const parts = [{
            text: `[Vídeo anexado: "${file.name}" | Duração: ${Math.round(duration)}s | Quadros-chave extraídos cronologicamente para geração de flashcards]`
        }];

        for (let i = 0; i < frameCount; i++) {
            const targetTime = duration > 0
                ? Math.min(Math.max(0.1, (duration * (i + 0.5)) / frameCount), Math.max(0.1, duration - 0.1))
                : 0;

            await new Promise((resolve) => {
                const seekTimeout = setTimeout(resolve, 4000);
                video.onseeked = () => {
                    clearTimeout(seekTimeout);
                    resolve();
                };
                try {
                    video.currentTime = targetTime;
                } catch (_) {
                    clearTimeout(seekTimeout);
                    resolve();
                }
            });

            if (ctx) {
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
                const commaIdx = dataUrl.indexOf(',');
                if (commaIdx >= 0) {
                    parts.push({
                        inlineData: {
                            data: dataUrl.slice(commaIdx + 1),
                            mimeType: 'image/jpeg'
                        }
                    });
                }
            }
        }

        return parts;
    } finally {
        URL.revokeObjectURL(objectUrl);
        video.removeAttribute('src');
        video.load();
    }
}

/**
 * Processes a video File into an array of Gemini content parts.
 * - <= 15 MB: sends full video natively as inlineData (preserves audio + visuals).
 * - > 15 MB: uploads via `/api/ai/upload-media` (Gemini Files API, preserves audio + visuals),
 *   with automatic fallback to client-side keyframe extraction if Files API is unavailable.
 * @param {File} file
 * @param {{ backendUrl: string, authToken?: string|null, turnstileToken?: string, onStatus?: (msg: string) => void }} opts
 * @returns {Promise<Array<Object>>}
 */
export async function processVideoForGemini(file, { backendUrl, authToken = null, turnstileToken = '', onStatus = null } = {}) {
    const mimeType = inferVideoMimeType(file);
    const sizeLabel = formatSizeShort(file.size);

    if (file.size <= MAX_INLINE_VIDEO_BYTES) {
        if (typeof onStatus === 'function') {
            onStatus(t('video_upload_processing', { name: file.name, size: sizeLabel }));
        }
        const base64 = await readFileAsBase64(file);
        return [{
            inlineData: {
                data: base64,
                mimeType
            }
        }];
    }

    // Large video (> 15 MB): stream directly to Gemini Files API via Worker
    if (backendUrl) {
        try {
            if (typeof onStatus === 'function') {
                onStatus(t('video_upload_uploading', { name: file.name }));
            }
            const filePart = await uploadVideoToBackendMediaEndpoint(file, mimeType, {
                backendUrl,
                authToken,
                turnstileToken
            });
            return [filePart];
        } catch (uploadErr) {
            console.warn('[VideoProcessor] Files API upload fallback triggered:', uploadErr?.message || uploadErr);
        }
    }

    // Resilient client-side fallback: keyframe extraction
    if (typeof onStatus === 'function') {
        onStatus(t('video_upload_extracting_frames', { name: file.name }));
    }
    return await extractVideoKeyframesAsParts(file);
}
