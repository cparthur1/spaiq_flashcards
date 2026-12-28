import { getStatsStorage, saveStatsStorage, resetAllStats } from './stats-tracker.js';
import { 
    callGeminiFlashLiteCategorization, 
    getStoredAiCategories, 
    computeAiStats,
    isDeckCategorized,
    getCardSignature
} from './stats-ai.js';
import { escapeHtml, safeJsonParse, safeLocalStorageSet, NOTEBOOK_STORAGE_KEY, encodeStoragePayload } from './utils.js';
import { getDailyStreak, getHeatmapActivityMap, getTodayDateString } from './engine/notebook-scheduler.js';
import { initExploreModal, openProModal, isUserPro } from './explore-modal.js';
import { syncSlotsToCloud } from './slot-manager.js';
import { onAuthChange } from './firebase-client.js';
import { t, getCurrentLanguage } from './i18n.js';
import { appConfirm } from './dialogs.js';
import './m3-loading-indicator.js';

// DOM Elements
const deckBadge = document.getElementById('deck-badge');
const exportStatsBtn = document.getElementById('export-stats-btn');
const clearStatsBtn = document.getElementById('clear-stats-btn');

// Activity Heatmap & Streak Freeze DOM Elements
const activityHeatmap = document.getElementById('activity-heatmap');
const heatmapStreakVal = document.getElementById('heatmap-streak-val');
const heatmapFreezeStatus = document.getElementById('heatmap-freeze-status');
const heatmapHoverInfo = document.getElementById('heatmap-hover-info');

function getActiveStorageKey() {
    const activeMode = localStorage.getItem('flashcardsActiveMode') || 'normal';
    if (activeMode === 'notebook') return NOTEBOOK_STORAGE_KEY;
    if (activeMode === 'exam') return 'flashcardsExam';
    return 'flashcardsSave';
}

function getStoredGameState() {
    try {
        const storageKey = getActiveStorageKey();
        const raw = localStorage.getItem(storageKey);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        console.warn("Erro ao ler gameState do localStorage:", e);
        return {};
    }
}

// Tabs
const tabBtnCurrent = document.getElementById('tab-btn-current');
const tabBtnHistory = document.getElementById('tab-btn-history');
const tabBtnStruggling = document.getElementById('tab-btn-struggling');
const tabContentCurrent = document.getElementById('tab-content-current');
const tabContentHistory = document.getElementById('tab-content-history');
const tabContentStruggling = document.getElementById('tab-content-struggling');
const historyBadgeCount = document.getElementById('history-badge-count');
const strugglingBadgeCount = document.getElementById('struggling-badge-count');

// Session Completed Celebration Banner
const sessionCompletedBanner = document.getElementById('session-completed-banner');
const bannerStatAi = document.getElementById('banner-stat-ai');

// KPI Elements
const kpiProgressPercent = document.getElementById('kpi-progress-percent');
const kpiProgressRatio = document.getElementById('kpi-progress-ratio');
const kpiProgressBar = document.getElementById('kpi-progress-bar');
const kpiAccuracyPercent = document.getElementById('kpi-accuracy-percent');
const kpiAccuracyFeedback = document.getElementById('kpi-accuracy-feedback');
const kpiCorrectCount = document.getElementById('kpi-correct-count');
const kpiIncorrectCount = document.getElementById('kpi-incorrect-count');
const kpiDuration = document.getElementById('kpi-duration');
const kpiTimePerCard = document.getElementById('kpi-time-per-card');
const kpiCurrentStreak = document.getElementById('kpi-current-streak');
const kpiBestStreak = document.getElementById('kpi-best-streak');

// Anki Elements
const ankiTotalBadge = document.getElementById('anki-total-badge');
const ankiBarAgain = document.getElementById('anki-bar-again');
const ankiBarHard = document.getElementById('anki-bar-hard');
const ankiBarGood = document.getElementById('anki-bar-good');
const ankiBarEasy = document.getElementById('anki-bar-easy');
const ankiCountAgain = document.getElementById('anki-count-again');
const ankiCountHard = document.getElementById('anki-count-hard');
const ankiCountGood = document.getElementById('anki-count-good');
const ankiCountEasy = document.getElementById('anki-count-easy');
const ankiPctAgain = document.getElementById('anki-pct-again');
const ankiPctHard = document.getElementById('anki-pct-hard');
const ankiPctGood = document.getElementById('anki-pct-good');
const ankiPctEasy = document.getElementById('anki-pct-easy');

// Panels
const byTypeContainer = document.getElementById('by-type-container');
const timelineStrip = document.getElementById('timeline-strip');
const timelineCounterBadge = document.getElementById('timeline-counter-badge');
const timelineDetailBar = document.getElementById('timeline-detail-bar');
const accuracyChartDetailBar = document.getElementById('accuracy-chart-detail-bar');

// Pace, Mastery & Highlights Elements
const paceEstimateBadge = document.getElementById('pace-estimate-badge');
const paceEstimateTime = document.getElementById('pace-estimate-time');
const paceEstimateSub = document.getElementById('pace-estimate-sub');
const paceFastestCard = document.getElementById('pace-fastest-card');
const paceSlowestCard = document.getElementById('pace-slowest-card');

const masteryLevelBadge = document.getElementById('mastery-level-badge');
const masteryScore = document.getElementById('mastery-score');
const masteryProgressBar = document.getElementById('mastery-progress-bar');
const masteryDescription = document.getElementById('mastery-description');

const highlightsTotalBadge = document.getElementById('highlights-total-badge');
const highlightsSummaryText = document.getElementById('highlights-summary-text');
const hlCountYellow = document.getElementById('hl-count-yellow');
const hlCountGreen = document.getElementById('hl-count-green');
const hlCountBlue = document.getElementById('hl-count-blue');
const hlCountPurple = document.getElementById('hl-count-purple');
const hlCountRed = document.getElementById('hl-count-red');

// History Elements
const alltimeSessions = document.getElementById('alltime-sessions');
const alltimeTime = document.getElementById('alltime-time');
const alltimeCards = document.getElementById('alltime-cards');
const alltimeAccuracy = document.getElementById('alltime-accuracy');
const alltimeBestStreak = document.getElementById('alltime-best-streak');
const chartTrendBadge = document.getElementById('chart-trend-badge');
const accuracyChartContainer = document.getElementById('accuracy-chart-container');
const historyList = document.getElementById('history-list');

// Struggling Elements
const strugglingList = document.getElementById('struggling-list');
const addAllToNotebookBtn = document.getElementById('add-all-to-notebook-btn');

// AI Elements
const aiStatsSection = document.getElementById('ai-stats-section');
const aiHistorySubjectsSection = document.getElementById('ai-history-subjects-section');

let isAiLoading = false;

function formatSeconds(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds || 0));
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function showStatsPill(message, isSuccess = true) {
    const existing = document.getElementById('stats-floating-pill');
    if (existing) existing.remove();

    const pill = document.createElement('div');
    pill.id = 'stats-floating-pill';
    pill.className = `fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] px-5 py-2.5 rounded-full shadow-2xl border border-white/20 transition-all duration-300 transform translate-y-10 opacity-0 text-sm font-semibold flex items-center gap-2 ${
        isSuccess ? 'bg-emerald-600 text-white' : 'bg-gray-800 text-white'
    }`;
    pill.innerHTML = `
        <span class="material-symbols-rounded text-base leading-none select-none">check_circle</span>
        <span>${escapeHtml(message || '')}</span>
    `;
    document.body.appendChild(pill);

    requestAnimationFrame(() => {
        pill.classList.remove('translate-y-10', 'opacity-0');
        pill.classList.add('translate-y-0', 'opacity-100');
    });

    setTimeout(() => {
        pill.classList.remove('translate-y-0', 'opacity-100');
        pill.classList.add('translate-y-10', 'opacity-0');
        setTimeout(() => pill.remove(), 400);
    }, 3000);
}

// TAB SWITCHING (Material Design 3 Shared Axis X Motion)
let currentActiveTab = 'current';
const TAB_INDEX_MAP = {
    'current': 0,
    'history': 1,
    'struggling': 2
};

function switchTab(tabName) {
    if (tabName === currentActiveTab) return;

    const oldIndex = TAB_INDEX_MAP[currentActiveTab] ?? 0;
    const newIndex = TAB_INDEX_MAP[tabName] ?? 0;
    const direction = newIndex >= oldIndex ? 'forward' : 'backward';

    const updateDOM = () => {
        [tabBtnCurrent, tabBtnHistory, tabBtnStruggling].forEach(btn => {
            btn.classList.remove('bg-white', 'text-[#3b82f7]', 'shadow-sm');
            btn.classList.add('text-gray-600');
            btn.removeAttribute('aria-selected');
        });

        [tabContentCurrent, tabContentHistory, tabContentStruggling].forEach(content => {
            content.classList.add('hidden');
            content.classList.remove('m3-tab-panel-enter-forward', 'm3-tab-panel-enter-backward');
        });

        let targetBtn = tabBtnCurrent;
        let targetContent = tabContentCurrent;

        if (tabName === 'history') {
            targetBtn = tabBtnHistory;
            targetContent = tabContentHistory;
            try {
                renderHistory(getStatsStorage());
            } catch (err) {
                console.error('Error rendering history:', err);
            }
        } else if (tabName === 'struggling') {
            targetBtn = tabBtnStruggling;
            targetContent = tabContentStruggling;
            try {
                renderStrugglingCards(getStatsStorage().currentSession);
            } catch (err) {
                console.error('Error rendering struggling cards:', err);
            }
        }

        targetBtn.classList.add('bg-white', 'text-[#3b82f7]', 'shadow-sm');
        targetBtn.classList.remove('text-gray-600');
        targetBtn.setAttribute('aria-selected', 'true');

        targetContent.classList.remove('hidden');
        targetContent.classList.add(direction === 'forward' ? 'm3-tab-panel-enter-forward' : 'm3-tab-panel-enter-backward');
        
        currentActiveTab = tabName;
    };

    if (document.startViewTransition) {
        document.startViewTransition({
            update: updateDOM,
            types: [direction]
        });
    } else {
        updateDOM();
    }
}

// MAIN RENDER FUNCTION
function renderAllStats(options = {}) {
    const isLiveUpdate = Boolean(options.isLiveUpdate);
    const statsData = getStatsStorage();
    const activeMode = localStorage.getItem('flashcardsActiveMode') || 'normal';
    const gameState = getStoredGameState();

    const deckTitle = gameState.deckTitle || (activeMode === 'notebook' ? 'Caderno' : (activeMode === 'exam' ? 'Semana de Provas' : 'Flashcards'));
    if (deckBadge && deckBadge.textContent !== deckTitle) {
        deckBadge.textContent = deckTitle;
    }

    // --- TAB 1: CURRENT SESSION ---
    const lastHistory = statsData.history && statsData.history[0];
    const currentOrLastSession = (statsData.currentSession && statsData.currentSession.cardsAnswered > 0)
        ? statsData.currentSession
        : (lastHistory || statsData.currentSession || null);
    renderCurrentSession(currentOrLastSession, gameState, statsData.history);

    // --- AI SECTION: TOPICS & SUBJECTS ---
    renderAiSection(gameState, statsData, isLiveUpdate, currentOrLastSession);

    // --- TAB 2: HISTORY ---
    const history = statsData.history || [];
    if (historyBadgeCount) historyBadgeCount.textContent = history.length;
    if (!isLiveUpdate || currentActiveTab === 'history') {
        renderHistory(statsData);
    }

    // --- TAB 3: STRUGGLING CARDS ---
    const strugglingObj = statsData.currentSession && statsData.currentSession.strugglingCards ? statsData.currentSession.strugglingCards : {};
    const ignored = (statsData.currentSession && statsData.currentSession.ignoredStrugglingKeys) || [];
    const strugglingCount = Math.min(20, Object.keys(strugglingObj).filter(k => !ignored.includes(k)).length);
    if (strugglingBadgeCount) {
        strugglingBadgeCount.textContent = strugglingCount;
        strugglingBadgeCount.classList.toggle('hidden', strugglingCount === 0);
    }
    if (addAllToNotebookBtn) {
        addAllToNotebookBtn.classList.toggle('hidden', strugglingCount === 0);
    }
    if (!isLiveUpdate || currentActiveTab === 'struggling') {
        renderStrugglingCards(statsData.currentSession);
    }
}

