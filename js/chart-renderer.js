// SPDX-License-Identifier: GPL-2.0-only
/*
 * chart-renderer.js - Chart.js v4 renderer & visual chart builder for Spaiq Flashcards
 */

import { t } from './i18n.js';

const CHARTJS_CDN_URL = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js';
const CHARTJS_CDN_SRI = 'sha384-vsrfeLOOY6KuIYKDlmVH5UiBmgIdB1oEf7p01YgWHuqmOHfZr374+odEv96n9tNC';
const MAX_CHART_DATASETS = 12;
const MAX_CHART_POINTS = 100;
const ALLOWED_CHART_TYPES = new Set(['bar', 'line', 'pie', 'doughnut', 'radar', 'polarArea', 'scatter', 'bubble']);
const M3_CHART_PALETTE = [
    '#3b82f7',
    '#10b981',
    '#f59e0b',
    '#ec4899',
    '#8b5cf6',
    '#06b6d4',
    '#ef4444',
    '#14b8a6'
];

const chartInstances = new WeakMap();
let chartJsLoadPromise = null;

/**
 * Lazily ensures Chart.js is loaded in the browser.
 * @returns {Promise<typeof Chart|null>}
 */
export function ensureChartJs() {
    if (typeof window === 'undefined') return Promise.resolve(null);
    if (typeof window.Chart !== 'undefined') return Promise.resolve(window.Chart);
    if (chartJsLoadPromise) return chartJsLoadPromise;

    chartJsLoadPromise = new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[src="${CHARTJS_CDN_URL}"]`);
        if (existing) {
            if (typeof window.Chart !== 'undefined') return resolve(window.Chart);
            existing.addEventListener('load', () => resolve(window.Chart || null), { once: true });
            existing.addEventListener('error', () => reject(new Error('Failed to load Chart.js')), { once: true });
            return;
        }
        const script = document.createElement('script');
        script.src = CHARTJS_CDN_URL;
        script.integrity = CHARTJS_CDN_SRI;
        script.crossOrigin = 'anonymous';
        script.onload = () => resolve(window.Chart || null);
        script.onerror = () => reject(new Error('Failed to load Chart.js'));
        document.head.appendChild(script);
    }).catch((err) => {
        chartJsLoadPromise = null;
        console.warn('[ChartRenderer] Could not load Chart.js:', err);
        return null;
    });

    return chartJsLoadPromise;
}

/**
 * Deeply strips prototype-pollution keys and non-JSON-safe values from a Chart.js config object.
 * @param {*} value
 * @param {number} [depth=0]
 * @returns {*}
 */
function sanitizePlainConfig(value, depth = 0) {
    if (depth > 8 || value === null || value === undefined) return value;
    const valType = typeof value;
    if (valType === 'string' || valType === 'number' || valType === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.slice(0, 200).map(item => sanitizePlainConfig(item, depth + 1));
    }
    if (valType === 'object') {
        const clean = {};
        for (const [k, v] of Object.entries(value)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            if (typeof v === 'function') continue;
            clean[k] = sanitizePlainConfig(v, depth + 1);
        }
        return clean;
    }
    return undefined;
}

/**
 * Normalizes and validates a raw Chart.js configuration object with M3 Light Theme defaults.
 * @param {Object} rawConfig
 * @returns {Object|null}
 */
export function normalizeChartConfig(rawConfig) {
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return null;
    const clean = sanitizePlainConfig(rawConfig);
    const chartType = typeof clean.type === 'string' && ALLOWED_CHART_TYPES.has(clean.type.trim())
        ? clean.type.trim()
        : 'bar';

    if (!clean.data || typeof clean.data !== 'object') return null;
    const datasets = Array.isArray(clean.data.datasets) ? clean.data.datasets.slice(0, MAX_CHART_DATASETS) : [];
    if (datasets.length === 0) return null;

    const safeLabels = Array.isArray(clean.data.labels)
        ? clean.data.labels.slice(0, MAX_CHART_POINTS).map(l => String(l ?? '').slice(0, 120))
        : undefined;

    const isRadial = chartType === 'pie' || chartType === 'doughnut' || chartType === 'polarArea';
    const styledDatasets = datasets.map((ds, idx) => {
        const baseColor = M3_CHART_PALETTE[idx % M3_CHART_PALETTE.length];
        const copy = { ...ds };
        if (Array.isArray(copy.data)) {
            copy.data = copy.data.slice(0, MAX_CHART_POINTS);
        }
        if (isRadial) {
            if (!copy.backgroundColor) {
                const len = Array.isArray(copy.data) ? copy.data.length : M3_CHART_PALETTE.length;
                copy.backgroundColor = Array.from({ length: len }, (_, i) => M3_CHART_PALETTE[i % M3_CHART_PALETTE.length]);
            }
            if (!copy.borderColor) copy.borderColor = '#ffffff';
            if (copy.borderWidth === undefined) copy.borderWidth = 2;
        } else if (chartType === 'line' || chartType === 'radar') {
            if (!copy.borderColor) copy.borderColor = baseColor;
            if (!copy.backgroundColor) copy.backgroundColor = `${baseColor}26`;
            if (copy.tension === undefined && chartType === 'line') copy.tension = 0.32;
            if (copy.pointRadius === undefined) copy.pointRadius = 3.5;
            if (copy.borderWidth === undefined) copy.borderWidth = 2.5;
        } else {
            if (!copy.backgroundColor) copy.backgroundColor = `${baseColor}cc`;
            if (!copy.borderColor) copy.borderColor = baseColor;
            if (copy.borderWidth === undefined) copy.borderWidth = 1.5;
            if (copy.borderRadius === undefined && chartType === 'bar') copy.borderRadius = 8;
        }
        return copy;
    });

    const userOptions = (clean.options && typeof clean.options === 'object') ? clean.options : {};
    const userPlugins = (userOptions.plugins && typeof userOptions.plugins === 'object') ? userOptions.plugins : {};

    // Allowlist safe Chart.js options to prevent DoS (e.g., giant devicePixelRatio or malicious scale callbacks)
    const safeOptions = {};
    if (userOptions.indexAxis === 'x' || userOptions.indexAxis === 'y') {
        safeOptions.indexAxis = userOptions.indexAxis;
    }
    if (userOptions.scales && typeof userOptions.scales === 'object' && !Array.isArray(userOptions.scales)) {
        const safeScales = {};
        for (const axisKey of ['x', 'y', 'r']) {
            const axis = userOptions.scales[axisKey];
            if (!axis || typeof axis !== 'object' || Array.isArray(axis)) continue;
            const cleanAxis = {};
            if (typeof axis.stacked === 'boolean') cleanAxis.stacked = axis.stacked;
            if (typeof axis.beginAtZero === 'boolean') cleanAxis.beginAtZero = axis.beginAtZero;
            if (typeof axis.min === 'number' && Number.isFinite(axis.min)) cleanAxis.min = axis.min;
            if (typeof axis.max === 'number' && Number.isFinite(axis.max)) cleanAxis.max = axis.max;
            if (axis.title && typeof axis.title === 'object') {
                cleanAxis.title = {
                    display: Boolean(axis.title.display ?? axis.title.text),
                    text: typeof axis.title.text === 'string' ? axis.title.text.slice(0, 120) : ''
                };
            }
            if (Object.keys(cleanAxis).length > 0) safeScales[axisKey] = cleanAxis;
        }
        if (Object.keys(safeScales).length > 0) safeOptions.scales = safeScales;
    }

    const userLegend = (userPlugins.legend && typeof userPlugins.legend === 'object') ? userPlugins.legend : {};
    const allowedLegendPos = new Set(['top', 'bottom', 'left', 'right']);
    const legendDisplay = typeof userLegend.display === 'boolean'
        ? userLegend.display
        : (isRadial || styledDatasets.length > 1 || Boolean(styledDatasets[0]?.label));
    const legendPos = typeof userLegend.position === 'string' && allowedLegendPos.has(userLegend.position)
        ? userLegend.position
        : 'bottom';

    const userTitle = (userPlugins.title && typeof userPlugins.title === 'object') ? userPlugins.title : null;
    const safeTitle = userTitle && typeof userTitle.text === 'string' && userTitle.text.trim()
        ? {
            display: userTitle.display !== false,
            text: userTitle.text.slice(0, 160),
            color: '#0f172a',
            font: { family: 'Roboto Flex, system-ui, sans-serif', size: 13, weight: '700' }
        }
        : undefined;

    return {
        type: chartType,
        data: {
            ...(safeLabels ? { labels: safeLabels } : {}),
            datasets: styledDatasets
        },
        options: {
            ...safeOptions,
            responsive: true,
            maintainAspectRatio: false,
            animation: {
                duration: (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) ? 0 : 420
            },
            plugins: {
                legend: {
                    display: legendDisplay,
                    position: legendPos,
                    labels: {
                        boxWidth: 12,
                        usePointStyle: true,
                        color: '#334155',
                        font: { family: 'Roboto Flex, system-ui, sans-serif', size: 11, weight: '600' }
                    }
                },
                ...(safeTitle ? { title: safeTitle } : {})
            }
        }
    };
}

/**
 * Destroys all mounted Chart.js instances inside a container element.
 * @param {HTMLElement|Document} container
 */
export function destroyChartsInContainer(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const hosts = container.querySelectorAll('.spaiq-chart-host');
    hosts.forEach((host) => {
        const prev = chartInstances.get(host);
        if (prev && typeof prev.destroy === 'function') {
            try { prev.destroy(); } catch (_) {}
            chartInstances.delete(host);
        }
    });
}

/**
 * Mounts interactive Chart.js canvases for every `.spaiq-chart-host[data-chart-config]`
 * inside `container`. Safe to call repeatedly; cleanly destroys previous instances.
 * @param {HTMLElement|Document} container
 * @returns {Promise<number>} number of mounted charts
 */
export async function mountChartsInContainer(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return 0;
    const hosts = Array.from(container.querySelectorAll('.spaiq-chart-host[data-chart-config]'));
    if (hosts.length === 0) return 0;

    const ChartCtor = await ensureChartJs();
    if (!ChartCtor) return 0;

    let mountedCount = 0;
    for (const host of hosts) {
        const rawEncoded = host.getAttribute('data-chart-config') || '';
        if (!rawEncoded) continue;

        const prev = chartInstances.get(host);
        if (prev && typeof prev.destroy === 'function') {
            try { prev.destroy(); } catch (_) {}
            chartInstances.delete(host);
        }

        let parsed = null;
        try {
            parsed = JSON.parse(decodeURIComponent(rawEncoded));
        } catch (err) {
            host.innerHTML = `<div class="spaiq-chart-error">${t('chart_invalid_config')}</div>`;
            continue;
        }

        const config = normalizeChartConfig(parsed);
        if (!config) {
            host.innerHTML = `<div class="spaiq-chart-error">${t('chart_invalid_config')}</div>`;
            continue;
        }

        host.innerHTML = '';
        const wrapper = document.createElement('div');
        wrapper.className = 'spaiq-chart-wrapper';
        const canvas = document.createElement('canvas');
        canvas.setAttribute('role', 'img');
        const chartTitle = config.options?.plugins?.title?.text || config.data?.datasets?.[0]?.label || 'Chart';
        canvas.setAttribute('aria-label', String(chartTitle));
        wrapper.appendChild(canvas);
        host.appendChild(wrapper);

        try {
            const instance = new ChartCtor(canvas.getContext('2d'), config);
            chartInstances.set(host, instance);
            mountedCount++;
        } catch (renderErr) {
            console.error('[ChartRenderer] Render error:', renderErr);
            host.innerHTML = `<div class="spaiq-chart-error">${t('chart_invalid_config')}</div>`;
        }
    }

    return mountedCount;
}

/**
 * Opens a blur-free M3 Expressive <dialog> Chart Builder modal that lets users configure
 * a Chart.js graph with live preview and insert it as a ```chart block into a textarea.
 * @param {{ targetTextarea: HTMLTextAreaElement, onInsert?: (snippet: string) => void }} opts
 */
export function openChartBuilderDialog({ targetTextarea, onInsert } = {}) {
    if (typeof document === 'undefined') return;

    let dialog = document.getElementById('spaiq-chart-builder-dialog');
    if (dialog) dialog.remove();

    dialog = document.createElement('dialog');
    dialog.id = 'spaiq-chart-builder-dialog';
    dialog.className = 'rounded-[28px] p-0 border border-slate-200 bg-white shadow-2xl w-[94vw] max-w-lg overflow-hidden';
    dialog.style.color = '#0f172a';

    dialog.innerHTML = `
        <div class="p-5 sm:p-6 space-y-4">
            <div class="flex items-center justify-between gap-3">
                <div class="flex items-center gap-2.5">
                    <span class="material-symbols-rounded text-2xl text-[#3b82f7]">bar_chart</span>
                    <h3 class="text-base sm:text-lg font-bold text-slate-900">${t('chart_modal_title')}</h3>
                </div>
                <button type="button" id="cb-close-btn" class="p-1.5 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition" aria-label="Fechar">
                    <span class="material-symbols-rounded text-xl">close</span>
                </button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                    <label class="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">${t('chart_type_label')}</label>
                    <select id="cb-type" class="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-sm font-medium focus:outline-none focus:border-[#3b82f7]">
                        <option value="bar">Barras (Bar)</option>
                        <option value="line">Linha (Line)</option>
                        <option value="pie">Pizza (Pie)</option>
                        <option value="doughnut">Rosca (Doughnut)</option>
                        <option value="radar">Radar</option>
                    </select>
                </div>
                <div>
                    <label class="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">${t('chart_title_label')}</label>
                    <input type="text" id="cb-title" class="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-sm focus:outline-none focus:border-[#3b82f7]" placeholder="Ex: Curva de Dissociação">
                </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                    <label class="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">${t('chart_labels_label')}</label>
                    <input type="text" id="cb-labels" class="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-sm focus:outline-none focus:border-[#3b82f7]" value="A, B, C, D">
                </div>
                <div>
                    <label class="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">${t('chart_dataset_label')}</label>
                    <input type="text" id="cb-dataset" class="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-sm focus:outline-none focus:border-[#3b82f7]" value="Valores">
                </div>
            </div>

            <div>
                <label class="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">${t('chart_values_label')}</label>
                <input type="text" id="cb-values" class="w-full p-2.5 rounded-xl bg-slate-50 border border-slate-300 text-sm font-mono focus:outline-none focus:border-[#3b82f7]" value="25, 45, 70, 90">
            </div>

            <div>
                <label class="block text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">${t('chart_preview_label')}</label>
                <div id="cb-preview-host" class="spaiq-chart-host"></div>
            </div>

            <div class="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-100">
                <button type="button" id="cb-cancel-btn" class="px-4 py-2 rounded-full text-sm font-semibold text-slate-600 hover:bg-slate-100 transition">${t('cancel') || 'Cancelar'}</button>
                <button type="button" id="cb-insert-btn" class="px-5 py-2 rounded-full text-sm font-bold text-white bg-[#3b82f7] hover:bg-blue-600 shadow-sm transition flex items-center gap-1.5">
                    <span class="material-symbols-rounded text-base">add_chart</span>
                    <span>${t('chart_insert_confirm')}</span>
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(dialog);

    const typeEl = dialog.querySelector('#cb-type');
    const titleEl = dialog.querySelector('#cb-title');
    const labelsEl = dialog.querySelector('#cb-labels');
    const datasetEl = dialog.querySelector('#cb-dataset');
    const valuesEl = dialog.querySelector('#cb-values');
    const previewHost = dialog.querySelector('#cb-preview-host');
    const closeBtn = dialog.querySelector('#cb-close-btn');
    const cancelBtn = dialog.querySelector('#cb-cancel-btn');
    const insertBtn = dialog.querySelector('#cb-insert-btn');

    const buildConfig = () => {
        const labels = (labelsEl.value || '').split(',').map(s => s.trim()).filter(Boolean);
        const values = (valuesEl.value || '').split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n));
        const cfg = {
            type: typeEl.value || 'bar',
            data: {
                labels: labels.length > 0 ? labels : ['A', 'B', 'C'],
                datasets: [{
                    label: (datasetEl.value || '').trim() || 'Dados',
                    data: values.length > 0 ? values : [10, 20, 30]
                }]
            }
        };
        const titleText = (titleEl.value || '').trim();
        if (titleText) {
            cfg.options = {
                plugins: {
                    title: { display: true, text: titleText }
                }
            };
        }
        return cfg;
    };

    const refreshPreview = () => {
        const cfg = buildConfig();
        previewHost.setAttribute('data-chart-config', encodeURIComponent(JSON.stringify(cfg)));
        mountChartsInContainer(dialog);
    };

    [typeEl, titleEl, labelsEl, datasetEl, valuesEl].forEach(el => {
        el.addEventListener('input', refreshPreview);
        el.addEventListener('change', refreshPreview);
    });

    const closeDialog = () => {
        destroyChartsInContainer(dialog);
        if (dialog.open) dialog.close();
        dialog.remove();
    };

    closeBtn.addEventListener('click', closeDialog);
    cancelBtn.addEventListener('click', closeDialog);
    dialog.addEventListener('click', (e) => {
        if (e.target === dialog) closeDialog();
    });

    insertBtn.addEventListener('click', () => {
        const cfg = buildConfig();
        const snippet = `\n\`\`\`chart\n${JSON.stringify(cfg, null, 2)}\n\`\`\`\n`;
        if (targetTextarea) {
            const start = targetTextarea.selectionStart ?? targetTextarea.value.length;
            const end = targetTextarea.selectionEnd ?? targetTextarea.value.length;
            const before = targetTextarea.value.slice(0, start);
            const after = targetTextarea.value.slice(end);
            targetTextarea.value = `${before}${snippet}${after}`;
            targetTextarea.dispatchEvent(new Event('input', { bubbles: true }));
            targetTextarea.focus();
        }
        if (typeof onInsert === 'function') onInsert(snippet);
        closeDialog();
    });

    dialog.showModal();
    refreshPreview();
}
