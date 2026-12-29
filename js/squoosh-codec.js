/**
 * Lazy-loaded Squoosh MozJPEG WebAssembly encoder for browser-side image compression.
 * Uses vendored single-threaded WASM under /assets/vendor/squoosh/ (no COOP/COEP required).
 * Falls back gracefully by returning null if WASM cannot be loaded.
 */

const MOZJPEG_DEFAULT_OPTIONS = {
    quality: 82,
    baseline: false,
    arithmetic: false,
    progressive: true,
    optimize_coding: true,
    smoothing: 0,
    color_space: 3, // YCbCr
    quant_table: 3,
    trellis_multipass: false,
    trellis_opt_zero: false,
    trellis_opt_table: false,
    trellis_loops: 1,
    auto_subsample: true,
    chroma_subsample: 2,
    separate_chroma_quality: false,
    chroma_quality: 75,
};

let mozjpegModulePromise = null;

function arrayBufferToDataUrl(buffer, mimeType) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return `data:${mimeType};base64,${btoa(binary)}`;
}

async function getMozjpegModule() {
    if (!mozjpegModulePromise) {
        mozjpegModulePromise = (async () => {
            const encoderUrl = new URL('../assets/vendor/squoosh/mozjpeg_enc.js', import.meta.url).href;
            const wasmUrl = new URL('../assets/vendor/squoosh/mozjpeg_enc.wasm', import.meta.url).href;
            const mod = await import(encoderUrl);
            const factory = mod.default;
            return factory({
                noInitialRun: true,
                locateFile: (file) => (file.endsWith('.wasm') ? wasmUrl : file),
            });
        })().catch((err) => {
            mozjpegModulePromise = null;
            throw err;
        });
    }
    return mozjpegModulePromise;
}

/**
 * Encodes a Canvas using Squoosh MozJPEG WASM and returns a JPEG data URL.
 * @param {HTMLCanvasElement} canvas
 * @param {number} quality - Quality 0.0..1.0 (default 0.85)
 * @returns {Promise<string|null>} JPEG data URL or null if WASM failed
 */
export async function encodeCanvasJpegWithSquoosh(canvas, quality = 0.85) {
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    try {
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const mod = await getMozjpegModule();
        const clampedQ = Math.max(1, Math.min(100, Math.round((quality <= 1 ? quality * 100 : quality))));
        const resultView = mod.encode(imageData.data, imageData.width, imageData.height, {
            ...MOZJPEG_DEFAULT_OPTIONS,
            quality: clampedQ,
            chroma_quality: Math.min(clampedQ, 80),
        });
        if (!resultView || !resultView.buffer) return null;
        return arrayBufferToDataUrl(resultView.buffer, 'image/jpeg');
    } catch (_) {
        return null;
    }
}