function renderCurrentSession(sess, gameState, history) {
    const playableAll = gameState.allQuestions ? gameState.allQuestions.filter(q => q.type !== 'divisor' && q.type !== 'divider' && q.type !== 'note') : null;
    const totalCards = playableAll ? playableAll.length : (sess ? sess.totalCardsInDeck : 0);
    const poolRemaining = gameState.questionsPool ? gameState.questionsPool.length : 0;
    const isCompleted = Boolean(sess && (sess.completed || (totalCards > 0 && poolRemaining === 0)));
    const completedCards = isCompleted ? totalCards : Math.max(0, totalCards - poolRemaining);

    const answered = sess && typeof sess.cardsAnswered === 'number' ? sess.cardsAnswered : completedCards;
    const correct = sess && typeof sess.correctCount === 'number' ? sess.correctCount : completedCards;
    const incorrect = sess && typeof sess.incorrectCount === 'number' ? sess.incorrectCount : 0;
    const duration = sess ? sess.durationSeconds || 0 : 0;

    const progressPct = totalCards > 0 ? (isCompleted ? 100 : Math.round((completedCards / totalCards) * 100)) : 0;
    const accuracyPct = answered > 0 ? Math.round((correct / answered) * 100) : null;
    const accuracyRate = answered > 0 ? (correct / answered) : 1;

    // Disconsider cards taking longer than 90s to be answered (study break / tab left idle)
    let avgSeconds = '0';
    if (sess && sess.activeCardsCount > 0 && typeof sess.activeDurationSeconds === 'number') {
        avgSeconds = (sess.activeDurationSeconds / sess.activeCardsCount).toFixed(1);
    } else if (sess && sess.answersLog && sess.answersLog.length > 0) {
        const validEntries = sess.answersLog.filter(e => typeof e.timeSeconds === 'number' && e.timeSeconds <= 90);
        if (validEntries.length > 0) {
            const sumValid = validEntries.reduce((acc, e) => acc + e.timeSeconds, 0);
            avgSeconds = (sumValid / validEntries.length).toFixed(1);
        } else if (answered > 0) {
            avgSeconds = (duration / answered).toFixed(1);
        }
    } else if (answered > 0) {
        avgSeconds = (duration / answered).toFixed(1);
    }

    // Session Completed Celebration Banner (no duplicate KPI chips — L233)
    if (sessionCompletedBanner) {
        if (isCompleted) {
            sessionCompletedBanner.classList.remove('hidden');
            const aiCount = Number(sess ? (sess.aiCorrectionsCount || (sess.answersLog || []).filter(e => e.rating === 'ai_corrected').length) : 0) || 0;
            if (bannerStatAi) {
                if (aiCount > 0) {
                    bannerStatAi.replaceChildren();
                    const icon = document.createElement('span');
                    icon.className = 'material-symbols-rounded text-sm';
                    icon.textContent = 'auto_awesome';
                    const text = document.createElement('span');
                    text.textContent = ` ${aiCount} ${t('with_ai')}`;
                    bannerStatAi.append(icon, text);
                    bannerStatAi.classList.remove('hidden');
                } else {
                    bannerStatAi.classList.add('hidden');
                }
            }
        } else {
            sessionCompletedBanner.classList.add('hidden');
        }
    }

    // Update KPIs
    kpiProgressPercent.textContent = `${progressPct}%`;
    kpiProgressRatio.textContent = t('kpi_progress_ratio', { completed: completedCards, total: totalCards });
    kpiProgressBar.style.width = `${progressPct}%`;

    if (accuracyPct === null) {
        kpiAccuracyPercent.textContent = '—';
        kpiAccuracyPercent.className = 'text-2xl sm:text-3xl font-extrabold text-slate-400';
        kpiAccuracyFeedback.textContent = t('waiting_for_data');
        kpiAccuracyFeedback.className = 'text-xs font-medium text-slate-500';
    } else {
        kpiAccuracyPercent.textContent = `${accuracyPct}%`;
        kpiAccuracyPercent.className = `text-2xl sm:text-3xl font-extrabold ${
            accuracyPct >= 80 ? 'text-emerald-600' :
            accuracyPct >= 65 ? 'text-amber-500' : 'text-red-600'
        }`;
        kpiAccuracyFeedback.textContent = accuracyPct >= 85 ? t('excellent_mastery') : accuracyPct >= 70 ? t('good_pace') : t('needs_attention');
        kpiAccuracyFeedback.className = `text-xs font-medium ${
            accuracyPct >= 80 ? 'text-emerald-700' :
            accuracyPct >= 65 ? 'text-amber-600' : 'text-red-600'
        }`;
    }
    kpiCorrectCount.textContent = correct;
    kpiIncorrectCount.textContent = incorrect;

    kpiDuration.textContent = formatSeconds(duration);
    kpiTimePerCard.textContent = `${avgSeconds}s`;

    kpiCurrentStreak.textContent = sess ? sess.currentStreak || 0 : 0;
    kpiBestStreak.textContent = sess ? sess.bestStreak || 0 : 0;

    // Sub-Card 1: Cognitive Pace & Completion Estimate
    renderPaceAndEstimate(sess, gameState, parseFloat(avgSeconds), isCompleted ? 0 : poolRemaining, accuracyRate);

    // Sub-Card 2: Deck Mastery Level
    renderDeckMastery(progressPct, accuracyPct, sess ? sess.currentStreak || 0 : 0, completedCards, totalCards, answered);

    // Sub-Card 3: Flashcard Text Highlights
    renderHighlightsStats(gameState);

    // Anki Quality Distribution
    const anki = sess && sess.ankiRatings ? sess.ankiRatings : { again: 0, hard: 0, good: 0, easy: 0 };
    const ankiTotal = (anki.again || 0) + (anki.hard || 0) + (anki.good || 0) + (anki.easy || 0);
    ankiTotalBadge.textContent = t('anki_responses_count', { count: ankiTotal });

    const pctAgain = ankiTotal > 0 ? Math.round((anki.again / ankiTotal) * 100) : 0;
    const pctHard = ankiTotal > 0 ? Math.round((anki.hard / ankiTotal) * 100) : 0;
    const pctGood = ankiTotal > 0 ? Math.round((anki.good / ankiTotal) * 100) : 0;
    const pctEasy = ankiTotal > 0 ? Math.round((anki.easy / ankiTotal) * 100) : 0;

    ankiBarAgain.style.width = `${pctAgain}%`;
    ankiBarHard.style.width = `${pctHard}%`;
    ankiBarGood.style.width = `${pctGood}%`;
    ankiBarEasy.style.width = `${pctEasy}%`;

    ankiCountAgain.textContent = anki.again || 0;
    ankiCountHard.textContent = anki.hard || 0;
    ankiCountGood.textContent = anki.good || 0;
    ankiCountEasy.textContent = anki.easy || 0;

    ankiPctAgain.textContent = `${pctAgain}%`;
    ankiPctHard.textContent = `${pctHard}%`;
    ankiPctGood.textContent = `${pctGood}%`;
    ankiPctEasy.textContent = `${pctEasy}%`;

    // Performance by Question Type
    renderPerformanceByType(sess);

    // Timeline Flow (only last 10, newest on the left)
    renderTimelineFlow(sess);
}

function renderPerformanceByType(sess) {
    byTypeContainer.innerHTML = '';
    const byType = sess && sess.byType ? sess.byType : {};

    const typeLabels = {
        'open': { name: t('card_type_open'), icon: 'keyboard', color: 'bg-[#3b82f7]' },
        'open_double': { name: t('card_type_open_double'), icon: 'bolt', color: 'bg-amber-500' },
        'fill': { name: t('card_type_fill'), icon: 'draw', color: 'bg-teal-500' },
        'multiple_choice': { name: t('card_type_mc'), icon: 'checklist', color: 'bg-cyan-500' },
        'select_all': { name: t('card_type_select_all'), icon: 'done_all', color: 'bg-blue-600' },
        'anki': { name: t('card_type_anki'), icon: 'psychology', color: 'bg-indigo-500' },
        'flowchart': { name: t('card_type_flowchart'), icon: 'account_tree', color: 'bg-sky-500' },
        'image_arrows': { name: t('card_type_image_arrows'), icon: 'image', color: 'bg-emerald-500' },
        'voice': { name: t('card_type_voice'), icon: 'record_voice_over', color: 'bg-purple-600' }
    };

    let hasAnyData = false;

    Object.keys(typeLabels).forEach(key => {
        const item = Object.hasOwn(byType, key) ? byType[key] : null;
        const total = Math.max(0, Number(item?.total) || 0);
        const correct = Math.max(0, Math.min(total, Number(item?.correct) || 0));
        if (total > 0) {
            hasAnyData = true;
            const pct = Math.min(100, Math.max(0, Math.round((correct / total) * 100)));
            const info = typeLabels[key];

            const row = document.createElement('div');
            row.className = 'space-y-1.5';

            const header = document.createElement('div');
            header.className = 'flex items-center justify-between text-xs';

            const left = document.createElement('span');
            left.className = 'font-medium text-gray-700 flex items-center gap-1.5';
            const iconSpan = document.createElement('span');
            iconSpan.className = 'material-symbols-rounded text-sm';
            iconSpan.textContent = info.icon;
            const nameSpan = document.createElement('span');
            nameSpan.textContent = info.name;
            left.append(iconSpan, nameSpan);

            const right = document.createElement('span');
            right.className = 'font-bold text-gray-900';
            right.append(document.createTextNode(`${pct}% `));
            const ratioSpan = document.createElement('span');
            ratioSpan.className = 'text-gray-400 font-normal';
            ratioSpan.textContent = `(${correct}/${total})`;
            right.appendChild(ratioSpan);

            header.append(left, right);

            const barTrack = document.createElement('div');
            barTrack.className = 'w-full bg-gray-100 h-2 rounded-full overflow-hidden';
            const barFill = document.createElement('div');
            barFill.className = `${info.color} h-full rounded-full transition-all duration-500`;
            barFill.style.width = `${pct}%`;
            barTrack.appendChild(barFill);

            row.append(header, barTrack);
            byTypeContainer.appendChild(row);
        }
    });

    if (!hasAnyData) {
        byTypeContainer.innerHTML = `
            <p class="text-xs text-gray-400 italic py-2">
                ${t('no_format_data_session')}
            </p>
        `;
    }
}

function renderPaceAndEstimate(sess, gameState, avgSeconds, poolRemaining, accuracyRate = 1) {
    if (!paceEstimateTime) return;

    const log = sess && sess.answersLog ? sess.answersLog : [];

    // Fastest and slowest card (excluding cards taking > 90s as breaks)
    if (log.length > 0) {
        const times = log.map(e => e.timeSeconds).filter(t => typeof t === 'number' && !isNaN(t));
        const validTimes = times.filter(t => t <= 90);
        const effectiveTimes = validTimes.length > 0 ? validTimes : times;

        const correctEntries = log.filter(e => e.isCorrect && typeof e.timeSeconds === 'number');
        const validCorrectEntries = correctEntries.filter(e => e.timeSeconds <= 90);
        const effectiveCorrect = validCorrectEntries.length > 0 ? validCorrectEntries : correctEntries;

        const minTime = effectiveCorrect.length > 0 
            ? Math.min(...effectiveCorrect.map(e => e.timeSeconds))
            : Math.min(...effectiveTimes);
        const maxTime = Math.max(...effectiveTimes);

        if (paceFastestCard) paceFastestCard.textContent = `${minTime}s`;
        if (paceSlowestCard) paceSlowestCard.textContent = `${maxTime}s`;
    } else {
        if (paceFastestCard) paceFastestCard.textContent = '--';
        if (paceSlowestCard) paceSlowestCard.textContent = '--';
    }

    // Remaining time estimate
    const allQuestionsCount = gameState.allQuestions ? gameState.allQuestions.length : 0;
    if (poolRemaining === 0 && allQuestionsCount > 0) {
        if (paceEstimateTime) {
            paceEstimateTime.textContent = t('pace_completed');
            paceEstimateTime.removeAttribute('title');
        }
        if (paceEstimateSub) {
            paceEstimateSub.textContent = t('all_cards_answered');
            paceEstimateSub.removeAttribute('title');
        }
        if (paceEstimateBadge) {
            paceEstimateBadge.textContent = t('pace_100_cleared');
            paceEstimateBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700';
            paceEstimateBadge.removeAttribute('title');
        }
    } else if (poolRemaining > 0 && avgSeconds > 0) {
        let accRate = typeof accuracyRate === 'number' && !isNaN(accuracyRate) ? accuracyRate : 1;
        if (accuracyRate === undefined && sess) {
            const a = sess.cardsAnswered || 0;
            const c = sess.correctCount || 0;
            accRate = a > 0 ? c / a : 1;
        }

        // Mantém a taxa de erro constante: cada tentativa tem probabilidade accRate de concluir/graduar o card.
        // O piso de 0.15 (15%) evita divisões por zero ou estimativas infinitas caso o usuário tenha errado os primeiros cards.
        const effectiveAccuracy = Math.max(0.15, Math.min(1.0, accRate));
        const expectedAttempts = poolRemaining / effectiveAccuracy;
        const estSeconds = Math.round(expectedAttempts * avgSeconds);

        const hours = Math.floor(estSeconds / 3600);
        const mins = Math.floor((estSeconds % 3600) / 60);
        const secs = estSeconds % 60;
        let timeStr = '';
        if (hours > 0) {
            timeStr = `~${hours}h ${mins > 0 ? `${mins}m` : ''}`.trim();
        } else if (mins > 0) {
            timeStr = `~${mins} min ${secs > 0 ? `${secs}s` : ''}`.trim();
        } else {
            timeStr = `~${secs}s`;
        }

        const totalAttempts = Math.round(expectedAttempts);
        const errPercent = Math.round((1 - effectiveAccuracy) * 100);
        const tooltip = errPercent > 0
            ? t('forecast_with_errors', { err: errPercent, attempts: totalAttempts, avg: avgSeconds })
            : t('forecast_clean', { avg: avgSeconds });

        if (paceEstimateTime) {
            paceEstimateTime.textContent = timeStr;
            paceEstimateTime.title = tooltip;
        }
        if (paceEstimateSub) {
            const remTxt = t('pace_remaining_cards', { count: poolRemaining, suffix: poolRemaining > 1 ? 's' : '', suffix_pl: poolRemaining > 1 ? 's' : '' });
            paceEstimateSub.textContent = totalAttempts > poolRemaining
                ? `${remTxt}${t('attempts_suffix', { attempts: totalAttempts })}`
                : remTxt;
            paceEstimateSub.title = tooltip;
        }
        if (paceEstimateBadge) {
            paceEstimateBadge.textContent = t('pace_badge_label', { sec: avgSeconds });
            paceEstimateBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-700';
            paceEstimateBadge.title = tooltip;
        }
    } else {
        if (paceEstimateTime) {
            paceEstimateTime.textContent = '--';
            paceEstimateTime.removeAttribute('title');
        }
        if (paceEstimateSub) {
            paceEstimateSub.textContent = t('pace_start_hint');
            paceEstimateSub.removeAttribute('title');
        }
        if (paceEstimateBadge) {
            paceEstimateBadge.textContent = t('waiting_for_data');
            paceEstimateBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600';
            paceEstimateBadge.removeAttribute('title');
        }
    }
}

function renderDeckMastery(progressPct, accuracyPct, currentStreak, completedCards, totalCards, answered = 0) {
    if (!masteryScore) return;

    if (totalCards === 0 || answered === 0 || accuracyPct === null) {
        masteryScore.textContent = '0 pts';
        if (masteryProgressBar) masteryProgressBar.style.width = '0%';
        if (masteryLevelBadge) {
            masteryLevelBadge.textContent = totalCards === 0 ? t('no_data') : t('waiting_for_data');
            masteryLevelBadge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600';
        }
        if (masteryDescription) masteryDescription.textContent = totalCards === 0 ? t('no_cards_in_deck') : t('pace_start_hint');
        return;
    }

    // 40% progress in deck, 45% accuracy, 15% streak bonus (clamped)
    const streakBonus = Math.min(15, (currentStreak || 0) * 1.5);
    const calculatedScore = Math.round((progressPct * 0.40) + (accuracyPct * 0.45) + streakBonus);
    const score = Math.max(0, Math.min(100, calculatedScore));

    masteryScore.textContent = `${score} pts`;
    if (masteryProgressBar) masteryProgressBar.style.width = `${score}%`;

    let badgeText = t('mastery_initiating');
    let badgeClass = 'bg-amber-100 text-amber-800';
    let desc = t('mastery_initiating_desc');

    if (score >= 85) {
        badgeText = t('mastery_master');
        badgeClass = 'bg-emerald-100 text-emerald-800';
        desc = t('mastery_master_desc');
    } else if (score >= 65) {
        badgeText = t('mastery_advanced');
        badgeClass = 'bg-emerald-100 text-emerald-700';
        desc = t('mastery_advanced_desc');
    } else if (score >= 40) {
        badgeText = t('mastery_in_progress');
        badgeClass = 'bg-blue-100 text-blue-700';
        desc = t('mastery_in_progress_desc');
    }

    if (masteryLevelBadge) {
        masteryLevelBadge.textContent = badgeText;
        masteryLevelBadge.className = `text-[10px] font-bold px-2 py-0.5 rounded-full ${badgeClass}`;
    }
    if (masteryDescription) {
        masteryDescription.textContent = desc;
    }
}

function renderHighlightsStats(gameState) {
    if (!highlightsSummaryText) return;

    const cards = gameState.allQuestions || [];
    let markedCardsCount = 0;
    let totalHighlightsCount = 0;
    let yellowCount = 0;
    let greenCount = 0;
    let blueCount = 0;
    let purpleCount = 0;
    let redCount = 0;

    cards.forEach(q => {
        const text = `${q.description || ''} ${q.answer || ''}`;
        const yellowMatches = text.match(/card-hl-yellow/g) || [];
        const greenMatches = text.match(/card-hl-green/g) || [];
        const blueMatches = text.match(/card-hl-blue/g) || [];
        const purpleMatches = text.match(/card-hl-purple/g) || [];
        const redMatches = text.match(/card-hl-red/g) || [];

        const totalCardMarks = yellowMatches.length + greenMatches.length + blueMatches.length + purpleMatches.length + redMatches.length;
        if (totalCardMarks > 0) {
            markedCardsCount++;
            totalHighlightsCount += totalCardMarks;
            yellowCount += yellowMatches.length;
            greenCount += greenMatches.length;
            blueCount += blueMatches.length;
            purpleCount += purpleMatches.length;
            redCount += redMatches.length;
        }
    });

    if (highlightsTotalBadge) {
        highlightsTotalBadge.textContent = `${markedCardsCount} card${markedCardsCount !== 1 ? 's' : ''}`;
    }
    if (highlightsSummaryText) {
        highlightsSummaryText.textContent = totalHighlightsCount;
    }

    if (hlCountYellow) hlCountYellow.textContent = yellowCount;
    if (hlCountGreen) hlCountGreen.textContent = greenCount;
    if (hlCountBlue) hlCountBlue.textContent = blueCount;
    if (hlCountPurple) hlCountPurple.textContent = purpleCount;
    if (hlCountRed) hlCountRed.textContent = redCount;
}

let showAllTimelineCards = false;

function renderTimelineFlow(sess) {
    timelineStrip.innerHTML = '';
    const log = sess && sess.answersLog ? sess.answersLog : [];

    if (log.length === 0) {
        timelineStrip.innerHTML = `<p class="text-xs text-gray-400 italic py-2">${t('no_cards_answered_session')}</p>`;
        if (timelineDetailBar) timelineDetailBar.classList.add('hidden');
        if (timelineCounterBadge) {
            timelineCounterBadge.innerHTML = `<span>${t('timeline_most_recent_10')}</span>`;
        }
        return;
    }
    if (timelineDetailBar) {
        timelineDetailBar.classList.remove('hidden');
        timelineDetailBar.innerHTML = `<span class="text-gray-400">${t('timeline_inspect_hint')}</span>`;
    }

    const totalAnswered = log.length;
    // Show either all cards or last 10 answers, with the most recent on the left
    const displayedEntries = showAllTimelineCards ? log.slice().reverse() : log.slice(-10).reverse();

    if (timelineCounterBadge) {
        timelineCounterBadge.style.cursor = 'pointer';
        timelineCounterBadge.title = showAllTimelineCards ? t('timeline_click_last_10') : t('timeline_click_see_all');
        if (showAllTimelineCards) {
            timelineCounterBadge.innerHTML = `<span>&larr; ${t('timeline_all_cards', { total: totalAnswered })} <span class="underline font-normal opacity-80 ml-1">${t('timeline_see_10')}</span></span>`;
        } else {
            timelineCounterBadge.innerHTML = totalAnswered > 10
                ? `<span>&larr; ${t('timeline_10_of_total', { total: totalAnswered })} <span class="underline font-normal opacity-80 ml-1">${t('timeline_see_all')}</span></span>`
                : `<span>&larr; ${t('timeline_recent_round', { total: totalAnswered })}</span>`;
        }
    }

    displayedEntries.forEach((entry, reverseIdx) => {
        const originalCardIdx = totalAnswered - reverseIdx;
        const isLatest = reverseIdx === 0;

        const dot = document.createElement('div');
        const isOk = entry.isCorrect;
        const isAiCorrected = entry.rating === 'ai_corrected';
        const isAnkiHard = entry.rating === 'hard';
        const isAnkiEasy = entry.rating === 'easy';

        let badgeColor = isOk ? 'bg-emerald-500 text-white' : 'bg-red-500 text-white';
        let label = isOk ? '<span class="material-symbols-rounded text-sm">check</span>' : '<span class="material-symbols-rounded text-sm">close</span>';
        if (isAiCorrected) {
            badgeColor = 'bg-amber-400 text-amber-950';
            label = '<span class="material-symbols-rounded text-sm">auto_awesome</span>';
        } else if (isAnkiHard) {
            badgeColor = 'bg-orange-500 text-white';
            label = '<span class="material-symbols-rounded text-sm">bolt</span>';
        } else if (isAnkiEasy) {
            badgeColor = 'bg-blue-500 text-white';
            label = '<span class="material-symbols-rounded text-sm">star</span>';
        }

        const ringEffect = isLatest 
            ? 'ring-2 ring-blue-500 ring-offset-2' 
            : '';

        const safeQuestion = escapeHtml(entry.question || '');
        const safeRating = escapeHtml(entry.rating || '');
        const safeUserAnswer = escapeHtml(entry.userAnswer || '');
        const safeAiExplanation = escapeHtml(entry.aiExplanation || '');
        const safeStatus = isAiCorrected ? t('ai_corrected') : safeRating;
        const recentLabel = isLatest ? t('timeline_last_answered') : t('timeline_nth_recent', { n: reverseIdx + 1 });

        dot.setAttribute('role', 'button');
        dot.setAttribute('tabindex', '0');
        dot.setAttribute('title', recentLabel);
        dot.setAttribute('aria-label', `#${originalCardIdx}: ${entry.question || ''} (${recentLabel})`);
        dot.className = `flex-shrink-0 w-8 h-8 rounded-xl ${badgeColor} ${ringEffect} flex items-center justify-center font-bold text-xs cursor-pointer shadow-sm hover:scale-110 focus:outline-none focus:ring-2 focus:ring-[#3b82f7] transition-transform relative`;
        dot.innerHTML = `
            ${label}
            ${isLatest ? `<span class="absolute -top-1 -right-1 w-2.5 h-2.5 bg-[#3b82f7] rounded-full border-2 border-white" title="${escapeHtml(t('timeline_most_recent_10'))}"></span>` : ''}
        `;

        const showDotDetail = () => {
            if (!timelineDetailBar) return;
            timelineDetailBar.innerHTML = `
                <div class="flex items-center gap-2 min-w-0 flex-1">
                    <span class="font-bold text-gray-900 flex-shrink-0">#${originalCardIdx}</span>
                    <span class="text-gray-700 truncate" title="${safeQuestion}">${safeQuestion || '—'}</span>
                </div>
                <div class="flex items-center gap-3 text-[11px] text-gray-500 flex-shrink-0 flex-wrap">
                    <span>${t('time_label')}: <b class="text-gray-800">${Number(entry.timeSeconds) || 0}s</b></span>
                    <span>${t('status_label')}: <b class="text-gray-800">${safeStatus}</b></span>
                    ${safeUserAnswer ? `<span class="text-[#3b82f7] truncate max-w-[160px]" title="${safeUserAnswer}">${t('typed_label')}: ${safeUserAnswer}</span>` : ''}
                    ${safeAiExplanation ? `<span class="text-purple-700 truncate max-w-[200px]" title="${safeAiExplanation}">IA: ${safeAiExplanation}</span>` : ''}
                </div>
            `;
        };
        dot.addEventListener('mouseenter', showDotDetail);
        dot.addEventListener('focus', showDotDetail);
        dot.addEventListener('click', showDotDetail);
        timelineStrip.appendChild(dot);
    });
}

// ==================== SEÇÃO DE INTELIGÊNCIA ARTIFICIAL ====================

function renderTopicItem(topicObj, idx, topicsList = []) {
    const isAnswered = topicObj.answeredCount > 0;
    const acc = topicObj.accuracy;

    let badgeClass = 'bg-gray-100 text-gray-600';
    let badgeText = t('pending_status');
    let barColor = 'bg-gray-300';
    let barWidth = '0%';

    if (isAnswered) {
        barWidth = `${acc}%`;
        const answeredTopics = Array.isArray(topicsList) ? topicsList.filter(item => item.answeredCount > 0) : [];
        const isBestAnswered = answeredTopics.length > 0 && answeredTopics[answeredTopics.length - 1] === topicObj;
        const isWorstAnswered = answeredTopics.length > 0 && answeredTopics[0] === topicObj;

        if (acc >= 80) {
            badgeClass = 'bg-emerald-100 text-emerald-700 border border-emerald-200';
            badgeText = isBestAnswered ? t('best_subject') : t('high_retention');
            barColor = 'bg-emerald-500';
        } else if (acc >= 60) {
            badgeClass = 'bg-blue-100 text-blue-700 border border-blue-200';
            badgeText = (isWorstAnswered && answeredTopics.length > 1) ? t('attention_review') : t('stable_status');
            barColor = 'bg-blue-500';
        } else {
            badgeClass = 'bg-red-100 text-red-700 border border-red-200';
            badgeText = isWorstAnswered ? t('attention_review') : t('attention_review');
            barColor = 'bg-red-500';
        }
    }

    const safeTopic = escapeHtml(topicObj.topic || t('general_topic'));

    return `
        <div class="p-3.5 rounded-xl bg-gray-50/80 border border-gray-200/70 transition hover:border-purple-300 shadow-xs">
            <div class="flex items-start justify-between gap-2 mb-2">
                <div class="min-w-0 flex-1">
                    <h4 class="text-xs sm:text-sm font-bold text-gray-900 truncate" title="${safeTopic}">
                        ${safeTopic}
                    </h4>
                    <p class="text-[11px] text-gray-500">
                        ${topicObj.cardsCount} ${topicObj.cardsCount !== 1 ? t('cards_unit') : t('card_unit_singular')} ${isAnswered ? `• ${topicObj.correctCount}/${topicObj.answeredCount} ${t('correct_plural')}` : `• ${t('not_answered_round')}`}
                    </p>
                </div>
                <div class="flex items-center gap-1.5 flex-shrink-0">
                    <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${badgeClass}">
                        ${badgeText}
                    </span>
                    <span class="text-xs font-extrabold text-gray-800">
                        ${isAnswered ? `${acc}%` : '--'}
                    </span>
                </div>
            </div>
            <!-- Progress / Retention Bar -->
            <div class="w-full bg-gray-200 h-1.5 rounded-full overflow-hidden shadow-inner">
                <div class="${barColor} h-full rounded-full transition-all duration-500" style="width: ${barWidth}"></div>
            </div>
        </div>
    `;
}

function renderSubjectItem(s, idx, totalSubjects) {
    const acc = s.accuracy;
    let badgeClass = 'bg-blue-100 text-blue-700 border border-blue-200';
    let badgeText = t('stable_status');
    let barColor = 'bg-blue-500';

    if (idx === 0 && s.totalAnswered > 0) {
        badgeClass = 'bg-emerald-100 text-emerald-800 border border-emerald-200';
        badgeText = t('best_subject');
        barColor = 'bg-emerald-500';
    } else if (idx === totalSubjects - 1 && totalSubjects > 1 && acc < 70 && s.totalAnswered > 0) {
        badgeClass = 'bg-amber-100 text-amber-800 border border-amber-200';
        badgeText = t('recommended_focus');
        barColor = 'bg-amber-500';
    } else if (acc >= 80) {
        badgeClass = 'bg-emerald-100 text-emerald-700 border border-emerald-200';
        badgeText = t('high_retention');
        barColor = 'bg-emerald-500';
    }

    const safeSubject = escapeHtml(s.subject || t('general_topic'));
    const safeDeckNames = escapeHtml(s.decks.join(', '));

    return `
        <div class="p-3.5 rounded-xl bg-gray-50/80 border border-gray-200/70 transition hover:border-purple-300 shadow-xs">
            <div class="flex items-start justify-between gap-2 mb-2">
                <div class="min-w-0 flex-1">
                    <h4 class="text-xs sm:text-sm font-bold text-gray-900 truncate" title="${safeSubject}">
                        ${safeSubject}
                    </h4>
                    <p class="text-[11px] text-gray-500 truncate max-w-[200px]" title="${safeDeckNames}">
                        ${s.decks.length} ${s.decks.length !== 1 ? t('decks_unit') : t('deck_unit_singular')}: ${safeDeckNames}
                    </p>
                </div>
                <div class="flex items-center gap-1.5 flex-shrink-0">
                    <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${badgeClass}">
                        ${badgeText}
                    </span>
                    <span class="text-xs font-extrabold text-gray-800">
                        ${s.totalAnswered > 0 ? `${acc}%` : '--'}
                    </span>
                </div>
            </div>
            <!-- Accuracy Bar -->
            <div class="w-full bg-gray-200 h-1.5 rounded-full overflow-hidden shadow-inner">
                <div class="${barColor} h-full rounded-full transition-all duration-500" style="width: ${s.totalAnswered > 0 ? acc : 0}%"></div>
            </div>
            <div class="flex items-center justify-between text-[10px] text-gray-400 mt-1.5">
                <span>${s.totalCorrect}/${s.totalAnswered} ${t('correct_plural')}</span>
                <span>${s.totalSessions} ${s.totalSessions !== 1 ? t('sessions_plural') : t('session_singular')}</span>
            </div>
        </div>
    `;
}

function renderHistorySubjectsSection(subjectsStats) {
    if (!aiHistorySubjectsSection) return;
    if (!subjectsStats || subjectsStats.length === 0) {
        aiHistorySubjectsSection.innerHTML = '';
        return;
    }

    const subjectsHtml = subjectsStats.map((s, idx) => renderSubjectItem(s, idx, subjectsStats.length)).join('');

    aiHistorySubjectsSection.innerHTML = `
        <div class="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm">
            <div class="flex items-center justify-between mb-3 pb-2 border-b border-gray-100">
                <div class="flex items-center gap-2">
                    <span class="material-symbols-rounded text-base align-middle text-purple-600">menu_book</span>
                    <div>
                        <h2 class="font-bold text-base text-gray-900">${t('global_subjects_performance_ai')}</h2>
                        <p class="text-xs text-gray-500">${t('decks_grouped_by_subjects_desc')}</p>
                    </div>
                </div>
                <span class="text-xs font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-700">
                    ${subjectsStats.length} ${subjectsStats.length !== 1 ? t('subjects_unit_plural') : t('subject_unit_singular')}
                </span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                ${subjectsHtml}
            </div>
        </div>
    `;
}

function renderAiDashboard(currentDeckTitle, subjectsStats, topicsStats, gameState, statsData) {
    if (!aiStatsSection) return;

    const safeDeckTitle = escapeHtml(currentDeckTitle || t('deck_default_title'));

    const topicsHtml = topicsStats.length > 0
        ? topicsStats.map((topicObj, idx) => renderTopicItem(topicObj, idx, topicsStats)).join('')
        : `<p class="text-xs text-gray-400 italic py-4 text-center">${t('no_topics_classified')}</p>`;

    aiStatsSection.innerHTML = `
        <div class="space-y-4">
            <!-- Header Bar -->
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-gradient-to-r from-purple-500/10 via-blue-500/10 to-transparent p-4 rounded-2xl border border-purple-200/70">
                <div class="flex items-center gap-2.5">
                    <div class="w-8 h-8 rounded-xl bg-purple-600 text-white flex items-center justify-center shadow-sm">
                        <span class="material-symbols-rounded text-lg leading-none select-none">auto_awesome</span>
                    </div>
                    <div>
                        <div class="flex items-center gap-2">
                            <h2 class="text-sm font-bold text-gray-900">${t('ai_categorization_title')}</h2>
                        </div>
                        <p class="text-xs text-gray-500">${t('ai_categorization_desc')}</p>
                    </div>
                </div>

                <div class="flex items-center gap-2 self-end sm:self-auto flex-wrap">
                    ${subjectsStats.length > 0 ? `
                    <button type="button" id="btn-jump-history-subjects" class="text-xs font-semibold px-3 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 border border-purple-200 text-purple-700 transition shadow-2xs flex items-center gap-1 cursor-pointer">
                        <span class="material-symbols-rounded text-sm leading-none select-none">menu_book</span>
                        <span>${t('view_subjects_in_history')} (${subjectsStats.length})</span>
                    </button>` : ''}
                    <button id="btn-refresh-ai-stats" class="text-xs font-semibold px-3 py-1.5 rounded-xl bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 transition shadow-xs flex items-center gap-1.5 cursor-pointer" title="${t('recalculate_ai_cat_tooltip')}">
                        <span class="material-symbols-rounded text-sm leading-none select-none">refresh</span>
                        <span>${t('recategorize_with_ai')}</span>
                    </button>
                </div>
            </div>

            <!-- Current Deck Topics Panel (Global Subjects live in Tab 2 to avoid duplication — L233) -->
            <div class="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm">
                <div class="flex items-center justify-between mb-3 pb-2 border-b border-gray-100 flex-wrap gap-2">
                    <div>
                        <h3 class="font-bold text-sm text-gray-900 flex items-center gap-1.5">
                            <span class="material-symbols-rounded text-base text-purple-600">topic</span> ${t('topics_of_this_deck')}
                        </h3>
                        <p class="text-[11px] text-gray-500 truncate max-w-[260px]" title="${safeDeckTitle}">
                            ${safeDeckTitle}
                        </p>
                    </div>
                    <div class="flex items-center gap-1.5 flex-shrink-0">
                        <span class="text-[10px] font-medium text-amber-700 bg-amber-50 border border-amber-200/60 px-1.5 py-0.5 rounded-md" title="${t('worst_to_best_tooltip')}">
                            ${t('worst_to_best_label')}
                        </span>
                        <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-700">
                            ${topicsStats.length} ${topicsStats.length !== 1 ? t('topics_unit_plural') : t('topic_unit_singular')}
                        </span>
                    </div>
                </div>

                <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-[360px] overflow-y-auto custom-scrollbar pr-1" id="ai-topics-list">
                    ${topicsHtml}
                </div>
            </div>
        </div>
    `;

    document.getElementById('btn-jump-history-subjects')?.addEventListener('click', () => {
        switchTab('history');
        setTimeout(() => {
            aiHistorySubjectsSection?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
    });

    document.getElementById('btn-refresh-ai-stats')?.addEventListener('click', () => {
        if (!isUserPro()) {
            openProModal();
            return;
        }
        triggerAiCategorization(gameState, statsData);
    });

    // Also update Tab 2 Subjects section if present
    if (aiHistorySubjectsSection) {
        renderHistorySubjectsSection(subjectsStats);
    }
}

function renderAiSection(gameState, statsData, isLiveUpdate = false, sessionToUse = null) {
    if (!aiStatsSection) return;

    const currentDeckTitle = gameState.deckTitle || (localStorage.getItem('flashcardsActiveMode') === 'notebook' ? 'Caderno' : (localStorage.getItem('flashcardsActiveMode') === 'exam' ? 'Semana de Provas' : 'Flashcards'));
    const categories = getStoredAiCategories();
    const activeSession = sessionToUse || (statsData.currentSession && statsData.currentSession.cardsAnswered > 0 ? statsData.currentSession : (statsData.history && statsData.history[0])) || statsData.currentSession || null;

    // Check if the deck/cards are already categorized (either in JSON cards or in stored categories)
    const alreadyCategorized = isDeckCategorized({
        allQuestions: gameState.allQuestions || [],
        currentDeckTitle,
        categories
    });

    // If ALREADY CATEGORIZED: render the dashboard immediately!
    if (alreadyCategorized) {
        const { subjectsStats, topicsStats } = computeAiStats({
            categories,
            currentDeckTitle,
            allQuestions: gameState.allQuestions || [],
            currentSession: activeSession,
            history: statsData.history
        });

        renderAiDashboard(currentDeckTitle, subjectsStats, topicsStats, gameState, statsData);
        return;
    }

    // IF USER IS NOT PRO: Display Paywalled UI (CTA stays vibrant full-contrast outside .is-paywalled — L236)
    if (!isUserPro()) {
        aiStatsSection.innerHTML = `
            <div id="paywalled-stats-ai-card" class="bg-gradient-to-b from-purple-500/8 via-blue-500/5 to-white p-5 sm:p-6 rounded-2xl border border-purple-200/80 shadow-sm relative overflow-hidden cursor-pointer group">
                <div class="paywall-badge-pill">
                    <img src="../assets/img/paywall.svg" alt="Pro"><span>PRO</span>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div class="is-paywalled space-y-1 flex-1 min-w-0">
                        <div class="flex items-center gap-2">
                            <span class="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-700 border border-purple-200/80">
                                <span class="material-symbols-rounded text-xs leading-none">auto_awesome</span>
                                ${t('ai_badge_short')}
                            </span>
                            <span class="text-xs text-gray-500 font-medium">${t('semantic_categorization_badge')}</span>
                        </div>
                        <h2 class="text-base sm:text-lg font-bold text-gray-900">${t('subjects_and_topics_performance_ai')}</h2>
                        <p class="text-xs text-gray-600 max-w-xl leading-relaxed">
                            ${t('pro_exclusive_categorization_desc')}
                        </p>
                    </div>

                    <div class="flex items-center gap-2 flex-shrink-0 relative z-10">
                        <button id="btn-paywall-stats-ai" type="button" class="m3-btn-expressive m3-btn-filled px-4 py-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 whitespace-nowrap shadow-md bg-[#3b82f7] hover:bg-blue-600 text-white cursor-pointer">
                            <span class="material-symbols-rounded text-base leading-none">lock_open</span>
                            <span>${t('unlock_with_pro_btn')}</span>
                        </button>
                    </div>
                </div>
            </div>
        `;

        document.getElementById('paywalled-stats-ai-card')?.addEventListener('click', () => {
            openProModal();
        });
        if (aiHistorySubjectsSection) aiHistorySubjectsSection.innerHTML = '';
        return;
    }

    // Case 2: Loading State
    if (isAiLoading) {
        return;
    }

    if (isLiveUpdate) return;

    // Case 3: Deck not yet categorized, Pro user -> Show Categorize Button
    aiStatsSection.innerHTML = `
        <div class="bg-gradient-to-r from-purple-500/10 via-blue-500/10 to-transparent p-5 sm:p-6 rounded-2xl border border-purple-200/80 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div class="space-y-1">
                <div class="flex items-center gap-2">
                    <span class="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-purple-100 text-purple-700">
                        <span class="material-symbols-rounded text-xs leading-none">auto_awesome</span>
                        ${t('ai_badge_short')}
                    </span>
                    <span class="text-xs text-gray-500 font-medium">${t('semantic_categorization_badge')}</span>
                </div>
                <h2 class="text-base sm:text-lg font-bold text-gray-900">${t('categorize_deck_with_ai_title')}</h2>
                <p class="text-xs text-gray-600 max-w-xl">
                    ${t('categorize_deck_with_ai_desc', { title: escapeHtml(currentDeckTitle) })}
                </p>
            </div>
            <div class="flex items-center gap-2 flex-shrink-0">
                <button id="btn-generate-ai-stats"
                    class="px-4 py-2.5 rounded-xl font-bold text-xs text-white bg-purple-600 hover:bg-purple-700 active:scale-[0.98] transition shadow-md flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer">
                    <span class="material-symbols-rounded text-base leading-none select-none">auto_awesome</span>
                    <span>${t('categorize_with_ai_btn')}</span>
                </button>
            </div>
        </div>
    `;

    document.getElementById('btn-generate-ai-stats')?.addEventListener('click', () => {
        triggerAiCategorization(gameState, statsData);
    });

    if (aiHistorySubjectsSection) aiHistorySubjectsSection.innerHTML = '';
}

async function triggerAiCategorization(gameState, statsData) {
    if (!isUserPro()) {
        openProModal();
        return;
    }

    isAiLoading = true;
    if (aiStatsSection) {
        aiStatsSection.innerHTML = `
            <div class="bg-white p-8 rounded-2xl border border-purple-200 shadow-sm flex flex-col items-center justify-center text-center space-y-3 py-10">
                <m3-loading-indicator contained size="48px" aria-hidden="true" style="--m3-loading-indicator-color: #9333ea; --m3-loading-indicator-container-color: #f3e8ff;"></m3-loading-indicator>
                <div class="space-y-1">
                    <h3 class="text-sm font-bold text-gray-900">${t('analyzing_decks_gemini_title')}</h3>
                    <p class="text-xs text-gray-500 max-w-md">
                        ${t('analyzing_decks_gemini_desc')}
                    </p>
                </div>
            </div>
        `;
    }

    try {
        const activeMode = localStorage.getItem('flashcardsActiveMode') || 'normal';
        const currentDeckTitle = gameState.deckTitle || (activeMode === 'notebook' ? 'Caderno' : (activeMode === 'exam' ? 'Semana de Provas' : 'Flashcards'));
        const historyDeckTitles = (statsData.history || []).map(s => s.deckTitle).filter(Boolean);
        const deckTitles = Array.from(new Set([currentDeckTitle, ...historyDeckTitles]));
        const cards = (gameState.allQuestions || []).filter(q => q.type !== 'divisor' && q.type !== 'divider' && q.type !== 'note');
        const existingCategories = getStoredAiCategories() || { knownSubjects: [], knownTopicsByDeck: {} };

        const categorizedResult = await callGeminiFlashLiteCategorization({
            currentDeckTitle,
            deckTitles,
            cards,
            existingCategories
        });

        // Persist aiTopic directly into the stored allQuestions array
        try {
            const storageKey = getActiveStorageKey();
            const rawStored = localStorage.getItem(storageKey);
            if (rawStored) {
                const parsedStored = JSON.parse(rawStored);
                if (parsedStored.allQuestions) {
                    const sigMap = categorizedResult.updatedCategories?.cardTopicsBySignature || {};
                    const deckSubj = categorizedResult.updatedCategories?.deckSubjectMap?.[currentDeckTitle];
                    parsedStored.allQuestions.forEach(q => {
                        const sig = getCardSignature(q);
                        if (sig && sigMap[sig]) {
                            q.aiTopic = sigMap[sig];
                            q.topic = sigMap[sig];
                        }
                        if (deckSubj) {
                            q.aiSubject = deckSubj;
                            q.subject = deckSubj;
                        }
                    });
                    localStorage.setItem(storageKey, encodeStoragePayload(parsedStored));
                    gameState.allQuestions = parsedStored.allQuestions;
                }
            }
        } catch (e) {
            console.warn("Erro ao persistir aiTopic nos cards do jogo:", e);
        }

        isAiLoading = false;
        showStatsPill(t('ai_stats_generated_toast'), true);
        renderAiSection(gameState, statsData);

    } catch (err) {
        console.error("Erro na categorização IA:", err);
        isAiLoading = false;
        if (!aiStatsSection) return;

        aiStatsSection.innerHTML = `
            <div class="bg-red-50 border border-red-200 p-5 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div class="space-y-1">
                    <div class="flex items-center gap-2">
                        <span class="material-symbols-rounded text-base text-red-600 align-middle">warning</span>
                        <h3 class="text-sm font-bold text-red-800">${t('ai_stats_error_title')}</h3>
                    </div>
                    <p id="ai-stats-error-text" class="text-xs text-red-700 max-w-lg"></p>
                </div>
                <div class="flex items-center gap-2 flex-shrink-0">
                    <button id="btn-retry-ai" class="px-3.5 py-2 rounded-xl text-xs font-bold text-white bg-red-600 hover:bg-red-700 transition shadow-sm">
                        ${t('try_again')}
                    </button>
                </div>
            </div>
        `;
        const errTextEl = document.getElementById('ai-stats-error-text');
        if (errTextEl) {
            errTextEl.textContent = (err && err.message) ? err.message : t('ai_stats_error_fallback');
        }

        document.getElementById('btn-retry-ai')?.addEventListener('click', () => {
            triggerAiCategorization(gameState, statsData);
        });
    }
}

// --- CALENDÁRIO DE ATIVIDADE (HEATMAP) & STREAK FREEZE ---
function formatCellTitle(day) {
    const [y, m, d] = day.dateStr.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d);
    const formatted = dateObj.toLocaleDateString(getCurrentLanguage(), { weekday: 'short', day: 'numeric', month: 'short' });
    if (day.isGoalMet) {
        return `${formatted}: ${day.count} ${day.count === 1 ? t('card_solved_singular') : t('cards_solved_plural')} (${t('heatmap_goal_met')})`;
    }
    if (day.isFrozen) {
        return `${formatted}: ${t('streak_protected_by_freeze_cell')}`;
    }
    if (day.count > 0) {
        return `${formatted}: ${day.count} ${day.count === 1 ? t('card_solved_singular') : t('cards_solved_plural')}`;
    }
    return `${formatted}: 0 ${t('cards_unit')}`;
}

function renderActivityHeatmap(statsData) {
    if (!activityHeatmap) return;

    const streakData = getDailyStreak();
    const streakVal = Number(streakData.streak) || 0;
    const freezesAvail = typeof streakData.freezesAvailable === 'number' ? streakData.freezesAvailable : 1;
    const frozenDatesSet = new Set(streakData.frozenDates || []);
    const goalMetDatesSet = new Set(streakData.goalMetDates || []);

    // 1. Atualiza badge de sequência diária no cabeçalho
    if (heatmapStreakVal) {
        heatmapStreakVal.textContent = `${streakVal} ${streakVal === 1 ? t('day') : t('days')}`;
        const streakFireIcon = document.getElementById('heatmap-streak-fire-icon');
        const isTodayGoalMet = goalMetDatesSet.has(getTodayDateString());
        if (streakFireIcon) {
            if (isTodayGoalMet) {
                streakFireIcon.className = 'material-symbols-rounded text-sm text-amber-600 select-none';
                streakFireIcon.textContent = 'local_fire_department';
            } else {
                streakFireIcon.className = 'material-symbols-rounded text-sm text-amber-500 select-none';
                streakFireIcon.textContent = 'local_fire_department';
            }
        }
    }

    // 2. Atualiza status de Streak Freeze no cabeçalho
    if (heatmapFreezeStatus) {
        let freezeHtml = `
            <div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl ${freezesAvail > 0 ? 'bg-cyan-50 text-cyan-800 border-cyan-200/90' : 'bg-gray-50 text-gray-600 border-gray-200'} border text-xs font-bold shadow-2xs" title="${escapeHtml(t('streak_freeze_tooltip'))}">
                <span class="material-symbols-rounded text-sm select-none">ac_unit</span>
                <span>${freezesAvail}/2 ${freezesAvail === 1 ? t('active_protection_singular') : t('active_protections_plural')}</span>
            </div>
        `;
        if (streakData.streakProtectedByFreeze) {
            freezeHtml += `
                <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-blue-50 border border-blue-200 text-blue-700 text-xs font-bold animate-pulse" title="${t('streak_protected_title')}">
                    <span class="material-symbols-rounded text-sm">shield</span>
                    <span>${t('streak_protected_recently')}</span>
                </div>
            `;
        }
        heatmapFreezeStatus.innerHTML = freezeHtml;
    }

    // 3. Obtém o mapa consolidado de resolução diária (Streak History + Histórico de Sessões)
    const activityMap = getHeatmapActivityMap(statsData?.history || [], statsData?.currentSession || null);

    // 4. Configuração da janela temporal: 20 semanas alinhadas pelo domingo
    const TOTAL_WEEKS = 20;
    const now = new Date();
    const todayStr = getTodayDateString(now);
    const dayOfWeek = now.getDay(); // 0 = Domingo, 6 = Sábado

    const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    startDate.setDate(startDate.getDate() - dayOfWeek - ((TOTAL_WEEKS - 1) * 7));

    const isEn = getCurrentLanguage() === 'en-US';
    const MONTH_LABELS = isEn
        ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
        : ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const DAY_LABELS = isEn
        ? ['', 'Mon', '', 'Wed', '', 'Fri', '']
        : ['', 'Seg', '', 'Qua', '', ['S', 'ex'].join(''), ''];

    const weeks = [];
    let runningDate = new Date(startDate);
    let prevMonth = -1;
    let totalActiveDays = 0;
    let totalPeriodCards = 0;

    for (let w = 0; w < TOTAL_WEEKS; w++) {
        const weekDays = [];
        let monthHeader = null;

        for (let d = 0; d < 7; d++) {
            const dateStr = getTodayDateString(runningDate);
            const m = runningDate.getMonth();

            // Mostra o rótulo do mês na primeira coluna em que o mês surge
            if (d === 0 && m !== prevMonth) {
                monthHeader = MONTH_LABELS[m];
                prevMonth = m;
            }

            const isToday = (dateStr === todayStr);
            const isFuture = (runningDate > now && !isToday);
            const count = Number(activityMap[dateStr]) || 0;
            const isFrozen = frozenDatesSet.has(dateStr);
            const isGoalMet = goalMetDatesSet.has(dateStr);

            if (!isFuture) {
                if (count > 0 || isGoalMet) {
                    totalActiveDays++;
                    totalPeriodCards += count;
                } else if (isFrozen) {
                    totalActiveDays++;
                }
            }

            weekDays.push({
                dateStr,
                dateObj: new Date(runningDate),
                dayOfWeek: d,
                count,
                isFrozen,
                isGoalMet,
                isToday,
                isFuture
            });

            runningDate.setDate(runningDate.getDate() + 1);
        }

        weeks.push({
            monthHeader,
            days: weekDays
        });
    }

    // 5. Renderização da grade em HTML
    let html = `<div class="flex flex-col gap-1.5 select-none w-full">`;

    // Linha de cabeçalho dos meses
    html += `<div class="flex items-center gap-1 text-[11px] font-semibold text-gray-400 pl-8">`;
    for (let w = 0; w < TOTAL_WEEKS; w++) {
        const mLabel = weeks[w].monthHeader || '';
        html += `<div class="w-4 sm:w-4.5 text-left truncate overflow-visible">${mLabel}</div>`;
    }
    html += `</div>`;

    // Linha principal com rótulos de dias da semana + colunas de semanas
    html += `<div class="flex items-start gap-2">`;

    // Coluna esquerda com os dias da semana (Seg, Qua, Sex)
    html += `<div class="flex flex-col gap-1 text-[10px] text-gray-400 font-medium w-6 text-right pt-0.5">`;
    for (let d = 0; d < 7; d++) {
        html += `<div class="h-4 sm:h-4.5 flex items-center justify-end leading-none">${DAY_LABELS[d] || ''}</div>`;
    }
    html += `</div>`;

    // Colunas de semanas com as células diárias
    html += `<div class="flex gap-1 items-start">`;
    for (let w = 0; w < TOTAL_WEEKS; w++) {
        html += `<div class="flex flex-col gap-1">`;
        for (let d = 0; d < 7; d++) {
            const day = weeks[w].days[d];

            if (day.isFuture) {
                html += `<div class="w-4 h-4 sm:w-4.5 sm:h-4.5 rounded-xs opacity-0 pointer-events-none"></div>`;
                continue;
            }

            let colorClasses = 'bg-gray-100 border border-gray-200/50 hover:bg-gray-200';
            let cellContent = '';

            if (day.isGoalMet) {
                colorClasses = 'bg-amber-100 text-amber-800 border-2 border-amber-400 font-bold text-[8px] flex items-center justify-center';
                cellContent = '<span class="material-symbols-rounded text-[11px] text-amber-600 select-none leading-none">local_fire_department</span>';
            } else if (day.isFrozen) {
                colorClasses = 'bg-cyan-100 text-cyan-800 border-2 border-cyan-400 font-bold text-[8px] flex items-center justify-center';
                cellContent = '<span class="material-symbols-rounded text-[10px] select-none leading-none">ac_unit</span>';
            } else if (day.count >= 30) {
                colorClasses = 'bg-emerald-700 border border-emerald-800 text-white';
            } else if (day.count >= 15) {
                colorClasses = 'bg-emerald-500 border border-emerald-600 text-white';
            } else if (day.count >= 5) {
                colorClasses = 'bg-emerald-300 border border-emerald-400 text-emerald-950';
            } else if (day.count >= 1) {
                colorClasses = 'bg-emerald-100 border border-emerald-200/80 text-emerald-800';
            }

            const todayRing = day.isToday ? 'ring-2 ring-blue-500 ring-offset-1 z-1' : '';

            html += `<div 
                class="heatmap-cell w-4 h-4 sm:w-4.5 sm:h-4.5 rounded-xs transition-all duration-150 cursor-pointer hover:scale-130 hover:z-20 ${colorClasses} ${todayRing}"
                data-date="${day.dateStr}"
                data-count="${day.count}"
                data-frozen="${day.isFrozen}"
                data-goal-met="${day.isGoalMet}"
                data-today="${day.isToday}"
                title="${formatCellTitle(day)}"
            >${cellContent}</div>`;
        }
        html += `</div>`;
    }
    html += `</div>`; // Fim week columns
    html += `</div>`; // Fim grid row
    html += `</div>`; // Fim container

    activityHeatmap.innerHTML = html;

    // 6. Resumo inicial na barra de detalhes
    const daysUnit = totalActiveDays === 1 ? t('active_day_singular') : t('active_days_plural');
    const cardsUnit = totalPeriodCards === 1 ? t('card_reviewed_singular') : t('cards_reviewed_plural');
    const defaultSummary = `<span class="text-gray-500"><span class="material-symbols-rounded text-sm align-middle mr-0.5">bar_chart</span> ${t('heatmap_summary_days', { days: totalActiveDays, daysUnit, cards: totalPeriodCards, cardsUnit })}</span>`;
    if (heatmapHoverInfo) {
        heatmapHoverInfo.innerHTML = defaultSummary;
    }

    // 7. Eventos de hover e clique para inspeção rápida
    const cells = activityHeatmap.querySelectorAll('.heatmap-cell');
    cells.forEach(cell => {
        const dateStr = cell.getAttribute('data-date');
        const count = Number(cell.getAttribute('data-count')) || 0;
        const isFrozen = cell.getAttribute('data-frozen') === 'true';
        const isGoalMet = cell.getAttribute('data-goal-met') === 'true';
        const isToday = cell.getAttribute('data-today') === 'true';

        const showDetail = () => {
            if (!heatmapHoverInfo) return;
            const [y, m, d] = dateStr.split('-').map(Number);
            const dateObj = new Date(y, m - 1, d);
            const formatted = dateObj.toLocaleDateString(getCurrentLanguage(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
            const capFormatted = escapeHtml(formatted.charAt(0).toUpperCase() + formatted.slice(1));

            if (isGoalMet) {
                heatmapHoverInfo.innerHTML = `<span class="text-amber-700 font-bold inline-flex items-center gap-1"><span class="material-symbols-rounded text-sm select-none">local_fire_department</span> ${capFormatted}</span>: <span class="text-amber-950 font-extrabold">${count} ${count === 1 ? t('card_solved_singular') : t('cards_solved_plural')}</span> <span class="text-xs bg-amber-100 text-amber-800 font-bold px-1.5 py-0.5 rounded">${t('heatmap_goal_met')}</span>${isToday ? ` <span class="text-xs bg-blue-100 text-blue-700 font-bold px-1.5 py-0.5 rounded">${t('today_badge')}</span>` : ''}`;
            } else if (isFrozen) {
                heatmapHoverInfo.innerHTML = `<span class="text-cyan-700 font-bold inline-flex items-center gap-1"><span class="material-symbols-rounded text-sm select-none">ac_unit</span> ${capFormatted}</span>: <span class="text-gray-700 font-medium">${t('streak_protected_by_freeze_hover')}</span>`;
            } else if (count > 0) {
                heatmapHoverInfo.innerHTML = `<span class="text-gray-900 font-bold">${capFormatted}</span>: <span class="text-emerald-600 font-extrabold">${count} ${count === 1 ? t('card_solved_singular') : t('cards_solved_plural')}</span>${isToday ? ` <span class="text-xs bg-blue-100 text-blue-700 font-bold px-1.5 py-0.5 rounded">${t('today_badge')}</span>` : ''}`;
            } else {
                heatmapHoverInfo.innerHTML = `<span class="text-gray-700 font-medium">${capFormatted}</span>: <span class="text-gray-400">${t('no_card_solved')}</span>${isToday ? ` <span class="text-xs bg-blue-100 text-blue-700 font-bold px-1.5 py-0.5 rounded">${t('today_badge')}</span>` : ''}`;
            }
        };

        cell.addEventListener('mouseenter', showDetail);
        cell.addEventListener('click', showDetail);
    });

    activityHeatmap.addEventListener('mouseleave', () => {
        if (heatmapHoverInfo) {
            heatmapHoverInfo.innerHTML = defaultSummary;
        }
    });
}

// --- TAB 2: HISTORY ---
function renderHistory(statsData) {
    const history = statsData.history || [];
    historyBadgeCount.textContent = history.length;

    // Render Activity Heatmap & Streak Freeze
    try {
        renderActivityHeatmap(statsData);
    } catch (e) {
        console.error('Error rendering activity heatmap:', e);
    }

    // Summary numbers
    alltimeSessions.textContent = statsData.allTime ? statsData.allTime.totalSessions || history.length : history.length;
    
    const totalSeconds = statsData.allTime ? statsData.allTime.totalTimeSeconds || 0 : 0;
    const hours = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    alltimeTime.textContent = `${hours}h ${mins}m`;

    alltimeCards.textContent = statsData.allTime ? statsData.allTime.totalCardsAnswered || 0 : 0;
    
    const totalAns = statsData.allTime ? statsData.allTime.totalCardsAnswered || 0 : 0;
    const totalCorr = statsData.allTime ? statsData.allTime.totalCorrect || 0 : 0;
    const histAcc = totalAns > 0 ? Math.round((totalCorr / totalAns) * 100) : 0;
    alltimeAccuracy.textContent = `${histAcc}%`;

    if (alltimeBestStreak) {
        const bestStreak = Math.max(0, Number(statsData.allTime?.bestStreakAllTime) || 0);
        const valElem = document.getElementById('alltime-best-streak-val');
        if (valElem) {
            valElem.textContent = String(bestStreak);
        } else {
            alltimeBestStreak.textContent = '';
            const fireIcon = document.createElement('span');
            fireIcon.className = 'material-symbols-rounded text-xl text-amber-500 select-none';
            fireIcon.textContent = 'local_fire_department';
            const countSpan = document.createElement('span');
            countSpan.textContent = String(bestStreak);
            alltimeBestStreak.append(fireIcon, document.createTextNode(' '), countSpan);
        }
    }

    // Render Accuracy Chart
    try {
        renderAccuracyChart(history);
    } catch (e) {
        console.error('Error rendering accuracy chart:', e);
    }

    // Render Past Sessions List
    historyList.innerHTML = '';
    if (history.length === 0) {
        historyList.innerHTML = `
            <div class="text-center py-8 text-gray-400">
                <p class="text-sm">${t('no_past_sessions')}</p>
                <p class="text-xs mt-1">${t('complete_round_hint')}</p>
            </div>
        `;
        return;
    }

    const currentLang = getCurrentLanguage();
    history.forEach((sess, idx) => {
        const dateStr = new Date(sess.startTime).toLocaleDateString(currentLang, {
            day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
        });

        const acc = sess.accuracy !== undefined ? sess.accuracy : 0;
        const accColor = acc >= 80 ? 'text-emerald-600 bg-emerald-50 border-emerald-200' :
            acc >= 65 ? 'text-amber-600 bg-amber-50 border-amber-200' :
            'text-red-600 bg-red-50 border-red-200';

        const safeCards = Number(sess.cardsAnswered) || 0;
        const safeDuration = escapeHtml(formatSeconds(sess.durationSeconds));
        const safeStreak = Number(sess.bestStreak) || 0;
        const safeAcc = Number(acc) || 0;
        const safeIdx = Number(history.length - idx) || 0;
        const safeTitle = escapeHtml(sess.deckTitle || 'Flashcards');
        const safeDate = escapeHtml(dateStr);

        const card = document.createElement('div');
        card.className = 'p-3 sm:p-4 rounded-xl border border-gray-200 hover:border-blue-400 transition bg-gray-50/50 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3';
        card.innerHTML = `
            <div class="flex items-center gap-3 min-w-0">
                <div class="w-10 h-10 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center font-bold text-xs flex-shrink-0">
                    #${safeIdx}
                </div>
                <div class="min-w-0">
                    <div class="flex items-center gap-2">
                        <h3 class="font-bold text-sm text-gray-900 truncate">${safeTitle}</h3>
                        <span class="text-[10px] px-2 py-0.5 rounded-full font-medium ${sess.completed ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-200 text-gray-700'}">
                            ${sess.completed ? t('session_completed') : t('session_partial')}
                        </span>
                    </div>
                    <p class="text-xs text-gray-500 mt-0.5">${safeDate} • ${t('duration')}: ${safeDuration} • ${safeCards} ${safeCards === 1 ? t('card_unit_singular') : t('cards_unit')}</p>
                </div>
            </div>

            <div class="flex items-center gap-3 w-full sm:w-auto justify-between sm:justify-end">
                ${safeStreak > 0 ? `<span class="text-xs text-amber-600 font-semibold flex items-center gap-1"><span class="material-symbols-rounded text-sm text-amber-500 select-none">local_fire_department</span> <span>${safeStreak}</span></span>` : ''}
                <div class="px-3 py-1 rounded-xl border ${accColor} text-sm font-extrabold">
                    ${safeAcc}%
                </div>
            </div>
        `;
        historyList.appendChild(card);
    });
}

function renderAccuracyChart(history) {
    accuracyChartContainer.innerHTML = '';
    if (!history || history.length === 0) {
        accuracyChartContainer.innerHTML = `<p class="text-xs text-gray-400 italic m-auto">${t('no_session_history_chart')}</p>`;
        chartTrendBadge.classList.add('hidden');
        if (accuracyChartDetailBar) accuracyChartDetailBar.classList.add('hidden');
        return;
    }

    // Chronological order: oldest (left) -> newest / Atual (right), max 12 sessions (L232)
    const chartData = [...history]
        .sort((a, b) => (b.startTime || b.endTime || 0) - (a.startTime || a.endTime || 0))
        .slice(0, 12)
        .reverse();

    if (chartData.length >= 2) {
        const recent = chartData[chartData.length - 1].accuracy || 0;
        const older = chartData[0].accuracy || 0;
        const diff = recent - older;
        const trendIcon = diff >= 0 ? 'trending_up' : 'trending_down';
        const trendPrefix = diff >= 0 ? '+' : '';
        chartTrendBadge.innerHTML = `<span class="material-symbols-rounded text-sm align-middle">${trendIcon}</span> ${trendPrefix}${diff}%`;
        chartTrendBadge.className = `text-xs font-bold px-2.5 py-1 rounded-full ${
            diff >= 0 ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-800'
        }`;
        chartTrendBadge.classList.remove('hidden');
    } else {
        chartTrendBadge.classList.add('hidden');
    }

    if (accuracyChartDetailBar) {
        accuracyChartDetailBar.classList.remove('hidden');
        accuracyChartDetailBar.innerHTML = `<span class="text-gray-400">${t('chart_inspect_hint')}</span>`;
    }

    const currentLang = getCurrentLanguage();
    chartData.forEach((item, index) => {
        const isLatest = index === chartData.length - 1;
        const acc = item.accuracy !== undefined ? item.accuracy : 0;
        const heightPct = Math.max(8, Math.min(100, acc));

        const barColor = acc >= 80 ? 'bg-emerald-500 hover:bg-emerald-600' :
            acc >= 65 ? 'bg-amber-500 hover:bg-amber-600' : 'bg-red-500 hover:bg-red-600';

        const label = isLatest ? t('current_chart_label') : `S${index + 1}`;

        const safeAcc = Number(acc) || 0;
        const safeCards = Number(item.cardsAnswered) || 0;
        const safeDuration = escapeHtml(formatSeconds(item.durationSeconds));
        const safeLabel = escapeHtml(label);
        const safeDeck = escapeHtml(item.deckTitle || 'Flashcards');
        const safeDate = item.startTime ? escapeHtml(new Date(item.startTime).toLocaleDateString(currentLang, { day: '2-digit', month: 'short' })) : '';

        const col = document.createElement('div');
        col.setAttribute('role', 'button');
        col.setAttribute('tabindex', '0');
        col.className = 'flex-1 flex flex-col items-center justify-end h-full group relative cursor-pointer min-w-[28px] focus:outline-none';

        const accSpan = document.createElement('span');
        accSpan.className = `text-[10px] font-bold mb-1 transition-opacity ${isLatest ? 'text-gray-800 opacity-100' : 'text-gray-600 opacity-70 group-hover:opacity-100 group-focus:opacity-100'}`;
        accSpan.textContent = `${safeAcc}%`;

        const bar = document.createElement('div');
        bar.className = `w-full max-w-[36px] ${barColor} rounded-t-lg transition-all duration-500 ${isLatest ? 'ring-2 ring-[#3b82f7]/50 ring-offset-1' : ''}`;
        bar.style.height = `${heightPct}%`;

        const lblSpan = document.createElement('span');
        lblSpan.className = `text-[9px] mt-1 font-mono ${isLatest ? 'text-[#3b82f7] font-bold' : 'text-gray-400'}`;
        lblSpan.textContent = safeLabel;

        const showBarDetail = () => {
            if (!accuracyChartDetailBar) return;
            accuracyChartDetailBar.innerHTML = `
                <div class="flex items-center gap-2 min-w-0">
                    <span class="font-bold text-gray-900">${safeLabel}</span>
                    <span class="text-gray-700 truncate">${safeDeck}</span>
                    ${safeDate ? `<span class="text-gray-400">(${safeDate})</span>` : ''}
                </div>
                <div class="flex items-center gap-3 font-semibold text-gray-700 flex-shrink-0">
                    <span class="text-emerald-700">${safeAcc}% ${t('accuracy_suffix')}</span>
                    <span>${safeCards} ${safeCards === 1 ? t('card_unit_singular') : t('cards_unit')} • ${safeDuration}</span>
                </div>
            `;
        };

        col.addEventListener('mouseenter', showBarDetail);
        col.addEventListener('focus', showBarDetail);
        col.addEventListener('click', showBarDetail);

        col.append(accSpan, bar, lblSpan);
        accuracyChartContainer.appendChild(col);
    });
}

// --- TAB 3: STRUGGLING CARDS ---
function renderStrugglingCards(sess) {
    strugglingList.innerHTML = '';
    const strugglingObj = sess && sess.strugglingCards ? sess.strugglingCards : {};
    const ignored = (sess && sess.ignoredStrugglingKeys) || [];

    // Filter out ignored cards
    const validEntries = Object.entries(strugglingObj).filter(([key]) => !ignored.includes(key));

    // Sort in descending order of incorrectCount (cards with most errors first)
    validEntries.sort((a, b) => (b[1].incorrectCount || 0) - (a[1].incorrectCount || 0));

    // Leave strictly the top 20 cards with most errors
    const top20Entries = validEntries.slice(0, 20);

    strugglingBadgeCount.textContent = top20Entries.length;
    if (top20Entries.length > 0) {
        strugglingBadgeCount.classList.remove('hidden');
        addAllToNotebookBtn.classList.remove('hidden');
    } else {
        strugglingBadgeCount.classList.add('hidden');
        addAllToNotebookBtn.classList.add('hidden');
    }

    if (top20Entries.length === 0) {
        strugglingList.innerHTML = `
            <div class="text-center py-8 text-gray-400">
                <p class="text-sm font-semibold text-emerald-600 flex items-center justify-center gap-1.5"><span class="material-symbols-rounded text-base text-emerald-500">celebration</span> ${t('no_struggling_cards')}</p>
                <p class="text-xs mt-1">${t('struggling_cards_desc')}</p>
            </div>
        `;
        return;
    }

    top20Entries.forEach(([key, item], idx) => {
        const cardEl = document.createElement('div');
        cardEl.className = 'p-4 rounded-xl border border-gray-200 bg-gray-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition hover:border-gray-300 shadow-xs';
        const safeDesc = escapeHtml(item.description || '');
        const safeAns = escapeHtml(item.answer || t('consult_card'));
        const safeRating = escapeHtml(item.lastRating || t('i_missed'));
        const safeType = escapeHtml(item.type || 'open');
        const errCount = Number(item.incorrectCount) || 1;
        const errText = t('errors_label', { count: errCount, s: errCount > 1 ? 's' : '' });

        cardEl.innerHTML = `
            <div class="space-y-1 flex-1 min-w-0">
                <div class="flex items-center gap-2 mb-1">
                    <span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-200 text-gray-600 font-mono">
                        #${idx + 1}
                    </span>
                    <span class="px-2 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-bold">
                        ${errText}
                    </span>
                    <span class="text-[10px] text-gray-400">
                        ${t('last_rating_label')}: ${safeRating}
                    </span>
                </div>
                <p class="text-sm font-semibold text-gray-800 leading-snug">${safeDesc}</p>
                <p class="text-xs text-emerald-600 font-medium">${t('answer_label')}: ${safeAns}</p>
            </div>
            <div class="flex flex-col items-center sm:items-end gap-1.5 flex-shrink-0 self-end sm:self-center">
                <button class="add-single-notebook-btn w-full sm:w-auto px-3.5 py-1.5 rounded-lg bg-blue-50 text-blue-600 border border-blue-200 hover:bg-blue-100 text-xs font-semibold transition shadow-xs flex items-center justify-center gap-1"
                    data-desc="${encodeURIComponent((item.description || '').toWellFormed ? (item.description || '').toWellFormed() : (item.description || ''))}" data-ans="${encodeURIComponent((item.answer || '').toWellFormed ? (item.answer || '').toWellFormed() : (item.answer || ''))}" data-ans2="${encodeURIComponent((item.answer2 || '').toWellFormed ? (item.answer2 || '').toWellFormed() : (item.answer2 || ''))}" data-type="${safeType}" data-topic="${encodeURIComponent((item.aiTopic || '').toWellFormed ? (item.aiTopic || '').toWellFormed() : (item.aiTopic || ''))}" data-subject="${encodeURIComponent((item.aiSubject || '').toWellFormed ? (item.aiSubject || '').toWellFormed() : (item.aiSubject || ''))}">
                    + ${t('notebook_label')}
                </button>
                <button class="ignore-single-struggling-btn text-[11px] font-medium text-gray-400 hover:text-red-500 transition hover:underline px-1 py-0.5"
                    data-key="${encodeURIComponent((key || '').toWellFormed ? (key || '').toWellFormed() : (key || ''))}">
                    ${t('ignore')}
                </button>
            </div>
        `;
        strugglingList.appendChild(cardEl);
    });

    // Add listener to "+ Caderno" buttons
    document.querySelectorAll('.add-single-notebook-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const desc = decodeURIComponent(btn.dataset.desc);
            const ans = decodeURIComponent(btn.dataset.ans);
            const ans2 = decodeURIComponent(btn.dataset.ans2);
            const type = btn.dataset.type;
            const topic = decodeURIComponent(btn.dataset.topic || '');
            const subject = decodeURIComponent(btn.dataset.subject || '');
            addCardToNotebook({ description: desc, answer: ans, answer2: ans2, type: type, aiTopic: topic, aiSubject: subject });
            btn.innerHTML = `${t('added_singular')} <span class="material-symbols-rounded text-sm align-middle">check</span>`;
            btn.classList.add('bg-emerald-100', 'text-emerald-700');
            btn.disabled = true;
        });
    });

    // Add listener to "Ignorar" buttons
    document.querySelectorAll('.ignore-single-struggling-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const cardSig = decodeURIComponent(btn.dataset.key || btn.dataset.cardSig || '');
            ignoreCardFromStruggling(cardSig);
        });
    });
}

function ignoreCardFromStruggling(cardKey) {
    const statsData = getStatsStorage();
    if (statsData.currentSession && statsData.currentSession.strugglingCards) {
        delete statsData.currentSession.strugglingCards[cardKey];
        if (!statsData.currentSession.ignoredStrugglingKeys) {
            statsData.currentSession.ignoredStrugglingKeys = [];
        }
        if (!statsData.currentSession.ignoredStrugglingKeys.includes(cardKey)) {
            statsData.currentSession.ignoredStrugglingKeys.push(cardKey);
        }
        saveStatsStorage(statsData);
        showStatsPill(t('card_removed_from_focus'), true);
        renderStrugglingCards(statsData.currentSession);
    }
}

function addCardToNotebook(card) {
    const sanitizeCard = (c) => {
        if (!c || typeof c !== 'object') return c;
        const copy = {};
        for (const [k, v] of Object.entries(c)) {
            if (v !== undefined && k !== 'isBeingCorrected' && k !== '_lastUserAnswer') {
                copy[k] = v;
            }
        }
        return copy;
    };

    let notebookState = safeJsonParse(localStorage.getItem(NOTEBOOK_STORAGE_KEY), null) || {
        allQuestions: [], questionsPool: [], score: 0, deckTitle: 'Caderno'
    };

    const cleanCard = sanitizeCard(card);
    const alreadyExists = (notebookState.allQuestions || []).some(q => q.description === cleanCard.description);
    if (!alreadyExists) {
        notebookState.allQuestions.push(cleanCard);
        notebookState.questionsPool.push(cleanCard);
        notebookState.allQuestions = (notebookState.allQuestions || []).map(sanitizeCard);
        notebookState.questionsPool = (notebookState.questionsPool || []).map(sanitizeCard);
        notebookState.updatedAt = Date.now();
        safeLocalStorageSet(NOTEBOOK_STORAGE_KEY, encodeStoragePayload(notebookState));
        syncSlotsToCloud();
        showStatsPill(t('card_added_toast'), true);
    } else {
        showStatsPill(t('card_already_in_notebook'), true);
    }
}

// ACTION LISTENERS
tabBtnCurrent?.addEventListener('click', () => switchTab('current'));
tabBtnHistory?.addEventListener('click', () => switchTab('history'));
tabBtnStruggling?.addEventListener('click', () => switchTab('struggling'));

timelineCounterBadge?.addEventListener('click', () => {
    showAllTimelineCards = !showAllTimelineCards;
    const statsData = getStatsStorage();
    const currentOrLast = statsData.currentSession || (statsData.history && statsData.history[0]) || null;
    renderTimelineFlow(currentOrLast);
});

addAllToNotebookBtn?.addEventListener('click', () => {
    const statsData = getStatsStorage();
    const sess = statsData.currentSession;
    const strugglingObj = sess && sess.strugglingCards ? sess.strugglingCards : {};
    const ignored = (sess && sess.ignoredStrugglingKeys) || [];

    const validEntries = Object.entries(strugglingObj).filter(([key]) => !ignored.includes(key));
    validEntries.sort((a, b) => (b[1].incorrectCount || 0) - (a[1].incorrectCount || 0));
    const top20Entries = validEntries.slice(0, 20);

    let notebookState = safeJsonParse(localStorage.getItem(NOTEBOOK_STORAGE_KEY), null) || {
        allQuestions: [], questionsPool: [], score: 0, deckTitle: 'Caderno'
    };
    let addedCount = 0;
    top20Entries.forEach(([key, item]) => {
        if (!notebookState.allQuestions.some(q => q.description === item.description)) {
            notebookState.allQuestions.push({ ...item });
            notebookState.questionsPool.push({ ...item });
            addedCount++;
        }
    });
    if (addedCount > 0) {
        notebookState.updatedAt = Date.now();
        safeLocalStorageSet(NOTEBOOK_STORAGE_KEY, encodeStoragePayload(notebookState));
        syncSlotsToCloud();
    }

    showStatsPill(addedCount === 1 ? t('card_added_toast', { count: 1 }) : t('cards_added_toast', { count: addedCount }), true);
    renderStrugglingCards(statsData.currentSession);
});

clearStatsBtn?.addEventListener('click', async () => {
    if (await appConfirm(t('clear_stats_confirm'), { variant: 'danger' })) {
        resetAllStats();
        syncSlotsToCloud();
        showStatsPill(t('stats_reset_success'), true);
        renderAllStats();
    }
});

exportStatsBtn?.addEventListener('click', () => {
    const data = getStatsStorage();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = encodeURI(url);
    a.download = `flashcards_estatisticas_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showStatsPill(t('report_exported_success'), true);
});

// INITIALIZATION
document.addEventListener('DOMContentLoaded', async () => {
    initExploreModal();
    renderAllStats();
});

window.addEventListener('flashcards:language-change', () => {
    renderAllStats();
});

onAuthChange(() => {
    const gameState = getStoredGameState();
    const statsData = getStatsStorage();
    renderAiSection(gameState, statsData);
});

window.addEventListener('flashcards:pro-updated', () => {
    const gameState = getStoredGameState();
    const statsData = getStatsStorage();
    renderAiSection(gameState, statsData);
});

// REAL-TIME CROSS-TAB AUTO-SYNC (Ultra-lightweight: 0% CPU idle, RAF debounced, background-tab deferred)
const SYNC_STORAGE_KEYS = new Set([
    'flashcards_stats',
    'flashcards_daily_streak',
    'flashcardsSave',
    NOTEBOOK_STORAGE_KEY,
    'flashcardsExam',
    'flashcardsActiveMode'
]);

let pendingLiveUpdate = false;
let liveUpdateRafId = null;

function scheduleLiveStatsUpdate() {
    if (document.hidden) {
        pendingLiveUpdate = true;
        return;
    }
    if (liveUpdateRafId) {
        cancelAnimationFrame(liveUpdateRafId);
    }
    liveUpdateRafId = requestAnimationFrame(() => {
        liveUpdateRafId = null;
        renderAllStats({ isLiveUpdate: true });
    });
}

window.addEventListener('storage', (event) => {
    // If event.key is null (storage clear) or matches one of our monitored game keys
    if (!event.key || SYNC_STORAGE_KEYS.has(event.key)) {
        scheduleLiveStatsUpdate();
    }
});

document.addEventListener('visibilitychange', () => {
    if (!document.hidden && pendingLiveUpdate) {
        pendingLiveUpdate = false;
        scheduleLiveStatsUpdate();
    }
});

// React to cloud synchronization for Pro users
window.addEventListener('flashcards:sync-updated', () => {
    scheduleLiveStatsUpdate();
});
