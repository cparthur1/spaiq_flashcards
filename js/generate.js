import { sanitizeChatHistory, renderMathAndMarkdown, stripHtml, escapeHtml, sanitizeImageUrl, safeJsonParse, safeLocalStorageSet, compressImageFile, generateSecureId, NOTEBOOK_STORAGE_KEY, encodeStoragePayload, openModalWithMotion, closeModalWithMotion } from './utils.js';
import { mountChartsInContainer, openChartBuilderDialog } from './chart-renderer.js';
import { isVideoFile, processVideoForGemini, VIDEO_EXTENSIONS } from './video-processor.js';
import { initExploreModal, openProModal, openExtraDeckModal, isUserPro, getUserProStatus, refreshUserProStatus } from './explore-modal.js';
import { onAuthChange, getCurrentUserToken } from './firebase-client.js';
import { BACKEND_URL } from './backend-api.js';
import { openDeckInSlots, syncSlotsToCloud, debouncedSyncSlotsToCloud, getLocalSlots, saveLocalSlots } from './slot-manager.js';
import { syncSharedDeckToFirestore, shareDeckToCloud, showShareSuccessDialog, hideDeckLoader } from './share-manager.js';
import { t, getCurrentLanguage } from './i18n.js';
import { appAlert, appConfirm, appPrompt } from './dialogs.js';
import { savePendingGeneration, getPendingGeneration, clearPendingGeneration } from './pending-generation.js';
import { openImageEditorModal, renderAnnotatedImage, getArrowColorTheme } from './image-editor-modal.js';
import { importApkgFile } from './engine/apkg-importer.js';

try {
    initExploreModal();
} catch (e) {}

function compressPDFWithWorker(file) {
    return new Promise((resolve, reject) => {
        const worker = new Worker('../js/pdf-worker.js');
        worker.onmessage = (e) => {
            if (e.data.success) resolve(e.data.blob);
            else reject(new Error(e.data.error));
            worker.terminate();
        };
        worker.onerror = (err) => {
            reject(err);
            worker.terminate();
        };
        worker.postMessage({ file, fileName: file.name });
    });
}

// --- DOM ELEMENTS ---
const dashboardView = document.getElementById('dashboard-view');
const editorView = document.getElementById('editor-view');

// Mode Selection Cards (Netflix Style)
const cardMode11 = document.getElementById('card-mode-1-1');
const cardMode12 = document.getElementById('card-mode-1-2');
const cardMode21 = document.getElementById('card-mode-2-1');
const cardMode22 = document.getElementById('card-mode-2-2');

// Pro Status Button
const openProBtn = document.getElementById('open-pro-btn');
const dashboardProStatus = document.getElementById('dashboard-pro-status');

// Modal 1.2 Elements (Convert Doc)
const modal12 = document.getElementById('modal-1-2');
const closeModal12Btn = document.getElementById('close-modal-1-2-btn');
const cancelModal12Btn = document.getElementById('cancel-modal-1-2-btn');
const submitModal12Btn = document.getElementById('submit-modal-1-2-btn');
const modal12File = document.getElementById('modal-1-2-file');
const modal12FileName = document.getElementById('modal-1-2-file-name');
const modal12Error = document.getElementById('modal-1-2-error');
const modal12Status = document.getElementById('modal-1-2-status');
const modal12ApkgOptions = document.getElementById('modal-1-2-apkg-options');
const modal12SandboxInput = document.getElementById('modal-1-2-sandbox-input');
const modal12PreviewCards = document.getElementById('modal-1-2-preview-cards');
const modal12PreviewCount = document.getElementById('modal-1-2-preview-count');
const modal12ResetSandboxBtn = document.getElementById('modal-1-2-reset-sandbox-btn');
const modal12UseSandboxBtn = document.getElementById('modal-1-2-use-sandbox-btn');

// Modal 2.1 Elements (AI Materials)
const modal21 = document.getElementById('modal-2-1');
const closeModal21Btn = document.getElementById('close-modal-2-1-btn');
const cancelModal21Btn = document.getElementById('cancel-modal-2-1-btn');
const submitModal21Btn = document.getElementById('submit-modal-2-1-btn');
const modal21Files = document.getElementById('modal-2-1-files');
const modal21FilesText = document.getElementById('modal-2-1-files-text');
const modal21FilesCount = document.getElementById('modal-2-1-files-count');
const modal21IconsContainer = document.getElementById('modal-2-1-icons-container');
const modal21FileChips = document.getElementById('modal-2-1-file-chips');
let modal21SelectedFiles = [];
const modal21PreparedParts = new Map();

function getModal21FileKey(file) {
    return `${file?.name || ''}::${file?.size || 0}::${file?.lastModified || 0}`;
}

function updateModal21UploadSubmitState() {
    if (!submitModal21Btn) return;
    const files = modal21SelectedFiles;
    if (files.length === 0) {
        submitModal21Btn.disabled = false;
        if (modal21Spinner) modal21Spinner.classList.add('hidden');
        if (modal21LoadingMsg) modal21LoadingMsg.classList.add('hidden');
        return;
    }

    let preparingCount = 0;
    let readyCount = 0;
    for (const file of files) {
        const entry = modal21PreparedParts.get(getModal21FileKey(file));
        if (!entry || entry.status === 'preparing') {
            preparingCount++;
        } else if (entry.status === 'ready') {
            readyCount++;
        }
    }

    if (preparingCount > 0) {
        submitModal21Btn.disabled = true;
        if (modal21Spinner) modal21Spinner.classList.remove('hidden');
        if (modal21LoadingMsg) {
            modal21LoadingMsg.textContent = t('materials_uploading_btn_wait', { ready: readyCount, total: files.length });
            modal21LoadingMsg.classList.remove('hidden');
        }
    } else {
        submitModal21Btn.disabled = false;
        if (modal21Spinner) modal21Spinner.classList.add('hidden');
        if (modal21LoadingMsg) modal21LoadingMsg.classList.add('hidden');
    }
}

async function prepareSingleModal21File(file, { authToken = null, turnstileToken = '', onStatus = null } = {}) {
    const ext = getFileExtension(file.name);
    if (isVideoFile(file)) {
        return await processVideoForGemini(file, {
            backendUrl: BACKEND_URL,
            authToken,
            turnstileToken,
            onStatus
        });
    } else if (ext === 'pptx') {
        const pptxText = await extractTextFromPPTX(file);
        if (pptxText) return [{ text: pptxText }];
    } else if (ext === 'docx' || ext === 'doc' || ext === 'txt') {
        try {
            const text = await extractTextFromFile(file);
            if (text) return [{ text }];
        } catch (e) {
            console.warn("Falha ao extrair texto de " + file.name + ":", e);
        }
    } else if (file.type === 'application/pdf' && file.size > 5 * 1024 * 1024) {
        try {
            const compressed = await compressPDFWithWorker(file);
            const compFile = new File([compressed], file.name, { type: 'application/pdf' });
            return [await fileToGenerativePart(compFile)];
        } catch (e) {
            console.warn("Falha ao comprimir PDF:", e);
        }
    }
    return [await fileToGenerativePart(file)];
}

function startPreparingModal21File(file) {
    const key = getModal21FileKey(file);
    const existing = modal21PreparedParts.get(key);
    if (existing && (existing.status === 'ready' || existing.status === 'preparing')) {
        return existing.promise;
    }

    const entry = {
        status: 'preparing',
        parts: null,
        error: null,
        promise: null,
        statusText: t('material_uploading_short')
    };
    modal21PreparedParts.set(key, entry);

    entry.promise = (async () => {
        try {
            const token = await getCurrentUserToken().catch(() => null);
            let turnstileToken = '';
            if (!token) {
                turnstileToken = await resolveGuestTurnstileToken().catch(() => '');
            }
            const parts = await prepareSingleModal21File(file, {
                authToken: token,
                turnstileToken,
                onStatus: (msg) => {
                    entry.statusText = msg;
                    if (modal21LoadingMsg && submitModal21Btn?.disabled) {
                        modal21LoadingMsg.textContent = msg;
                    }
                }
            });
            entry.status = 'ready';
            entry.parts = parts;
            entry.statusText = t('material_ready_short');
        } catch (err) {
            entry.status = 'error';
            entry.error = err?.message || 'Erro ao enviar arquivo';
            entry.statusText = t('material_error_short');
            console.warn('[Modal 2.1 Pre-upload] Falha em', file.name, err);
        } finally {
            renderModal21FilesUI();
            updateModal21UploadSubmitState();
        }
    })();

    return entry.promise;
}
const modal21Prompt = document.getElementById('modal-2-1-prompt');
const modal21Error = document.getElementById('modal-2-1-error');
const modal21LoadingMsg = document.getElementById('modal-2-1-loading-msg');
const modal21Spinner = document.getElementById('modal-2-1-spinner');
const modal21LangContainer = document.getElementById('modal-2-1-language-container');
const modal21LangChips = document.getElementById('modal-2-1-lang-chips');
const modal21CustomLangContainer = document.getElementById('modal-2-1-custom-language-container');
const modal21CustomLangInput = document.getElementById('modal-2-1-custom-language-input');
let modal21SelectedLanguage = 'Inglês';
let turnstileScriptPromise = null;

function ensureTurnstileScriptLoaded() {
    if (typeof window === 'undefined') return Promise.resolve(null);
    if (window.turnstile && typeof window.turnstile.render === 'function') {
        return Promise.resolve(window.turnstile);
    }
    if (turnstileScriptPromise) return turnstileScriptPromise;
    turnstileScriptPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.onload = () => resolve(window.turnstile || null);
        script.onerror = () => {
            turnstileScriptPromise = null;
            reject(new Error('Falha ao carregar desafio Turnstile'));
        };
        document.head.appendChild(script);
    });
    return turnstileScriptPromise;
}

async function resolveGuestTurnstileToken() {
    const siteKey = typeof window !== 'undefined' ? String(window.TURNSTILE_SITE_KEY || '').trim() : '';
    if (!siteKey) return '';
    try {
        const turnstile = await ensureTurnstileScriptLoaded();
        if (!turnstile || typeof turnstile.render !== 'function') return '';
        let container = document.getElementById('spaiq-turnstile-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'spaiq-turnstile-container';
            container.className = 'hidden';
            document.body.appendChild(container);
        }
        return await new Promise((resolve) => {
            container.innerHTML = '';
            const timeoutId = setTimeout(() => resolve(''), 12000);
            const widgetId = turnstile.render(container, {
                sitekey: siteKey,
                size: 'invisible',
                callback: (token) => {
                    clearTimeout(timeoutId);
                    try { turnstile.remove(widgetId); } catch (_) {}
                    resolve(token || '');
                },
                'error-callback': () => {
                    clearTimeout(timeoutId);
                    try { turnstile.remove(widgetId); } catch (_) {}
                    resolve('');
                }
            });
        });
    } catch {
        return '';
    }
}

function updateModal21LanguageUI() {
    if (!modal21LangContainer) return;
    if (getCurrentLanguage() !== 'pt-BR') {
        modal21LangContainer.classList.remove('hidden');
    } else {
        modal21LangContainer.classList.add('hidden');
    }
}

function resetModal21LanguageSelection() {
    modal21SelectedLanguage = 'Inglês';
    if (modal21LangChips) {
        const langButtons = modal21LangChips.querySelectorAll('.modal-2-1-lang-btn');
        langButtons.forEach(btn => {
            if (btn.dataset.value === 'Inglês') {
                btn.classList.remove('bg-white', 'text-gray-700', 'border-gray-300', 'font-semibold');
                btn.classList.add('bg-purple-600', 'text-white', 'border-purple-600', 'font-bold', 'shadow-xs');
            } else {
                btn.classList.remove('bg-purple-600', 'text-white', 'border-purple-600', 'font-bold', 'shadow-xs');
                btn.classList.add('bg-white', 'text-gray-700', 'border-gray-300', 'font-semibold');
            }
        });
    }
    if (modal21CustomLangContainer) modal21CustomLangContainer.classList.add('hidden');
    if (modal21CustomLangInput) modal21CustomLangInput.value = '';
}

if (modal21LangChips) {
    const langButtons = modal21LangChips.querySelectorAll('.modal-2-1-lang-btn');
    langButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const val = btn.dataset.value;
            modal21SelectedLanguage = val;
            langButtons.forEach(b => {
                b.classList.remove('bg-purple-600', 'text-white', 'border-purple-600', 'font-bold', 'shadow-xs');
                b.classList.add('bg-white', 'text-gray-700', 'border-gray-300', 'font-semibold');
            });
            btn.classList.remove('bg-white', 'text-gray-700', 'border-gray-300', 'font-semibold');
            btn.classList.add('bg-purple-600', 'text-white', 'border-purple-600', 'font-bold', 'shadow-xs');

            if (val === 'custom') {
                modal21CustomLangContainer?.classList.remove('hidden');
                modal21CustomLangInput?.focus();
            } else {
                modal21CustomLangContainer?.classList.add('hidden');
            }
        });
    });
}

window.addEventListener('storage', (e) => {
    if (e.key === 'flashcards_language' || e.key === 'flashcards_settings_updated_at') {
        updateModal21LanguageUI();
        if (creatorCardType) selectCardType(creatorCardType.value, false);
    }
});
window.addEventListener('flashcards:language-change', () => {
    updateModal21LanguageUI();
    if (creatorCardType) selectCardType(creatorCardType.value, false);
});

// Modal 2.2 Elements (AI Enhance Doc)
const modal22 = document.getElementById('modal-2-2');
const closeModal22Btn = document.getElementById('close-modal-2-2-btn');
const cancelModal22Btn = document.getElementById('cancel-modal-2-2-btn');
const submitModal22Btn = document.getElementById('submit-modal-2-2-btn');
const modal22File = document.getElementById('modal-2-2-file');
const modal22FileName = document.getElementById('modal-2-2-file-name');
const modal22Error = document.getElementById('modal-2-2-error');
const modal22Status = document.getElementById('modal-2-2-status');
const modal22LoadingMsg = document.getElementById('modal-2-2-loading-msg');
const modal22Spinner = document.getElementById('modal-2-2-spinner');

// Gemini Down Modal
const geminiDownModal = document.getElementById('gemini-down-modal');
const useTraditionalTxtBtn = document.getElementById('use-traditional-txt-btn');
const retryGeminiBtn = document.getElementById('retry-gemini-btn');
const closeGeminiDownModalBtn = document.getElementById('close-gemini-down-modal-btn');

// Editor Sidebar Tabs & Panels
const editorLeftSidebar = document.getElementById('editor-left-sidebar');
const editorRightDeckPanel = document.getElementById('editor-right-deck-panel');
const toggleEditorSidebarBtn = document.getElementById('toggle-editor-sidebar-btn');
const toggleEditorSidebarChevron = document.getElementById('toggle-editor-sidebar-chevron');
const editorSidebarTablist = document.getElementById('editor-sidebar-tablist');
const tabCreatorBtn = document.getElementById('tab-creator-btn');
const tabAiChatBtn = document.getElementById('tab-ai-chat-btn');
const cardCreatorPanel = document.getElementById('card-creator-panel');
const aiEditorChatPanel = document.getElementById('ai-editor-chat-panel');

// Card Creator UI Elements
const creatorCardType = document.getElementById('creator-card-type');
const creatorTypeHint = document.getElementById('creator-type-hint');
const creatorQuestionLabel = document.getElementById('creator-question-label');
const creatorQuestion = document.getElementById('creator-question');
const creatorQImgUrl = document.getElementById('creator-q-img-url');
const creatorQImgPreviewContainer = document.getElementById('creator-q-img-preview-container');
const creatorQImgPreview = document.getElementById('creator-q-img-preview');
const creatorRemoveQImg = document.getElementById('creator-remove-q-img');
const creatorEditQImg = document.getElementById('creator-edit-q-img');

const creatorGroupOpen = document.getElementById('creator-group-open');
const creatorAnsOpen = document.getElementById('creator-ans-open');

const creatorGroupOpenDouble = document.getElementById('creator-group-open-double');
const creatorAnsDouble1 = document.getElementById('creator-ans-double-1');
const creatorAnsDouble2 = document.getElementById('creator-ans-double-2');

const creatorGroupFill = document.getElementById('creator-group-fill');
const creatorAnsFill = document.getElementById('creator-ans-fill');

const creatorGroupAnki = document.getElementById('creator-group-anki');
const creatorAnsAnki = document.getElementById('creator-ans-anki');
const creatorAnkiModeTraditional = document.getElementById('creator-anki-mode-traditional');
const creatorAnkiModeVoice = document.getElementById('creator-anki-mode-voice');
const creatorAnkiDefaultResponse = document.getElementById('creator-anki-default-response');
const creatorAnsImgUrl = document.getElementById('creator-ans-img-url');
const creatorAnsImgPreviewContainer = document.getElementById('creator-ans-img-preview-container');
const creatorAnsImgPreview = document.getElementById('creator-ans-img-preview');
const creatorRemoveAnsImg = document.getElementById('creator-remove-ans-img');
const creatorEditAnsImg = document.getElementById('creator-edit-ans-img');

const creatorGroupMc = document.getElementById('creator-group-mc');
const creatorMcOptionsList = document.getElementById('creator-mc-options-list');
const creatorAddMcOptBtn = document.getElementById('creator-add-mc-opt-btn');

const creatorGroupImageArrows = document.getElementById('creator-group-image-arrows');
const creatorArrowsCountBadge = document.getElementById('creator-arrows-count-badge');
const creatorArrowsEmptyMsg = document.getElementById('creator-arrows-empty-msg');
const creatorArrowsInputsList = document.getElementById('creator-arrows-inputs-list');

const creatorGroupFlowchart = document.getElementById('creator-group-flowchart');
const creatorFlowchartCountBadge = document.getElementById('creator-flowchart-count-badge');
const creatorFlowchartStepsList = document.getElementById('creator-flowchart-steps-list');
const creatorAddFlowchartStepBtn = document.getElementById('creator-add-flowchart-step-btn');

const creatorFeedback = document.getElementById('creator-feedback');
const creatorSubmitCardBtn = document.getElementById('creator-submit-card-btn');

// AI Chat Elements
const chatHistory = document.getElementById('chat-history');
const chatPromptQueue = document.getElementById('chat-prompt-queue');
const chatInput = document.getElementById('chat-input');
const chatSendBtn = document.getElementById('chat-send-btn');

// Deck Preview (Right Column)
const cardsList = document.getElementById('cards-list');
const deckSizeBadge = document.getElementById('deck-size-badge');
const deckTitleDisplay = document.getElementById('deck-title-display');
const downloadDeckBtn = document.getElementById('download-deck-btn');
const shareDeckBtn = document.getElementById('share-deck-btn');
const playDeckBtn = document.getElementById('play-deck-btn');
const addCardBtn = document.getElementById('add-card-btn');
const editorBackBtn = document.getElementById('editor-back-btn');

// Inline Edit Modal
const inlineEditModal = document.getElementById('inline-edit-modal');
const closeInlineEditBtn = document.getElementById('close-inline-edit-btn');
const cancelInlineEditBtn = document.getElementById('cancel-inline-edit-btn');
const saveInlineEditBtn = document.getElementById('save-inline-edit-btn');
const editCardIndex = document.getElementById('edit-card-index');
const editCardType = document.getElementById('edit-card-type');
const editCardDesc = document.getElementById('edit-card-desc');
const editCardAns1 = document.getElementById('edit-card-ans1');
const editCardAns1Group = document.getElementById('edit-card-ans1-group');
const editCardAns1Label = document.getElementById('edit-card-ans1-label');
const editCardAns2Group = document.getElementById('edit-card-ans2-group');
const editCardAns2 = document.getElementById('edit-card-ans2');
const editCardFillGroup = document.getElementById('edit-card-fill-group');
const editCardFillAnswer = document.getElementById('edit-card-fill-answer');
const editCardAnkiGroup = document.getElementById('edit-card-anki-group');
const editCardAnkiAnswer = document.getElementById('edit-card-anki-answer');
const editAnkiModeTraditional = document.getElementById('edit-anki-mode-traditional');
const editAnkiModeVoice = document.getElementById('edit-anki-mode-voice');
const editCardAnkiDefaultResponse = document.getElementById('edit-card-anki-default-response');
const editCardVoiceGroup = document.getElementById('edit-card-voice-group');
const editCardVoiceAnswer = document.getElementById('edit-card-voice-answer');
const editCardMcGroup = document.getElementById('edit-card-mc-group');
const editCardMcList = document.getElementById('edit-card-mc-list');
const editCardAddMcOptBtn = document.getElementById('edit-card-add-mc-opt-btn');

const inlineEditImageArrowsGroup = document.getElementById('inline-edit-image-arrows-group');
const inlineEditArrowsCountBadge = document.getElementById('inline-edit-arrows-count-badge');
const inlineEditArrowsEmptyMsg = document.getElementById('inline-edit-arrows-empty-msg');
const inlineEditArrowsInputsList = document.getElementById('inline-edit-arrows-inputs-list');

const editCardFlowchartGroup = document.getElementById('edit-card-flowchart-group');
const inlineEditFlowchartCountBadge = document.getElementById('inline-edit-flowchart-count-badge');
const inlineEditFlowchartStepsList = document.getElementById('inline-edit-flowchart-steps-list');
const inlineEditAddFlowchartStepBtn = document.getElementById('inline-edit-add-flowchart-step-btn');

const inlineEditImagePreviewContainer = document.getElementById('inline-edit-image-preview-container');
const inlineEditImagePreview = document.getElementById('inline-edit-image-preview');
const inlineEditRemoveImageBtn = document.getElementById('inline-edit-remove-image-btn');
const inlineEditCropImageBtn = document.getElementById('inline-edit-crop-image-btn');
const inlineEditImageUrl = document.getElementById('inline-edit-image-url');

const inlineEditAnsImageGroup = document.getElementById('inline-edit-ans-image-group');
const inlineEditAnsImagePreviewContainer = document.getElementById('inline-edit-ans-image-preview-container');
const inlineEditAnsImagePreview = document.getElementById('inline-edit-ans-image-preview');
const inlineEditRemoveAnsImageBtn = document.getElementById('inline-edit-remove-ans-image-btn');
const inlineEditCropAnsImageBtn = document.getElementById('inline-edit-crop-ans-image-btn');
const inlineEditAnsImageUrl = document.getElementById('inline-edit-ans-image-url');

// --- STATE ---
let deckCards = [];
let geminiChatSession = null;
let inlineEditSavedScrollTop = 0;
let inlineEditSavedWindowY = 0;
let currentEditingMode = 'normal'; // 'normal' | 'exam'
let currentEditingSlotIndex = null; // number | null
let currentEditingExamData = null; // object | null

function syncCurrentDeckToSlotAndCloud() {
    if (!Array.isArray(deckCards)) return;

    const title = (deckTitleDisplay?.value || '').trim() || (currentEditingMode === 'exam' ? 'Semana de Provas' : 'Meu Baralho');
    const playableCards = deckCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');

    const sanitizeCard = (card) => {
        if (!card || typeof card !== 'object') return card;
        const copy = { ...card };
        delete copy.isBeingCorrected;
        delete copy._lastUserAnswer;
        return copy;
    };

    const isFreeTrial = Boolean(
        window.currentDeckIsFreeAiTrial || 
        deckCards.some(c => c && c.isFreeAiTrial) || 
        localStorage.getItem('editing_deck_is_free_trial') === 'true'
    );

    const isExam = currentEditingMode === 'exam';
    const now = Date.now();
    const existingSavedState = isExam
        ? (currentEditingExamData || safeJsonParse(localStorage.getItem('flashcardsExam'), null))
        : safeJsonParse(localStorage.getItem('flashcardsSave'), null);

    // Preserve active study progress (score, currentStreak, remaining pool) when editing an existing deck
    const sanitizedAllQuestions = deckCards.map(c => {
        const sc = sanitizeCard(c);
        if (isFreeTrial && sc && typeof sc === 'object') {
            sc.isFreeAiTrial = true;
        }
        return sc;
    });
    const sanitizedPlayable = playableCards.map(sanitizeCard);
    let reconciledPool = sanitizedPlayable;
    if (
        existingSavedState &&
        Array.isArray(existingSavedState.questionsPool) &&
        Array.isArray(existingSavedState.allQuestions) &&
        existingSavedState.allQuestions.length > 0 &&
        existingSavedState.questionsPool.length < existingSavedState.allQuestions.length
    ) {
        const prevAllIds = new Set(existingSavedState.allQuestions.map(q => q?.id).filter(Boolean));
        const prevPoolIds = new Set(existingSavedState.questionsPool.map(q => q?.id).filter(Boolean));
        const keptOrAdded = sanitizedPlayable.filter(c => !c?.id || !prevAllIds.has(c.id) || prevPoolIds.has(c.id));
        if (keptOrAdded.length > 0) {
            reconciledPool = keptOrAdded;
        }
    }

    const gameState = {
        deckTitle: title,
        questionsPool: reconciledPool,
        allQuestions: sanitizedAllQuestions,
        score: Number.isFinite(Number(existingSavedState?.score)) ? Number(existingSavedState.score) : 0,
        ...(Number.isFinite(Number(existingSavedState?.currentStreak)) ? { currentStreak: Number(existingSavedState.currentStreak) } : {}),
        ...(Number.isFinite(Number(existingSavedState?.currentStep)) ? { currentStep: Number(existingSavedState.currentStep) } : {}),
        isFreeAiTrial: isFreeTrial,
        updatedAt: now
    };

    if (isExam) {
        const existingExam = existingSavedState || {};
        gameState.decks = existingExam?.decks || [];
        gameState.deckId = existingExam?.deckId || `exam_${now}`;
        gameState.isExam = true;
        gameState.mode = 'exam';
        currentEditingExamData = gameState;

        safeLocalStorageSet('flashcardsExam', encodeStoragePayload(gameState));
        safeLocalStorageSet('flashcardsActiveMode', 'exam');
    } else {
        safeLocalStorageSet('flashcardsSave', encodeStoragePayload(gameState));
        safeLocalStorageSet('flashcardsActiveMode', 'normal');
    }

    try {
        const slots = getLocalSlots();
        let targetIdx = currentEditingSlotIndex;

        if (targetIdx === null || targetIdx < 0 || targetIdx >= slots.length) {
            // Check if there is an empty slot to safely claim without overwriting existing decks
            const emptyIdx = slots.findIndex(s => !s || !s.deckData || s.cardCount === 0);
            if (emptyIdx !== -1) {
                targetIdx = emptyIdx;
                currentEditingSlotIndex = emptyIdx;
            } else {
                // All 3 slots are currently in use! Do not overwrite any existing deck silently.
                // The deck remains safely stored in localStorage as active editing state.
                debouncedSyncSlotsToCloud(300);
                return;
            }
        }

        if (targetIdx !== -1 && slots[targetIdx]) {
            slots[targetIdx].deckData = gameState;
            slots[targetIdx].title = title;
            slots[targetIdx].cardCount = deckCards.length;
            slots[targetIdx].isExam = isExam;
            slots[targetIdx].mode = isExam ? 'exam' : 'normal';
            slots[targetIdx].updatedAt = now;
            slots.forEach((s, idx) => { s.isCurrent = (idx === targetIdx); });
            saveLocalSlots(slots);
            currentEditingSlotIndex = targetIdx;
        }

        // Auto-sync to Firestore share document if this deck is being shared
        const activeSlot = (currentEditingSlotIndex !== null && slots[currentEditingSlotIndex]) ? slots[currentEditingSlotIndex] : null;
        if (activeSlot?.shareSlug) {
            syncSharedDeckToFirestore(activeSlot.shareSlug, gameState, title);
        }
    } catch (e) {
        console.warn('Erro ao atualizar slots do baralho:', e);
    }

    debouncedSyncSlotsToCloud(300);
    try {
        window.dispatchEvent(new CustomEvent('flashcards:sync-updated', { detail: { hasSlotChanges: true } }));
    } catch (e) {}
}

function closeInlineEditModal() {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }
    if (inlineEditModal) {
        closeModalWithMotion(inlineEditModal);
    }
    if (cardsList) {
        cardsList.scrollTop = inlineEditSavedScrollTop;
    }
    window.scrollTo({ top: inlineEditSavedWindowY, behavior: 'instant' });
    requestAnimationFrame(() => {
        if (cardsList) {
            cardsList.scrollTop = inlineEditSavedScrollTop;
        }
        window.scrollTo({ top: inlineEditSavedWindowY, behavior: 'instant' });
    });
}
let promptQueue = [];
let isProcessingPromptQueue = false;

let pendingCreatorQImage = '';
let pendingCreatorQImageCrop = null;
let pendingCreatorQImageArrows = [];
let pendingCreatorAnsImage = '';
let pendingCreatorAnsImageCrop = null;
let pendingCreatorAnsImageArrows = [];
let pendingInlineEditQImage = '';
let pendingInlineEditQImageCrop = null;
let pendingInlineEditQImageArrows = [];
let pendingInlineEditAnsImage = '';
let pendingInlineEditAnsImageCrop = null;
let pendingInlineEditAnsImageArrows = [];

let lastFailedSourceType = null;
let lastFailedLocalCards = null;

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100MB
const FILES_DEFAULT_SVG = '<div class="w-10 h-10 rounded-xl bg-purple-100/80 text-purple-600 flex items-center justify-center group-hover:scale-105 transition-transform"><span class="material-symbols-rounded text-2xl select-none">upload_file</span></div>';

const systemInstruction = "Sua função é gerenciar um baralho de flashcards para um estudante universitário no Spaiq. Você pode adicionar, editar ou remover cards usando as ferramentas fornecidas. TODOS os modos suportados pela plataforma: 'open' (conceito aberto), 'open_double' (dupla resposta), 'multiple_choice' (múltipla escolha com 2 a 6 opções, 1 correta), 'select_all' (selecione todas as respostas aplicáveis, com 3 a 8 opções e array 'correctOptionIndices' indicando todas as opções corretas), 'fill' (preencher lacunas marcadas por '_' em frases, listas ou tabelas Markdown), 'anki' (conceito/pergunta e explicação detalhada para repetição espaçada, com opção de resposta por voz via 'defaultResponse': 'voice' quando solicitado), 'flowchart' (fluxograma interativo com etapas embaralhadas para interligar em ordem linear ou ramificada/convergente e lacunas opcionais {termo}/'_' em cada etapa — excelente para cascatas e fisiopatologias), e 'divisor' (separador/título de seção).\n\n" +
    "REGRAS MANDATÓRIAS DE RESPOSTA E FORMATAÇÃO:\n" +
    "1. PERGUNTAS E ENUNCIADOS ('description'): As perguntas de TODOS os tipos de cartões — inclusive cartões de resposta escrita ('open', 'open_double', 'fill' e etapas de 'flowchart') — PODEM e DEVEM conter elementos Markdown ricos (**negrito**, *itálico*, listas, citações >, blocos de código `, tabelas Markdown GFM | A | B |), fórmulas LaTeX ($...$ e $$...$$) e gráficos Chart.js em bloco cercado ```chart\\n{ ...json válido do Chart.js v4... }\\n``` (também permitidos no verso de cards 'anki') livremente para destacar termos essenciais e organizar o raciocínio. Para gráficos de barras horizontais no Chart.js v4, use OBRIGATORIAMENTE \"type\": \"bar\" com \"options\": { \"indexAxis\": \"y\" } (NUNCA use \"horizontalBar\").\n" +
    "2. RESPOSTAS DIGITADAS NA GAMEPLAY ('open', 'open_double', lacunas de 'fill' e 'blanks' de 'flowchart'): A ÚNICA coisa que NÃO pode conter Markdown é a resposta que o estudante precisa digitar na gameplay. Os campos 'answer', 'answer2', itens de 'answers' e itens de 'blanks' DEVEM ser estritamente TEXTO PURO (sem negrito **, sem itálico *, sem crases ` de código). Sinônimos aceitáveis podem ser separados por '/'.\n" +
    "3. FÓRMULAS NUNCA DEVEM SER RESPOSTAS DIGITADAS: Fórmulas matemáticas, químicas ou expressões em LaTeX ($...$, $$...$$, frações, potências, etc.) JAMAIS devem ser respostas digitadas nos tipos 'open', 'open_double', 'fill' ou lacunas de 'flowchart'. Se o conteúdo for sobre uma fórmula ou equação, crie OBRIGATORIAMENTE um card do tipo 'anki' (frente com o conceito e verso com a fórmula em LaTeX) ou 'multiple_choice' (onde o estudante seleciona a alternativa).\n" +
    "4. LIBERDADE TOTAL DE MARKDOWN EM 'ANKI' E 'MULTIPLE_CHOICE': Os tipos 'anki' (frente e verso) e 'multiple_choice' (enunciado, opções e resposta) podem e devem usar Markdown rico (tabelas comparativas, listas, blocos de código, negrito) e fórmulas LaTeX ($...$ e $$...$$) livremente.\n" +
    "5. NO TIPO 'FILL': O enunciado ('description') PODE e DEVE usar tabelas Markdown, listas e fórmulas LaTeX para contextualizar o texto com as lacunas '_', mas as lacunas '_' devem ser preenchidas apenas com termos simples, números ou parâmetros em texto puro, sem Markdown.\n" +
    "6. NO TIPO 'FLOWCHART': Forneça 'description' (título/pergunta da cascata ou fisiopatologia) e 'nodes': array de objetos { id, text, next, blanks? } (2 a 8 etapas). Cada 'text' pode ter Markdown/LaTeX e lacunas opcionais com {termo} (ou '_' + 'blanks'). 'next' é um array de IDs das etapas seguintes (suporta sequência linear, bifurcações e convergências).\n" +
    "7. RESPOSTAS CONVERSACIONAIS NO CHAT DO AGENTE: Em suas mensagens de resposta ao usuário no chat do assistente, utilize sempre formatação Markdown estruturada e limpa (títulos curtos como ###, listas com marcadores -, destaques em **negrito**, códigos em `...` e tabelas ou fórmulas LaTeX quando aplicável). Mantenha as respostas concisas, bem diagramadas e visualmente organizadas para leitura rápida.\n" +
    "8. CLASSIFICAÇÃO TAXONÔMICA ('subject' e 'topic'): Ao adicionar novos cards ('adicionar_card' ou 'adicionar_varios_cards'), atribua sempre 'subject' (disciplina ampla de alto nível, ex: 'Cardiologia') e 'topic' (assunto específico conciso, ex: 'Valvopatias') para possibilitar estatísticas e métricas de desempenho detalhadas.\n" +
    "9. EXECUÇÃO OBRIGATÓRIA DE FERRAMENTAS (TOOL CALLING): Sempre que o usuário pedir para criar, editar, remover ou inserir gráficos/conteúdos em cards (inclusive pedidos como 'implemente isso'), você DEVE executar efetivamente as ferramentas (`editar_card`, `adicionar_card`, `adicionar_varios_cards`, etc.) neste turno. NUNCA responda apenas descrevendo ou colando o código/JSON no chat sem antes chamar a ferramenta correspondente. Só responda em texto puro quando o usuário fizer uma pergunta puramente conceitual ou quando a ação já tiver sido executada via tool call.\n\n" +
    "Mantenha o tom profissional, analítico e pragmático.";

const generationSystemInstruction = `Você é um especialista em educação e elaboração de flashcards acadêmicos de alto rendimento.
Sua missão é sintetizar materiais de estudo (artigos, livros, apresentações, apostilas ou anotações) em flashcards de nível universitário/pós-graduação com máxima precisão conceitual, aproveitando TODOS os modos e recursos visuais/didáticos do aplicativo e adaptando-se ao domínio temático abordado (ciências da saúde, biológicas, exatas, engenharia, direito, humanas ou tecnologia).

DIRETRIZES DE FORMATO E QUALIDADE:
1. Retorne EXCLUSIVAMENTE um array JSON ([]) contendo os objetos de flashcards.
2. PROIBIDO incluir texto explicativo, introduções ou notas fora do array JSON.
3. Linhas iniciadas por "#" nos arquivos de texto/documentos são anotações ou títulos.

RECURSOS DISPONÍVEIS DENTRO DOS CARDS (USE ATIVAMENTE QUANDO AGREGAR VALOR):
• MARKDOWN RICO (GFM): Tabelas Markdown ("| Col A | Col B |"), listas com marcadores ou numeradas, títulos curtos ("###"), citações (">"), **negrito**, *itálico* e blocos de código ("\`código\`" ou cercas "\`\`\`").
  - DICA PEDAGÓGICA: Sempre que houver comparações (ex: diagnósticos diferenciais, classes farmacológicas, critérios diagnósticos, complexidades de algoritmos, comparações legais), USE TABELAS MARKDOWN! Você pode colocar tabelas tanto no verso de cards "anki", quanto no enunciado de cards "open"/"multiple_choice", e até criar **tabelas com lacunas "_"** no modo "fill"!
• FÓRMULAS LATEX / KATEX: Inline "$fórmula$" e em bloco "$$fórmula$$".
• GRÁFICOS INTERATIVOS (Chart.js): Sempre que o material envolver curvas fisiológicas, gráficos de barras/linhas/pizza, distribuição de dados ou tendências quantitativas, você PODE incluir um bloco cercado \`\`\`chart\\n{ "type": "line", "data": { "labels": [...], "datasets": [{ "label": "...", "data": [...] }] } }\\n\`\`\` diretamente na pergunta ("description") ou no verso de um card "anki" ("answer"). Use estritamente JSON válido (sem funções JS).
• SINÔNIMOS ACEITOS: Em respostas digitadas ("open", "open_double", "fill" e lacunas de "flowchart"), você pode indicar múltiplos sinônimos aceitos separados por "/" (ex: "IECA / inibidor da ECA").

REGRAS MANDATÓRIAS DE RESPOSTA E FORMATAÇÃO:
• PERGUNTAS E ENUNCIADOS PODEM USAR MARKDOWN LIVREMENTE:
  - As perguntas e enunciados ("description") de TODOS os tipos de cartões — inclusive cartões de resposta escrita ("open", "open_double", "fill" e "flowchart") — PODEM E DEVEM usar elementos Markdown (**negrito**, *itálico*, listas, tabelas) e fórmulas LaTeX ($...$ e $$...$$) livremente para destacar termos essenciais e organizar o raciocínio.
• PROIBIDO O USO DE MARKDOWN EM RESPOSTAS DIGITADAS NA GAMEPLAY:
  - A ÚNICA coisa que NÃO PODE conter Markdown é a resposta que o usuário precisa digitar na gameplay.
  - Nos cartões com resposta digitada ("open", "open_double", as lacunas de "fill" e os campos "blanks" de "flowchart"), os campos "answer", "answer2", cada item de "answers" e cada item de "blanks" DEVEM CONTER EXCLUSIVAMENTE TEXTO PURO (plain text).
  - NUNCA use negrito (**texto**), itálico (*texto* ou _texto_), crases de código (\`texto\`), cabeçalhos (#) ou delimitadores matemáticos nesses campos de resposta digitada.
• FÓRMULAS NUNCA DEVEM SER RESPOSTAS DIGITADAS:
  - Fórmulas matemáticas, equações físicas, reações químicas ou expressões em LaTeX ($...$, $$...$$, frações \\frac, potências, etc.) JAMAIS devem ser a resposta a ser digitada pelo estudante nos tipos "open", "open_double", "fill" ou lacunas de "flowchart". O estudante utiliza teclado comum e não dispõe de teclado LaTeX para digitar fórmulas.
  - Se o material exigir a memorização de uma fórmula matemática ou científica:
    * Crie OBRIGATORIAMENTE um cartão "anki" (frente com o questionamento/conceito e verso com a fórmula completa em LaTeX KaTeX e explicação detalhada) OU um cartão "multiple_choice" (onde as alternativas contêm as fórmulas para o estudante reconhecer e escolher).
    * NUNCA crie perguntas abertas ou lacunas cuja resposta digitada seja uma fórmula!
• LIBERDADE DE MARKDOWN E LATEX EM "ANKI" E "MULTIPLE_CHOICE":
  - Cartões "anki": Uso de Markdown rico (tabelas comparativas, listas com marcadores, negrito de destaque, código) e fórmulas matemáticas/científicas em LaTeX ($fórmula$ inline e $$fórmula$$ em bloco) é TOTALMENTE LIBERADO E INCENTIVADO na frente ("description") e no verso/explicação ("answer").
  - Cartões "multiple_choice": Uso de Markdown e fórmulas LaTeX ($...$) é TOTALMENTE LIBERADO na pergunta ("description"), nas opções ("options") e na resposta correta ("answer").
• NO TIPO "FILL":
  - O enunciado ("description") PODE usar tabelas Markdown, listas e fórmulas LaTeX para contextualizar o texto com as lacunas "_".
  - Porém, as lacunas omitidas e suas respectivas respostas em "answers" DEVEM ser termos simples, palavras-chave, dosagens ou números em texto puro digitável, NUNCA código LaTeX ou fórmulas.

DISTRIBUIÇÃO E REGRAS POR TIPO DE CARTÃO (ESCOLHA O MODO IDEAL PARA CADA CONTEÚDO):
- "open":
  • Pergunta ("description"): Formulação clara, direta e objetiva de um conceito, termo, estrutura, lei, patologia ou princípio. Pode conter Markdown (listas, tabelas, **negrito**) e LaTeX ($...$). Quando for um deck de saúde e houverem doenças/patologias nos materiais, crie pelo menos 1 card por doença descrevendo a clínica e a resposta é o nome da doença/patologia.
  • Resposta ("answer"): Curta, telegráfica e precisa (idealmente de 1 a 3 palavras) em TEXTO PURO, SEM Markdown (sem **, *, \`) e SEM fórmulas.
- "open_double":
  • Pergunta ("description"): Questionamento comparativo ou que envolva dois conceitos interligados (ex: causa e efeito, agonista e antagonista, dois parâmetros ou limites). Pode conter Markdown e LaTeX ($...$).
  • Respostas ("answer" e "answer2"): Duas respostas diretas em TEXTO PURO, SEM Markdown e SEM fórmulas.
  • Rótulos ("placeholder1" e "placeholder2"): Rótulos descritivos e concisos para cada campo de resposta.
- "fill":
  • Enunciado / Frase ("description"): Texto, tabela Markdown comparativa, lista estruturada ou frase contendo lacunas representadas por "_" nos locais exatos onde os valores numéricos, dosagens, parâmetros ou termos foram omitidos para o estudante preencher diretamente no texto. Muito útil em tabelas para decorar valores de referência, por exemplo.
  • Respostas ("answer" e "answers"): As respostas corretas em TEXTO PURO (sem Markdown, sem LaTeX e sem fórmulas), na ordem exata de aparição das lacunas no texto. Forneça como array "answers" (ex: ["30", "3", "300"]) e como string "answer" separada por ponto e vírgula ";" (ex: "30; 3; 300"). Quando houver sinônimos aceitáveis para uma mesma lacuna, separe por "/" (ex: "30 / trinta").
- "multiple_choice":
  • Enunciado ("description"): Questão bem contextualizada, cenário clínico/aplicado, problema técnico ou pergunta conceitual (pode conter tabelas e listas).
  • Resposta ("answer"): A alternativa correta exata. Pode conter Markdown e fórmulas LaTeX ($...$).
  • Opções ("options"): Array com 4 alternativas plausíveis (1 correta e 3 distratores inteligentes). A resposta correta DEVE estar contida obrigatoriamente neste array. Todas as alternativas devem ter aproximadamente o mesmo número de letras, para que a resposta correta não fique destacada como a maior.
- "select_all":
  • QUANDO USAR: Ideal para questões de critérios diagnósticos, múltiplos fatores de risco, indicações/contraindicações, propriedades múltiplas ou afirmações verdadeiras onde o estudante deve selecionar TODAS as respostas aplicáveis!
  • Enunciado ("description"): Pergunta clara pedindo para selecionar todas as opções aplicáveis (pode conter Markdown, LaTeX e gráficos \`\`\`chart).
  • Opções ("options"): Array com 4 a 6 alternativas plausíveis (2 ou mais corretas + distratores inteligentes).
  • Índices corretos ("correctOptionIndices"): Array de números inteiros (base 0) indicando TODAS as posições corretas em "options" (ex: [0, 2, 3]).
  • Resposta ("answer"): Texto das opções corretas separadas por "; ".
- "anki":
  • Frente ("description"): Conceito, processo, dedução ou pergunta sobre fórmula a ser compreendida e memorizada. Suporta Markdown e fórmulas LaTeX ($...$).
  • Verso ("answer"): Explicação aprofundada, completa e estruturada para repetição espaçada. Utilize Markdown rico (tópicos, **negrito**, **tabelas comparativas**, blocos de código quando técnico) e fórmulas LaTeX/KaTeX ($...$ ou $$...$$). Prefira organizar em tópicos e utilize linguagem clara estilo ASD-STE100 adaptada ao idioma.
- "flowchart":
  • QUANDO USAR: aproveite este modo sempre que o material apresentar **cascatas (coagulação, complemento, sinalização intracelular), fisiopatologias passo a passo, vias metabólicas, algoritmos diagnósticos/terapêuticos, ritos processuais ou cadeias causais**!
  • Como funciona na gameplay: O estudante recebe as etapas embaralhadas, deve interligá-las na ordem certa (suportando tanto fluxos lineares quanto **ramificações e convergências**) e opcionalmente preencher lacunas dentro da descrição de algumas etapas.
  • Campos:
    - "description": Título/pergunta do fluxograma (ex: "Fisiopatologia da Insuficiência Cardíaca: Ativação Neuro-hormonal" ou "Cascata da Coagulação: Vias Extrínseca, Intrínseca e Comum").
    - "nodes": Array ordenado de 3 a 7 objetos de etapa, cada um com:
      * "id": identificador curto único (ex: "s1", "s2", "s3"...).
      * "text": descrição clara da etapa. PODE incluir lacunas opcionais entre chaves "{resposta}" (ou "_" se fornecer "blanks") para termos-chave que o usuário deverá digitar (sem Markdown/LaTeX dentro das chaves!). Nem toda etapa precisa ter lacuna (algumas etapas podem ser apenas texto para ordenar).
      * "next": array de strings com os "id"s das etapas seguintes que recebem seta a partir desta (ex: ["s2"], ou ["s3"] vindo de duas etapas paralelas para convergir, ou ["s2", "s3"] para bifurcar, e [] na(s) etapa(s) final(is)). NUNCA crie ciclos.

EXEMPLOS DE ESTRUTURA (FEW-SHOT):
[
  {
    "type": "open",
    "description": "Enzima mitocondrial que catalisa a descarboxilação oxidativa do piruvato em acetil-CoA.",
    "answer": "Complexo Piruvato Desidrogenase",
    "topic": "Ciclo de Krebs e Bioenergética",
    "subject": "Bioquímica"
  },
  {
    "type": "open_double",
    "description": "Quais são, respectivamente, o principal neurotransmissor inibitório no encéfalo e o principal na medula espinhal?",
    "answer": "GABA",
    "answer2": "Glicina",
    "placeholder1": "Encéfalo",
    "placeholder2": "Medula espinhal",
    "topic": "Neurotransmissão",
    "subject": "Neurofisiologia"
  },
  {
    "type": "fill",
    "description": "Complete os critérios de estadiamento da Albuminúria (KDIGO / SBD):\\n\\n| Categoria | Relação Albumina/Creatinina (mg/g) | Equivalente (mg/mmol) |\\n|---|---|---|\\n| A1 (Normal/ligeiro aumento) | < _ | < _ |\\n| A2 (Microalbuminúria) | _ a _ | _ a _ |\\n| A3 (Macroalbuminúria) | > _ | > _ |",
    "answer": "30; 3; 30; 300; 3; 30; 300; 30",
    "answers": ["30", "3", "30", "300", "3", "30", "300", "30"],
    "topic": "Nefropatias e Albuminúria",
    "subject": "Nefrologia"
  },
  {
    "type": "multiple_choice",
    "description": "Qual das seguintes alterações fisiológicas promove o desvio da curva de dissociação da oxi-hemoglobina para a direita (efeito Bohr)?",
    "answer": "Aumento da concentração de $H^+$ (acidose)",
    "options": [
      "Aumento da concentração de $H^+$ (acidose)",
      "Redução da temperatura corpórea",
      "Queda nos níveis intraeritrocitários de 2,3-DPG",
      "Alcalose respiratória aguda"
    ],
    "topic": "Transporte de Gases",
    "subject": "Fisiologia Respiratória"
  },
  {
    "type": "select_all",
    "description": "Quais das seguintes alterações fisiológicas promovem o desvio da curva de dissociação da oxi-hemoglobina para a direita (reduzindo a afinidade da Hb pelo $O_2$)? Selecione todas as aplicáveis.",
    "options": [
      "Aumento da concentração de $H^+$ (acidose)",
      "Aumento da temperatura corpórea",
      "Queda nos níveis intraeritrocitários de 2,3-DPG",
      "Aumento da $P_{CO_2}$ (hipercapnia)",
      "Alcalose respiratória aguda"
    ],
    "correctOptionIndices": [0, 1, 3],
    "answer": "Aumento da concentração de $H^+$ (acidose); Aumento da temperatura corpórea; Aumento da $P_{CO_2}$ (hipercapnia)",
    "topic": "Transporte de Gases",
    "subject": "Fisiologia Respiratória"
  },
  {
    "type": "anki",
    "description": "Qual é a base biofísica do potencial de equilíbrio de um íon e como se comporta a curva de saturação da hemoglobina ($SatO_2$ vs $PaO_2$)?",
    "answer": "O potencial de equilíbrio é a diferença de potencial elétrico transmembrana que contrabalança o gradiente de concentração.\\n\\n### Equação de Nernst:\\n$$E_{ion} = \\\\frac{RT}{zF} \\\\ln\\\\left(\\\\frac{[ion]_{ext}}{[ion]_{int}}\\\\right)$$\\n\\n| Íon | Predomínio | $E_{ion}$ típico ($37^\\\\circ\\\\text{C}$) |\\n|---|---|---|\\n| $K^+$ | Intracelular | $\\\\approx -90\\\\text{ mV}$ |\\n| $Na^+$ | Extracelular | $\\\\approx +60\\\\text{ mV}$ |\\n\\n\`\`\`chart\\n{\\n  \\"type\\": \\"line\\",\\n  \\"data\\": {\\n    \\"labels\\": [\\"0\\", \\"20\\", \\"40\\", \\"60\\", \\"80\\", \\"100\\"],\\n    \\"datasets\\": [{\\"label\\": \\"SatO2 (%)\\", \\"data\\": [0, 35, 75, 90, 96, 98]}]\\n  },\\n  \\"options\\": {\\"plugins\\": {\\"title\\": {\\"display\\": true, \\"text\\": \\"Curva de Dissociação da Hemoglobina\\"}}} \\n}\\n\`\`\`",
    "topic": "Potenciais de Membrana",
    "subject": "Biofísica Celular"
  },
  {
    "type": "flowchart",
    "description": "Cascata da Coagulação: convergência da Via Extrínseca e Via Intrínseca na Via Comum",
    "nodes": [
      {
        "id": "s1",
        "text": "**Via Extrínseca:** Lesão vascular expõe o {Fator Tecidual / FT} que ativa o Fator VII",
        "next": ["s3"]
      },
      {
        "id": "s2",
        "text": "**Via Intrínseca:** Ativação por contato do Fator XII em cascata (XI -> IX com cofator VIII)",
        "next": ["s3"]
      },
      {
        "id": "s3",
        "text": "**Via Comum:** Ativação do {Fator X} em Xa (com cofator Va)",
        "next": ["s4"]
      },
      {
        "id": "s4",
        "text": "Clivagem da protrombina em {trombina} (Fator IIa)",
        "next": ["s5"]
      },
      {
        "id": "s5",
        "text": "Conversão de fibrinogênio em polímeros de fibrina estabilizados pelo Fator XIIIa",
        "next": []
      }
    ],
    "topic": "Hemostasia e Coagulação",
    "subject": "Hematologia"
  }
]`;

// Gemini Tools Definitions for Agentic Editing
const deckTools = [
    {
        functionDeclarations: [
            {
                name: "adicionar_card",
                description: "Adiciona um novo flashcard ao baralho.",
                parameters: {
                    type: "OBJECT",
                    properties: {
                        type: { type: "STRING", enum: ["open", "open_double", "multiple_choice", "select_all", "anki", "divisor", "fill", "flowchart"], description: "Tipo do card: 'open', 'open_double', 'multiple_choice', 'select_all' (marcar todas as corretas), 'anki', 'divisor', 'fill' (preencher lacunas '_') ou 'flowchart' (fluxograma de etapas ordenadas/ramificadas)" },
                        description: { type: "STRING", description: "Pergunta, conceito, título do fluxograma, texto do divisor ou frase com lacunas '_' (para tipo 'fill'). As perguntas de TODOS os tipos de cartões (incluindo 'open', 'open_double', 'fill', 'anki', 'flowchart') podem e devem usar Markdown (**negrito**, *itálico*, listas, tabelas | A | B |), fórmulas LaTeX ($...$ ou $$...$$) e gráficos Chart.js em bloco ```chart." },
                        answer: { type: "STRING", description: "Resposta principal, explicação detalhada ou respostas das lacunas separadas por ';' (tipo 'fill'). REGRA: Para respostas digitadas ('open', 'open_double', 'fill', lacunas de 'flowchart'), use estritamente texto puro SEM Markdown (sem **, *, `) e NUNCA use fórmulas matemáticas/LaTeX como resposta digitada. Fórmulas, gráficos ```chart e Markdown rico são permitidos para 'anki', 'multiple_choice' e 'select_all'." },
                        answer2: { type: "STRING", description: "Resposta secundária (apenas para open_double). Estritamente texto puro, sem Markdown e sem fórmulas." },
                        answers: { type: "ARRAY", items: { type: "STRING" }, description: "Lista ordenada de respostas para preencher as lacunas '_' no tipo 'fill'. Use estritamente texto puro sem Markdown e sem fórmulas." },
                        options: { type: "ARRAY", items: { type: "STRING" }, description: "Opções (para multiple_choice e select_all). Suporta Markdown e fórmulas LaTeX." },
                        correctOptionIndices: { type: "ARRAY", items: { type: "NUMBER" }, description: "Índices (base 0) das opções corretas (apenas para select_all)." },
                        nodes: {
                            type: "ARRAY",
                            description: "Etapas do fluxograma (apenas para type 'flowchart', 2 a 8 etapas). Suporta sequência linear, ramificações e convergências, com lacunas opcionais {termo}.",
                            items: {
                                type: "OBJECT",
                                properties: {
                                    id: { type: "STRING", description: "ID curto único da etapa (ex: 's1', 's2')" },
                                    text: { type: "STRING", description: "Descrição da etapa (pode conter {termo} para lacuna opcional)" },
                                    next: { type: "ARRAY", items: { type: "STRING" }, description: "IDs das etapas seguintes conectadas a partir desta etapa ([] se etapa final)" },
                                    blanks: { type: "ARRAY", items: { type: "STRING" }, description: "Opcional: respostas das lacunas '_' desta etapa em texto puro" }
                                },
                                required: ["id", "text"]
                            }
                        },
                        defaultResponse: { type: "STRING", enum: ["traditional", "voice"], description: "Apenas para 'anki': 'traditional' (virar cartão) ou 'voice' (explicar com voz)." },
                        topic: { type: "STRING", description: "Assunto específico conciso agrupador do card (ex: 'Valvopatias', 'Eletrocardiograma', 'Controle Concentrado')." },
                        subject: { type: "STRING", description: "Matéria ou disciplina ampla à qual o card pertence (ex: 'Cardiologia', 'Direito Constitucional')." },
                        image: { type: "STRING", description: "URL ou Base64 da imagem da pergunta (opcional)" },
                        answerImage: { type: "STRING", description: "URL ou Base64 da imagem da resposta (opcional)" }
                    },
                    required: ["type", "description"]
                }
            },
            {
                name: "editar_card",
                description: "Edita um flashcard existente pelo índice.",
                parameters: {
                    type: "OBJECT",
                    properties: {
                        index: { type: "NUMBER", description: "O índice (começando em 0) do card a ser editado." },
                        type: { type: "STRING", enum: ["open", "open_double", "multiple_choice", "select_all", "anki", "divisor", "fill", "flowchart"] },
                        description: { type: "STRING", description: "Pergunta, conceito, título do fluxograma, texto do divisor ou frase com lacunas '_' (para tipo 'fill'). Suporta e incentiva Markdown (incluindo tabelas), fórmulas LaTeX e gráficos ```chart para todos os tipos de card." },
                        answer: { type: "STRING", description: "Resposta, explicação detalhada ou respostas das lacunas separadas por ';' (tipo 'fill'). REGRA: Para respostas digitadas ('open', 'open_double', 'fill'), use estritamente texto puro SEM Markdown e SEM fórmulas." },
                        answer2: { type: "STRING", description: "Resposta secundária (apenas para open_double). Estritamente texto puro, sem Markdown e sem fórmulas." },
                        answers: { type: "ARRAY", items: { type: "STRING" }, description: "Lista ordenada de respostas das lacunas (tipo 'fill'). Use estritamente texto puro sem Markdown e sem fórmulas." },
                        options: { type: "ARRAY", items: { type: "STRING" } },
                        correctOptionIndices: { type: "ARRAY", items: { type: "NUMBER" } },
                        nodes: {
                            type: "ARRAY",
                            description: "Etapas do fluxograma (apenas para type 'flowchart').",
                            items: {
                                type: "OBJECT",
                                properties: {
                                    id: { type: "STRING" },
                                    text: { type: "STRING" },
                                    next: { type: "ARRAY", items: { type: "STRING" } },
                                    blanks: { type: "ARRAY", items: { type: "STRING" } }
                                },
                                required: ["id", "text"]
                            }
                        },
                        defaultResponse: { type: "STRING", enum: ["traditional", "voice"] },
                        topic: { type: "STRING", description: "Assunto específico agrupador do card." },
                        subject: { type: "STRING", description: "Matéria ampla à qual o card pertence." },
                        image: { type: "STRING" },
                        answerImage: { type: "STRING" }
                    },
                    required: ["index"]
                }
            },
            {
                name: "remover_card",
                description: "Remove um único flashcard permanentemente do baralho.",
                parameters: {
                    type: "OBJECT",
                    properties: {
                        index: { type: "NUMBER", description: "Índice do card a ser removido." }
                    },
                    required: ["index"]
                }
            },
            {
                name: "remover_cards_por_indice",
                description: "Remove múltiplos flashcards de uma vez usando uma lista de índices.",
                parameters: {
                    type: "OBJECT",
                    properties: {
                        indices: {
                            type: "ARRAY",
                            items: { type: "NUMBER" },
                            description: "Lista de índices dos cards a serem removidos."
                        }
                    },
                    required: ["indices"]
                }
            },
            {
                name: "adicionar_varios_cards",
                description: "Adiciona múltiplos cards de uma vez.",
                parameters: {
                    type: "OBJECT",
                    properties: {
                        cards: {
                            type: "ARRAY",
                            items: {
                                type: "OBJECT",
                                properties: {
                                    type: { type: "STRING", enum: ["open", "open_double", "multiple_choice", "select_all", "anki", "divisor", "fill", "flowchart"] },
                                    description: { type: "STRING", description: "Pergunta, conceito, título do fluxograma, texto do divisor ou frase com lacunas '_' (tipo 'fill'). Suporta e incentiva Markdown (inclusive tabelas), fórmulas LaTeX e gráficos ```chart para todos os tipos de card." },
                                    answer: { type: "STRING", description: "Resposta principal, explicação detalhada ou respostas das lacunas separadas por ';' (tipo 'fill'). REGRA: Para respostas digitadas ('open', 'open_double', 'fill'), use estritamente texto puro SEM Markdown e SEM fórmulas." },
                                    answer2: { type: "STRING", description: "Resposta secundária (apenas para open_double). Estritamente texto puro, sem Markdown e sem fórmulas." },
                                    answers: { type: "ARRAY", items: { type: "STRING" }, description: "Lista ordenada de respostas das lacunas (tipo 'fill'). Use estritamente texto puro sem Markdown e sem fórmulas." },
                                    options: { type: "ARRAY", items: { type: "STRING" } },
                                    correctOptionIndices: { type: "ARRAY", items: { type: "NUMBER" } },
                                    nodes: {
                                        type: "ARRAY",
                                        description: "Etapas do fluxograma (apenas para type 'flowchart').",
                                        items: {
                                            type: "OBJECT",
                                            properties: {
                                                id: { type: "STRING" },
                                                text: { type: "STRING" },
                                                next: { type: "ARRAY", items: { type: "STRING" } },
                                                blanks: { type: "ARRAY", items: { type: "STRING" } }
                                            },
                                            required: ["id", "text"]
                                        }
                                    },
                                    defaultResponse: { type: "STRING", enum: ["traditional", "voice"] },
                                    topic: { type: "STRING", description: "Assunto específico conciso agrupador do card (ex: 'Valvopatias', 'Eletrocardiograma')." },
                                    subject: { type: "STRING", description: "Matéria ou disciplina ampla à qual o card pertence (ex: 'Cardiologia', 'Direito Constitucional')." },
                                    image: { type: "STRING" },
                                    answerImage: { type: "STRING" }
                                },
                                required: ["type", "description"]
                            }
                        }
                    },
                    required: ["cards"]
                }
            }
        ]
    }
];

// Gemini Tool Declaration for Task Handoff from Lite to Advanced Model
const handoffToolDeclaration = {
    name: "handoff_to_gemini_flash",
    description: "Transfere a execução do prompt para o modelo avançado (gemini-flash-latest) quando a tarefa for complexa demais para suas capacidades como modelo leve (ex.: raciocínio avançado de múltiplos passos, síntese profunda de temas complexos, reorganização pedagógica global ou análise conceitual densa). Se a tarefa for simples ou padrão, NÃO chame esta ferramenta.",
    parameters: {
        type: "OBJECT",
        properties: {
            reason: {
                type: "STRING",
                description: "Justificativa técnica detalhada do motivo para transferir a tarefa para o gemini-flash-latest."
            }
        },
        required: ["reason"]
    }
};

const handoffTools = [
    {
        functionDeclarations: [handoffToolDeclaration]
    }
];

const deckToolsWithHandoff = [
    {
        functionDeclarations: [
            ...deckTools[0].functionDeclarations,
            handoffToolDeclaration
        ]
    }
];

// Local implementations for Gemini to call
const toolFunctions = {
    handoff_to_gemini_flash: (args) => {
        console.log('[AI Agent] [Tool Call] handoff_to_gemini_flash acionada:', args?.reason);
        return { success: true, message: "Handoff registrado para execução pelo modelo avançado." };
    },
    adicionar_card: (args) => {
        const card = normalizeCard(args) || args;
        appendNewCardWithElasticCollision(card);
        return { success: true, message: "Card adicionado com sucesso." };
    },
    editar_card: (args) => {
        const { index, ...updates } = args;
        if (deckCards[index]) {
            const merged = { ...deckCards[index], ...updates };
            deckCards[index] = normalizeCard(merged) || merged;
            renderCardsList(true);
            syncCurrentDeckToSlotAndCloud();
            return { success: true, message: `Card no índice ${index} foi editado.` };
        }
        return { success: false, message: `Erro: Card no índice ${index} não encontrado.` };
    },
    remover_card: (args) => {
        const { index } = args;
        if (deckCards[index]) {
            const removed = deckCards.splice(index, 1);
            renderCardsList(true);
            syncCurrentDeckToSlotAndCloud();
            return { success: true, message: `Card "${removed[0].description.substring(0, 20)}..." removido.` };
        }
        return { success: false, message: `Erro: Card no índice ${index} não encontrado.` };
    },
    remover_cards_por_indice: (args) => {
        const { indices } = args;
        const sortedIndices = [...new Set(indices)].sort((a, b) => b - a);
        let count = 0;
        sortedIndices.forEach(idx => {
            if (deckCards[idx]) {
                deckCards.splice(idx, 1);
                count++;
            }
        });
        renderCardsList(true);
        syncCurrentDeckToSlotAndCloud();
        return { success: true, message: `${count} cards foram removidos com sucesso.` };
    },
    adicionar_varios_cards: (args) => {
        const cardsToAdd = (args.cards || []).map(c => normalizeCard(c) || c);
        let addedCount = 0;
        for (const card of cardsToAdd) {
            appendNewCardWithElasticCollision(card);
            addedCount++;
        }
        return { success: true, message: `${addedCount} cards adicionados ao deck.` };
    }
};

// --- HELPER FUNCTIONS ---
function updateAiConfigStatusUI() {
    if (dashboardProStatus) {
        dashboardProStatus.textContent = isUserPro() ? "Flashcards Pro ✓" : "Flashcards Pro";
    }
}

function getFileExtension(filename) {
    return filename.slice((filename.lastIndexOf(".") - 1 >>> 0) + 2).toLowerCase();
}

function formatFileSizeShort(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileMaterialIcon(ext) {
    if (ext === 'pdf') return 'picture_as_pdf';
    if (ext === 'ppt' || ext === 'pptx') return 'slideshow';
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic'].includes(ext)) return 'image';
    if (VIDEO_EXTENSIONS.has(ext)) return 'videocam';
    return 'description';
}

function renderModal21FilesUI() {
    if (!modal21IconsContainer) return;
    const files = modal21SelectedFiles;

    if (files.length === 0) {
        modal21IconsContainer.innerHTML = FILES_DEFAULT_SVG;
        if (modal21FilesCount) modal21FilesCount.textContent = t('no_file_selected');
        if (modal21FilesText) modal21FilesText.classList.remove('hidden');
        if (modal21FileChips) {
            modal21FileChips.innerHTML = '';
            modal21FileChips.classList.add('hidden');
        }
        return;
    }

    modal21IconsContainer.innerHTML = '<div class="w-9 h-9 rounded-xl bg-purple-100 text-purple-600 flex items-center justify-center"><span class="material-symbols-rounded text-xl select-none">add_circle</span></div>';
    if (modal21FilesCount) modal21FilesCount.textContent = t('files_selected_count', { count: files.length });
    if (modal21FilesText) modal21FilesText.classList.add('hidden');

    if (modal21FileChips) {
        modal21FileChips.innerHTML = '';
        modal21FileChips.classList.remove('hidden');
        files.forEach((file, idx) => {
            const ext = getFileExtension(file.name);
            const prepEntry = modal21PreparedParts.get(getModal21FileKey(file));
            const prepStatus = prepEntry?.status || 'idle';

            const chip = document.createElement('div');
            if (prepStatus === 'ready') {
                chip.className = 'inline-flex items-center gap-2 max-w-full bg-emerald-50 border border-emerald-200/90 text-emerald-950 rounded-xl pl-2.5 pr-1.5 py-1.5 text-xs shadow-2xs transition-colors';
            } else if (prepStatus === 'error') {
                chip.className = 'inline-flex items-center gap-2 max-w-full bg-red-50 border border-red-200/90 text-red-950 rounded-xl pl-2.5 pr-1.5 py-1.5 text-xs shadow-2xs transition-colors';
            } else {
                chip.className = 'inline-flex items-center gap-2 max-w-full bg-purple-50 border border-purple-200/90 text-purple-950 rounded-xl pl-2.5 pr-1.5 py-1.5 text-xs shadow-2xs transition-colors';
            }

            let iconEl;
            if (prepStatus === 'preparing') {
                iconEl = document.createElement('m3-loading-indicator');
                iconEl.setAttribute('size', '16px');
                iconEl.setAttribute('aria-hidden', 'true');
                iconEl.className = 'flex-shrink-0';
                iconEl.style.setProperty('--m3-loading-indicator-color', '#9333ea');
            } else {
                iconEl = document.createElement('span');
                if (prepStatus === 'ready') {
                    iconEl.className = 'material-symbols-rounded text-base text-emerald-600 flex-shrink-0 select-none';
                    iconEl.textContent = 'check_circle';
                } else if (prepStatus === 'error') {
                    iconEl.className = 'material-symbols-rounded text-base text-red-600 flex-shrink-0 select-none';
                    iconEl.textContent = 'error';
                    chip.title = prepEntry?.error || '';
                } else {
                    iconEl.className = 'material-symbols-rounded text-base text-purple-600 flex-shrink-0 select-none';
                    iconEl.textContent = getFileMaterialIcon(ext);
                }
            }

            const nameSpan = document.createElement('span');
            nameSpan.className = 'font-semibold truncate max-w-[140px] sm:max-w-[185px]';
            nameSpan.textContent = file.name;
            nameSpan.title = file.name;

            const sizeSpan = document.createElement('span');
            sizeSpan.className = prepStatus === 'ready'
                ? 'text-[10px] font-medium text-emerald-700/90 flex-shrink-0'
                : prepStatus === 'error'
                    ? 'text-[10px] font-medium text-red-700/90 flex-shrink-0'
                    : 'text-[10px] font-medium text-purple-600/90 flex-shrink-0';
            sizeSpan.textContent = prepStatus === 'preparing'
                ? t('material_uploading_short')
                : prepStatus === 'ready'
                    ? `${formatFileSizeShort(file.size)} · ${t('material_ready_short')}`
                    : prepStatus === 'error'
                        ? t('material_error_short')
                        : formatFileSizeShort(file.size);

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'p-0.5 rounded-lg text-purple-500 hover:text-red-600 hover:bg-red-50 transition flex items-center justify-center cursor-pointer flex-shrink-0';
            removeBtn.setAttribute('aria-label', t('remove_image') || 'Remover');
            removeBtn.title = t('remove_image') || 'Remover';
            removeBtn.innerHTML = '<span class="material-symbols-rounded text-sm leading-none select-none">close</span>';
            removeBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const [removed] = modal21SelectedFiles.splice(idx, 1);
                if (removed) modal21PreparedParts.delete(getModal21FileKey(removed));
                if (modal21Error) modal21Error.textContent = '';
                renderModal21FilesUI();
                updateModal21UploadSubmitState();
            });

            chip.append(iconEl, nameSpan, sizeSpan, removeBtn);
            modal21FileChips.appendChild(chip);
        });
    }
    updateModal21UploadSubmitState();
}

/**
 * Strips markdown and LaTeX markup from typed answers (open, open_double, fill).
 * Multiple choice options and Anki cards are intentionally exempted.
 */
function stripMarkdownFromTypedAnswer(str) {
    if (!str || typeof str !== 'string') return '';
    let s = str.trim();
    // Strip LaTeX block ($$formula$$) and inline ($formula$)
    s = s.replace(/\$\$([^$]+)\$\$/g, '$1');
    s = s.replace(/\$([^$]+)\$/g, '$1');
    // Strip bold and italics: **text**, *text*, __text__
    s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
    s = s.replace(/\*([^*]+)\*/g, '$1');
    s = s.replace(/__([^_]+)__/g, '$1');
    // Strip code backticks `text`
    s = s.replace(/`([^`]+)`/g, '$1');
    // Strip markdown headers (#, ##, etc.)
    s = s.replace(/^#+\s*/gm, '');
    // Clean common LaTeX formatting wrappers like \text{...}, \mathrm{...}
    s = s.replace(/\\(?:text|mathrm|mathbf|mathit)\{([^}]+)\}/g, '$1');
    // Remove isolated backslashes from simple LaTeX commands
    s = s.replace(/\\([a-zA-Z]+)/g, '$1');
    return s.trim();
}

/**
 * Checks if a string contains a complex LaTeX or mathematical formula that cannot be typed.
 */
function containsComplexFormula(str) {
    if (!str || typeof str !== 'string') return false;
    // Detect typical LaTeX formula commands, block math, or equations with sub/superscript
    return /\\(?:frac|sqrt|int|sum|prod|partial|pm|times|div|alpha|beta|gamma|delta|theta|lambda|mu|sigma|omega|approx|leq|geq|infty|lim|sin|cos|tan|log|ln)\b|\$\$|\\begin\{|\b[a-zA-Z]\s*=\s*[^;,\n]{4,}/.test(str);
}

/**
 * Extracts optional `{term}` blanks inside a flowchart step text into `_` + `blanks[]`.
 * Typed blanks are always sanitized to plain text (preserving `/` synonyms).
 */
function parseFlowchartStepTextAndBlanks(rawText = '', explicitBlanks = null) {
    let text = String(rawText || '').trim();
    const braceRegex = /\{([^{}]+)\}/g;
    const braceBlanks = [];
    let match;
    while ((match = braceRegex.exec(text)) !== null) {
        const inner = stripMarkdownFromTypedAnswer(match[1]);
        if (inner) braceBlanks.push(inner);
    }

    let blanks = Array.isArray(explicitBlanks)
        ? explicitBlanks.map(b => stripMarkdownFromTypedAnswer(String(b || ''))).filter(Boolean)
        : [];

    if (braceBlanks.length > 0) {
        text = text.replace(/\{([^{}]+)\}/g, (full, inner) => {
            return inner.trim().length > 0 ? '_' : full;
        });
        if (blanks.length === 0) {
            blanks = braceBlanks;
        }
    }

    return { text, blanks };
}

/**
 * Reconstructs `{term}` inline syntax from a normalized flowchart node so editors can
 * edit step text and optional blanks seamlessly in a single field.
 */
function formatFlowchartNodeForEditor(node) {
    if (!node) return '';
    let text = String(node.text || '');
    const blanks = Array.isArray(node.blanks) ? node.blanks : [];
    if (blanks.length === 0) return text;
    let idx = 0;
    const blankRegex = /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/g;
    return text.replace(blankRegex, (full) => {
        const b = blanks[idx++];
        return b ? `{${b}}` : full;
    });
}

/**
 * Normalizes flowchart nodes & edges, supporting both DAG graphs and linear step arrays,
 * stripping self-loops and accidental cycles while generating a readable summary answer.
 */
function normalizeFlowchartNodes(rawNodes, rawSteps) {
    const source = Array.isArray(rawNodes) && rawNodes.length > 0
        ? rawNodes
        : (Array.isArray(rawSteps) && rawSteps.length > 0 ? rawSteps : []);
    if (source.length === 0) return { nodes: [], summary: '' };

    const isAllStrings = source.every(item => typeof item === 'string');
    const nodes = [];
    const seenIds = new Set();

    source.forEach((item, i) => {
        const obj = typeof item === 'string' ? { text: item } : (item || {});
        let id = String(obj.id || `s${i + 1}`).trim();
        while (!id || seenIds.has(id)) {
            id = `s${i + 1}_${seenIds.size + 1}`;
        }
        seenIds.add(id);

        const rawText = obj.text || obj.label || obj.description || obj.step || '';
        const { text, blanks } = parseFlowchartStepTextAndBlanks(rawText, obj.blanks || obj.answers);
        if (!text) return;

        let rawNext = [];
        if (Array.isArray(obj.next)) rawNext = obj.next;
        else if (Array.isArray(obj.to)) rawNext = obj.to;
        else if (typeof obj.next === 'string' && obj.next.trim()) rawNext = obj.next.split(',').map(s => s.trim());

        nodes.push({
            id,
            text,
            blanks,
            _rawNext: rawNext.map(n => String(n).trim()).filter(Boolean)
        });
    });

    const validIds = new Set(nodes.map(n => n.id));
    const hasExplicitEdges = !isAllStrings && nodes.some(n => n._rawNext.length > 0);

    nodes.forEach((node, i) => {
        if (!hasExplicitEdges && nodes[i + 1]) {
            node.next = [nodes[i + 1].id];
        } else {
            node.next = [...new Set(node._rawNext)].filter(targetId => targetId !== node.id && validIds.has(targetId));
        }
        delete node._rawNext;
    });

    // Break any accidental cycles using DFS recursion stack so level layout stays a valid DAG
    const visiting = new Set();
    const visited = new Set();
    const nodeById = new Map(nodes.map(n => [n.id, n]));
    function breakCycles(node) {
        visiting.add(node.id);
        node.next = node.next.filter(targetId => {
            if (visiting.has(targetId)) return false;
            if (!visited.has(targetId)) {
                const targetNode = nodeById.get(targetId);
                if (targetNode) breakCycles(targetNode);
            }
            return true;
        });
        visiting.delete(node.id);
        visited.add(node.id);
    }
    nodes.forEach(n => {
        if (!visited.has(n.id)) breakCycles(n);
    });

    const summary = nodes.map(n => {
        const filled = formatFlowchartNodeForEditor(n).replace(/\{([^{}]+)\}/g, '$1');
        return filled;
    }).join(' -> ');

    return { nodes, summary };
}

/**
 * Parses text-syntax flowchart body after `:` (supports linear `A -> B -> C`
 * and branching `[1] A -> 2,3 | [2] B -> 4 ...`).
 */
function parseFlowchartFromTextBody(content = '') {
    const colonIndex = content.indexOf(':');
    const title = colonIndex !== -1 ? content.substring(0, colonIndex).trim() : 'Fluxograma';
    const body = colonIndex !== -1 ? content.substring(colonIndex + 1).trim() : content.trim();
    if (!body) return null;

    let rawNodes = [];
    // Branching shorthand: [1] text -> 2,3 | [2] text -> 4
    if (/\[\s*[a-zA-Z0-9_-]+\s*\]/.test(body) && body.includes('|')) {
        const segments = body.split('|').map(s => s.trim()).filter(Boolean);
        rawNodes = segments.map((seg, i) => {
            const m = seg.match(/^\[\s*([a-zA-Z0-9_-]+)\s*\]\s*([\s\S]*?)(?:\s*->\s*([a-zA-Z0-9_,\s-]+))?$/);
            if (!m) return { id: String(i + 1), text: seg, next: [] };
            const nextList = m[3] ? m[3].split(',').map(s => s.trim()).filter(Boolean) : [];
            return { id: m[1].trim(), text: m[2].trim(), next: nextList };
        });
    } else {
        const parts = body.split(/\s*->\s*/).map(s => s.trim()).filter(Boolean);
        if (parts.length < 2) return null;
        rawNodes = parts.map((txt, i) => ({
            id: `s${i + 1}`,
            text: txt,
            next: i < parts.length - 1 ? [`s${i + 2}`] : []
        }));
    }

    const { nodes, summary } = normalizeFlowchartNodes(rawNodes, null);
    if (nodes.length < 2) return null;
    return {
        type: 'flowchart',
        description: title,
        nodes,
        answer: summary
    };
}

// Normalizes and validates card properties across all supported modes and aliases
function normalizeCard(raw) {
    if (!raw || typeof raw !== 'object') return null;

    let type = raw.type ? String(raw.type).toLowerCase().replace(/[-\s]/g, '_') : '';
    if (type === 'divisor' || type === 'divider' || type === 'note' || type === 'secao' || type === 'section') {
        const text = (raw.text || raw.description || raw.title || '').trim();
        if (!text) return null;
        return {
            type: 'divisor',
            text: text,
            description: text,
            answer: ''
        };
    }
    if (type === 'flowchart' || type === 'fluxograma' || type === 'flow' || type === 'cascata' || type === 'cascade' || type === 'sequencia' || type === 'sequence' || type === 'diagrama') {
        type = 'flowchart';
    } else if (type === 'image_arrows' || type === 'arrows' || type === 'setas' || type === 'imagearrows') {
        type = 'image_arrows';
    } else if (type === 'multiple_choice' || type === 'multipla_escolha' || type === 'mc') {
        type = 'multiple_choice';
    } else if (type === 'select_all' || type === 'select-all' || type === 'selectall' || type === 'marcar_todas' || type === 'selecione_todas') {
        type = 'select_all';
    } else if (type === 'open_double' || type === 'duplo' || type === 'double') {
        type = 'open_double';
    } else if (type === 'fill' || type === 'fill_in_the_blank' || type === 'fill_blanks' || type === 'cloze' || type === 'preencher' || type === 'lacuna' || type === 'lacunas') {
        type = 'fill';
    } else if (type === 'anki' || type === 'anki_like') {
        type = 'anki';
    } else if (type === 'voice' || type === 'voz') {
        type = 'voice';
    } else if (type === 'open' || type === 'open_ended' || type === 'traditional' || type === 'aberto') {
        type = 'open';
    } else {
        if (Array.isArray(raw.nodes) && raw.nodes.length >= 2) type = 'flowchart';
        else if (Array.isArray(raw.steps) && raw.steps.length >= 2) type = 'flowchart';
        else if (Array.isArray(raw.options) && raw.options.length >= 2) type = 'multiple_choice';
        else if (raw.answer2) type = 'open_double';
        else if (raw.answers && Array.isArray(raw.answers)) type = 'fill';
        else if (raw.description && /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/.test(raw.description) && (raw.answer && raw.answer.includes(';'))) type = 'fill';
        else if (raw.description && /\{[^{}]+\}/.test(raw.description)) type = 'fill';
        else type = 'open';
    }

    let description = (raw.description || raw.question || raw.pergunta || raw.frente || raw.phrase || raw.text || '').trim();
    if (!description && type !== 'flowchart') return null;

    if (type === 'flowchart') {
        const { nodes, summary } = normalizeFlowchartNodes(raw.nodes, raw.steps || raw.etapas);
        if (nodes.length < 2) return null;
        const flowCard = {
            type: 'flowchart',
            description: description || t('card_type_flowchart'),
            nodes,
            answer: (raw.answer || summary || '').trim()
        };
        const topic = (raw.topic || raw.aiTopic || '').toString().trim();
        if (topic) {
            flowCard.topic = topic;
            flowCard.aiTopic = topic;
        }
        const subject = (raw.subject || raw.aiSubject || '').toString().trim();
        if (subject) {
            flowCard.subject = subject;
            flowCard.aiSubject = subject;
        }
        if (raw.image) flowCard.image = raw.image;
        if (raw.imageCrop) flowCard.imageCrop = raw.imageCrop;
        return flowCard;
    }

    let answer = (raw.answer || raw.resposta || raw.verso || '').trim();
    let answer2 = (raw.answer2 || raw.resposta2 || '').trim();
    let options = Array.isArray(raw.options) ? raw.options.map(o => String(o).trim()).filter(Boolean) : (Array.isArray(raw.alternativas) ? raw.alternativas.map(o => String(o).trim()).filter(Boolean) : []);

    let answers = [];
    if (Array.isArray(raw.answers)) {
        answers = raw.answers.map(a => String(a).trim()).filter(Boolean);
    } else if (type === 'fill' && answer) {
        answers = answer.split(';').map(a => a.trim()).filter(Boolean);
    }

    // Extract {answers} in fill descriptions and normalize to '_'
    if (type === 'fill' && /\{[^{}]+\}/.test(description)) {
        const braceRegex = /\{([^{}]+)\}/g;
        const braceAnswers = [];
        let bMatch;
        while ((bMatch = braceRegex.exec(description)) !== null) {
            const trimmed = bMatch[1].trim();
            if (trimmed.length > 0) braceAnswers.push(trimmed);
        }
        if (braceAnswers.length > 0) {
            description = description.replace(/\{([^{}]+)\}/g, (fullMatch, inner) => {
                return inner.trim().length > 0 ? '_' : fullMatch;
            });
            if (answers.length === 0) {
                answers = braceAnswers;
            }
            if (!answer) {
                answer = answers.join('; ');
            }
        }
    }

    if (type === 'fill' && !answer && answers.length > 0) {
        answer = answers.join('; ');
    }

    // If an 'open', 'open_double' or 'fill' card contains a complex formula as the answer, convert to 'anki'
    if ((type === 'open' || type === 'open_double') && (containsComplexFormula(answer) || containsComplexFormula(answer2))) {
        type = 'anki';
    } else if (type === 'fill' && answers.some(containsComplexFormula)) {
        type = 'anki';
    }

    // For typed answer cards ('open', 'open_double', 'fill'), strip any accidental markdown formatting
    if (type === 'open' || type === 'open_double' || type === 'fill') {
        answer = stripMarkdownFromTypedAnswer(answer);
        if (answer2) answer2 = stripMarkdownFromTypedAnswer(answer2);
        if (answers && answers.length > 0) {
            answers = answers.map(stripMarkdownFromTypedAnswer);
            answer = answers.join('; ');
        }
    }

    if (type === 'image_arrows') {
        const hasArrows = Array.isArray(raw.imageArrows) && raw.imageArrows.length > 0;
        if (!hasArrows && (!raw.image && !raw.qImage)) return null;
        if (!answer && hasArrows) {
            answer = raw.imageArrows.map(a => a.label || '').filter(Boolean).join('; ');
        }
    } else if (type === 'multiple_choice') {
        if (options.length < 2) return null;
        if (!answer) answer = options[0];
        else if (!options.includes(answer)) options.unshift(answer);
    } else if (type === 'select_all') {
        if (options.length < 2) return null;
        let correctIndices = [];
        const rawIndices = Array.isArray(raw.correctOptionIndices) ? raw.correctOptionIndices : (Array.isArray(raw.correctIndices) ? raw.correctIndices : null);
        if (rawIndices) {
            correctIndices = [...new Set(rawIndices.map(v => Number(v)).filter(idx => Number.isInteger(idx) && idx >= 0 && idx < options.length))].sort((a, b) => a - b);
        }
        if (correctIndices.length === 0 && answer) {
            const parts = new Set(answer.split(';').map(s => s.trim().toLowerCase()).filter(Boolean));
            correctIndices = options.map((opt, idx) => parts.has(opt.trim().toLowerCase()) ? idx : -1).filter(idx => idx !== -1);
        }
        if (correctIndices.length === 0) correctIndices = [0];
        raw._normalizedCorrectIndices = correctIndices;
        if (!answer) answer = correctIndices.map(i => options[i]).filter(Boolean).join('; ');
    } else if (type === 'open_double') {
        if (!answer && !answer2) return null;
    } else if (type === 'fill') {
        if (!answer && answers.length === 0) return null;
    } else {
        if (!answer && !raw.image && !raw.answerImage) return null;
    }

    const card = {
        type,
        description,
        answer
    };
    if (type === 'open_double') {
        card.answer2 = answer2;
        card.placeholder1 = raw.placeholder1 || "Resposta 1";
        card.placeholder2 = raw.placeholder2 || "Resposta 2";
    }
    if (type === 'fill') {
        card.answers = answers;
    }
    if (type === 'multiple_choice') {
        card.options = options;
    }
    if (type === 'select_all') {
        card.options = options;
        card.correctOptionIndices = Array.isArray(raw._normalizedCorrectIndices) ? raw._normalizedCorrectIndices : [0];
    }
    if (type === 'anki' && raw.defaultResponse === 'voice') {
        card.defaultResponse = 'voice';
    }
    if (raw.explanation) card.explanation = raw.explanation;
    if (raw.image) card.image = raw.image;
    if (raw.answerImage) card.answerImage = raw.answerImage;
    if (raw.imageCrop) card.imageCrop = raw.imageCrop;
    if (Array.isArray(raw.imageArrows)) card.imageArrows = raw.imageArrows;
    if (raw.answerImageCrop) card.answerImageCrop = raw.answerImageCrop;
    if (Array.isArray(raw.answerImageArrows)) card.answerImageArrows = raw.answerImageArrows;
    if (Array.isArray(raw.tags)) card.tags = raw.tags;

    // Pure system metadata (stats, categorization, subject/topic tracking)
    const topic = (raw.topic || raw.aiTopic || '').toString().trim();
    if (topic) {
        card.topic = topic;
        card.aiTopic = topic;
    }
    const subject = (raw.subject || raw.aiSubject || '').toString().trim();
    if (subject) {
        card.subject = subject;
        card.aiSubject = subject;
    }

    return card;
}

// Scans text for complete balanced JSON objects, respecting string quoting and escapes
function extractBalancedJsonObjects(text) {
    const results = [];
    if (!text) return results;

    let scanText = text;
    const wrapperMatch = text.match(/["'](?:cards|flashcards|questoes|perguntas|deck|items)["']\s*:\s*\[/i);
    if (wrapperMatch) {
        const arrStart = wrapperMatch.index + wrapperMatch[0].length;
        scanText = text.substring(arrStart);
    }

    let depth = 0;
    let inString = false;
    let escape = false;
    let start = -1;

    for (let i = 0; i < scanText.length; i++) {
        const c = scanText[i];
        if (escape) {
            escape = false;
            continue;
        }
        if (c === '\\' && inString) {
            escape = true;
            continue;
        }
        if (c === '"') {
            inString = !inString;
            continue;
        }
        if (!inString) {
            if (c === '{') {
                if (depth === 0) {
                    start = i;
                }
                depth++;
            } else if (c === '}') {
                depth--;
                if (depth === 0 && start !== -1) {
                    const block = scanText.substring(start, i + 1);
                    try {
                        const parsed = JSON.parse(block);
                        if (parsed && typeof parsed === 'object') {
                            const arr = parsed.cards || parsed.flashcards || parsed.questoes || parsed.perguntas || parsed.deck || parsed.items;
                            if (Array.isArray(arr)) {
                                for (const item of arr) {
                                    const n = normalizeCard(item);
                                    if (n) results.push(n);
                                }
                            } else {
                                const n = normalizeCard(parsed);
                                if (n) results.push(n);
                            }
                        }
                    } catch (_) {}
                    start = -1;
                } else if (depth < 0) {
                    depth = 0;
                    start = -1;
                }
            }
        }
    }
    return results;
}

// Safe multi-stage JSON parser with truncation repair that never throws unhandled syntax errors
function parseJsonCardsSafely(fullText) {
    if (!fullText || !fullText.trim()) return [];

    let clean = fullText.trim();
    // Strip markdown code fences
    clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    // Strategy 1: Direct JSON parse
    try {
        const direct = JSON.parse(clean);
        if (Array.isArray(direct)) {
            const cards = direct.map(normalizeCard).filter(Boolean);
            if (cards.length > 0) return cards;
        }
        if (direct && typeof direct === 'object') {
            const arr = direct.cards || direct.flashcards || direct.questoes || direct.perguntas || direct.items;
            if (Array.isArray(arr)) {
                const cards = arr.map(normalizeCard).filter(Boolean);
                if (cards.length > 0) return cards;
            }
            const single = normalizeCard(direct);
            if (single) return [single];
        }
    } catch (_) {}

    // Strategy 2: Array substring parse
    const firstBracket = clean.indexOf('[');
    if (firstBracket !== -1) {
        const sub = clean.substring(firstBracket);
        const lastBracket = sub.lastIndexOf(']');
        if (lastBracket !== -1) {
            try {
                const arr = JSON.parse(sub.substring(0, lastBracket + 1));
                if (Array.isArray(arr)) {
                    const cards = arr.map(normalizeCard).filter(Boolean);
                    if (cards.length > 0) return cards;
                }
            } catch (_) {}
        }
        // Strategy 3: Truncation recovery - find last complete '}' and close with ']'
        const lastBrace = sub.lastIndexOf('}');
        if (lastBrace !== -1) {
            try {
                const repaired = sub.substring(0, lastBrace + 1) + ']';
                const arr = JSON.parse(repaired);
                if (Array.isArray(arr)) {
                    const cards = arr.map(normalizeCard).filter(Boolean);
                    if (cards.length > 0) return cards;
                }
            } catch (_) {}
        }
    }

    // Strategy 4: Balanced objects extraction
    const extracted = extractBalancedJsonObjects(clean);
    if (extracted.length > 0) return extracted;

    return [];
}

function updateGeneratingStatus(message) {
    const statusText = document.getElementById('generation-status-text');
    if (statusText) statusText.textContent = message;
}

function addAiChatGeneratingBubble(text) {
    removeAiChatGeneratingBubble();
    const bubble = document.createElement('div');
    bubble.id = 'ai-chat-generating-bubble';
    bubble.className = "self-start bg-gradient-to-b from-purple-50/90 to-purple-100/60 border border-purple-200/80 p-3.5 rounded-2xl rounded-tl-sm text-xs text-purple-900 flex items-center gap-3 shadow-[0_2px_8px_rgba(109,40,217,0.05),inset_0_1px_0_rgba(255,255,255,0.8)]";
    const safeText = escapeHtml(text || '');
    bubble.innerHTML = `
        <div class="relative flex-shrink-0 w-2.5 h-2.5 flex items-center justify-center">
            <span class="relative inline-flex rounded-full h-2 w-2 bg-purple-600 animate-pulse shadow-[0_0_6px_rgba(147,51,234,0.5)]"></span>
        </div>
        <span class="font-medium">${safeText}</span>
    `;
    chatHistory.appendChild(bubble);
    chatHistory.scrollTop = chatHistory.scrollHeight;
}

function removeAiChatGeneratingBubble() {
    const bubble = document.getElementById('ai-chat-generating-bubble');
    if (bubble) bubble.remove();
}

function showChatTypingIndicator() {
    if (aiEditorChatPanel) {
        aiEditorChatPanel.classList.add('gemini-thinking');
    }
    if (chatHistory) {
        chatHistory.scrollTop = chatHistory.scrollHeight;
    }
}

function hideChatTypingIndicator() {
    if (aiEditorChatPanel) {
        aiEditorChatPanel.classList.remove('gemini-thinking');
    }
}

async function fileToGenerativePart(file) {
    let sourceBlob = file;
    const ext = getFileExtension(file.name);
    let mime = file.type;
    if (mime && mime.startsWith('image/') && mime !== 'image/gif' && file.size > 1500000) {
        try {
            const compressedDataUrl = await compressImageFile(file, 1600, 0.85);
            if (compressedDataUrl && compressedDataUrl.startsWith('data:image/')) {
                const commaIdx = compressedDataUrl.indexOf(',');
                return {
                    inlineData: {
                        data: compressedDataUrl.slice(commaIdx + 1),
                        mimeType: 'image/jpeg'
                    }
                };
            }
        } catch (_) {}
    }
    const base64EncodedDataPromise = new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || '').split(',')[1] || '');
        reader.readAsDataURL(sourceBlob);
    });
    if (!mime || mime === 'application/octet-stream') {
        const mimeMap = {
            'pdf': 'application/pdf',
            'png': 'image/png',
            'jpg': 'image/jpeg',
            'jpeg': 'image/jpeg',
            'webp': 'image/webp',
            'gif': 'image/gif',
            'txt': 'text/plain'
        };
        mime = mimeMap[ext] || mime || 'application/octet-stream';
    }
    return {
        inlineData: { data: await base64EncodedDataPromise, mimeType: mime },
    };
}

async function readTextFile(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = (e) => reject(e);
        reader.readAsText(file);
    });
}

function loadExternalVendorScript(src, integrity) {
    return new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[src="${src}"]`);
        if (existing) {
            if (existing.dataset.loaded === 'true') return resolve();
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error(`Falha ao carregar ${src}`)), { once: true });
            return;
        }
        const script = document.createElement('script');
        script.src = src;
        if (integrity) {
            script.integrity = integrity;
            script.crossOrigin = 'anonymous';
        }
        script.onload = () => {
            script.dataset.loaded = 'true';
            resolve();
        };
        script.onerror = () => reject(new Error(`Falha ao carregar ${src}`));
        document.head.appendChild(script);
    });
}

async function ensureMammoth() {
    if (typeof mammoth !== 'undefined') return window.mammoth;
    await loadExternalVendorScript(
        'https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js',
        'sha384-/cXAMbzovUIKbBERjPmR3SnPTh8siWr5lsvFYj1Uq4XP0yaJUZJmsh0YXyGv5P0y'
    );
    return window.mammoth;
}

async function ensureJSZip() {
    if (typeof JSZip !== 'undefined') return window.JSZip;
    await loadExternalVendorScript(
        'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
        'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG'
    );
    return window.JSZip;
}

// Robust text extractor supporting .txt, .docx (with mammoth), and .doc
async function extractTextFromFile(file) {
    const ext = getFileExtension(file.name);
    if (ext === 'txt') {
        return await readTextFile(file);
    } else if (ext === 'docx') {
        await ensureMammoth().catch(() => null);
        if (typeof mammoth !== 'undefined') {
            const arrayBuffer = await file.arrayBuffer();
            const result = await mammoth.extractRawText({ arrayBuffer });
            return result.value || '';
        } else {
            throw new Error("Biblioteca Mammoth não disponível para ler arquivo .docx.");
        }
    } else if (ext === 'doc') {
        try {
            await ensureMammoth().catch(() => null);
            if (typeof mammoth !== 'undefined') {
                const arrayBuffer = await file.arrayBuffer();
                const result = await mammoth.extractRawText({ arrayBuffer });
                if (result.value && result.value.trim().length > 0) return result.value;
            }
        } catch (e) {
            // Mammoth is for docx, doc may throw
        }
        // Binary .doc fallback: string extraction
        const arrayBuffer = await file.arrayBuffer();
        const decoder = new TextDecoder('utf-8', { fatal: false });
        const raw = decoder.decode(arrayBuffer);
        const matches = raw.match(/[\x20-\x7E\xC0-\xFF\n\r]{4,}/g);
        return matches ? matches.join('\n') : raw;
    } else {
        return await readTextFile(file);
    }
}

// PPTX text extractor using JSZip
async function extractTextFromPPTX(file) {
    await ensureJSZip().catch(() => null);
    if (typeof JSZip !== 'undefined') {
        try {
            const zip = await JSZip.loadAsync(file);
            const slideTexts = [];
            const slidePaths = Object.keys(zip.files)
                .filter(name => name.startsWith('ppt/slides/slide') && name.endsWith('.xml'))
                .sort((a, b) => {
                    const numA = parseInt((a.match(/\d+/) || [0])[0]);
                    const numB = parseInt((b.match(/\d+/) || [0])[0]);
                    return numA - numB;
                });

            for (const path of slidePaths) {
                const xml = await zip.files[path].async('text');
                const matches = xml.match(/<a:t[^>]*>(.*?)<\/a:t>/g);
                if (matches) {
                    const slideStr = matches.map(m => stripHtml(m)).join(' ');
                    if (slideStr.trim()) slideTexts.push(slideStr.trim());
                }
            }
            if (slideTexts.length > 0) {
                return `Conteúdo do slide (${file.name}):\n` + slideTexts.join('\n---\n');
            }
        } catch (e) {
            console.warn("Erro ao extrair slides PPTX:", e);
        }
    }
    return null;
}

// --- DOCUMENT PARSING (TRADITIONAL & ANKI) ---
function convertDocumentToCards(text, mode = 'open') {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
    const cards = [];

    for (let line of lines) {
        if (line.startsWith('#')) {
            const noteText = line.replace(/^#+\s*/, '').trim();
            if (noteText) {
                cards.push({
                    type: "divisor",
                    text: noteText,
                    description: noteText,
                    answer: ""
                });
            }
            continue;
        }

        const flowchartMatch = line.match(/^[([]\s*(?:flowchart|fluxograma|cascata)\s*[\])]:?\s*(.*)$/i);
        const openDoubleMatch = line.match(/^[([]\s*(?:open[_-]?double|duplo)\s*[\])]:?\s*(.*)$/i);
        const fillMatch = line.match(/^[([]\s*(?:fill|preencher|lacunas?|cloze)\s*[\])]:?\s*(.*)$/i);
        const mcMatch = line.match(/^[([]\s*(?:multiple[_-]?choice|multipla[_-]?escolha|mc)\s*[\])]:?\s*(.*)$/i);
        const ankiMatch = line.match(/^[([]\s*(?:anki[_-]?like|anki)\s*[\])]:?\s*(.*)$/i);
        const openMatch = line.match(/^[([]\s*(?:open|tradicional|aberta?)\s*[\])]:?\s*(.*)$/i);

        if (flowchartMatch) {
            const parsedFlow = parseFlowchartFromTextBody(flowchartMatch[1].trim());
            if (parsedFlow) cards.push(parsedFlow);
        } else if (fillMatch) {
            const content = fillMatch[1].trim();

            // 1. New braces syntax: (fill) frase de pergunta {com} espaços e {respostas} indicadas por "{}"
            const braceRegex = /\{([^{}]+)\}/g;
            const braceAnswers = [];
            let bMatch;
            while ((bMatch = braceRegex.exec(content)) !== null) {
                const trimmed = bMatch[1].trim();
                if (trimmed.length > 0) {
                    braceAnswers.push(trimmed);
                }
            }

            if (braceAnswers.length > 0) {
                const description = content.replace(/\{([^{}]+)\}/g, (fullMatch, inner) => {
                    return inner.trim().length > 0 ? '_' : fullMatch;
                });
                cards.push({
                    type: "fill",
                    description: description.trim(),
                    answers: braceAnswers,
                    answer: braceAnswers.join('; ')
                });
            } else {
                // 2. Backward-compatible fallback: colon/semicolon format (e.g. (fill) resp1; resp2: frase com _ e _)
                const colonIndex = content.indexOf(':');
                if (colonIndex !== -1) {
                    const part1 = content.substring(0, colonIndex).trim();
                    const part2 = content.substring(colonIndex + 1).trim();

                    let answersPart = part1;
                    let description = part2;

                    const blankRegex = /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/;
                    if (blankRegex.test(part1) && !blankRegex.test(part2)) {
                        description = part1;
                        answersPart = part2;
                    }

                    const answers = answersPart.split(';').map(a => a.trim()).filter(Boolean);
                    cards.push({
                        type: "fill",
                        description: description,
                        answers: answers,
                        answer: answers.join('; ')
                    });
                } else {
                    cards.push({
                        type: "fill",
                        description: content,
                        answers: [],
                        answer: ""
                    });
                }
            }
        } else if (openDoubleMatch) {
            const content = openDoubleMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const answersPart = content.substring(0, colonIndex).trim();
                const description = content.substring(colonIndex + 1).trim();
                const [ans1, ans2] = answersPart.split(';');
                cards.push({
                    type: "open_double",
                    description: description,
                    answer: ans1 ? ans1.trim() : "",
                    answer2: ans2 ? ans2.trim() : "",
                    placeholder1: "Resposta 1",
                    placeholder2: "Resposta 2"
                });
            }
        } else if (mcMatch) {
            const content = mcMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const answer = content.substring(0, colonIndex).trim();
                const description = content.substring(colonIndex + 1).trim();
                cards.push({
                    type: "multiple_choice",
                    description: description,
                    answer: answer,
                    options: ["Opção 1", "Opção 2", answer, "Opção 4"]
                });
            }
        } else if (ankiMatch) {
            const content = ankiMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const front = content.substring(0, colonIndex).trim();
                const back = content.substring(colonIndex + 1).trim();
                if (front && back) {
                    cards.push({
                        type: 'anki',
                        description: front,
                        answer: back
                    });
                }
            }
        } else if (openMatch) {
            const content = openMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const answer = content.substring(0, colonIndex).trim();
                const description = content.substring(colonIndex + 1).trim();
                if (answer && description) {
                    cards.push({
                        type: "open",
                        description: description,
                        answer: answer
                    });
                }
            }
        } else if (mode === 'anki') {
            // In Anki-like: line is Frente (description) : Verso (answer)
            const colonIndex = line.indexOf(':');
            if (colonIndex !== -1) {
                const front = line.substring(0, colonIndex).trim();
                const back = line.substring(colonIndex + 1).trim();
                if (front && back) {
                    cards.push({
                        type: 'anki',
                        description: front,
                        answer: back
                    });
                }
            } else if (cards.length > 0 && cards[cards.length - 1].type !== 'divisor') {
                const lastCard = cards[cards.length - 1];
                if (lastCard.type === 'anki') {
                    lastCard.answer += ' ' + line;
                } else if (lastCard.type === 'fill') {
                    lastCard.description += '\n' + line;
                } else {
                    lastCard.description += ' ' + line;
                }
            }
        } else {
            // Traditional mode (open): before ':' is Answer, after ':' is Question (description)
            const colonIndex = line.indexOf(':');
            if (colonIndex !== -1) {
                const answer = line.substring(0, colonIndex).trim();
                const description = line.substring(colonIndex + 1).trim();
                if (answer && description) {
                    cards.push({
                        type: "open",
                        description: description,
                        answer: answer
                    });
                }
            } else if (cards.length > 0 && cards[cards.length - 1].type !== 'divisor') {
                const lastCard = cards[cards.length - 1];
                if (lastCard.type === 'anki') {
                    lastCard.answer += ' ' + line;
                } else if (lastCard.type === 'fill') {
                    lastCard.description += '\n' + line;
                } else {
                    lastCard.description += ' ' + line;
                }
            }
        }
    }
    return cards;
}

function parseTxtToJSONWithPlaceholders(text) {
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    const cards = [];

    for (let line of lines) {
        line = line.trim();
        let card = null;

        if (line.startsWith('#')) {
            const noteText = line.replace(/^#+\s*/, '').trim();
            if (noteText) {
                cards.push({
                    type: "divisor",
                    text: noteText,
                    description: noteText,
                    answer: ""
                });
            }
            continue;
        }

        const flowchartMatch = line.match(/^[([]\s*(?:flowchart|fluxograma|cascata)\s*[\])]:?\s*(.*)$/i);
        const openDoubleMatch = line.match(/^[([]\s*(?:open[_-]?double|duplo)\s*[\])]:?\s*(.*)$/i);
        const fillMatch = line.match(/^[([]\s*(?:fill|preencher|lacunas?|cloze)\s*[\])]:?\s*(.*)$/i);
        const mcMatch = line.match(/^[([]\s*(?:multiple[_-]?choice|multipla[_-]?escolha|mc)\s*[\])]:?\s*(.*)$/i);
        const ankiMatch = line.match(/^[([]\s*(?:anki[_-]?like|anki)\s*[\])]:?\s*(.*)$/i);

        if (flowchartMatch) {
            card = parseFlowchartFromTextBody(flowchartMatch[1].trim());
        } else if (fillMatch) {
            const content = fillMatch[1].trim();

            // 1. New braces syntax: (fill) frase de pergunta {com} espaços e {respostas} indicadas por "{}"
            const braceRegex = /\{([^{}]+)\}/g;
            const braceAnswers = [];
            let bMatch;
            while ((bMatch = braceRegex.exec(content)) !== null) {
                const trimmed = bMatch[1].trim();
                if (trimmed.length > 0) {
                    braceAnswers.push(trimmed);
                }
            }

            if (braceAnswers.length > 0) {
                const description = content.replace(/\{([^{}]+)\}/g, (fullMatch, inner) => {
                    return inner.trim().length > 0 ? '_' : fullMatch;
                });
                card = {
                    type: "fill",
                    description: description.trim(),
                    answers: braceAnswers,
                    answer: braceAnswers.join('; ')
                };
            } else {
                // 2. Backward-compatible fallback: colon/semicolon format
                const colonIndex = content.indexOf(':');
                if (colonIndex !== -1) {
                    const part1 = content.substring(0, colonIndex).trim();
                    const part2 = content.substring(colonIndex + 1).trim();

                    let answersPart = part1;
                    let description = part2;

                    const blankRegex = /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/;
                    if (blankRegex.test(part1) && !blankRegex.test(part2)) {
                        description = part1;
                        answersPart = part2;
                    }

                    const answers = answersPart.split(';').map(a => a.trim()).filter(Boolean);
                    card = {
                        type: "fill",
                        description: description,
                        answers: answers,
                        answer: answers.join('; ')
                    };
                } else {
                    card = {
                        type: "fill",
                        description: content,
                        answers: ["[GEMINI]"],
                        answer: "[GEMINI]"
                    };
                }
            }
        } else if (openDoubleMatch) {
            const content = openDoubleMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const answersPart = content.substring(0, colonIndex).trim();
                const description = content.substring(colonIndex + 1).trim();
                const [ans1, ans2] = answersPart.split(';');
                card = {
                    type: "open_double",
                    description: description,
                    answer: ans1 ? ans1.trim() : "",
                    answer2: ans2 ? ans2.trim() : "",
                    placeholder1: "[GEMINI]",
                    placeholder2: "[GEMINI]"
                };
            }
        } else if (mcMatch) {
            const content = mcMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const answer = content.substring(0, colonIndex).trim();
                const description = content.substring(colonIndex + 1).trim();
                card = {
                    type: "multiple_choice",
                    description: description,
                    answer: answer,
                    options: ["[GEMINI]", "[GEMINI]", answer, "[GEMINI]"]
                };
            }
        } else if (ankiMatch) {
            const content = ankiMatch[1].trim();
            const colonIndex = content.indexOf(':');
            if (colonIndex !== -1) {
                const front = content.substring(0, colonIndex).trim();
                const back = content.substring(colonIndex + 1).trim();
                if (front && back) {
                    card = {
                        type: "anki",
                        description: front,
                        answer: back
                    };
                }
            }
        } else {
            const colonIndex = line.indexOf(':');
            if (colonIndex !== -1) {
                const answer = line.substring(0, colonIndex).trim();
                const description = line.substring(colonIndex + 1).trim();
                if (answer && description) {
                    card = {
                        type: "open",
                        description: description,
                        answer: answer
                    };
                }
            } else if (cards.length > 0 && cards[cards.length - 1].type !== 'divisor') {
                const lastCard = cards[cards.length - 1];
                if (lastCard.type === 'anki') {
                    lastCard.answer += ' ' + line;
                } else if (lastCard.type === 'fill') {
                    lastCard.description += '\n' + line;
                } else {
                    lastCard.description += ' ' + line;
                }
            }
        }

        if (card) {
            cards.push(card);
        }
    }
    return cards;
}

// Transition from Dashboard to Editor (M3 Fade Through Motion)
async function returnToDashboardView() {
    if (isGeneratingCards) {
        const confirmLeave = await appConfirm(t('confirm_leave_generating') || 'A geração por IA ainda está em andamento. Deseja voltar aos modos de criação?', { variant: 'warning' });
        if (!confirmLeave) return;
    }
    const updateDOM = () => {
        editorView.classList.add('hidden');
        editorView.classList.remove('flex', 'm3-fade-through-enter');
        dashboardView.classList.remove('hidden');
        dashboardView.classList.add('m3-fade-through-enter');
        window.scrollTo({ top: 0, behavior: 'instant' });
    };

    if (typeof document.startViewTransition === 'function') {
        try {
            const vt = document.startViewTransition(updateDOM);
            if (vt) {
                if (vt.ready) vt.ready.catch(() => {});
                if (vt.finished) vt.finished.catch(() => {});
                if (vt.updateCallbackDone) vt.updateCallbackDone.catch(() => {});
            }
        } catch (e) {
            updateDOM();
        }
    } else {
        updateDOM();
    }
}

editorBackBtn?.addEventListener('click', returnToDashboardView);

function openEditorView(initialTab = 'creator') {
    const updateDOM = () => {
        dashboardView.classList.add('hidden');
        dashboardView.classList.remove('m3-fade-through-enter');
        editorView.classList.remove('hidden');
        editorView.classList.add('flex', 'm3-fade-through-enter');

        switchSidebarTab(initialTab, true);
        renderCardsList(true);
    };

    if (typeof document.startViewTransition === 'function') {
        try {
            const vt = document.startViewTransition(updateDOM);
            if (vt) {
                if (vt.ready) vt.ready.catch(() => {});
                if (vt.finished) vt.finished.catch(() => {});
                if (vt.updateCallbackDone) vt.updateCallbackDone.catch(() => {});
            }
        } catch (e) {
            updateDOM();
        }
    } else {
        updateDOM();
    }
}

// Sidebar Tab Switching (Material Design 3 Shared Axis X Motion)
let currentSidebarTab = 'creator';
let isMobileSidebarCollapsed = false;

function setMobileSidebarCollapsed(collapsed) {
    isMobileSidebarCollapsed = Boolean(collapsed);
    if (editorLeftSidebar) {
        editorLeftSidebar.classList.toggle('is-mobile-collapsed', isMobileSidebarCollapsed);
    }
    if (editorRightDeckPanel) {
        editorRightDeckPanel.classList.toggle('is-mobile-expanded', isMobileSidebarCollapsed);
    }
    if (toggleEditorSidebarBtn) {
        toggleEditorSidebarBtn.setAttribute('aria-expanded', String(!isMobileSidebarCollapsed));
        toggleEditorSidebarBtn.title = isMobileSidebarCollapsed ? t('editor_expand_panel') : t('editor_collapse_panel');
    }
    if (toggleEditorSidebarChevron) {
        toggleEditorSidebarChevron.style.transform = isMobileSidebarCollapsed ? 'rotate(180deg)' : '';
    }
}

if (toggleEditorSidebarBtn) {
    toggleEditorSidebarBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setMobileSidebarCollapsed(!isMobileSidebarCollapsed);
    });
}

function switchSidebarTab(tab, force = false) {
    if (!force && tab === currentSidebarTab && !isMobileSidebarCollapsed && (!cardCreatorPanel.classList.contains('hidden') || !aiEditorChatPanel.classList.contains('hidden'))) {
        return;
    }
    if (isMobileSidebarCollapsed) {
        setMobileSidebarCollapsed(false);
    }

    const direction = tab === 'ai' ? 'forward' : 'backward';

    const updateDOM = () => {
        const tabAiChatIcon = tabAiChatBtn ? tabAiChatBtn.querySelector('img') : null;
        cardCreatorPanel.classList.remove('m3-tab-panel-enter-forward', 'm3-tab-panel-enter-backward');
        aiEditorChatPanel.classList.remove('m3-tab-panel-enter-forward', 'm3-tab-panel-enter-backward');

        if (editorSidebarTablist) {
            editorSidebarTablist.classList.toggle('is-tab-ai', tab === 'ai');
        }

        if (tab === 'creator') {
            tabCreatorBtn.classList.add('active');
            tabAiChatBtn.classList.remove('active');
            tabCreatorBtn.setAttribute('aria-selected', 'true');
            tabAiChatBtn.setAttribute('aria-selected', 'false');
            if (tabAiChatIcon) {
                tabAiChatIcon.classList.add('light-invert');
            }
            cardCreatorPanel.classList.remove('hidden');
            cardCreatorPanel.classList.add(direction === 'forward' ? 'm3-tab-panel-enter-forward' : 'm3-tab-panel-enter-backward');
            aiEditorChatPanel.classList.add('hidden');
        } else {
            tabAiChatBtn.classList.add('active');
            tabCreatorBtn.classList.remove('active');
            tabAiChatBtn.setAttribute('aria-selected', 'true');
            tabCreatorBtn.setAttribute('aria-selected', 'false');
            if (tabAiChatIcon) {
                tabAiChatIcon.classList.remove('light-invert');
            }
            cardCreatorPanel.classList.add('hidden');
            aiEditorChatPanel.classList.remove('hidden');
            aiEditorChatPanel.classList.add(direction === 'forward' ? 'm3-tab-panel-enter-forward' : 'm3-tab-panel-enter-backward');
        }
        currentSidebarTab = tab;
    };

    updateDOM();
}

tabCreatorBtn.addEventListener('click', () => switchSidebarTab('creator'));
tabAiChatBtn.addEventListener('click', () => {
    if (!isUserPro()) {
        openProModal();
        return;
    }
    switchSidebarTab('ai');
});

export function hasUsedFreeAiDeck() {
    return localStorage.getItem('spaiq_free_ai_deck_used') === 'true';
}

export function markFreeAiDeckUsed() {
    localStorage.setItem('spaiq_free_ai_deck_used', 'true');
    window.currentDeckIsFreeAiTrial = true;
}

export function getAvailableExtraGenerations() {
    const status = getUserProStatus();
    if (status?.uid) {
        return Math.max(0, Number(status.extraGenerations) || 0);
    }
    const serverExtra = Math.max(0, Number(status?.extraGenerations) || 0);
    const localExtra = Math.max(0, Number(localStorage.getItem('spaiq_extra_generations') || 0));
    return Math.max(serverExtra, localExtra);
}

export function canGenerateWithAi() {
    if (isUserPro()) return true;
    if (!hasUsedFreeAiDeck()) return true;
    return getAvailableExtraGenerations() > 0;
}

function updateProPaywalledUI() {
    initExploreModal();
    const isPro = isUserPro();
    const usedTrial = hasUsedFreeAiDeck();
    const extraGens = getAvailableExtraGenerations();
    const hasExtra = extraGens > 0;

    [cardMode21, cardMode22].forEach(card => {
        if (!card) return;
        const existingBadge = card.querySelector('.paywall-badge-pill');
        if (!isPro) {
            if (usedTrial && !hasExtra) {
                card.classList.add('is-paywalled');
                if (!existingBadge) {
                    const badge = document.createElement('div');
                    badge.className = 'paywall-badge-pill';
                    badge.innerHTML = `<img src="../assets/img/PRO.svg" alt="Pro"><span>PRO / R$ 1,49</span>`;
                    card.appendChild(badge);
                } else {
                    existingBadge.className = 'paywall-badge-pill';
                    existingBadge.innerHTML = `<img src="../assets/img/PRO.svg" alt="Pro"><span>PRO / R$ 1,49</span>`;
                }
            } else if (usedTrial && hasExtra) {
                card.classList.remove('is-paywalled');
                const badgeLabel = `${extraGens} ${extraGens === 1 ? t('available_singular') : t('available_plural')}`;
                if (!existingBadge) {
                    const badge = document.createElement('div');
                    badge.className = 'paywall-badge-pill trial-badge-pill';
                    badge.innerHTML = `<img src="../assets/img/ai.svg" alt="IA"><span>${badgeLabel}</span>`;
                    card.appendChild(badge);
                } else {
                    existingBadge.className = 'paywall-badge-pill trial-badge-pill';
                    existingBadge.innerHTML = `<img src="../assets/img/ai.svg" alt="IA"><span>${badgeLabel}</span>`;
                }
            } else {
                card.classList.remove('is-paywalled');
                if (!existingBadge) {
                    const badge = document.createElement('div');
                    badge.className = 'paywall-badge-pill trial-badge-pill';
                    badge.innerHTML = `<img src="../assets/img/PRO.svg" alt="Trial"><span>${t('one_free_badge')}</span>`;
                    card.appendChild(badge);
                } else {
                    existingBadge.className = 'paywall-badge-pill trial-badge-pill';
                    existingBadge.innerHTML = `<img src="../assets/img/PRO.svg" alt="Trial"><span>${t('one_free_badge')}</span>`;
                }
            }
        } else {
            card.classList.remove('is-paywalled');
            existingBadge?.remove();
        }
    });

    const modal21Badge = document.getElementById('modal-2-1-badge-container');
    const modal22Badge = document.getElementById('modal-2-2-badge-container');
    if (!isPro && !usedTrial) {
        if (modal21Badge) {
            modal21Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal21Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <img src="../assets/img/PRO.svg" class="w-5 h-5 flex-shrink-0" alt="Pro">
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('free_trial_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('free_trial_desc_generate')}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-200">
                    ${t('one_free_badge')}
                </span>
            `;
        }
        if (modal22Badge) {
            modal22Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal22Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <img src="../assets/img/PRO.svg" class="w-5 h-5 flex-shrink-0" alt="Pro">
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('free_trial_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('free_trial_desc_enhance')}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-200">
                    ${t('one_free_badge')}
                </span>
            `;
        }
    } else if (!isPro && usedTrial && hasExtra) {
        const extraLabel = `${extraGens} ${extraGens === 1 ? t('credit_singular') : t('credits_plural')}`;
        if (modal21Badge) {
            modal21Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal21Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <img src="../assets/img/ai.svg" class="w-5 h-5 flex-shrink-0" alt="IA">
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('single_ai_generation_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('single_ai_generation_desc', { count: extraGens })}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-200">
                    ${extraLabel}
                </span>
            `;
        }
        if (modal22Badge) {
            modal22Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal22Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <img src="../assets/img/ai.svg" class="w-5 h-5 flex-shrink-0" alt="IA">
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('single_ai_generation_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('single_ai_generation_desc', { count: extraGens })}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-200">
                    ${extraLabel}
                </span>
            `;
        }
    } else if (isPro) {
        if (modal21Badge) {
            modal21Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal21Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <img src="../assets/img/PRO.svg" class="w-5 h-5 flex-shrink-0" alt="Pro">
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('pro_feature_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('pro_feature_generate_desc')}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-200">
                    <span class="material-symbols-rounded text-xs">check_circle</span> ${t('active_status')}
                </span>
            `;
        }
        if (modal22Badge) {
            modal22Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal22Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <img src="../assets/img/PRO.svg" class="w-5 h-5 flex-shrink-0" alt="Pro">
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('pro_feature_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('pro_feature_enhance_desc')}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2 py-0.5 rounded-full border border-purple-200">
                    <span class="material-symbols-rounded text-xs">check_circle</span> ${t('active_status')}
                </span>
            `;
        }
    } else if (!isPro && usedTrial && !hasExtra) {
        if (modal21Badge) {
            modal21Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal21Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <span class="material-symbols-rounded text-purple-600 text-xl">auto_awesome</span>
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('single_deck_price_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('single_deck_pay_on_generate')}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2.5 py-1 rounded-full border border-purple-200">
                    R$ 1,49
                </span>
            `;
        }
        if (modal22Badge) {
            modal22Badge.className = 'p-3.5 bg-purple-50 rounded-xl border border-purple-200 flex items-center justify-between';
            modal22Badge.innerHTML = `
                <div class="flex items-center gap-2.5">
                    <span class="material-symbols-rounded text-purple-600 text-xl">auto_awesome</span>
                    <div>
                        <span class="text-xs font-bold text-purple-900 block">${t('single_deck_price_title')}</span>
                        <span class="text-[11px] text-purple-700">${t('single_deck_pay_on_generate')}</span>
                    </div>
                </div>
                <span class="inline-flex items-center gap-1 text-[11px] font-bold text-purple-700 bg-purple-100 px-2.5 py-1 rounded-full border border-purple-200">
                    R$ 1,49
                </span>
            `;
        }
    }

    if (tabAiChatBtn) {
        const tabBadge = tabAiChatBtn.querySelector('.paywall-tab-icon');
        if (!isPro) {
            tabAiChatBtn.classList.add('opacity-75');
            if (!tabBadge) {
                const icon = document.createElement('img');
                icon.src = '../assets/img/PRO.svg';
                icon.className = 'w-3.5 h-3.5 paywall-tab-icon ml-1.5 inline opacity-80';
                icon.alt = 'Pro';
                tabAiChatBtn.appendChild(icon);
            }
        } else {
            tabAiChatBtn.classList.remove('opacity-75');
            tabBadge?.remove();
        }
    }
}

// Listen to auth changes and initialize UI
onAuthChange(() => updateProPaywalledUI());
setTimeout(updateProPaywalledUI, 100);

// --- DASHBOARD CARD HANDLERS ---

// Mode Selection Cards: Interactive mouse-following blur hover effect
function setupModeCardsGlowFollow() {
    const cards = [cardMode11, cardMode12, cardMode21, cardMode22].filter(Boolean);
    cards.forEach(card => {
        let rafId = null;
        let latestEvent = null;

        const updatePosition = () => {
            if (!latestEvent) return;
            const rect = card.getBoundingClientRect();
            const x = latestEvent.clientX - rect.left;
            const y = latestEvent.clientY - rect.top;
            card.style.setProperty('--mouse-x', `${x}px`);
            card.style.setProperty('--mouse-y', `${y}px`);
            rafId = null;
        };

        card.addEventListener('pointerenter', (e) => {
            const rect = card.getBoundingClientRect();
            card.style.setProperty('--mouse-x', `${e.clientX - rect.left}px`);
            card.style.setProperty('--mouse-y', `${e.clientY - rect.top}px`);
        });

        card.addEventListener('pointermove', (e) => {
            latestEvent = e;
            if (!rafId) {
                rafId = requestAnimationFrame(updatePosition);
            }
        });

        card.addEventListener('pointerleave', () => {
            if (rafId) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            latestEvent = null;
        });
    });
}
setupModeCardsGlowFollow();

// 1.1 Crie agora — Escreva cada cartão direto no aplicativo
cardMode11.addEventListener('click', () => {
    deckCards = [];
    deckTitleDisplay.value = t('new_deck_default_title');
    openEditorView('creator');
});

// Modal 1.2 Interactive Sandbox Constants & Functions
const MODAL_1_2_DEFAULT_TEXT_PT = `# Módulo 1: Fundamentos de Biologia
Mitocôndria : Qual organela celular é responsável pela síntese aeróbica de ATP?
(anki_like) Efeito Bohr : Redução da afinidade da hemoglobina por O2 em ambiente ácido
(fill) Os osmorreceptores hipotalâmicos regulam a secreção de {ADH} para controlar a retenção de {água}.
(open_double) Cefaleia em salvas;Oxigênio 100% : Homem jovem com dor periorbitária em facada e lacrimejamento. Diagnóstico e conduta:
(multiple_choice) Brasil : Qual é o maior país da América do Sul em área territorial?
(flowchart) Eixo Renina-Angiotensina : Queda da pressão renal libera {Renina} -> Converte angiotensinogênio em Angiotensina I -> {ECA} converte em Angiotensina II -> Vasoconstrição e Aldosterona`;

const MODAL_1_2_DEFAULT_TEXT_EN = `# Module 1: Biology Fundamentals
Mitochondria : Which cellular organelle is responsible for aerobic ATP synthesis?
(anki_like) Bohr Effect : Shift in hemoglobin oxygen affinity under acidosis
(fill) Hypothalamic osmoreceptors regulate {ADH} secretion to govern {water} retention.
(open_double) Cluster headache;100% Oxygen : Young patient with severe unilateral periorbital pain. Diagnosis and acute therapy:
(multiple_choice) Brazil : What is the largest country in South America by land area?
(flowchart) Renin-Angiotensin System : Low renal perfusion releases {Renin} -> Converts angiotensinogen to Angiotensin I -> {ACE} converts to Angiotensin II -> Vasoconstriction and Aldosterone`;

function getModal12DefaultText() {
    return getCurrentLanguage() === 'en-US' ? MODAL_1_2_DEFAULT_TEXT_EN : MODAL_1_2_DEFAULT_TEXT_PT;
}

function renderModal12LivePreview(cards) {
    if (!modal12PreviewCards) return;
    modal12PreviewCards.innerHTML = '';
    
    if (modal12PreviewCount) {
        const playableCount = cards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note').length;
        const totalCount = cards.length;
        modal12PreviewCount.textContent = `${playableCount} ${playableCount === 1 ? 'card' : 'cards'}${totalCount > playableCount ? ` (+${totalCount - playableCount} div)` : ''}`;
    }

    if (!cards || cards.length === 0) {
        modal12PreviewCards.innerHTML = `
            <div class="p-6 text-center text-xs text-gray-400 bg-white border border-dashed border-gray-200 rounded-xl font-sans">
                ${t('sandbox_empty_state')}
            </div>
        `;
        return;
    }

    cards.forEach((c) => {
        const cardEl = document.createElement('div');
        cardEl.className = 'p-3 bg-white border rounded-xl shadow-2xs space-y-1.5 transition';

        if (c.type === 'divisor' || c.type === 'divider') {
            cardEl.className = 'p-2.5 bg-gray-100/90 border border-gray-200 rounded-xl flex items-center gap-2';
            cardEl.innerHTML = `
                <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-gray-200 text-gray-700 font-sans"># Divisor</span>
                <span class="font-bold text-xs text-gray-800 font-sans">${escapeHtml(c.text || c.description || '')}</span>
            `;
        } else if (c.type === 'anki') {
            cardEl.className += ' border-indigo-100';
            cardEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-indigo-100 text-indigo-700 font-sans">(anki_like) Anki-like</span>
                    <span class="text-[11px] text-gray-400 font-sans">Virar &amp; avaliar</span>
                </div>
                <div class="text-xs text-gray-900 leading-relaxed font-sans">
                    <span class="font-bold text-gray-500">Frente:</span> ${escapeHtml(c.description || '')}
                </div>
                <div class="text-xs text-indigo-900 bg-indigo-50/70 border border-indigo-100 p-2 rounded-lg font-sans">
                    <span class="font-bold text-indigo-950">Verso:</span> ${escapeHtml(c.answer || '')}
                </div>
            `;
        } else if (c.type === 'fill') {
            cardEl.className += ' border-teal-100';
            const answersBadges = (c.answers || []).map(a => `<span class="px-2 py-0.5 bg-white border border-teal-200 rounded font-bold text-[11px] text-teal-900">${escapeHtml(a)}</span>`).join(' ');
            cardEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-teal-100 text-teal-800 font-sans">(fill) Preenchimento</span>
                    <span class="text-[11px] text-gray-400 font-sans">${(c.answers || []).length} lacuna(s)</span>
                </div>
                <div class="text-xs text-gray-900 leading-relaxed font-sans">
                    <span class="font-bold text-gray-500">Frase:</span> ${escapeHtml(c.description || '')}
                </div>
                <div class="text-xs text-teal-900 bg-teal-50/70 border border-teal-100 p-2 rounded-lg font-sans flex items-center gap-1.5 flex-wrap">
                    <span class="font-bold text-teal-950">Lacunas:</span> ${answersBadges || escapeHtml(c.answer || '')}
                </div>
            `;
        } else if (c.type === 'open_double') {
            cardEl.className += ' border-amber-100';
            cardEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-amber-100 text-amber-800 font-sans">(open_double) Resposta Dupla</span>
                    <span class="text-[11px] text-gray-400 font-sans">2 respostas</span>
                </div>
                <div class="text-xs text-gray-900 leading-relaxed font-sans">
                    <span class="font-bold text-gray-500">Pergunta:</span> ${escapeHtml(c.description || '')}
                </div>
                <div class="text-xs text-amber-900 bg-amber-50/70 border border-amber-100 p-2 rounded-lg font-sans grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div><span class="font-bold text-amber-950">Resp 1:</span> ${escapeHtml(c.answer || '')}</div>
                    <div><span class="font-bold text-amber-950">Resp 2:</span> ${escapeHtml(c.answer2 || '')}</div>
                </div>
            `;
        } else if (c.type === 'flowchart') {
            cardEl.className += ' border-sky-100';
            const nodes = Array.isArray(c.nodes) ? c.nodes : [];
            const stepsHtml = nodes.map((n, i) => `<span class="px-2 py-0.5 bg-white border border-sky-200 rounded font-medium text-[11px] text-sky-900">${i + 1}. ${escapeHtml(formatFlowchartNodeForEditor(n))}</span>`).join('<span class="text-sky-400 font-bold">→</span>');
            cardEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-sky-100 text-sky-800 font-sans">(flowchart) Fluxograma</span>
                    <span class="text-[11px] text-gray-400 font-sans">${nodes.length} etapas</span>
                </div>
                <div class="text-xs text-gray-900 leading-relaxed font-sans">
                    <span class="font-bold text-gray-500">Título:</span> ${escapeHtml(c.description || '')}
                </div>
                <div class="text-xs text-sky-900 bg-sky-50/70 border border-sky-100 p-2 rounded-lg font-sans flex items-center gap-1.5 flex-wrap">
                    ${stepsHtml}
                </div>
            `;
        } else if (c.type === 'multiple_choice') {
            cardEl.className += ' border-cyan-100';
            cardEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-cyan-100 text-cyan-800 font-sans">(multiple_choice) Múltipla Escolha</span>
                    <span class="text-[11px] text-gray-400 font-sans">Gabarito</span>
                </div>
                <div class="text-xs text-gray-900 leading-relaxed font-sans">
                    <span class="font-bold text-gray-500">Pergunta:</span> ${escapeHtml(c.description || '')}
                </div>
                <div class="text-xs text-cyan-900 bg-cyan-50/70 border border-cyan-100 p-2 rounded-lg font-sans">
                    <span class="font-bold text-cyan-950">Gabarito correto:</span> ${escapeHtml(c.answer || '')}
                </div>
            `;
        } else {
            // Default: open
            cardEl.className += ' border-blue-100';
            cardEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-blue-100 text-[#3b82f7] font-sans">Aberta (Padrão)</span>
                    <span class="text-[11px] text-gray-400 font-sans">Você digita</span>
                </div>
                <div class="text-xs text-gray-900 leading-relaxed font-sans">
                    <span class="font-bold text-gray-500">Pergunta:</span> ${escapeHtml(c.description || '')}
                </div>
                <div class="text-xs text-emerald-800 bg-emerald-50/70 border border-emerald-100 p-2 rounded-lg font-sans">
                    <span class="font-bold text-emerald-900">Resposta:</span> ${escapeHtml(c.answer || '')}
                </div>
            `;
        }

        modal12PreviewCards.appendChild(cardEl);
    });
}

function updateModal12SandboxLivePreview() {
    if (!modal12SandboxInput || !modal12PreviewCards) return;
    const text = modal12SandboxInput.value || '';
    const cards = convertDocumentToCards(text, 'open');
    renderModal12LivePreview(cards);
}

// 1.2 Converta um doc — Importe um txt, word ou deck .apkg já feito
cardMode12.addEventListener('click', () => {
    modal12Error.textContent = '';
    if (modal12Status) {
        modal12Status.textContent = '';
        modal12Status.classList.add('hidden');
    }
    if (modal12ApkgOptions) {
        modal12ApkgOptions.classList.add('hidden');
    }
    modal12File.value = '';
    modal12FileName.textContent = t('drop_file_here');
    if (modal12SandboxInput && !modal12SandboxInput.value.trim()) {
        modal12SandboxInput.value = getModal12DefaultText();
    }
    updateModal12SandboxLivePreview();
    openModalWithMotion(modal12);
});

closeModal12Btn.addEventListener('click', () => closeModalWithMotion(modal12));
cancelModal12Btn.addEventListener('click', () => closeModalWithMotion(modal12));

modal12File.addEventListener('change', () => {
    modal12Error.textContent = '';
    if (modal12Status) {
        modal12Status.textContent = '';
        modal12Status.classList.add('hidden');
    }
    if (modal12File.files.length > 0) {
        const selectedFile = modal12File.files[0];
        modal12FileName.textContent = selectedFile.name;
        const isApkg = getFileExtension(selectedFile.name) === 'apkg';
        if (modal12ApkgOptions) {
            modal12ApkgOptions.classList.toggle('hidden', !isApkg);
        }
    } else if (modal12ApkgOptions) {
        modal12ApkgOptions.classList.add('hidden');
    }
});

modal12SandboxInput?.addEventListener('input', () => {
    updateModal12SandboxLivePreview();
});

modal12ResetSandboxBtn?.addEventListener('click', () => {
    if (modal12SandboxInput) {
        modal12SandboxInput.value = getModal12DefaultText();
        updateModal12SandboxLivePreview();
    }
});

modal12UseSandboxBtn?.addEventListener('click', () => {
    modal12Error.textContent = '';
    const text = modal12SandboxInput?.value || '';
    const cards = convertDocumentToCards(text, 'open');
    const playableCards = cards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');
    if (playableCards.length === 0) {
        modal12Error.textContent = t('no_valid_cards_colon_error');
        modal12Error.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
    }

    deckCards = cards;
    deckTitleDisplay.value = t('sandbox_deck_title');
    closeModalWithMotion(modal12);
    openEditorView('creator');
});

submitModal12Btn.addEventListener('click', async () => {
    modal12Error.textContent = '';
    if (modal12Status) {
        modal12Status.textContent = '';
        modal12Status.classList.add('hidden');
    }
    if (!modal12File.files || modal12File.files.length === 0) {
        modal12Error.textContent = t('select_txt_doc_error');
        modal12Error.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
    }

    const file = modal12File.files[0];
    const ext = getFileExtension(file.name);
    const selectedMode = 'open';

    submitModal12Btn.disabled = true;
    try {
        if (ext === 'apkg') {
            const checkedRadio = document.querySelector('input[name="modal-1-2-apkg-mode"]:checked');
            const apkgConversionMode = checkedRadio?.value === 'auto' ? 'auto' : 'anki';

            if (modal12Status) {
                modal12Status.textContent = t('apkg_importing_status');
                modal12Status.classList.remove('hidden');
            }

            const result = await importApkgFile(file, {
                conversionMode: apkgConversionMode,
                translate: t,
                onProgress: (msg) => {
                    if (modal12Status && msg) {
                        modal12Status.textContent = msg;
                        modal12Status.classList.remove('hidden');
                    }
                }
            });

            const playableCards = (result.cards || []).filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');
            if (playableCards.length === 0) {
                modal12Error.textContent = t('apkg_no_valid_cards_error');
                return;
            }

            deckCards = result.cards;
            deckTitleDisplay.value = result.deckTitle || file.name.replace(/\.[^/.]+$/, "");
            closeModalWithMotion(modal12);
            openEditorView('creator');
            return;
        }

        const text = await extractTextFromFile(file);
        const cards = convertDocumentToCards(text, selectedMode);

        const playableCards = cards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');
        if (playableCards.length === 0) {
            modal12Error.textContent = t('no_valid_cards_colon_error');
            return;
        }

        deckCards = cards;
        deckTitleDisplay.value = file.name.replace(/\.[^/.]+$/, "");
        closeModalWithMotion(modal12);
        openEditorView('creator');
    } catch (err) {
        modal12Error.textContent = t('error_reading_doc', { error: err.message });
    } finally {
        submitModal12Btn.disabled = false;
        if (modal12Status) {
            modal12Status.classList.add('hidden');
        }
    }
});

// 2.1 Crie de materiais — Transforme slides, pdf, fotos... em cards
cardMode21.addEventListener('click', () => {
    modal21Error.textContent = '';
    modal21Files.value = '';
    modal21SelectedFiles = [];
    modal21PreparedParts.clear();
    renderModal21FilesUI();
    updateModal21LanguageUI();
    resetModal21LanguageSelection();
    openModalWithMotion(modal21);
});

closeModal21Btn.addEventListener('click', () => closeModalWithMotion(modal21));
cancelModal21Btn.addEventListener('click', () => closeModalWithMotion(modal21));

modal21Files.addEventListener('change', () => {
    modal21Error.textContent = '';
    const newlyPicked = Array.from(modal21Files.files || []);
    modal21Files.value = '';
    if (newlyPicked.length === 0) return;

    const merged = [...modal21SelectedFiles];
    for (const f of newlyPicked) {
        if (f.size > MAX_FILE_SIZE) {
            modal21Error.textContent = t('file_exceeds_100mb', { name: f.name });
            return;
        }
        const isDuplicate = merged.some(existing => existing.name === f.name && existing.size === f.size);
        if (!isDuplicate) merged.push(f);
    }

    if (merged.length > 10) {
        modal21Error.textContent = t('file_limit_10_error');
        return;
    }

    modal21SelectedFiles = merged;
    // Pre-upload and prepare every newly selected file right away before the user submits
    for (const f of merged) {
        startPreparingModal21File(f);
    }
    renderModal21FilesUI();
});

/**
 * Reads an SSE response stream from /api/ai/generate, normalizes and deduplicates cards into deckCards,
 * and tracks server-driven post-generation coverage audit/complementation phases.
 */
async function streamDeckCardsFromSseResponse(res, seenSignatures) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let streamText = '';
    let thoughtBuffer = '';
    let lastThoughtHeadline = '';
    let phaseAddedCount = 0;
    let totalAddedCount = 0;
    let complementAddedCount = 0;
    let complementTopics = [];
    let activePhase = 'initial';

    const updateThoughtStatus = (thoughtChunk) => {
        if (!thoughtChunk || deckCards.length > 0 || activePhase !== 'initial') return;
        thoughtBuffer += thoughtChunk;
        const blocks = thoughtBuffer
            .split(/\n{2,}|(?=\n\*\*[^*\n]+\*\*)/)
            .map(block => block.trim())
            .filter(Boolean);
        if (blocks.length === 0) return;

        const currentBlock = blocks[blocks.length - 1];
        let headline = currentBlock
            .split('\n')[0]
            .replace(/^#+\s*/, '')
            .replace(/^[-*•]\s+/, '')
            .replace(/[*_`]+/g, '')
            .trim();
        if (!headline) return;
        if (headline.length > 110) {
            headline = headline.slice(0, 107).trimEnd() + '…';
        }
        if (headline !== lastThoughtHeadline) {
            if (generationStatusInterval) {
                clearInterval(generationStatusInterval);
                generationStatusInterval = null;
            }
            lastThoughtHeadline = headline;
            updateGeneratingStatus(headline);
        }
    };

    const flushFallbackForCurrentPhase = () => {
        if (phaseAddedCount === 0 && streamText.trim()) {
            const fallbackCards = parseJsonCardsSafely(streamText);
            for (const card of fallbackCards) {
                const sig = `${card.type}::${card.description}::${card.answer}`;
                if (!seenSignatures.has(sig)) {
                    seenSignatures.add(sig);
                    deckCards.push(card);
                    phaseAddedCount++;
                    totalAddedCount++;
                    if (activePhase === 'complementing') {
                        complementAddedCount++;
                    }
                }
            }
            if (phaseAddedCount > 0) {
                updateGeneratingProgress(deckCards.length);
                renderCardsList(true);
            }
        }
    };

    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        const { value } = chunk;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const jsonStr = line.slice(6).trim();
            if (jsonStr === '[DONE]') continue;
            let parsed = null;
            try {
                parsed = JSON.parse(jsonStr);
            } catch (_) {
                continue;
            }

            if (parsed.spaiqMeta) {
                const meta = parsed.spaiqMeta;
                if (meta.phase === 'error') {
                    throw new Error(meta.message || 'Erro na API do Gemini');
                } else if (meta.phase === 'auditing') {
                    flushFallbackForCurrentPhase();
                    activePhase = 'auditing';
                    updateGeneratingStatus(t('verifying_material_coverage', { count: meta.playableCount || deckCards.length }));
                } else if (meta.phase === 'complementing') {
                    flushFallbackForCurrentPhase();
                    activePhase = 'complementing';
                    streamText = '';
                    phaseAddedCount = 0;
                    complementTopics = Array.isArray(meta.missingTopics) ? meta.missingTopics : [];
                    updateGeneratingStatus(t('complementing_missing_concepts', { count: complementTopics.length }));
                }
                continue;
            }

            const parts = parsed.candidates?.[0]?.content?.parts;
            if (!Array.isArray(parts)) continue;
            for (const part of parts) {
                if (!part?.text) continue;
                if (part.thought) {
                    updateThoughtStatus(part.text);
                    continue;
                }
                streamText += part.text;
                const streamObjects = extractBalancedJsonObjects(streamText);
                for (const rawObj of streamObjects) {
                    const card = normalizeCard(rawObj);
                    if (!card) continue;
                    const sig = `${card.type}::${card.description}::${card.answer}`;
                    if (!seenSignatures.has(sig)) {
                        seenSignatures.add(sig);
                        deckCards.push(card);
                        phaseAddedCount++;
                        totalAddedCount++;
                        if (activePhase === 'complementing') {
                            complementAddedCount++;
                        }
                        updateGeneratingProgress(deckCards.length);
                        renderCardsList();
                    }
                }
            }
        }
    }

    flushFallbackForCurrentPhase();

    return {
        fullText: streamText,
        addedCount: totalAddedCount,
        complementedCount: complementAddedCount,
        complementedTopics: complementTopics
    };
}

/**
 * Executes AI generation from materials (Mode 2.1)
 * @param {File[]} files
 * @param {string} [customInstructions='']
 * @param {string} [selectedLanguage='Inglês']
 * @param {string} [customLanguage='']
 */
async function executeAiGenerationFromMaterials(files, customInstructions = '', selectedLanguage = 'Inglês', customLanguage = '') {
    if (!files || files.length === 0) return;

    closeModalWithMotion(modal21);
    openEditorView('ai');
    window.dispatchEvent(new CustomEvent('flashcardsDeckGenerationStarted', { detail: { filesCount: files.length } }));

    deckCards = [];
    currentEditingMode = 'normal';
    currentEditingSlotIndex = null;
    currentEditingExamData = null;
    deckTitleDisplay.value = files[0].name.replace(/\.[^/.]+$/, "");

    showGeneratingAnimation(t('processing_uploaded_materials'));
    addAiChatGeneratingBubble(t('gemini_analyzing_materials_bubble'));

    submitModal21Btn.disabled = true;

    try {
        let userTaskPrompt = `Com base nos arquivos enviados, o objetivo é processar todo o conteúdo e gerar uma lista extensa e didática de flashcards cobrindo termos técnicos, tabelas comparativas, fórmulas, casos aplicados, cascatas/fisiopatologias e conceitos essenciais.
Utilize estrategicamente TODOS os tipos e recursos de cards do Spaiq conforme o conteúdo pedir:
- "open" e "open_double" para conceitos diretos e pares comparativos;
- "fill" para textos e TABELAS MARKDOWN comparativas com lacunas "_";
- "multiple_choice" para cenários clínicos/aplicados e fórmulas (usando Markdown e LaTeX);
- "select_all" para questões com múltiplas respostas corretas aplicáveis (critérios, propriedades, fatores de risco, etc.);
- "anki" para explicações profundas, tabelas comparativas em Markdown, equações em LaTeX ($...$ / $$...$$) e gráficos Chart.js em bloco \`\`\`chart (também permitidos nos enunciados de qualquer card quando houver curvas ou dados quantitativos);
- "flowchart" OBRIGATORIAMENTE para cascatas, vias metabólicas/fisiológicas, fisiopatologias e processos em etapas (lineares ou com ramificações/convergências, com lacunas opcionais {termo} dentro das etapas).
Gere aproximadamente 100 flashcards completos e aprofundados cobrindo todo o material enviado (se necessário para cobrir todo o conteúdo essencial, pode ultrapassar esse valor).
Atribua obrigatoriamente a matéria de alto nível ('subject') e o assunto específico agrupador ('topic') em cada flashcard para indexação taxonômica.
Ao final revise se os flashcards criados realmente abordam por extenso tudo que foi enviado.
Retorne EXCLUSIVAMENTE o array JSON ([]) contendo os flashcards estruturados conforme as diretrizes do sistema.`;

        const customText = (customInstructions || '').trim();
        if (customText) {
            userTaskPrompt += `\n\nDemandas adicionais do usuário (prioridade máxima sobre os padrões quando conflitarem):\n${customText}`;
        }

        let targetLanguagePrompt = '';
        if (getCurrentLanguage() !== 'pt-BR') {
            let targetDeckLanguage = selectedLanguage || 'Inglês';
            if (targetDeckLanguage === 'custom') {
                targetDeckLanguage = (customLanguage || '').trim() || 'Inglês';
            }
            targetLanguagePrompt = `Gere em ${targetDeckLanguage}`;
            userTaskPrompt += `\n\n${targetLanguagePrompt}`;
        }

        const token = await getCurrentUserToken().catch(() => null);
        const isTrial = !isUserPro() && !hasUsedFreeAiDeck();
        const availableExtra = getAvailableExtraGenerations();

        if (isTrial) {
            window.currentDeckIsFreeAiTrial = true;
        } else if (!isUserPro() && hasUsedFreeAiDeck() && availableExtra <= 0) {
            openExtraDeckModal();
            return;
        }

        const reqHeaders = { 'Content-Type': 'application/json' };
        let guestTurnstileToken = '';
        if (token) {
            reqHeaders['Authorization'] = `Bearer ${token}`;
        } else {
            guestTurnstileToken = await resolveGuestTurnstileToken();
            if (guestTurnstileToken) {
                reqHeaders['X-Turnstile-Token'] = guestTurnstileToken;
            }
        }

        const parts = [{ text: userTaskPrompt }];

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const key = getModal21FileKey(file);
            const prepEntry = modal21PreparedParts.get(key);
            if (prepEntry?.status === 'preparing' && prepEntry.promise) {
                updateGeneratingStatus(t('processing_file_progress', { current: i + 1, total: files.length, name: file.name }));
                await prepEntry.promise;
            }
            if (prepEntry?.status === 'ready' && Array.isArray(prepEntry.parts) && prepEntry.parts.length > 0) {
                parts.push(...prepEntry.parts);
                continue;
            }
            updateGeneratingStatus(t('processing_file_progress', { current: i + 1, total: files.length, name: file.name }));
            const fileParts = await prepareSingleModal21File(file, {
                authToken: token,
                turnstileToken: guestTurnstileToken,
                onStatus: (msg) => updateGeneratingStatus(msg)
            });
            parts.push(...fileParts);
        }

        updateGeneratingStatus(t('connecting_gemini_generating'));

        const seenSignatures = new Set();

        const res = await fetch(`${BACKEND_URL}/api/ai/generate`, {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify({
                model: "flash",
                contents: [{ role: 'user', parts }],
                systemInstruction: { parts: [{ text: generationSystemInstruction }] },
                generationConfig: {
                    thinkingConfig: {
                        thinkingLevel: "HIGH",
                        includeThoughts: true
                    },
                    responseMimeType: "application/json"
                },
                stream: true,
                isNewDeck: true,
                enableCoverageAudit: true,
                targetLanguagePrompt,
                ...(guestTurnstileToken ? { turnstileToken: guestTurnstileToken } : {})
            })
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            if (errData.error === 'rate_limit_exceeded') {
                throw new Error(errData.message || t('trial_rate_limit_exceeded'));
            }
            if (errData.error === 'turnstile_required' || errData.error === 'turnstile_failed') {
                throw new Error(errData.message || t('turnstile_verification_failed'));
            }
            if (errData.error === 'quota_exceeded') {
                const limitCount = Number(errData.limit) || Number(getUserProStatus()?.monthlyIncluded) || 4;
                const promptMsg = isUserPro() ? t('alert_pro_monthly_limit', { limit: limitCount }) : t('alert_non_pro_limit');
                if (await appConfirm(promptMsg)) {
                    if (typeof window.flashcardsOpenExtraDeckModal === 'function') {
                        window.flashcardsOpenExtraDeckModal();
                    }
                }
            }
            throw new Error(errData.message || `Erro no servidor (${res.status})`);
        }

        const streamResult = await streamDeckCardsFromSseResponse(res, seenSignatures);
        const complementedCount = streamResult.complementedCount || 0;
        const complementedTopics = streamResult.complementedTopics || [];

        if (deckCards.length > 0) {
            await clearPendingGeneration().catch(() => {});
            if (window.currentDeckIsFreeAiTrial) {
                markFreeAiDeckUsed();
                deckCards.forEach(c => { if (c && typeof c === 'object') c.isFreeAiTrial = true; });
                localStorage.setItem('editing_deck_is_free_trial', 'true');
            } else if (!isUserPro() && hasUsedFreeAiDeck() && !getUserProStatus()?.uid) {
                const updatedExtra = Number(localStorage.getItem('spaiq_extra_generations') || 0);
                if (updatedExtra > 0) {
                    localStorage.setItem('spaiq_extra_generations', String(Math.max(0, updatedExtra - 1)));
                }
            }
            refreshUserProStatus(null, true).then(() => updateProPaywalledUI());
            finishGeneratingAnimation(true, deckCards.length);
            removeAiChatGeneratingBubble();
            if (complementedCount > 0) {
                addChatMessage('model', t('deck_complemented_chat_msg', {
                    added: complementedCount,
                    total: deckCards.length,
                    topics: complementedTopics.slice(0, 6).join(', ')
                }));
            } else {
                addChatMessage('model', t('deck_generated_chat_msg', { count: deckCards.length }));
            }
        } else {
            finishGeneratingAnimation(false, 0);
            removeAiChatGeneratingBubble();
            addChatMessage('model', t('deck_generation_empty_chat_msg'));
            renderCardsList(true);
        }

        // Preserve lightweight generation summary in chat session for subsequent agentic edits
        geminiChatSession = {
            _history: deckCards.length > 0 ? [
                { role: 'user', parts: [{ text: `Gere flashcards com base nos arquivos enviados: ${files.map(f => f.name).join(', ')}` }] },
                { role: 'model', parts: [{ text: `Gerei ${deckCards.length} flashcards cobrindo os materiais enviados.${complementedCount > 0 ? ` Complementei ${complementedCount} cards adicionais para: ${complementedTopics.join('; ')}.` : ''}` }] }
            ] : []
        };

    } catch (err) {
        console.error("Erro na geração 2.1:", err);
        finishGeneratingAnimation(false, 0);
        removeAiChatGeneratingBubble();
        addChatMessage('error', t('generation_error_chat_msg', { error: err.message }));
        showGeminiDownModal(err.message, 'files');
    } finally {
        submitModal21Btn.disabled = false;
        modal21Spinner.classList.add('hidden');
        modal21LoadingMsg.classList.add('hidden');
    }
}

submitModal21Btn.addEventListener('click', async () => {
    modal21Error.textContent = '';
    const files = [...modal21SelectedFiles];
    if (files.length === 0) {
        modal21Error.textContent = t('select_at_least_one_file');
        return;
    }
    if (files.length > 10) {
        modal21Error.textContent = t('file_limit_10_error');
        return;
    }

    if (!canGenerateWithAi()) {
        await savePendingGeneration({
            mode: '2.1',
            files,
            prompt: modal21Prompt.value.trim(),
            language: modal21SelectedLanguage || 'Inglês',
            customLanguage: modal21CustomLangInput?.value.trim() || ''
        });
        openExtraDeckModal();
        return;
    }

    await executeAiGenerationFromMaterials(
        files,
        modal21Prompt.value.trim(),
        modal21SelectedLanguage,
        modal21CustomLangInput?.value.trim()
    );
});

// 2.2 Aprimore um doc — A partir de um txt, word ou .apkg, aprimore cartões
cardMode22.addEventListener('click', () => {
    modal22Error.textContent = '';
    if (modal22Status) {
        modal22Status.textContent = '';
        modal22Status.classList.add('hidden');
    }
    modal22File.value = '';
    modal22FileName.textContent = t('drop_file_here');
    openModalWithMotion(modal22);
});

closeModal22Btn.addEventListener('click', () => closeModalWithMotion(modal22));
cancelModal22Btn.addEventListener('click', () => closeModalWithMotion(modal22));

modal22File.addEventListener('change', () => {
    modal22Error.textContent = '';
    if (modal22Status) {
        modal22Status.textContent = '';
        modal22Status.classList.add('hidden');
    }
    if (modal22File.files.length > 0) {
        modal22FileName.textContent = modal22File.files[0].name;
    }
});

/**
 * Executes AI enhancement from txt/docx/apkg document (Mode 2.2)
 * @param {File} file
 */
async function executeAiEnhanceFromDoc(file) {
    if (!file) return;

    modal22Error.textContent = '';
    submitModal22Btn.disabled = true;
    modal22Spinner?.classList.remove('hidden');
    modal22LoadingMsg?.classList.remove('hidden');

    let localCards = [];
    let resolvedDeckTitle = file.name.replace(/\.[^/.]+$/, "");
    let modalClosed = false;

    try {
        const ext = getFileExtension(file.name);
        if (ext === 'apkg') {
            if (modal22Status) {
                modal22Status.textContent = t('apkg_importing_status');
                modal22Status.classList.remove('hidden');
            }
            const result = await importApkgFile(file, {
                conversionMode: 'auto',
                translate: t,
                onProgress: (msg) => {
                    if (modal22Status && msg) {
                        modal22Status.textContent = msg;
                        modal22Status.classList.remove('hidden');
                    }
                }
            });
            localCards = Array.isArray(result.cards) ? result.cards : [];
            if (result.deckTitle) resolvedDeckTitle = result.deckTitle;
        } else {
            const textContent = await extractTextFromFile(file);
            localCards = parseTxtToJSONWithPlaceholders(textContent);
        }

        const playableCards = localCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');
        if (playableCards.length === 0) {
            modal22Error.textContent = ext === 'apkg' ? t('apkg_no_valid_cards_error') : t('no_valid_cards_syntax_error');
            modal22Error.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return;
        }

        closeModalWithMotion(modal22);
        modalClosed = true;
        openEditorView('ai');

        deckTitleDisplay.value = resolvedDeckTitle;
        deckCards = [...localCards];
        renderCardsList(true);

        const pendingItems = localCards
            .map((card, index) => ({ index, card }))
            .filter(item => JSON.stringify(item.card).includes("[GEMINI]"));

        if (pendingItems.length === 0) {
            geminiChatSession = { _history: [] };
            addChatMessage('model', t('doc_imported_chat_msg', { count: deckCards.length }));
            return;
        }

        const token = await getCurrentUserToken().catch(() => null);
        const isTrial = !isUserPro() && !hasUsedFreeAiDeck();
        const availableExtra = getAvailableExtraGenerations();

        if (isTrial) {
            window.currentDeckIsFreeAiTrial = true;
        } else if (!isUserPro() && hasUsedFreeAiDeck() && availableExtra <= 0) {
            openExtraDeckModal();
            return;
        }

        // Fill only [GEMINI] placeholders via SSE streaming to avoid non-streaming 524 timeouts
        showGeneratingAnimation(t('enhancing_flashcards_status'));
        addAiChatGeneratingBubble(t('gemini_enhancing_bubble'));

        const reqHeaders = { 'Content-Type': 'application/json' };
        let guestTurnstileToken = '';
        if (token) {
            reqHeaders['Authorization'] = `Bearer ${token}`;
        } else {
            guestTurnstileToken = await resolveGuestTurnstileToken();
            if (guestTurnstileToken) {
                reqHeaders['X-Turnstile-Token'] = guestTurnstileToken;
            }
        }

        const batchSize = (token && isUserPro()) ? 30 : pendingItems.length;
        const batches = [];
        for (let i = 0; i < pendingItems.length; i += batchSize) {
            batches.push(pendingItems.slice(i, i + batchSize));
        }

        const enhanceSystemInstruction = systemInstruction +
            "\nPreencha APENAS os placeholders '[GEMINI]' nos cartões recebidos e retorne EXCLUSIVAMENTE um array JSON ([]) com cada objeto contendo o campo numérico 'index' original e os campos preenchidos. " +
            "REGRA MANDATÓRIA: As perguntas ('description') podem usar Markdown (inclusive tabelas) e LaTeX livremente. Respostas digitadas na gameplay ('open', 'open_double', 'fill' e lacunas de 'flowchart') NUNCA devem usar Markdown nem fórmulas matemáticas.";

        let enhancedCount = 0;
        const processedIndices = new Set();

        const applyEnhancedObject = (rawFilled, fallbackBatchIndex = null, batch = []) => {
            if (!rawFilled || typeof rawFilled !== 'object') return false;
            let idx = Number(rawFilled.index);
            if (!Number.isInteger(idx) || !localCards[idx]) {
                if (fallbackBatchIndex !== null && batch[fallbackBatchIndex]) {
                    idx = batch[fallbackBatchIndex].index;
                } else {
                    return false;
                }
            }
            if (processedIndices.has(idx)) return false;

            const original = localCards[idx];
            const merged = { ...original };
            if (original.type === 'open_double') {
                if (typeof rawFilled.placeholder1 === 'string' && rawFilled.placeholder1.trim() && !rawFilled.placeholder1.includes('[GEMINI]')) {
                    merged.placeholder1 = rawFilled.placeholder1.trim();
                }
                if (typeof rawFilled.placeholder2 === 'string' && rawFilled.placeholder2.trim() && !rawFilled.placeholder2.includes('[GEMINI]')) {
                    merged.placeholder2 = rawFilled.placeholder2.trim();
                }
            } else if (original.type === 'multiple_choice') {
                const rawOpts = Array.isArray(rawFilled.options)
                    ? rawFilled.options.map(o => String(o || '').trim()).filter(o => o && !o.includes('[GEMINI]'))
                    : [];
                if (original.answer && !rawOpts.includes(original.answer)) {
                    rawOpts.unshift(original.answer);
                }
                if (rawOpts.length >= 2) {
                    merged.options = rawOpts;
                }
            } else if (original.type === 'select_all') {
                const rawOpts = Array.isArray(rawFilled.options)
                    ? rawFilled.options.map(o => String(o || '').trim()).filter(o => o && !o.includes('[GEMINI]'))
                    : [];
                const expectedCorrect = String(original.answer || '').split(';').map(s => s.trim()).filter(Boolean);
                expectedCorrect.forEach(c => {
                    if (!rawOpts.includes(c)) rawOpts.unshift(c);
                });
                if (rawOpts.length >= 2) {
                    merged.options = rawOpts;
                    const expectedSet = new Set(expectedCorrect.map(s => s.toLowerCase()));
                    merged.correctOptionIndices = rawOpts
                        .map((o, i) => expectedSet.has(o.toLowerCase()) ? i : -1)
                        .filter(i => i !== -1);
                }
            } else if (original.type === 'fill') {
                const filledAnswers = Array.isArray(rawFilled.answers)
                    ? rawFilled.answers.map(a => String(a || '').trim()).filter(a => a && !a.includes('[GEMINI]'))
                    : (typeof rawFilled.answer === 'string' && !rawFilled.answer.includes('[GEMINI]')
                        ? rawFilled.answer.split(';').map(a => a.trim()).filter(Boolean)
                        : []);
                if (filledAnswers.length > 0) {
                    merged.answers = filledAnswers;
                    merged.answer = filledAnswers.join('; ');
                }
            }

            const normalized = normalizeCard(merged) || merged;
            deckCards[idx] = normalized;
            processedIndices.add(idx);
            enhancedCount++;
            return true;
        };

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
            const batch = batches[bIdx];
            const batchPayload = batch.map(({ index, card }) => ({ index, ...card }));

            const fillPrompt = `Preencha os campos '[GEMINI]' nos cartões abaixo mantendo o 'index' exato de cada cartão:\n` +
                `- Para 'open_double': preencha 'placeholder1' e 'placeholder2' com rótulos descritivos curtos em texto puro.\n` +
                `- Para 'multiple_choice': complete 'options' com 4 alternativas plausíveis (incluindo a 'answer' correta + 3 distratores inteligentes; pode usar Markdown e LaTeX).\n` +
                `- Para 'fill': identifique as respostas corretas em TEXTO PURO (sem Markdown e sem LaTeX) para cada lacuna '_' em 'description' e retorne 'answers' (array em ordem) e 'answer' (unido por '; ').\n` +
                `Retorne EXCLUSIVAMENTE o array JSON ([]) com os objetos preenchidos.\n\nJSON:\n${JSON.stringify(batchPayload, null, 2)}`;

            const res = await fetch(`${BACKEND_URL}/api/ai/generate`, {
                method: 'POST',
                headers: reqHeaders,
                body: JSON.stringify({
                    model: "flash",
                    contents: [{ role: 'user', parts: [{ text: fillPrompt }] }],
                    systemInstruction: { parts: [{ text: enhanceSystemInstruction }] },
                    generationConfig: { temperature: 0.5, responseMimeType: "application/json" },
                    stream: true,
                    isNewDeck: bIdx === 0,
                    ...((!token && bIdx === 0 && guestTurnstileToken) ? { turnstileToken: guestTurnstileToken } : {})
                })
            });

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                if (errData.error === 'quota_exceeded') {
                    const limitCount = Number(errData.limit) || Number(getUserProStatus()?.monthlyIncluded) || 4;
                    const promptMsg = isUserPro() ? t('alert_pro_monthly_limit', { limit: limitCount }) : t('alert_non_pro_limit');
                    if (await appConfirm(promptMsg)) {
                        if (typeof window.flashcardsOpenExtraDeckModal === 'function') {
                            window.flashcardsOpenExtraDeckModal();
                        }
                    }
                }
                throw new Error(errData.message || `Erro no servidor (${res.status})`);
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder('utf-8');
            let sseBuffer = '';
            let streamText = '';
            let batchApplied = 0;

            for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
                sseBuffer += decoder.decode(chunk.value, { stream: true });
                const lines = sseBuffer.split('\n');
                sseBuffer = lines.pop() || '';

                for (const line of lines) {
                    if (!line.startsWith('data: ')) continue;
                    const jsonStr = line.slice(6).trim();
                    if (jsonStr === '[DONE]') continue;
                    try {
                        const parsed = JSON.parse(jsonStr);
                        const chunkText = parsed.candidates?.[0]?.content?.parts?.[0]?.text || '';
                        if (!chunkText) continue;
                        streamText += chunkText;
                        const objs = extractBalancedJsonObjects(streamText);
                        let changed = false;
                        objs.forEach((obj, pos) => {
                            if (applyEnhancedObject(obj, pos, batch)) {
                                batchApplied++;
                                changed = true;
                            }
                        });
                        if (changed) {
                            updateGeneratingProgress(enhancedCount);
                            renderCardsList(true);
                        }
                    } catch (e) {}
                }
            }

            if (batchApplied === 0 && streamText.trim()) {
                const fallbackObjs = parseJsonCardsSafely(streamText);
                let changed = false;
                fallbackObjs.forEach((obj, pos) => {
                    if (applyEnhancedObject(obj, pos, batch)) {
                        batchApplied++;
                        changed = true;
                    }
                });
                if (changed) {
                    updateGeneratingProgress(enhancedCount);
                    renderCardsList(true);
                }
            }
        }

        renderCardsList(true);
        geminiChatSession = { _history: [] };
        await clearPendingGeneration().catch(() => {});
        if (window.currentDeckIsFreeAiTrial) {
            markFreeAiDeckUsed();
            deckCards.forEach(c => { if (c && typeof c === 'object') c.isFreeAiTrial = true; });
            localStorage.setItem('editing_deck_is_free_trial', 'true');
        } else if (!isUserPro() && hasUsedFreeAiDeck() && !getUserProStatus()?.uid) {
            const updatedExtra = Number(localStorage.getItem('spaiq_extra_generations') || 0);
            if (updatedExtra > 0) {
                localStorage.setItem('spaiq_extra_generations', String(Math.max(0, updatedExtra - 1)));
            }
        }
        refreshUserProStatus(null, true).then(() => updateProPaywalledUI());
        finishGeneratingAnimation(true, deckCards.length);
        removeAiChatGeneratingBubble();
        addChatMessage('model', t('doc_enhanced_chat_msg', { count: deckCards.length }));

    } catch (err) {
        console.error("Erro na aprimoração 2.2:", err);
        if (!modalClosed) {
            modal22Error.textContent = t('error_reading_doc', { error: err.message });
            modal22Error.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else {
            finishGeneratingAnimation(false, 0);
            removeAiChatGeneratingBubble();
            addChatMessage('error', t('enhance_error_chat_msg', { error: err.message }));
            showGeminiDownModal(err.message, 'txt', localCards);
        }
    } finally {
        submitModal22Btn.disabled = false;
        modal22Spinner?.classList.add('hidden');
        modal22LoadingMsg?.classList.add('hidden');
        if (modal22Status) modal22Status.classList.add('hidden');
    }
}

submitModal22Btn.addEventListener('click', async () => {
    modal22Error.textContent = '';
    if (!modal22File.files || modal22File.files.length === 0) {
        modal22Error.textContent = t('select_txt_word_error');
        return;
    }

    const file = modal22File.files[0];

    if (!canGenerateWithAi()) {
        await savePendingGeneration({
            mode: '2.2',
            files: [file]
        });
        openExtraDeckModal();
        return;
    }

    await executeAiEnhanceFromDoc(file);
});

// Hook for Stripe Checkout: persists draft before redirect
if (typeof window !== 'undefined') {
    window.__saveCurrentGenerationDraft = async () => {
        try {
            // Mode 2.1
            if (modal21SelectedFiles.length > 0) {
                await savePendingGeneration({
                    mode: '2.1',
                    files: [...modal21SelectedFiles],
                    prompt: modal21Prompt ? modal21Prompt.value.trim() : '',
                    language: modal21SelectedLanguage || 'Inglês',
                    customLanguage: modal21CustomLangInput ? modal21CustomLangInput.value.trim() : ''
                });
                return;
            }
            // Mode 2.2
            if (modal22File && modal22File.files && modal22File.files.length > 0) {
                await savePendingGeneration({
                    mode: '2.2',
                    files: Array.from(modal22File.files)
                });
                return;
            }
        } catch (e) {
            console.warn('[DraftSave] Erro ao salvar rascunho de geração:', e);
        }
    };
}

// Automated post-payment generation & modal opening handler
let postPaymentHandled = false;
async function handlePostPaymentGeneration() {
    if (postPaymentHandled) return;
    postPaymentHandled = true;

    try {
        const pending = await getPendingGeneration();
        if (pending && pending.files && pending.files.length > 0) {
            if (pending.mode === '2.2') {
                await executeAiEnhanceFromDoc(pending.files[0]);
            } else {
                modal21SelectedFiles = [...pending.files];
                renderModal21FilesUI();
                await executeAiGenerationFromMaterials(
                    pending.files,
                    pending.prompt,
                    pending.language,
                    pending.customLanguage
                );
            }
            return;
        }

        // If no draft files were provided beforehand, automatically open the generation modal
        if (modal21) {
            modal21Error.textContent = '';
            modal21Files.value = '';
            modal21SelectedFiles = [];
            renderModal21FilesUI();
            updateProPaywalledUI();
            openModalWithMotion(modal21);
        }
    } catch (err) {
        console.error('[PostPayment] Erro ao retomar geração pós-pagamento:', err);
    }
}

// Listen for extra deck payment confirmation event
window.addEventListener('flashcards:extra-deck-paid', () => {
    handlePostPaymentGeneration();
});

// Check if payment was confirmed before this module finished loading
if (typeof window !== 'undefined' && window.__extraDeckJustPaid) {
    handlePostPaymentGeneration();
}

openProBtn?.addEventListener('click', openProModal);

// Gemini Down Modal Listeners
function showGeminiDownModal(errorMsg, sourceType, localCards = null) {
    lastFailedSourceType = sourceType;
    lastFailedLocalCards = localCards;
    if (geminiDownModal) openModalWithMotion(geminiDownModal);
}
function closeGeminiDownModal() {
    if (geminiDownModal) closeModalWithMotion(geminiDownModal);
}
closeGeminiDownModalBtn.addEventListener('click', closeGeminiDownModal);
if (useTraditionalTxtBtn) {
    useTraditionalTxtBtn.addEventListener('click', () => {
        closeGeminiDownModal();
        if (lastFailedLocalCards) {
            deckCards = lastFailedLocalCards.map(c => {
                const copy = { ...c };
                if (copy.type === 'multiple_choice' && Array.isArray(copy.options)) {
                    copy.options = copy.options.map((o, i) => o === '[GEMINI]' ? `Opção ${i + 1}` : o);
                }
                if (copy.type === 'fill' && Array.isArray(copy.answers)) {
                    copy.answers = copy.answers.filter(a => a !== '[GEMINI]');
                    if (copy.answer === '[GEMINI]') copy.answer = copy.answers.join('; ');
                }
                return copy;
            });
            openEditorView('creator');
            renderCardsList(true);
        }
    });
}
if (retryGeminiBtn) {
    retryGeminiBtn.addEventListener('click', async () => {
        closeGeminiDownModal();
        if (lastFailedSourceType === 'files') {
            if (modal21SelectedFiles.length === 0) {
                const pending = await getPendingGeneration().catch(() => null);
                if (pending?.files?.length > 0 && pending.mode !== '2.2') {
                    modal21SelectedFiles = [...pending.files];
                    if (modal21Prompt && !modal21Prompt.value && pending.prompt) {
                        modal21Prompt.value = pending.prompt;
                    }
                    renderModal21FilesUI();
                }
            }
            updateModal21LanguageUI();
            openModalWithMotion(modal21);
        } else if (lastFailedSourceType === 'txt') {
            openModalWithMotion(modal22);
        }
    });
}

// Close modals on backdrop click
[modal12, modal21, modal22, geminiDownModal, inlineEditModal].forEach(modal => {
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                if (modal === inlineEditModal) {
                    closeInlineEditModal();
                } else {
                    closeModalWithMotion(modal);
                }
            }
        });
    }
});

// Close open modals on Escape key
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const modals = [modal12, modal21, modal22, geminiDownModal, inlineEditModal];
        const openModal = modals.find(m => m && !m.classList.contains('hidden'));
        if (openModal) {
            if (openModal === inlineEditModal) {
                closeInlineEditModal();
            } else {
                closeModalWithMotion(openModal);
            }
        }
    }
});

// --- CARD CREATOR UI LOGIC (LEFT SIDEBAR) ---
function getTypeHint(type) {
    const key = `type_hint_${type}`;
    return t(key) || '';
}

// --- M3 CUSTOM CARD TYPE SELECT CONTROLLER ---
function selectCardType(type, triggerChange = true) {
    const input = document.getElementById('creator-card-type');
    if (!input) return;
    input.value = type;

    const items = document.querySelectorAll('.m3-select-item');
    let matchedItem = null;
    items.forEach(item => {
        const isMatch = item.dataset.value === type;
        if (isMatch) matchedItem = item;
        item.classList.toggle('m3-select-item-selected', isMatch);
        item.setAttribute('aria-selected', isMatch ? 'true' : 'false');
    });

    if (matchedItem) {
        const labelEl = document.getElementById('creator-type-selected-label');
        const iconEl = document.getElementById('creator-type-selected-icon');
        const localizedLabel = matchedItem.querySelector('[data-i18n]')?.textContent?.trim() || matchedItem.dataset.label || '';
        if (labelEl) labelEl.textContent = localizedLabel;
        if (iconEl) {
            iconEl.src = sanitizeImageUrl(matchedItem.dataset.icon || '');
            iconEl.alt = localizedLabel;
        }
    }

    if (triggerChange) {
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }
}

function toggleCardTypeDropdown(open) {
    const dropdown = document.getElementById('creator-card-type-dropdown');
    const btn = document.getElementById('creator-card-type-btn');
    if (!dropdown || !btn) return;

    const isOpen = open !== undefined ? open : dropdown.classList.contains('hidden');
    if (isOpen) {
        dropdown.classList.remove('hidden', 'm3-dropdown-close');
        dropdown.classList.add('m3-dropdown-open');
        btn.setAttribute('aria-expanded', 'true');
        btn.classList.add('active');
    } else {
        dropdown.classList.remove('m3-dropdown-open');
        dropdown.classList.add('m3-dropdown-close');
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('active');
        setTimeout(() => {
            if (btn.getAttribute('aria-expanded') === 'false') {
                dropdown.classList.add('hidden');
                dropdown.classList.remove('m3-dropdown-close');
            }
        }, 150);
    }
}

function initCardTypeSelect() {
    const btn = document.getElementById('creator-card-type-btn');
    const wrapper = document.getElementById('creator-card-type-wrapper');
    const items = document.querySelectorAll('.m3-select-item');

    if (btn) {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const dropdown = document.getElementById('creator-card-type-dropdown');
            const isCurrentlyOpen = dropdown && !dropdown.classList.contains('hidden') && !dropdown.classList.contains('m3-dropdown-close');
            toggleCardTypeDropdown(!isCurrentlyOpen);
        });

        btn.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleCardTypeDropdown(true);
                const selected = document.querySelector('.m3-select-item-selected');
                if (selected) selected.focus();
            }
        });
    }

    items.forEach((item, index) => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const val = item.dataset.value;
            selectCardType(val);
            toggleCardTypeDropdown(false);
            btn?.focus();
        });

        item.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                const val = item.dataset.value;
                selectCardType(val);
                toggleCardTypeDropdown(false);
                btn?.focus();
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                const next = items[index + 1] || items[0];
                next?.focus();
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                const prev = items[index - 1] || items[items.length - 1];
                prev?.focus();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                toggleCardTypeDropdown(false);
                btn?.focus();
            }
        });
    });

    document.addEventListener('click', (e) => {
        if (wrapper && !wrapper.contains(e.target)) {
            toggleCardTypeDropdown(false);
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            toggleCardTypeDropdown(false);
        }
    });
}

// Initialize custom select controller
initCardTypeSelect();

// Segmented switches for Anki Default Response Mode (Creator & Modal)
function setCreatorAnkiDefaultResponse(mode) {
    if (mode === 'voice' && !isUserPro()) {
        openProModal();
        return;
    }
    const val = mode === 'voice' ? 'voice' : 'traditional';
    if (creatorAnkiDefaultResponse) creatorAnkiDefaultResponse.value = val;
    if (creatorAnkiModeTraditional) {
        const isTrad = val === 'traditional';
        creatorAnkiModeTraditional.className = isTrad
            ? 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 bg-white text-gray-800 shadow-2xs border border-gray-200/80 cursor-pointer select-none'
            : 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 text-gray-600 hover:text-gray-900 cursor-pointer select-none';
    }
    if (creatorAnkiModeVoice) {
        const isV = val === 'voice';
        creatorAnkiModeVoice.className = isV
            ? 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 bg-white text-gray-800 shadow-2xs border border-gray-200/80 cursor-pointer select-none'
            : 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 text-gray-600 hover:text-gray-900 cursor-pointer select-none';
    }
}

if (creatorAnkiModeTraditional) {
    creatorAnkiModeTraditional.addEventListener('click', () => setCreatorAnkiDefaultResponse('traditional'));
}
if (creatorAnkiModeVoice) {
    creatorAnkiModeVoice.addEventListener('click', () => setCreatorAnkiDefaultResponse('voice'));
}

function setEditCardAnkiDefaultResponse(mode) {
    if (mode === 'voice' && !isUserPro()) {
        openProModal();
        return;
    }
    const val = mode === 'voice' ? 'voice' : 'traditional';
    if (editCardAnkiDefaultResponse) editCardAnkiDefaultResponse.value = val;
    if (editAnkiModeTraditional) {
        const isTrad = val === 'traditional';
        editAnkiModeTraditional.className = isTrad
            ? 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 bg-white text-gray-800 shadow-2xs border border-gray-200/80 cursor-pointer select-none'
            : 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 text-gray-600 hover:text-gray-900 cursor-pointer select-none';
    }
    if (editAnkiModeVoice) {
        const isV = val === 'voice';
        editAnkiModeVoice.className = isV
            ? 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 bg-white text-gray-800 shadow-2xs border border-gray-200/80 cursor-pointer select-none'
            : 'py-2 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 text-gray-600 hover:text-gray-900 cursor-pointer select-none';
    }
}

if (editAnkiModeTraditional) {
    editAnkiModeTraditional.addEventListener('click', () => setEditCardAnkiDefaultResponse('traditional'));
}
if (editAnkiModeVoice) {
    editAnkiModeVoice.addEventListener('click', () => setEditCardAnkiDefaultResponse('voice'));
}

// Shared Flowchart Steps & Connections Editor Controller (used by Creator & Inline Edit Modal)
function createFlowchartStepsEditor({ listEl, badgeEl, addBtnEl }) {
    let steps = [];

    function nextId() {
        let idx = steps.length + 1;
        while (steps.some(s => s.id === `s${idx}`)) idx++;
        return `s${idx}`;
    }

    function syncBadge() {
        if (badgeEl) badgeEl.textContent = String(steps.length);
    }

    function render() {
        if (!listEl) return;
        listEl.innerHTML = '';
        syncBadge();

        steps.forEach((step, idx) => {
            const card = document.createElement('div');
            card.className = 'p-3 bg-sky-50/50 border border-sky-200/80 rounded-xl space-y-2 transition';

            // Header row: step number badge + move up/down + delete
            const header = document.createElement('div');
            header.className = 'flex items-center justify-between gap-2';

            const numBadge = document.createElement('span');
            numBadge.className = 'inline-flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-[#3b82f7] bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200/70';
            numBadge.textContent = t('flowchart_step_prefix', { num: idx + 1 });
            header.appendChild(numBadge);

            const controls = document.createElement('div');
            controls.className = 'flex items-center gap-1';

            if (idx > 0) {
                const upBtn = document.createElement('button');
                upBtn.type = 'button';
                upBtn.className = 'p-1 text-gray-500 hover:text-[#3b82f7] rounded hover:bg-white transition cursor-pointer';
                upBtn.title = t('flowchart_move_up');
                upBtn.innerHTML = '<span class="material-symbols-rounded text-base leading-none">arrow_upward</span>';
                upBtn.addEventListener('click', () => {
                    [steps[idx - 1], steps[idx]] = [steps[idx], steps[idx - 1]];
                    render();
                });
                controls.appendChild(upBtn);
            }
            if (idx < steps.length - 1) {
                const downBtn = document.createElement('button');
                downBtn.type = 'button';
                downBtn.className = 'p-1 text-gray-500 hover:text-[#3b82f7] rounded hover:bg-white transition cursor-pointer';
                downBtn.title = t('flowchart_move_down');
                downBtn.innerHTML = '<span class="material-symbols-rounded text-base leading-none">arrow_downward</span>';
                downBtn.addEventListener('click', () => {
                    [steps[idx + 1], steps[idx]] = [steps[idx], steps[idx + 1]];
                    render();
                });
                controls.appendChild(downBtn);
            }
            if (steps.length > 2) {
                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'p-1 text-gray-400 hover:text-red-500 rounded hover:bg-white transition cursor-pointer';
                delBtn.title = t('flowchart_remove_step');
                delBtn.innerHTML = '<span class="material-symbols-rounded text-base leading-none">delete</span>';
                delBtn.addEventListener('click', () => {
                    const removedId = step.id;
                    steps.splice(idx, 1);
                    steps.forEach(s => {
                        s.next = (s.next || []).filter(tid => tid !== removedId);
                    });
                    render();
                });
                controls.appendChild(delBtn);
            }
            header.appendChild(controls);
            card.appendChild(header);

            // Step text input (supports optional `{answer}` blanks)
            const textInput = document.createElement('textarea');
            textInput.rows = 2;
            textInput.className = 'w-full p-2 bg-white border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:outline-none text-xs sm:text-sm text-gray-800 resize-y';
            textInput.placeholder = t('flowchart_step_placeholder');
            textInput.value = step.text || '';
            textInput.addEventListener('input', (e) => {
                step.text = e.target.value;
            });
            card.appendChild(textInput);

            // Target connection chips ("Conecta para:")
            if (steps.length > 1) {
                const connRow = document.createElement('div');
                connRow.className = 'flex items-center gap-1.5 flex-wrap pt-0.5';
                const connLabel = document.createElement('span');
                connLabel.className = 'text-[10px] font-bold uppercase tracking-wider text-gray-500 mr-0.5';
                connLabel.textContent = t('flowchart_connects_to');
                connRow.appendChild(connLabel);

                steps.forEach((other, oIdx) => {
                    if (other.id === step.id) return;
                    const isLinked = (step.next || []).includes(other.id);
                    const chip = document.createElement('button');
                    chip.type = 'button';
                    chip.className = isLinked
                        ? 'px-2 py-0.5 rounded-full text-[11px] font-bold bg-[#3b82f7] text-white border border-[#3b82f7] transition cursor-pointer flex items-center gap-0.5 shadow-2xs'
                        : 'px-2 py-0.5 rounded-full text-[11px] font-semibold bg-white text-gray-600 border border-gray-300 hover:border-[#3b82f7] hover:text-[#3b82f7] transition cursor-pointer';
                    chip.textContent = `${isLinked ? '→ ' : ''}${t('flowchart_step_prefix', { num: oIdx + 1 })}`;
                    chip.addEventListener('click', () => {
                        const list = Array.isArray(step.next) ? [...step.next] : [];
                        const pos = list.indexOf(other.id);
                        if (pos !== -1) list.splice(pos, 1);
                        else list.push(other.id);
                        step.next = list;
                        render();
                    });
                    connRow.appendChild(chip);
                });

                if (!step.next || step.next.length === 0) {
                    const endTag = document.createElement('span');
                    endTag.className = 'text-[10px] text-gray-400 italic ml-auto';
                    endTag.textContent = t('flowchart_end_step');
                    connRow.appendChild(endTag);
                }
                card.appendChild(connRow);
            }

            listEl.appendChild(card);
        });
    }

    function setNodes(rawNodes = []) {
        if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
            steps = [
                { id: 's1', text: '', next: ['s2'] },
                { id: 's2', text: '', next: ['s3'] },
                { id: 's3', text: '', next: [] }
            ];
        } else {
            steps = rawNodes.map((n, i) => ({
                id: String(n.id || `s${i + 1}`),
                text: formatFlowchartNodeForEditor(n),
                next: Array.isArray(n.next) ? [...n.next] : []
            }));
        }
        render();
    }

    function addStep() {
        const newId = nextId();
        const prev = steps[steps.length - 1];
        if (prev && (!prev.next || prev.next.length === 0)) {
            prev.next = [newId];
        }
        steps.push({ id: newId, text: '', next: [] });
        render();
    }

    function getNormalizedResult() {
        const cleaned = steps.map(s => ({
            id: s.id,
            text: (s.text || '').trim(),
            next: Array.isArray(s.next) ? [...s.next] : []
        })).filter(s => s.text.length > 0);
        return normalizeFlowchartNodes(cleaned, null);
    }

    if (addBtnEl) {
        addBtnEl.addEventListener('click', addStep);
    }

    setNodes([]);
    return { setNodes, addStep, getNormalizedResult };
}

const creatorFlowchartEditor = createFlowchartStepsEditor({
    listEl: creatorFlowchartStepsList,
    badgeEl: creatorFlowchartCountBadge,
    addBtnEl: creatorAddFlowchartStepBtn
});

const inlineEditFlowchartEditor = createFlowchartStepsEditor({
    listEl: inlineEditFlowchartStepsList,
    badgeEl: inlineEditFlowchartCountBadge,
    addBtnEl: inlineEditAddFlowchartStepBtn
});

creatorCardType.addEventListener('change', () => {
    const tVal = creatorCardType.value;
    creatorTypeHint.textContent = getTypeHint(tVal);

    // Adjust visibility
    creatorGroupOpen.classList.toggle('hidden', tVal !== 'open');
    creatorGroupOpenDouble.classList.toggle('hidden', tVal !== 'open_double');
    if (creatorGroupFill) creatorGroupFill.classList.toggle('hidden', tVal !== 'fill');
    creatorGroupAnki.classList.toggle('hidden', tVal !== 'anki');
    creatorGroupMc.classList.toggle('hidden', tVal !== 'multiple_choice' && tVal !== 'select_all');
    if (creatorGroupImageArrows) creatorGroupImageArrows.classList.toggle('hidden', tVal !== 'image_arrows');
    if (creatorGroupFlowchart) creatorGroupFlowchart.classList.toggle('hidden', tVal !== 'flowchart');

    const qImgContainer = creatorQImgUrl?.parentElement?.parentElement;
    if (qImgContainer) {
        qImgContainer.classList.toggle('hidden', tVal === 'divisor');
    }

    if (tVal === 'divisor') {
        creatorQuestionLabel.textContent = t('comment_text_label');
        creatorQuestion.placeholder = t('comment_text_ph');
    } else if (tVal === 'fill') {
        creatorQuestionLabel.textContent = t('fill_sentence_label');
        creatorQuestion.placeholder = t('fill_blank_example_ph');
    } else if (tVal === 'anki') {
        creatorQuestionLabel.textContent = t('short_question_concept_label');
        creatorQuestion.placeholder = t('question_placeholder');
    } else if (tVal === 'image_arrows') {
        creatorQuestionLabel.textContent = t('question_concept_label');
        creatorQuestion.placeholder = t('name_the_structures');
    } else if (tVal === 'flowchart') {
        creatorQuestionLabel.textContent = t('question_concept_label');
        creatorQuestion.placeholder = t('question_placeholder');
    } else {
        creatorQuestionLabel.textContent = t('question_desc_label');
        creatorQuestion.placeholder = t('question_placeholder');
    }

    if (tVal === 'multiple_choice') {
        const existingVals = Array.from(document.querySelectorAll('.creator-mc-opt-val')).map(inp => inp.value);
        renderCreatorMcOptions(existingVals.length >= 2 ? existingVals : ["", "", "", ""], 0, { multiSelect: false });
    } else if (tVal === 'select_all') {
        const existingVals = Array.from(document.querySelectorAll('.creator-mc-opt-val')).map(inp => inp.value);
        renderCreatorMcOptions(existingVals.length >= 2 ? existingVals : ["", "", "", ""], [0, 1], { multiSelect: true });
    }
    if (tVal === 'image_arrows') {
        renderCreatorArrowsInputs(pendingCreatorQImageArrows);
        updateCreatorQImagePreview();
    }
});

// Creator Image Arrows Handlers
function renderCreatorArrowsInputs(arrows = []) {
    if (!creatorArrowsInputsList) return;
    creatorArrowsInputsList.innerHTML = '';
    const count = Array.isArray(arrows) ? arrows.length : 0;
    if (creatorArrowsCountBadge) creatorArrowsCountBadge.textContent = String(count);

    if (count === 0) {
        if (creatorArrowsEmptyMsg) creatorArrowsEmptyMsg.classList.remove('hidden');
        return;
    }
    if (creatorArrowsEmptyMsg) creatorArrowsEmptyMsg.classList.add('hidden');

    arrows.forEach((arrow, i) => {
        const theme = getArrowColorTheme(arrow.color);
        const row = document.createElement('div');
        row.className = "flex items-center gap-2 p-2 rounded-xl transition border shadow-2xs";
        row.style.backgroundColor = theme.bg;
        row.style.borderColor = theme.border;
        row.id = `creator-arrow-row-${i}`;

        // Number Badge at arrow start
        const badge = document.createElement('div');
        badge.className = "w-6 h-6 rounded-full flex items-center justify-center font-black text-xs flex-shrink-0 shadow-xs select-none";
        badge.style.backgroundColor = theme.badgeBg;
        badge.style.color = theme.badgeText;
        badge.textContent = String(i + 1);

        // Text input for structure name
        const input = document.createElement('input');
        input.type = 'text';
        input.id = `creator-arrow-input-${i}`;
        input.className = 'creator-arrow-val flex-1 px-3 py-1.5 bg-white/95 border rounded-lg text-sm font-medium outline-none transition focus:ring-2';
        input.style.borderColor = theme.border;
        input.style.color = '#1e293b';
        input.placeholder = t('structure_placeholder', { num: i + 1 }) || `Nome da estrutura ${i + 1}...`;
        input.value = arrow.label || '';
        input.dataset.arrowIdx = String(i);

        input.addEventListener('input', (e) => {
            arrow.label = e.target.value;
        });

        row.appendChild(badge);
        row.appendChild(input);
        creatorArrowsInputsList.appendChild(row);
    });
}

function focusCreatorArrowInput(idx) {
    const input = document.getElementById(`creator-arrow-input-${idx}`);
    if (input) {
        input.focus();
        input.select();
        const row = document.getElementById(`creator-arrow-row-${idx}`);
        if (row) {
            row.classList.add('ring-2', 'ring-blue-400');
            setTimeout(() => row.classList.remove('ring-2', 'ring-blue-400'), 1200);
        }
    }
}

// Creator MCQ & Select-All Options (2 to 6 for MC, 2 to 8 for select_all)
let creatorMcIsMultiSelect = false;
function renderCreatorMcOptions(options = ["", "", "", ""], selectedIdxOrIndices = 0, { multiSelect = false } = {}) {
    creatorMcIsMultiSelect = Boolean(multiSelect);
    creatorMcOptionsList.innerHTML = '';
    const selectedSet = new Set(
        Array.isArray(selectedIdxOrIndices) ? selectedIdxOrIndices : [selectedIdxOrIndices]
    );
    const maxOpts = multiSelect ? 8 : 6;

    options.forEach((optText, i) => {
        const row = document.createElement('div');
        row.className = "flex items-center gap-2";

        const selector = document.createElement('input');
        selector.type = multiSelect ? 'checkbox' : 'radio';
        selector.name = 'creator-mc-correct';
        selector.value = String(i);
        if (selectedSet.has(i)) selector.checked = true;
        selector.className = 'w-4 h-4 text-blue-600 focus:ring-blue-500 cursor-pointer';
        selector.title = t('mark_as_correct_option');

        const textInput = document.createElement('input');
        textInput.type = 'text';
        textInput.className = 'creator-mc-opt-val flex-1 p-2 bg-gray-50 border border-gray-300 rounded-lg text-sm';
        textInput.placeholder = t('option_numbered_ph', { num: i + 1 });
        textInput.value = optText || '';

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'creator-mc-remove-opt-btn p-1 text-gray-400 hover:text-red-500 transition';
        removeBtn.title = t('remove_option_tooltip');
        removeBtn.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>';

        removeBtn.addEventListener('click', () => {
            const currentVals = Array.from(document.querySelectorAll('.creator-mc-opt-val')).map(inp => inp.value);
            if (currentVals.length <= 2) {
                appAlert(t('alert_mc_min_options'), { variant: 'warning' });
                return;
            }
            const checkedIndices = Array.from(document.querySelectorAll('input[name="creator-mc-correct"]:checked'))
                .map(el => parseInt(el.value, 10))
                .filter(idx => idx !== i)
                .map(idx => (idx > i ? idx - 1 : idx));
            currentVals.splice(i, 1);
            if (creatorMcIsMultiSelect) {
                renderCreatorMcOptions(currentVals, checkedIndices.length ? checkedIndices : [0], { multiSelect: true });
            } else {
                renderCreatorMcOptions(currentVals, checkedIndices[0] ?? 0, { multiSelect: false });
            }
        });

        row.append(selector, textInput, removeBtn);
        creatorMcOptionsList.appendChild(row);
    });

    creatorAddMcOptBtn.classList.toggle('hidden', options.length >= maxOpts);
}

creatorAddMcOptBtn.addEventListener('click', () => {
    const currentVals = Array.from(document.querySelectorAll('.creator-mc-opt-val')).map(inp => inp.value);
    const maxOpts = creatorMcIsMultiSelect ? 8 : 6;
    if (currentVals.length >= maxOpts) return;
    const checkedIndices = Array.from(document.querySelectorAll('input[name="creator-mc-correct"]:checked'))
        .map(el => parseInt(el.value, 10));
    currentVals.push("");
    if (creatorMcIsMultiSelect) {
        renderCreatorMcOptions(currentVals, checkedIndices, { multiSelect: true });
    } else {
        renderCreatorMcOptions(currentVals, checkedIndices[0] ?? 0, { multiSelect: false });
    }
});

// Creator Image Handling
function updateCreatorQImagePreview() {
    const isImageArrows = creatorCardType && creatorCardType.value === 'image_arrows';
    if (pendingCreatorQImage) {
        renderAnnotatedImage({
            container: creatorQImgPreviewContainer,
            imgElem: creatorQImgPreview,
            imageUrl: pendingCreatorQImage,
            crop: pendingCreatorQImageCrop,
            arrows: pendingCreatorQImageArrows,
            showNumbers: isImageArrows,
            isImageArrows,
            onArrowClick: isImageArrows ? (idx) => focusCreatorArrowInput(idx) : null,
            maxHClass: 'max-h-28'
        });
        creatorQImgPreviewContainer.classList.remove('hidden');
        creatorRemoveQImg.classList.remove('hidden');
        if (creatorEditQImg) creatorEditQImg.classList.remove('hidden');
    } else {
        creatorQImgPreview.src = '';
        creatorQImgPreviewContainer.classList.add('hidden');
        creatorRemoveQImg.classList.add('hidden');
        if (creatorEditQImg) creatorEditQImg.classList.add('hidden');
        const oldWrap = creatorQImgPreviewContainer.querySelector('.annotated-image-wrapper');
        if (oldWrap) oldWrap.remove();
        const oldNotFound = creatorQImgPreviewContainer.querySelector('.image-not-found-placeholder');
        if (oldNotFound) oldNotFound.remove();
    }
    if (isImageArrows) {
        renderCreatorArrowsInputs(pendingCreatorQImageArrows);
    }
}

function updateCreatorAnsImagePreview() {
    if (pendingCreatorAnsImage) {
        renderAnnotatedImage({
            container: creatorAnsImgPreviewContainer,
            imgElem: creatorAnsImgPreview,
            imageUrl: pendingCreatorAnsImage,
            crop: pendingCreatorAnsImageCrop,
            arrows: pendingCreatorAnsImageArrows,
            maxHClass: 'max-h-28'
        });
        creatorAnsImgPreviewContainer.classList.remove('hidden');
        creatorRemoveAnsImg.classList.remove('hidden');
        if (creatorEditAnsImg) creatorEditAnsImg.classList.remove('hidden');
    } else {
        creatorAnsImgPreview.src = '';
        creatorAnsImgPreviewContainer.classList.add('hidden');
        creatorRemoveAnsImg.classList.add('hidden');
        if (creatorEditAnsImg) creatorEditAnsImg.classList.add('hidden');
        const oldWrap = creatorAnsImgPreviewContainer.querySelector('.annotated-image-wrapper');
        if (oldWrap) oldWrap.remove();
    }
}

creatorQImgUrl.addEventListener('input', (e) => {
    const url = e.target.value.trim();
    const cleanUrl = sanitizeImageUrl(url);
    if (cleanUrl !== pendingCreatorQImage) {
        pendingCreatorQImageCrop = null;
        pendingCreatorQImageArrows = [];
    }
    pendingCreatorQImage = cleanUrl;
    updateCreatorQImagePreview();
});

creatorRemoveQImg.addEventListener('click', () => {
    pendingCreatorQImage = '';
    pendingCreatorQImageCrop = null;
    pendingCreatorQImageArrows = [];
    creatorQImgUrl.value = '';
    updateCreatorQImagePreview();
});

if (creatorEditQImg) {
    creatorEditQImg.addEventListener('click', () => {
        if (!pendingCreatorQImage) return;
        const isImageArrows = creatorCardType && creatorCardType.value === 'image_arrows';
        openImageEditorModal({
            imageUrl: pendingCreatorQImage,
            crop: pendingCreatorQImageCrop,
            arrows: pendingCreatorQImageArrows,
            defaultTool: isImageArrows ? 'arrow' : 'crop',
            onSave: ({ crop, arrows }) => {
                pendingCreatorQImageCrop = crop;
                // Preserve existing structure labels for arrows
                pendingCreatorQImageArrows = arrows.map((a, idx) => ({
                    ...a,
                    label: a.label || pendingCreatorQImageArrows[idx]?.label || ''
                }));
                updateCreatorQImagePreview();
                if (isImageArrows) {
                    renderCreatorArrowsInputs(pendingCreatorQImageArrows);
                }
            }
        });
    });
}

creatorAnsImgUrl.addEventListener('input', (e) => {
    const url = e.target.value.trim();
    const cleanUrl = sanitizeImageUrl(url);
    if (cleanUrl !== pendingCreatorAnsImage) {
        pendingCreatorAnsImageCrop = null;
        pendingCreatorAnsImageArrows = [];
    }
    pendingCreatorAnsImage = cleanUrl;
    updateCreatorAnsImagePreview();
});

creatorRemoveAnsImg.addEventListener('click', () => {
    pendingCreatorAnsImage = '';
    pendingCreatorAnsImageCrop = null;
    pendingCreatorAnsImageArrows = [];
    creatorAnsImgUrl.value = '';
    updateCreatorAnsImagePreview();
});

if (creatorEditAnsImg) {
    creatorEditAnsImg.addEventListener('click', () => {
        if (!pendingCreatorAnsImage) return;
        openImageEditorModal({
            imageUrl: pendingCreatorAnsImage,
            crop: pendingCreatorAnsImageCrop,
            arrows: pendingCreatorAnsImageArrows,
            onSave: ({ crop, arrows }) => {
                pendingCreatorAnsImageCrop = crop;
                pendingCreatorAnsImageArrows = arrows;
                updateCreatorAnsImagePreview();
            }
        });
    });
}

// Submit New Card
creatorSubmitCardBtn.addEventListener('click', async () => {
    creatorFeedback.classList.add('hidden');
    const type = creatorCardType.value;
    const desc = creatorQuestion.value.trim();

    if (type === 'divisor') {
        if (!desc) {
            await appAlert(t('alert_comment_empty'), { variant: 'warning' });
            creatorQuestion.focus();
            return;
        }
        appendNewCardWithElasticCollision({
            type: 'divisor',
            text: desc,
            description: desc,
            answer: ''
        });
        creatorQuestion.value = '';
        return;
    }

    if (!desc && !pendingCreatorQImage) {
        await appAlert(t('alert_question_empty'), { variant: 'warning' });
        creatorQuestion.focus();
        return;
    }

    const newCard = {
        type,
        description: desc
    };

    if (pendingCreatorQImage) {
        newCard.image = pendingCreatorQImage;
        if (pendingCreatorQImageCrop) newCard.imageCrop = pendingCreatorQImageCrop;
        if (pendingCreatorQImageArrows && pendingCreatorQImageArrows.length > 0) newCard.imageArrows = pendingCreatorQImageArrows;
    }

    if (type === 'open') {
        const ans = creatorAnsOpen.value.trim();
        if (!ans) {
            await appAlert(t('alert_main_ans_empty'), { variant: 'warning' });
            creatorAnsOpen.focus();
            return;
        }
        newCard.answer = ans;
    } else if (type === 'open_double') {
        const a1 = creatorAnsDouble1.value.trim();
        const a2 = creatorAnsDouble2.value.trim();
        if (!a1 || !a2) {
            await appAlert(t('alert_both_ans_empty'), { variant: 'warning' });
            return;
        }
        newCard.answer = a1;
        newCard.answer2 = a2;
        newCard.placeholder1 = t('answer_1_label');
        newCard.placeholder2 = t('answer_2_label');
    } else if (type === 'anki') {
        const ans = creatorAnsAnki.value.trim();
        if (!ans && !pendingCreatorAnsImage) {
            await appAlert(t('alert_anki_ans_empty'), { variant: 'warning' });
            creatorAnsAnki.focus();
            return;
        }
        newCard.answer = ans;
        newCard.defaultResponse = (creatorAnkiDefaultResponse && creatorAnkiDefaultResponse.value === 'voice') ? 'voice' : 'traditional';
        if (pendingCreatorAnsImage) {
            newCard.answerImage = pendingCreatorAnsImage;
            if (pendingCreatorAnsImageCrop) newCard.answerImageCrop = pendingCreatorAnsImageCrop;
            if (pendingCreatorAnsImageArrows && pendingCreatorAnsImageArrows.length > 0) newCard.answerImageArrows = pendingCreatorAnsImageArrows;
        }
    } else if (type === 'multiple_choice') {
        const optInputs = Array.from(document.querySelectorAll('.creator-mc-opt-val'));
        const options = optInputs.map(inp => inp.value.trim()).filter(Boolean);
        if (options.length < 2 || options.length > 6) {
            await appAlert(t('alert_mc_valid_range'), { variant: 'warning' });
            return;
        }
        const checkedRadio = document.querySelector('input[name="creator-mc-correct"]:checked');
        const correctIdx = checkedRadio ? parseInt(checkedRadio.value) : 0;
        const correctText = optInputs[correctIdx]?.value.trim();
        if (!correctText) {
            await appAlert(t('alert_mc_correct_empty'), { variant: 'warning' });
            return;
        }
        newCard.answer = correctText;
        newCard.options = options;
    } else if (type === 'select_all') {
        const optInputs = Array.from(document.querySelectorAll('.creator-mc-opt-val'));
        const options = [];
        const correctOptionIndices = [];
        optInputs.forEach((inp, idx) => {
            const val = inp.value.trim();
            if (!val) return;
            const cb = document.querySelector(`input[name="creator-mc-correct"][value="${idx}"]`);
            if (cb && cb.checked) correctOptionIndices.push(options.length);
            options.push(val);
        });
        if (options.length < 2 || options.length > 8) {
            await appAlert(t('alert_mc_valid_range'), { variant: 'warning' });
            return;
        }
        if (correctOptionIndices.length === 0) {
            await appAlert(t('select_all_alert_min_correct'), { variant: 'warning' });
            return;
        }
        newCard.options = options;
        newCard.correctOptionIndices = correctOptionIndices;
        newCard.answer = correctOptionIndices.map(i => options[i]).join('; ');
    } else if (type === 'image_arrows') {
        if (!pendingCreatorQImage) {
            await appAlert(t('alert_image_arrows_need_image'), { variant: 'warning' });
            creatorQImgUrl.focus();
            return;
        }
        if (!pendingCreatorQImageArrows || pendingCreatorQImageArrows.length === 0) {
            await appAlert(t('alert_image_arrows_need_arrows'), { variant: 'warning' });
            if (creatorEditQImg) creatorEditQImg.click();
            return;
        }
        const arrowInputs = Array.from(document.querySelectorAll('.creator-arrow-val'));
        arrowInputs.forEach((inp, idx) => {
            if (pendingCreatorQImageArrows[idx]) {
                pendingCreatorQImageArrows[idx].label = inp.value.trim();
            }
        });
        const hasAtLeastOneLabel = pendingCreatorQImageArrows.some(a => (a.label || '').trim());
        if (!hasAtLeastOneLabel) {
            await appAlert(t('alert_image_arrows_need_labels'), { variant: 'warning' });
            arrowInputs[0]?.focus();
            return;
        }
        newCard.description = desc || t('name_the_structures');
        newCard.imageArrows = JSON.parse(JSON.stringify(pendingCreatorQImageArrows));
        newCard.answer = pendingCreatorQImageArrows.map(a => a.label || '').filter(Boolean).join('; ');
    } else if (type === 'fill') {
        const braceRegex = /\{([^{}]+)\}/g;
        const braceAnswers = [];
        let bMatch;
        while ((bMatch = braceRegex.exec(desc)) !== null) {
            const trimmed = bMatch[1].trim();
            if (trimmed.length > 0) braceAnswers.push(trimmed);
        }

        if (braceAnswers.length > 0) {
            newCard.description = desc.replace(/\{([^{}]+)\}/g, (fullMatch, inner) => {
                return inner.trim().length > 0 ? '_' : fullMatch;
            });
            newCard.answers = braceAnswers;
            newCard.answer = braceAnswers.join('; ');
        } else {
            const blankRegex = /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/g;
            const blanksCount = (desc.match(blankRegex) || []).length;
            if (blanksCount === 0) {
                await appAlert(t('alert_fill_missing_blank'), { variant: 'warning' });
                creatorQuestion.focus();
                return;
            }
            const ansRaw = creatorAnsFill ? creatorAnsFill.value.trim() : '';
            const answers = ansRaw.split(';').map(a => a.trim()).filter(Boolean);
            if (answers.length === 0) {
                await appAlert(t('alert_fill_missing_answers'), { variant: 'warning' });
                if (creatorAnsFill) creatorAnsFill.focus();
                return;
            }
            newCard.answers = answers;
            newCard.answer = answers.join('; ');
        }
    } else if (type === 'flowchart') {
        const { nodes, summary } = creatorFlowchartEditor.getNormalizedResult();
        if (nodes.length < 2) {
            await appAlert(t('flowchart_alert_min_steps'), { variant: 'warning' });
            return;
        }
        const hasAnyEdge = nodes.some(n => Array.isArray(n.next) && n.next.length > 0);
        if (!hasAnyEdge) {
            await appAlert(t('flowchart_alert_need_connection'), { variant: 'warning' });
            return;
        }
        newCard.description = desc || t('card_type_flowchart');
        newCard.nodes = nodes;
        newCard.answer = summary;
    }

    appendNewCardWithElasticCollision(newCard);

    // Reset Form Fields
    creatorQuestion.value = '';
    creatorAnsOpen.value = '';
    creatorAnsDouble1.value = '';
    creatorAnsDouble2.value = '';
    creatorAnsAnki.value = '';
    setCreatorAnkiDefaultResponse('traditional');
    if (creatorAnsFill) creatorAnsFill.value = '';
    creatorRemoveQImg.click();
    creatorRemoveAnsImg.click();

    if (type === 'image_arrows') {
        renderCreatorArrowsInputs([]);
    } else if (type === 'flowchart') {
        creatorFlowchartEditor.setNodes([]);
    } else if (type === 'multiple_choice') {
        renderCreatorMcOptions(["", "", "", ""], 0, { multiSelect: false });
    } else if (type === 'select_all') {
        renderCreatorMcOptions(["", "", "", ""], [0, 1], { multiSelect: true });
    }

    creatorFeedback.textContent = t('card_added_success');
    creatorFeedback.classList.remove('hidden');
    setTimeout(() => creatorFeedback.classList.add('hidden'), 2000);
});

// Initialize default creator MCQ options
renderCreatorMcOptions(["", "", "", ""], 0);

// Wire Chart.js visual builder buttons for Question & Anki Back fields
document.getElementById('creator-q-insert-chart-btn')?.addEventListener('click', () => {
    openChartBuilderDialog({ targetTextarea: creatorQuestion });
});
document.getElementById('creator-anki-insert-chart-btn')?.addEventListener('click', () => {
    openChartBuilderDialog({ targetTextarea: creatorAnsAnki });
});
document.getElementById('edit-card-q-insert-chart-btn')?.addEventListener('click', () => {
    openChartBuilderDialog({ targetTextarea: editCardDesc });
});
document.getElementById('edit-card-anki-insert-chart-btn')?.addEventListener('click', () => {
    openChartBuilderDialog({ targetTextarea: editCardAnkiAnswer });
});

// --- AI FLASHCARD GENERATION ANIMATION & PROGRESS ---
let isGeneratingCards = false;
function getGenerationStatusPhrases() {
    return [
        t('gen_phrase_1'),
        t('gen_phrase_2'),
        t('gen_phrase_3'),
        t('gen_phrase_4'),
        t('gen_phrase_5')
    ];
}
let generationStatusInterval = null;

function showGeneratingAnimation(initialMessage = null) {
    isGeneratingCards = true;
    const bannerContainer = document.getElementById('generation-banner-container');
    const statusText = document.getElementById('generation-status-text');
    const counterNum = document.getElementById('generation-counter-num');
    const titleText = document.getElementById('generation-title-text');
    const progressBar = document.getElementById('generation-progress-bar-container');

    if (bannerContainer) {
        bannerContainer.classList.remove('hidden', 'opacity-0', 'scale-95');
    }
    if (statusText) statusText.textContent = initialMessage || t('gen_phrase_1');
    if (counterNum) counterNum.textContent = '0';
    if (titleText) titleText.textContent = t('gemini_generating_deck_title');
    if (progressBar) progressBar.classList.remove('hidden');

    // Cycle status phrases periodically while waiting for cards
    let phraseIdx = 0;
    if (generationStatusInterval) clearInterval(generationStatusInterval);
    generationStatusInterval = setInterval(() => {
        if (!isGeneratingCards) {
            clearInterval(generationStatusInterval);
            return;
        }
        if (deckCards.length === 0 && statusText) {
            const phrases = getGenerationStatusPhrases();
            phraseIdx = (phraseIdx + 1) % phrases.length;
            statusText.textContent = phrases[phraseIdx];
        }
    }, 3200);

    renderCardsList(true);
}

function updateGeneratingProgress(count) {
    const counterNum = document.getElementById('generation-counter-num');
    const statusText = document.getElementById('generation-status-text');
    if (counterNum) counterNum.textContent = count;
    if (statusText) {
        if (count < 10) {
            statusText.textContent = t('identifying_key_concepts_status', { count });
        } else if (count < 25) {
            statusText.textContent = t('gemini_deepening_status', { count });
        } else if (count < 50) {
            statusText.textContent = t('building_questions_options_status', { count });
        } else {
            statusText.textContent = t('gemini_finalizing_status', { count });
        }
    }
}

function finishGeneratingAnimation(success = true, count = 0) {
    isGeneratingCards = false;
    if (generationStatusInterval) {
        clearInterval(generationStatusInterval);
        generationStatusInterval = null;
    }
    // Deck count badge stays steady without pulsing (L165)

    if (success && count > 0) {
        syncCurrentDeckToSlotAndCloud();
        window.dispatchEvent(new CustomEvent('flashcardsDeckGenerationDone', { detail: { success, count } }));
    } else {
        window.dispatchEvent(new CustomEvent('flashcardsDeckGenerationDone', { detail: { success: false, count: 0 } }));
    }

    const bannerContainer = document.getElementById('generation-banner-container');
    const titleText = document.getElementById('generation-title-text');
    const statusText = document.getElementById('generation-status-text');
    const counterBadge = document.getElementById('generation-counter-badge');
    const progressBar = document.getElementById('generation-progress-bar-container');

    if (progressBar) progressBar.classList.add('hidden');

    if (success && count > 0) {
        if (titleText) titleText.textContent = t('flashcards_generated_success');
        if (statusText) statusText.textContent = t('cards_ready_status', { count });
        if (counterBadge) {
            counterBadge.className = "text-xs font-semibold text-green-700 bg-gradient-to-b from-green-50 to-green-100/80 px-3 py-1 rounded-full border border-green-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.7)]";
            counterBadge.textContent = `${count} ${count === 1 ? t('card_unit_singular') : t('cards_unit')}`;
        }

        setTimeout(() => {
            if (bannerContainer && !isGeneratingCards) {
                bannerContainer.classList.add('opacity-0', 'scale-95');
                setTimeout(() => {
                    bannerContainer.classList.add('hidden');
                    bannerContainer.classList.remove('opacity-0', 'scale-95');
                }, 400);
            }
        }, 4000);
    } else {
        if (titleText) titleText.textContent = t('generation_incomplete_title');
        if (statusText) statusText.textContent = t('generation_failed_desc');
    }
}

// --- DYNAMIC BORDER RADIUS FOR CARDS LIST (M3 CONNECTED DECK) ---
// Configures first, mid, last, or single shapes based on contiguous card groups
function updateCardsBorderRadius() {
    if (!cardsList) return;
    const children = Array.from(cardsList.children);
    let currentGroup = [];

    function applyGroupRadii(group) {
        if (group.length === 0) return;
        if (group.length === 1) {
            group[0].classList.remove('m3-card-shape-first', 'm3-card-shape-mid', 'm3-card-shape-last');
            group[0].classList.add('m3-card-shape-single');
        } else {
            group.forEach((cardEl, idx) => {
                cardEl.classList.remove('m3-card-shape-single', 'm3-card-shape-first', 'm3-card-shape-mid', 'm3-card-shape-last');
                if (idx === 0) {
                    cardEl.classList.add('m3-card-shape-first');
                } else if (idx === group.length - 1) {
                    cardEl.classList.add('m3-card-shape-last');
                } else {
                    cardEl.classList.add('m3-card-shape-mid');
                }
            });
        }
    }

    children.forEach(child => {
        if (child.classList && child.classList.contains('flashcard-item')) {
            currentGroup.push(child);
        } else if (child.classList && child.classList.contains('deck-divisor-item')) {
            applyGroupRadii(currentGroup);
            currentGroup = [];
        }
    });
    applyGroupRadii(currentGroup);
}

// --- APPEND NEW CARD WITH PHYSICAL ELASTIC COLLISION & AUTO-SCROLL ---
// Card enters from below, strikes previous card with elastic shock and damping, view scrolls down
function appendNewCardWithElasticCollision(cardItem) {
    deckCards.push(cardItem);
    const playableCount = deckCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note').length;
    deckSizeBadge.textContent = playableCount;

    // Clean up skeleton or empty state if present
    const skeleton = document.getElementById('cards-skeleton-loader');
    if (skeleton) skeleton.remove();
    const emptyState = cardsList.querySelector('.text-center');
    if (emptyState) emptyState.remove();

    // Identify previous last card element before appending
    const prevLastEl = cardsList.lastElementChild;

    const newIndex = deckCards.length - 1;
    let newEl;
    if (cardItem.type === 'divisor' || cardItem.type === 'divider' || cardItem.type === 'note') {
        newEl = createDivisorElement(cardItem, newIndex);
    } else {
        newEl = createCardElement(cardItem, newIndex);
    }

    // Set entrance animation class (entering from bottom with overshoot)
    newEl.classList.remove('card-enter-anim');
    newEl.classList.add('m3-card-elastic-in');
    newEl.addEventListener('animationend', () => {
        newEl.classList.remove('m3-card-elastic-in');
    }, { once: true });

    cardsList.appendChild(newEl);

    // If there was an existing card directly above, deliver elastic collision shock!
    if (prevLastEl) {
        prevLastEl.classList.remove('m3-card-elastic-collision-hit', 'm3-card-elastic-in');
        void prevLastEl.offsetWidth; // Force reflow to guarantee CSS keyframe plays
        prevLastEl.classList.add('m3-card-elastic-collision-hit');
        prevLastEl.addEventListener('animationend', () => {
            prevLastEl.classList.remove('m3-card-elastic-collision-hit');
        }, { once: true });
    }

    // Recalculate dynamic border radius so first, mid, and last shapes morph seamlessly
    updateCardsBorderRadius();
    mountChartsInContainer(cardsList);
    syncCurrentDeckToSlotAndCloud();

    // Smoothly scroll down so the user clearly sees the physical collision and damping unfold
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const scrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

    requestAnimationFrame(() => {
        cardsList.scrollTo({
            top: cardsList.scrollHeight,
            behavior: scrollBehavior
        });
        newEl.scrollIntoView({
            behavior: scrollBehavior,
            block: 'nearest'
        });
    });

    return newEl;
}

// --- RENDER CARDS LIST IN EDITOR VIEW ---
function renderCardsList(fullReRender = false, preserveScroll = true) {
    const playableCount = deckCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note').length;
    deckSizeBadge.textContent = playableCount;

    if (deckCards.length === 0) {
        if (isGeneratingCards) {
            cardsList.innerHTML = `
                <div id="cards-skeleton-loader" class="flex flex-col gap-3">
                    <div class="bg-white border border-gray-200/80 p-4 rounded-xl shadow-sm relative overflow-hidden flex flex-col gap-3 animate-pulse">
                        <div class="flex justify-between items-center">
                            <div class="h-3 w-20 bg-gray-200 rounded-md"></div>
                            <div class="h-4 w-16 bg-purple-100 rounded"></div>
                        </div>
                        <div class="space-y-2">
                            <div class="h-4 bg-gray-200 rounded-md w-5/6"></div>
                            <div class="h-4 bg-gray-100 rounded-md w-3/5"></div>
                        </div>
                        <div class="h-4 bg-green-100 rounded-md w-2/5 mt-1"></div>
                    </div>
                    <div class="bg-white border border-gray-200/80 p-4 rounded-xl shadow-sm relative overflow-hidden flex flex-col gap-3 animate-pulse opacity-75">
                        <div class="flex justify-between items-center">
                            <div class="h-3 w-20 bg-gray-200 rounded-md"></div>
                            <div class="h-4 w-24 bg-blue-100 rounded"></div>
                        </div>
                        <div class="space-y-2">
                            <div class="h-4 bg-gray-200 rounded-md w-11/12"></div>
                            <div class="h-4 bg-gray-100 rounded-md w-2/3"></div>
                        </div>
                        <div class="h-4 bg-green-100 rounded-md w-1/3 mt-1"></div>
                    </div>
                    <div class="bg-white border border-gray-200/80 p-4 rounded-xl shadow-sm relative overflow-hidden flex flex-col gap-3 animate-pulse opacity-50">
                        <div class="flex justify-between items-center">
                            <div class="h-3 w-20 bg-gray-200 rounded-md"></div>
                            <div class="h-4 w-20 bg-indigo-100 rounded"></div>
                        </div>
                        <div class="space-y-2">
                            <div class="h-4 bg-gray-200 rounded-md w-4/5"></div>
                            <div class="h-4 bg-gray-100 rounded-md w-1/2"></div>
                        </div>
                        <div class="h-4 bg-green-100 rounded-md w-1/4 mt-1"></div>
                    </div>
                </div>
            `;
            return;
        } else {
            cardsList.innerHTML = `
                <div class="text-center py-12 text-gray-400">
                    <svg class="w-12 h-12 mx-auto mb-3 opacity-40" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
                    <p class="font-medium text-sm">${t('no_cards_in_deck_yet')}</p>
                    <p class="text-xs mt-1">${t('create_card_or_ask_ai_hint')}</p>
                </div>
            `;
            return;
        }
    }

    // Clean up skeleton or empty state if present
    const skeleton = document.getElementById('cards-skeleton-loader');
    if (skeleton) skeleton.remove();
    const emptyState = cardsList.querySelector('.text-center');
    if (emptyState) emptyState.remove();

    // Capture current scroll positions before DOM changes
    const prevScrollTop = cardsList ? cardsList.scrollTop : 0;
    const prevWindowY = window.scrollY || document.documentElement.scrollTop || 0;

    if (fullReRender) {
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < deckCards.length; i++) {
            const item = deckCards[i];
            let el;
            if (item.type === 'divisor' || item.type === 'divider' || item.type === 'note') {
                el = createDivisorElement(item, i, false);
            } else {
                el = createCardElement(item, i, false);
            }
            fragment.appendChild(el);
        }
        if (typeof cardsList.replaceChildren === 'function') {
            cardsList.replaceChildren(fragment);
        } else {
            cardsList.innerHTML = '';
            cardsList.appendChild(fragment);
        }
    } else {
        const currentCount = cardsList.children.length;
        for (let i = currentCount; i < deckCards.length; i++) {
            const item = deckCards[i];
            let el;
            if (item.type === 'divisor' || item.type === 'divider' || item.type === 'note') {
                el = createDivisorElement(item, i, true);
            } else {
                el = createCardElement(item, i, true);
            }
            cardsList.appendChild(el);
        }
    }

    updateCardsBorderRadius();
    mountChartsInContainer(cardsList);

    if (preserveScroll && fullReRender) {
        if (cardsList) cardsList.scrollTop = prevScrollTop;
        window.scrollTo({ top: prevWindowY, behavior: 'instant' });
        requestAnimationFrame(() => {
            if (cardsList) {
                cardsList.scrollTop = prevScrollTop;
            }
            window.scrollTo({ top: prevWindowY, behavior: 'instant' });
        });
    }
}

function removeDeckItemInPlace(itemEl) {
    if (!itemEl) return;
    const idx = Number(itemEl.dataset.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= deckCards.length) return;

    const prevScrollTop = cardsList ? cardsList.scrollTop : 0;
    const prevWindowY = window.scrollY || document.documentElement.scrollTop || 0;

    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    deckCards.splice(idx, 1);

    if (deckCards.length === 0 || !cardsList) {
        renderCardsList(true);
        syncCurrentDeckToSlotAndCloud();
        return;
    }

    itemEl.remove();

    const playableCount = deckCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note').length;
    deckSizeBadge.textContent = playableCount;

    const children = Array.from(cardsList.children);
    for (let i = idx; i < children.length; i++) {
        const child = children[i];
        child.dataset.index = String(i);
        const numBadge = child.querySelector('.deck-card-num-badge');
        if (numBadge) {
            numBadge.textContent = `#${i + 1}`;
        }
    }

    updateCardsBorderRadius();
    mountChartsInContainer(cardsList);
    syncCurrentDeckToSlotAndCloud();

    cardsList.scrollTop = prevScrollTop;
    window.scrollTo({ top: prevWindowY, behavior: 'instant' });
    requestAnimationFrame(() => {
        if (cardsList) cardsList.scrollTop = prevScrollTop;
        window.scrollTo({ top: prevWindowY, behavior: 'instant' });
    });
}

function createDivisorElement(divisor, index, withAnimation = true) {
    const divisorEl = document.createElement('div');
    const animClass = withAnimation ? ' card-enter-anim' : '';
    divisorEl.className = "py-2 px-1 flex items-center gap-3 relative group transition select-none deck-divisor-item" + animClass;
    divisorEl.dataset.index = index;

    const leftLine = document.createElement('div');
    leftLine.className = "h-px bg-gray-300 flex-grow";

    const textSpan = document.createElement('div');
    textSpan.className = "flex items-center gap-1.5 px-3 py-1 bg-gray-100 rounded-lg border border-gray-200 text-xs sm:text-sm font-semibold text-gray-600 shadow-sm max-w-[85%]";

    const hashTag = document.createElement('span');
    hashTag.className = "text-blue-500 font-mono font-bold text-xs select-none";
    hashTag.textContent = "#";

    const labelSpan = document.createElement('span');
    labelSpan.className = "truncate";
    labelSpan.textContent = divisor.text || divisor.description || t('comment_divisor_default');
    labelSpan.title = divisor.text || divisor.description || '';

    textSpan.appendChild(hashTag);
    textSpan.appendChild(labelSpan);

    const rightLine = document.createElement('div');
    rightLine.className = "h-px bg-gray-300 flex-grow";

    // Action buttons on hover (edit & delete)
    const actionsDiv = document.createElement('div');
    actionsDiv.className = "flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity ml-1 flex-shrink-0";

    const editBtn = document.createElement('button');
    editBtn.type = "button";
    editBtn.className = "p-1.5 bg-blue-100 hover:bg-blue-200 text-blue-600 rounded-lg transition";
    editBtn.title = t('edit_comment_title');
    editBtn.innerHTML = `<img src="../assets/img/edit.svg" class="w-3.5 h-3.5" alt="${t('edit')}">`;
    editBtn.onclick = async (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        const currentScroll = cardsList ? cardsList.scrollTop : 0;
        const currentWindowY = window.scrollY || document.documentElement.scrollTop || 0;
        const currentText = divisor.text || divisor.description || '';
        const newText = await appPrompt(t('edit_comment_prompt'), currentText);
        if (newText !== null && newText.trim() !== '') {
            if (document.activeElement && typeof document.activeElement.blur === 'function') {
                document.activeElement.blur();
            }
            divisor.text = newText.trim();
            divisor.description = newText.trim();
            renderCardsList(true);
            syncCurrentDeckToSlotAndCloud();
            if (cardsList) cardsList.scrollTop = currentScroll;
            window.scrollTo({ top: currentWindowY, behavior: 'instant' });
            requestAnimationFrame(() => {
                if (cardsList) cardsList.scrollTop = currentScroll;
                window.scrollTo({ top: currentWindowY, behavior: 'instant' });
            });
        }
    };

    const delBtn = document.createElement('button');
    delBtn.type = "button";
    delBtn.className = "p-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-lg transition";
    delBtn.title = t('delete_comment_title');
    delBtn.innerHTML = `<img src="../assets/img/delete.svg" class="w-3.5 h-3.5" alt="${t('delete')}">`;
    delBtn.onclick = (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        removeDeckItemInPlace(divisorEl);
    };

    actionsDiv.appendChild(editBtn);
    actionsDiv.appendChild(delBtn);

    divisorEl.appendChild(leftLine);
    divisorEl.appendChild(textSpan);
    divisorEl.appendChild(rightLine);
    divisorEl.appendChild(actionsDiv);

    return divisorEl;
}

function createCardElement(card, index, withAnimation = true) {
    const cardEl = document.createElement('div');
    const animClass = withAnimation ? ' card-enter-anim' : '';
    cardEl.className = "bg-white border border-gray-200 p-4 relative group shadow-sm flex flex-col gap-2 transition flashcard-item" + animClass;
    cardEl.dataset.index = index;

    const topRightMeta = document.createElement('div');
    topRightMeta.className = "absolute top-3 right-3 flex items-center gap-1.5";

    const typeBadge = document.createElement('span');
    typeBadge.className = "text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded";

    const cardNumBadge = document.createElement('span');
    cardNumBadge.className = "deck-card-num-badge text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200/80 select-none";
    cardNumBadge.textContent = `#${index + 1}`;

    if (card.type === 'anki') {
        typeBadge.className += " bg-indigo-100 text-indigo-800";
        typeBadge.textContent = t('card_type_anki');
    } else if (card.type === 'multiple_choice') {
        typeBadge.className += " bg-cyan-100 text-cyan-800";
        typeBadge.textContent = t('card_type_mc');
    } else if (card.type === 'select_all') {
        typeBadge.className += " bg-violet-100 text-violet-800 flex items-center gap-1";
        const correctCount = Array.isArray(card.correctOptionIndices) ? card.correctOptionIndices.length : 1;
        typeBadge.innerHTML = `<span class="material-symbols-rounded text-xs text-violet-700">checklist</span> <span>${t('card_type_select_all_short')} (${correctCount}/${(card.options || []).length})</span>`;
    } else if (card.type === 'open_double') {
        typeBadge.className += " bg-amber-100 text-amber-800";
        typeBadge.textContent = t('card_type_open_double');
    } else if (card.type === 'fill') {
        typeBadge.className += " bg-teal-100 text-teal-800";
        const count = Array.isArray(card.answers) && card.answers.length > 0 ? card.answers.length : (card.answer ? card.answer.split(';').length : 1);
        typeBadge.textContent = `${t('card_type_fill')} (${count})`;
    } else if (card.type === 'image_arrows') {
        typeBadge.className += " bg-emerald-100 text-emerald-800";
        const count = Array.isArray(card.imageArrows) ? card.imageArrows.length : 0;
        typeBadge.textContent = `${t('card_type_image_arrows')} (${count})`;
    } else if (card.type === 'flowchart') {
        typeBadge.className += " bg-sky-100 text-sky-800 flex items-center gap-1";
        const count = Array.isArray(card.nodes) ? card.nodes.length : 0;
        typeBadge.innerHTML = `<span class="material-symbols-rounded text-xs text-sky-700">account_tree</span> <span>${t('card_type_flowchart')} (${count})</span>`;
    } else if (card.type === 'voice') {
        typeBadge.className += " bg-purple-100 text-purple-800 border border-purple-200 flex items-center gap-1";
        typeBadge.innerHTML = `<span class="material-symbols-rounded text-xs text-purple-700">record_voice_over</span> <span>${t('card_type_voice')}</span>`;
    } else {
        typeBadge.className += " bg-blue-100 text-blue-800";
        typeBadge.textContent = t('card_type_open');
    }
    topRightMeta.appendChild(typeBadge);
    topRightMeta.appendChild(cardNumBadge);
    cardEl.appendChild(topRightMeta);

    const descLabel = card.type === 'anki' ? `${t('front_label')}:` : (card.type === 'fill' ? `${t('phrase_label')}:` : (card.type === 'voice' ? `${t('question_concept_label')}:` : `${t('question_label')}:`));
    let descContent = card.description || t('no_text_placeholder');
    if (card.type === 'anki') {
        descContent = `<div class="anki-markdown-content text-gray-800 mt-0.5">${renderMathAndMarkdown(descContent)}</div>`;
    } else if (card.type === 'fill') {
        const blankRegex = /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/g;
        let blankIndex = 0;
        const escaped = escapeHtml(descContent);
        const highlighted = escaped.replace(blankRegex, () => {
            blankIndex++;
            return `<span class="inline-flex items-center px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 font-mono text-xs font-bold border border-teal-300">[${blankIndex}]</span>`;
        });
        descContent = `<span class="text-gray-800">${highlighted}</span>`;
    } else {
        descContent = `<span class="text-gray-800">${renderMathAndMarkdown(descContent)}</span>`;
    }
    const descStr = `<strong>${descLabel}</strong> ${descContent}`;
    let ansStr = `<strong>${t('answer_label')}:</strong> <span class="text-green-600">${escapeHtml(card.answer || '')}</span>`;

    if (card.type === 'open_double') {
        ansStr += `<br><strong>${t('second_answer_label')}:</strong> <span class="text-green-600">${escapeHtml(card.answer2 || '')}</span>`;
    } else if (card.type === 'multiple_choice') {
        const optsList = (card.options || []).map(opt => {
            const isCorrect = opt === card.answer;
            return isCorrect ? `<strong class="text-green-600">✓ ${escapeHtml(opt)}</strong>` : escapeHtml(opt);
        }).join(' | ');
        ansStr = `<span class="text-xs text-gray-500">${t('options_label')}: ${optsList}</span>`;
    } else if (card.type === 'select_all') {
        const correctSet = new Set(Array.isArray(card.correctOptionIndices) ? card.correctOptionIndices : []);
        const optsList = (card.options || []).map((opt, idx) => {
            const isCorrect = correctSet.has(idx);
            return isCorrect ? `<strong class="text-green-600">☑ ${escapeHtml(opt)}</strong>` : `<span class="text-gray-400">☐ ${escapeHtml(opt)}</span>`;
        }).join(' | ');
        ansStr = `<span class="text-xs text-gray-500">${t('options_label')}: ${optsList}</span>`;
    } else if (card.type === 'anki') {
        const renderedAns = renderMathAndMarkdown(card.answer || '');
        ansStr = `<strong>${t('back_label')}:</strong> <div class="anki-markdown-content text-indigo-600 mt-1">${renderedAns}</div>`;
    } else if (card.type === 'voice') {
        const renderedAns = renderMathAndMarkdown(card.answer || '');
        ansStr = `<strong>${t('voice_reference_answer')}:</strong> <div class="text-blue-900 bg-blue-50/70 p-2.5 rounded-xl border border-blue-100 text-xs mt-1 leading-relaxed">${renderedAns}</div>`;
    } else if (card.type === 'fill') {
        const answers = Array.isArray(card.answers) && card.answers.length > 0 
            ? card.answers 
            : (card.answer ? card.answer.split(';').map(a => a.trim()).filter(Boolean) : []);
        if (answers.length > 0) {
            const badges = answers.map((a, i) => `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-teal-700 text-xs font-semibold"><span class="text-teal-500 font-mono text-[10px]">${i + 1}:</span> ${escapeHtml(a)}</span>`).join(' ');
            ansStr = `<strong>${t('blanks_label')}:</strong> <div class="inline-flex flex-wrap gap-1 mt-1">${badges}</div>`;
        } else {
            ansStr = `<strong>${t('blanks_label')}:</strong> <span class="text-yellow-600 text-xs">${t('no_answer_defined')}</span>`;
        }
    } else if (card.type === 'image_arrows') {
        const arrows = Array.isArray(card.imageArrows) ? card.imageArrows : [];
        if (arrows.length > 0) {
            const badges = arrows.map((a, i) => {
                const theme = getArrowColorTheme(a.color || '#3b82f7');
                return `<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg text-xs font-semibold" style="background-color: ${theme.bg}; border: 1px solid ${theme.border}; color: ${theme.textColor};"><span class="w-4 h-4 rounded-full flex items-center justify-center font-black text-[10px]" style="background-color: ${theme.badgeBg}; color: ${theme.badgeText};">${i + 1}</span> ${escapeHtml(a.label || t('no_answer_defined'))}</span>`;
            }).join(' ');
            ansStr = `<strong>${t('image_arrows_labels_title')}:</strong> <div class="inline-flex flex-wrap gap-1.5 mt-1">${badges}</div>`;
        } else {
            ansStr = `<strong>${t('image_arrows_labels_title')}:</strong> <span class="text-yellow-600 text-xs">${t('no_answer_defined')}</span>`;
        }
    } else if (card.type === 'flowchart') {
        const nodes = Array.isArray(card.nodes) ? card.nodes : [];
        if (nodes.length > 0) {
            const numById = new Map(nodes.map((n, i) => [n.id, i + 1]));
            const flowBadges = nodes.map((n, i) => {
                const targets = (n.next || []).map(tid => numById.get(tid)).filter(Boolean);
                const targetSuffix = targets.length > 0 ? ` <span class="text-[#3b82f7] font-mono text-[10px]">→ ${targets.join(',')}</span>` : '';
                return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 border border-sky-200 text-sky-900 text-xs font-medium"><span class="text-[#3b82f7] font-bold font-mono text-[10px]">${i + 1}.</span> ${escapeHtml(formatFlowchartNodeForEditor(n))}${targetSuffix}</span>`;
            }).join(' ');
            ansStr = `<strong>${t('flowchart_steps_count', { count: nodes.length })}:</strong> <div class="inline-flex flex-wrap gap-1.5 mt-1">${flowBadges}</div>`;
        } else {
            ansStr = `<strong>${t('card_type_flowchart')}:</strong> <span class="text-yellow-600 text-xs">${t('no_answer_defined')}</span>`;
        }
    }

    const textCont = document.createElement('div');
    textCont.innerHTML = `<div class="mb-2 text-sm mt-3 pr-28">${descStr}</div><div class="text-sm">${ansStr}</div>`;
    cardEl.appendChild(textCont);

    // Question Image
    const safeCardImg = sanitizeImageUrl(card.image);
    if (safeCardImg) {
        const imgDiv = document.createElement('div');
        imgDiv.className = "w-full max-h-32 overflow-hidden rounded-lg border border-gray-200 bg-gray-50 flex items-center justify-center p-1 mt-1";
        renderAnnotatedImage({
            container: imgDiv,
            imageUrl: safeCardImg,
            crop: card.imageCrop,
            arrows: card.imageArrows,
            showNumbers: card.type === 'image_arrows',
            alt: t('card_image') || 'Imagem',
            maxHClass: 'max-h-28'
        });
        cardEl.appendChild(imgDiv);
    }

    // Answer Image (Anki)
    const safeAnsImg = sanitizeImageUrl(card.answerImage);
    if (safeAnsImg) {
        const ansImgDiv = document.createElement('div');
        ansImgDiv.className = "w-full max-h-32 overflow-hidden rounded-lg border border-indigo-200 bg-indigo-50/50 flex items-center justify-center p-1 mt-1";
        renderAnnotatedImage({
            container: ansImgDiv,
            imageUrl: safeAnsImg,
            crop: card.answerImageCrop,
            arrows: card.answerImageArrows,
            alt: t('answer_image') || 'Imagem Resposta',
            maxHClass: 'max-h-28'
        });
        cardEl.appendChild(ansImgDiv);
    }

    // Action buttons
    const actionsDiv = document.createElement('div');
    actionsDiv.className = "absolute bottom-3 right-3 flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity";

    const editBtn = document.createElement('button');
    editBtn.type = "button";
    editBtn.className = "p-1.5 bg-blue-100 hover:bg-blue-200 text-[#3b82f7] rounded-lg flex items-center justify-center cursor-pointer transition";
    editBtn.title = t('edit');
    editBtn.innerHTML = `<span class="material-symbols-rounded text-base leading-none select-none">edit</span>`;
    editBtn.onclick = (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        const currentIdx = Number(cardEl.dataset.index);
        if (Number.isInteger(currentIdx)) {
            openInlineEditModal(currentIdx);
        }
    };

    const delBtn = document.createElement('button');
    delBtn.type = "button";
    delBtn.className = "p-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-lg flex items-center justify-center cursor-pointer transition";
    delBtn.title = t('delete');
    delBtn.innerHTML = `<span class="material-symbols-rounded text-base leading-none select-none">delete</span>`;
    delBtn.onclick = async (e) => {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        if (await appConfirm(t('confirm_delete_card'), { variant: 'danger' })) {
            removeDeckItemInPlace(cardEl);
        }
    };

    actionsDiv.appendChild(editBtn);
    actionsDiv.appendChild(delBtn);
    cardEl.appendChild(actionsDiv);

    return cardEl;
}

addCardBtn.addEventListener('click', () => {
    switchSidebarTab('creator');
    creatorQuestion.focus();
});

// --- INLINE EDIT MODAL (FOR ALL TYPES) ---
function applyInlineEditTypeVisibility(cardType, card = null) {
    editCardAns1Group.classList.toggle('hidden', cardType === 'anki' || cardType === 'multiple_choice' || cardType === 'select_all' || cardType === 'fill' || cardType === 'image_arrows' || cardType === 'voice' || cardType === 'flowchart');
    editCardAns2Group.classList.toggle('hidden', cardType !== 'open_double');
    if (editCardFillGroup) editCardFillGroup.classList.toggle('hidden', cardType !== 'fill');
    editCardAnkiGroup.classList.toggle('hidden', cardType !== 'anki');
    if (editCardVoiceGroup) editCardVoiceGroup.classList.toggle('hidden', cardType !== 'voice');
    editCardMcGroup.classList.toggle('hidden', cardType !== 'multiple_choice' && cardType !== 'select_all');
    inlineEditAnsImageGroup.classList.toggle('hidden', cardType !== 'anki');
    if (inlineEditImageArrowsGroup) inlineEditImageArrowsGroup.classList.toggle('hidden', cardType !== 'image_arrows');
    if (editCardFlowchartGroup) editCardFlowchartGroup.classList.toggle('hidden', cardType !== 'flowchart');

    if (cardType === 'open') {
        editCardAns1Label.textContent = t('main_answer_label');
        if (card) editCardAns1.value = card.answer || '';
    } else if (cardType === 'open_double') {
        editCardAns1Label.textContent = t('answer_1_label');
        if (card) {
            editCardAns1.value = card.answer || '';
            editCardAns2.value = card.answer2 || '';
        }
    } else if (cardType === 'anki') {
        if (card) {
            editCardAnkiAnswer.value = card.answer || '';
            setEditCardAnkiDefaultResponse(card.defaultResponse || 'traditional');
        }
    } else if (cardType === 'voice') {
        if (card && editCardVoiceAnswer) editCardVoiceAnswer.value = card.answer || '';
    } else if (cardType === 'multiple_choice') {
        const existingOpts = card && Array.isArray(card.options) && card.options.length >= 2
            ? card.options
            : [editCardAns1.value.trim() || card?.answer || '', '', '', ''];
        renderInlineEditMcOptions(existingOpts, card?.answer || existingOpts[0] || '', { multiSelect: false });
    } else if (cardType === 'select_all') {
        const existingOpts = card && Array.isArray(card.options) && card.options.length >= 2
            ? card.options
            : [editCardAns1.value.trim() || card?.answer || '', '', '', ''];
        renderInlineEditMcOptions(existingOpts, card?.answer || '', {
            multiSelect: true,
            correctIndices: card?.correctOptionIndices
        });
    } else if (cardType === 'fill') {
        if (editCardFillAnswer) {
            const answers = card && Array.isArray(card.answers) && card.answers.length > 0
                ? card.answers.join('; ')
                : (card?.answer || editCardAns1.value.trim() || '');
            editCardFillAnswer.value = answers;
        }
    } else if (cardType === 'image_arrows') {
        renderInlineEditArrowsInputs(card ? (card.imageArrows || []) : pendingInlineEditQImageArrows);
    } else if (cardType === 'flowchart') {
        inlineEditFlowchartEditor.setNodes(card && Array.isArray(card.nodes) ? card.nodes : []);
    }
}

editCardType?.addEventListener('change', () => {
    const idx = parseInt(editCardIndex.value, 10);
    const card = Number.isInteger(idx) ? deckCards[idx] : null;
    applyInlineEditTypeVisibility(editCardType.value, card);
    updateInlineEditQImagePreviewUI();
});

function openInlineEditModal(index) {
    const card = deckCards[index];
    if (!card) return;

    // Save scroll state before opening modal
    inlineEditSavedScrollTop = cardsList ? cardsList.scrollTop : 0;
    inlineEditSavedWindowY = window.scrollY || document.documentElement.scrollTop || 0;

    editCardIndex.value = index;
    const cardType = card.type || 'open';
    const voiceOpt = editCardType?.querySelector('option[value="voice"]');
    if (voiceOpt) voiceOpt.hidden = (cardType !== 'voice');
    editCardType.value = cardType;
    editCardDesc.value = card.description || '';

    applyInlineEditTypeVisibility(cardType, card);

    // Field values populated by applyInlineEditTypeVisibility(cardType, card)

    pendingInlineEditQImage = sanitizeImageUrl(card.image || '');
    pendingInlineEditQImageCrop = card.imageCrop ? { ...card.imageCrop } : null;
    pendingInlineEditQImageArrows = Array.isArray(card.imageArrows) ? JSON.parse(JSON.stringify(card.imageArrows)) : [];
    inlineEditImageUrl.value = pendingInlineEditQImage;
    updateInlineEditQImagePreviewUI();

    pendingInlineEditAnsImage = sanitizeImageUrl(card.answerImage || '');
    pendingInlineEditAnsImageCrop = card.answerImageCrop ? { ...card.answerImageCrop } : null;
    pendingInlineEditAnsImageArrows = Array.isArray(card.answerImageArrows) ? JSON.parse(JSON.stringify(card.answerImageArrows)) : [];
    inlineEditAnsImageUrl.value = pendingInlineEditAnsImage;
    updateInlineEditAnsImagePreviewUI();

    openModalWithMotion(inlineEditModal);
}

let inlineEditMcIsMultiSelect = false;
function renderInlineEditMcOptions(options, correctAnswer, { multiSelect = false, correctIndices = null } = {}) {
    inlineEditMcIsMultiSelect = Boolean(multiSelect);
    editCardMcList.innerHTML = '';
    const correctSet = new Set();
    if (multiSelect) {
        if (Array.isArray(correctIndices)) {
            correctIndices.forEach(idx => {
                if (Number.isInteger(idx) && idx >= 0 && idx < options.length) correctSet.add(idx);
            });
        } else if (typeof correctAnswer === 'string' && correctAnswer.trim()) {
            const parts = new Set(correctAnswer.split(';').map(s => s.trim().toLowerCase()).filter(Boolean));
            options.forEach((opt, idx) => {
                if (parts.has(String(opt || '').trim().toLowerCase())) correctSet.add(idx);
            });
        }
    }
    const maxOpts = multiSelect ? 8 : 6;

    options.forEach((optText, i) => {
        const isCorrect = multiSelect ? correctSet.has(i) : (optText === correctAnswer);
        const row = document.createElement('div');
        row.className = "flex items-center gap-2";

        const selector = document.createElement('input');
        selector.type = multiSelect ? 'checkbox' : 'radio';
        selector.name = 'inline-edit-mc-correct';
        selector.value = String(i);
        if (isCorrect) selector.checked = true;
        selector.className = 'w-4 h-4 text-blue-600 focus:ring-blue-500 cursor-pointer';

        const textInput = document.createElement('input');
        textInput.type = 'text';
        textInput.className = 'inline-edit-mc-opt-val flex-1 p-2 bg-gray-50 border border-gray-300 rounded-lg text-sm';
        textInput.value = optText || '';

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'inline-edit-remove-opt-btn p-1 text-gray-400 hover:text-red-500 transition';
        removeBtn.innerHTML = '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>';

        removeBtn.addEventListener('click', () => {
            const currentVals = Array.from(document.querySelectorAll('.inline-edit-mc-opt-val')).map(inp => inp.value);
            if (currentVals.length <= 2) {
                appAlert(t('alert_mc_min_options'), { variant: 'warning' });
                return;
            }
            const checkedIndices = Array.from(document.querySelectorAll('input[name="inline-edit-mc-correct"]:checked'))
                .map(el => parseInt(el.value, 10))
                .filter(idx => idx !== i)
                .map(idx => (idx > i ? idx - 1 : idx));
            currentVals.splice(i, 1);
            renderInlineEditMcOptions(currentVals, correctAnswer, { multiSelect: inlineEditMcIsMultiSelect, correctIndices: checkedIndices });
        });

        row.append(selector, textInput, removeBtn);
        editCardMcList.appendChild(row);
    });

    editCardAddMcOptBtn.classList.toggle('hidden', options.length >= maxOpts);
}

editCardAddMcOptBtn.addEventListener('click', () => {
    const currentVals = Array.from(document.querySelectorAll('.inline-edit-mc-opt-val')).map(inp => inp.value);
    const maxOpts = inlineEditMcIsMultiSelect ? 8 : 6;
    if (currentVals.length >= maxOpts) return;
    currentVals.push("");
    if (inlineEditMcIsMultiSelect) {
        const checkedIndices = Array.from(document.querySelectorAll('input[name="inline-edit-mc-correct"]:checked'))
            .map(el => parseInt(el.value, 10));
        renderInlineEditMcOptions(currentVals, "", { multiSelect: true, correctIndices: checkedIndices });
    } else {
        const checkedRadio = document.querySelector('input[name="inline-edit-mc-correct"]:checked');
        const correctIdx = checkedRadio ? parseInt(checkedRadio.value, 10) : 0;
        const curCorrect = currentVals[correctIdx] || "";
        renderInlineEditMcOptions(currentVals, curCorrect);
    }
});

// Inline Edit Image Arrows Handlers
function renderInlineEditArrowsInputs(arrows = []) {
    if (!inlineEditArrowsInputsList) return;
    inlineEditArrowsInputsList.innerHTML = '';
    const count = Array.isArray(arrows) ? arrows.length : 0;
    if (inlineEditArrowsCountBadge) inlineEditArrowsCountBadge.textContent = String(count);

    if (count === 0) {
        if (inlineEditArrowsEmptyMsg) inlineEditArrowsEmptyMsg.classList.remove('hidden');
        return;
    }
    if (inlineEditArrowsEmptyMsg) inlineEditArrowsEmptyMsg.classList.add('hidden');

    arrows.forEach((arrow, i) => {
        const theme = getArrowColorTheme(arrow.color);
        const row = document.createElement('div');
        row.className = "flex items-center gap-2 p-2 rounded-xl transition border shadow-2xs";
        row.style.backgroundColor = theme.bg;
        row.style.borderColor = theme.border;
        row.id = `inline-edit-arrow-row-${i}`;

        const badge = document.createElement('div');
        badge.className = "w-6 h-6 rounded-full flex items-center justify-center font-black text-xs flex-shrink-0 shadow-xs select-none";
        badge.style.backgroundColor = theme.badgeBg;
        badge.style.color = theme.badgeText;
        badge.textContent = String(i + 1);

        const input = document.createElement('input');
        input.type = 'text';
        input.id = `inline-edit-arrow-input-${i}`;
        input.className = 'inline-edit-arrow-val flex-1 px-3 py-1.5 bg-white/95 border rounded-lg text-sm font-medium outline-none transition focus:ring-2';
        input.style.borderColor = theme.border;
        input.style.color = '#1e293b';
        input.placeholder = t('structure_placeholder', { num: i + 1 }) || `Nome da estrutura ${i + 1}...`;
        input.value = arrow.label || '';
        input.dataset.arrowIdx = String(i);

        input.addEventListener('input', (e) => {
            arrow.label = e.target.value;
        });

        row.appendChild(badge);
        row.appendChild(input);
        inlineEditArrowsInputsList.appendChild(row);
    });
}

function focusInlineEditArrowInput(idx) {
    const input = document.getElementById(`inline-edit-arrow-input-${idx}`);
    if (input) {
        input.focus();
        input.select();
        const row = document.getElementById(`inline-edit-arrow-row-${idx}`);
        if (row) {
            row.classList.add('ring-2', 'ring-blue-400');
            setTimeout(() => row.classList.remove('ring-2', 'ring-blue-400'), 1200);
        }
    }
}

// Inline Edit Image Listeners & Previews
function updateInlineEditQImagePreviewUI() {
    const isImageArrows = editCardType && editCardType.value === 'image_arrows';
    if (pendingInlineEditQImage) {
        renderAnnotatedImage({
            container: inlineEditImagePreviewContainer,
            imgElem: inlineEditImagePreview,
            imageUrl: pendingInlineEditQImage,
            crop: pendingInlineEditQImageCrop,
            arrows: pendingInlineEditQImageArrows,
            showNumbers: isImageArrows,
            isImageArrows,
            onArrowClick: isImageArrows ? (idx) => focusInlineEditArrowInput(idx) : null,
            maxHClass: 'max-h-36'
        });
        inlineEditImagePreviewContainer.classList.remove('hidden');
    } else {
        inlineEditImagePreview.src = '';
        inlineEditImagePreviewContainer.classList.add('hidden');
        const oldWrap = inlineEditImagePreviewContainer.querySelector('.annotated-image-wrapper');
        if (oldWrap) oldWrap.remove();
        const oldNotFound = inlineEditImagePreviewContainer.querySelector('.image-not-found-placeholder');
        if (oldNotFound) oldNotFound.remove();
    }
    if (isImageArrows) {
        renderInlineEditArrowsInputs(pendingInlineEditQImageArrows);
    }
}

function updateInlineEditAnsImagePreviewUI() {
    if (pendingInlineEditAnsImage) {
        renderAnnotatedImage({
            container: inlineEditAnsImagePreviewContainer,
            imgElem: inlineEditAnsImagePreview,
            imageUrl: pendingInlineEditAnsImage,
            crop: pendingInlineEditAnsImageCrop,
            arrows: pendingInlineEditAnsImageArrows,
            maxHClass: 'max-h-36'
        });
        inlineEditAnsImagePreviewContainer.classList.remove('hidden');
    } else {
        inlineEditAnsImagePreview.src = '';
        inlineEditAnsImagePreviewContainer.classList.add('hidden');
        const oldWrap = inlineEditAnsImagePreviewContainer.querySelector('.annotated-image-wrapper');
        if (oldWrap) oldWrap.remove();
    }
}

inlineEditImageUrl.addEventListener('input', (e) => {
    const url = e.target.value.trim();
    const cleanUrl = sanitizeImageUrl(url);
    if (cleanUrl !== pendingInlineEditQImage) {
        pendingInlineEditQImageCrop = null;
        pendingInlineEditQImageArrows = [];
    }
    pendingInlineEditQImage = cleanUrl;
    updateInlineEditQImagePreviewUI();
});

inlineEditRemoveImageBtn.addEventListener('click', () => {
    pendingInlineEditQImage = '';
    pendingInlineEditQImageCrop = null;
    pendingInlineEditQImageArrows = [];
    inlineEditImageUrl.value = '';
    updateInlineEditQImagePreviewUI();
});

if (inlineEditCropImageBtn) {
    inlineEditCropImageBtn.addEventListener('click', () => {
        if (!pendingInlineEditQImage) return;
        const isImageArrows = editCardType && editCardType.value === 'image_arrows';
        openImageEditorModal({
            imageUrl: pendingInlineEditQImage,
            crop: pendingInlineEditQImageCrop,
            arrows: pendingInlineEditQImageArrows,
            defaultTool: isImageArrows ? 'arrow' : 'crop',
            onSave: ({ crop, arrows }) => {
                pendingInlineEditQImageCrop = crop;
                pendingInlineEditQImageArrows = arrows.map((a, idx) => ({
                    ...a,
                    label: a.label || pendingInlineEditQImageArrows[idx]?.label || ''
                }));
                updateInlineEditQImagePreviewUI();
                if (isImageArrows) {
                    renderInlineEditArrowsInputs(pendingInlineEditQImageArrows);
                }
            }
        });
    });
}

inlineEditAnsImageUrl.addEventListener('input', (e) => {
    const url = e.target.value.trim();
    const cleanUrl = sanitizeImageUrl(url);
    if (cleanUrl !== pendingInlineEditAnsImage) {
        pendingInlineEditAnsImageCrop = null;
        pendingInlineEditAnsImageArrows = [];
    }
    pendingInlineEditAnsImage = cleanUrl;
    updateInlineEditAnsImagePreviewUI();
});

inlineEditRemoveAnsImageBtn.addEventListener('click', () => {
    pendingInlineEditAnsImage = '';
    pendingInlineEditAnsImageCrop = null;
    pendingInlineEditAnsImageArrows = [];
    inlineEditAnsImageUrl.value = '';
    updateInlineEditAnsImagePreviewUI();
});

if (inlineEditCropAnsImageBtn) {
    inlineEditCropAnsImageBtn.addEventListener('click', () => {
        if (!pendingInlineEditAnsImage) return;
        openImageEditorModal({
            imageUrl: pendingInlineEditAnsImage,
            crop: pendingInlineEditAnsImageCrop,
            arrows: pendingInlineEditAnsImageArrows,
            onSave: ({ crop, arrows }) => {
                pendingInlineEditAnsImageCrop = crop;
                pendingInlineEditAnsImageArrows = arrows;
                updateInlineEditAnsImagePreviewUI();
            }
        });
    });
}

closeInlineEditBtn.addEventListener('click', closeInlineEditModal);
cancelInlineEditBtn.addEventListener('click', closeInlineEditModal);

saveInlineEditBtn.addEventListener('click', (e) => {
    if (e) e.preventDefault();
    const idx = parseInt(editCardIndex.value);
    if (idx < 0 || !deckCards[idx]) return;

    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    const card = deckCards[idx];
    const nextType = editCardType?.value || card.type || 'open';
    if (nextType !== card.type) {
        card.type = nextType;
        if (nextType !== 'open_double') delete card.answer2;
        if (nextType !== 'multiple_choice' && nextType !== 'select_all') delete card.options;
        if (nextType !== 'select_all') delete card.correctOptionIndices;
        if (nextType !== 'fill') delete card.answers;
        if (nextType !== 'flowchart') delete card.nodes;
        if (nextType !== 'anki') {
            delete card.defaultResponse;
            delete card.answerImage;
            delete card.answerImageCrop;
            delete card.answerImageArrows;
        }
    }
    card.description = editCardDesc.value.trim();

    if (pendingInlineEditQImage) {
        card.image = pendingInlineEditQImage;
        if (pendingInlineEditQImageCrop) card.imageCrop = pendingInlineEditQImageCrop;
        else delete card.imageCrop;
        if (pendingInlineEditQImageArrows && pendingInlineEditQImageArrows.length > 0) card.imageArrows = pendingInlineEditQImageArrows;
        else delete card.imageArrows;
    } else {
        delete card.image;
        delete card.imageCrop;
        delete card.imageArrows;
    }

    if (card.type === 'open') {
        card.answer = editCardAns1.value.trim();
    } else if (card.type === 'open_double') {
        card.answer = editCardAns1.value.trim();
        card.answer2 = editCardAns2.value.trim();
    } else if (card.type === 'anki') {
        card.answer = editCardAnkiAnswer.value.trim();
        card.defaultResponse = (editCardAnkiDefaultResponse && editCardAnkiDefaultResponse.value === 'voice') ? 'voice' : 'traditional';
        if (pendingInlineEditAnsImage) {
            card.answerImage = pendingInlineEditAnsImage;
            if (pendingInlineEditAnsImageCrop) card.answerImageCrop = pendingInlineEditAnsImageCrop;
            else delete card.answerImageCrop;
            if (pendingInlineEditAnsImageArrows && pendingInlineEditAnsImageArrows.length > 0) card.answerImageArrows = pendingInlineEditAnsImageArrows;
            else delete card.answerImageArrows;
        } else {
            delete card.answerImage;
            delete card.answerImageCrop;
            delete card.answerImageArrows;
        }
    } else if (card.type === 'voice') {
        card.answer = editCardVoiceAnswer ? editCardVoiceAnswer.value.trim() : '';
    } else if (card.type === 'multiple_choice') {
        const optInputs = Array.from(document.querySelectorAll('.inline-edit-mc-opt-val'));
        const options = optInputs.map(inp => inp.value.trim()).filter(Boolean);
        const checkedRadio = document.querySelector('input[name="inline-edit-mc-correct"]:checked');
        const correctIdx = checkedRadio ? parseInt(checkedRadio.value) : 0;
        card.options = options;
        card.answer = optInputs[correctIdx]?.value.trim() || options[0];
    } else if (card.type === 'select_all') {
        const optInputs = Array.from(document.querySelectorAll('.inline-edit-mc-opt-val'));
        const options = [];
        const correctOptionIndices = [];
        optInputs.forEach((inp, idx) => {
            const val = inp.value.trim();
            if (!val) return;
            const cb = document.querySelector(`input[name="inline-edit-mc-correct"][value="${idx}"]`);
            if (cb && cb.checked) correctOptionIndices.push(options.length);
            options.push(val);
        });
        if (correctOptionIndices.length === 0 && options.length > 0) correctOptionIndices.push(0);
        card.options = options;
        card.correctOptionIndices = correctOptionIndices;
        card.answer = correctOptionIndices.map(i => options[i]).filter(Boolean).join('; ');
    } else if (card.type === 'fill') {
        const rawAns = editCardFillAnswer ? editCardFillAnswer.value.trim() : '';
        const answers = rawAns.split(';').map(a => a.trim()).filter(Boolean);
        card.answers = answers;
        card.answer = answers.join('; ');
    } else if (card.type === 'image_arrows') {
        const arrowInputs = Array.from(document.querySelectorAll('.inline-edit-arrow-val'));
        arrowInputs.forEach((inp, idx) => {
            if (pendingInlineEditQImageArrows[idx]) {
                pendingInlineEditQImageArrows[idx].label = inp.value.trim();
            }
        });
        card.imageArrows = JSON.parse(JSON.stringify(pendingInlineEditQImageArrows));
        card.answer = pendingInlineEditQImageArrows.map(a => a.label || '').filter(Boolean).join('; ');
    } else if (card.type === 'flowchart') {
        const { nodes, summary } = inlineEditFlowchartEditor.getNormalizedResult();
        if (nodes.length < 2) {
            appAlert(t('flowchart_alert_min_steps'), { variant: 'warning' });
            return;
        }
        const hasAnyEdge = nodes.some(n => Array.isArray(n.next) && n.next.length > 0);
        if (!hasAnyEdge) {
            appAlert(t('flowchart_alert_need_connection'), { variant: 'warning' });
            return;
        }
        card.nodes = nodes;
        card.answer = summary;
    }

    closeInlineEditModal();

    // In-place update of edited card to prevent entire list layout thrashing & scroll collapsing
    const targetCardEl = cardsList ? cardsList.querySelector(`[data-index="${idx}"]`) : null;
    if (targetCardEl && cardsList) {
        const newCardEl = (card.type === 'divisor' || card.type === 'divider' || card.type === 'note')
            ? createDivisorElement(card, idx, false)
            : createCardElement(card, idx, false);
        targetCardEl.replaceWith(newCardEl);
        updateCardsBorderRadius();
    mountChartsInContainer(cardsList);
    } else {
        renderCardsList(true);
    }
    syncCurrentDeckToSlotAndCloud();

    if (cardsList) cardsList.scrollTop = inlineEditSavedScrollTop;
    window.scrollTo({ top: inlineEditSavedWindowY, behavior: 'instant' });
    requestAnimationFrame(() => {
        if (cardsList) cardsList.scrollTop = inlineEditSavedScrollTop;
        window.scrollTo({ top: inlineEditSavedWindowY, behavior: 'instant' });
    });
});

// --- AI CHAT INTEGRATION (Unified with Game AI Tutor Design) ---
function addChatMessage(role, text) {
    const msg = document.createElement('div');
    const safeText = String(text || '');
    if (role === 'user') {
        msg.className = 'chat-message-user';
        msg.textContent = safeText;
    } else if (role === 'error') {
        msg.className = 'self-start bg-red-50 text-red-800 border border-red-200/80 py-2.5 px-4 rounded-[1.25rem] rounded-bl-sm max-w-[88%] text-sm break-words shadow-xs';
        msg.textContent = safeText;
    } else {
        msg.className = 'chat-message-ai chat-markdown-content';
        try {
            msg.innerHTML = renderMathAndMarkdown(safeText);
        } catch (err) {
            console.error('Error rendering markdown in chat message:', err);
            msg.textContent = safeText;
        }
    }
    chatHistory.appendChild(msg);
    chatHistory.scrollTop = chatHistory.scrollHeight;
}

// --- AI CHAT QUEUE & AGENT ROUTING ---

function renderPromptQueue() {
    if (!chatPromptQueue) return;
    if (promptQueue.length === 0) {
        chatPromptQueue.innerHTML = '';
        chatPromptQueue.classList.add('hidden');
        return;
    }

    chatPromptQueue.classList.remove('hidden');
    chatPromptQueue.innerHTML = `
        <div class="flex items-center justify-between text-[11px] font-semibold text-gray-500 select-none px-1 mb-0.5">
            <span class="flex items-center gap-1.5">
                <svg class="w-3.5 h-3.5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10"></path></svg>
                ${t('prompt_queue_label', { count: promptQueue.length })}
            </span>
        </div>
        <div class="flex flex-col gap-1.5">
            ${promptQueue.map(item => {
                const isExecuting = item.status === 'executing';
                return `
                    <div class="flex items-center justify-between gap-2.5 px-3 py-1.5 rounded-xl bg-white border ${isExecuting ? 'border-purple-300 shadow-xs ring-1 ring-purple-100' : 'border-gray-200'} text-xs text-gray-700 transition">
                        <span class="truncate flex-1 font-medium text-gray-800" title="${escapeHtml(item.text)}">${escapeHtml(item.text)}</span>
                        <div class="flex items-center justify-center w-5 h-5 flex-shrink-0" title="${isExecuting ? t('executing_status') : t('waiting_in_queue_status')}">
                            ${isExecuting 
                                ? '<m3-loading-indicator size="18px" aria-hidden="true" style="--m3-loading-indicator-color: #9333ea;"></m3-loading-indicator>' 
                                : '<span class="w-3 h-3 rounded-full bg-gray-400 inline-block flex-shrink-0"></span>'}
                        </div>
                    </div>
                `;
            }).join('')}
        </div>
    `;
    if (chatHistory) {
        chatHistory.scrollTop = chatHistory.scrollHeight;
    }
}

const triageSystemInstruction = "Você é o analisador de capacidade do agente de flashcards. Sua missão é decidir se você (modelo leve gemini-flash-lite-latest) é plenamente capaz de executar o comando do usuário ou se deve transferi-lo para o modelo avançado (gemini-flash-latest) através da ferramenta 'handoff_to_gemini_flash'.\n\n" +
    "- Se a tarefa for comum ou direta (adicionar 1 cartão simples, editar 1 enunciado ou resposta curta, remover cartões, dúvidas conceituais): Você É CAPAZ. NÃO chame a ferramenta de handoff e responda apenas 'CAPABLE'.\n" +
    "- Se a tarefa envolver criar/inserir/editar gráficos Chart.js (```chart), editar múltiplos cartões em lote/várias seções, seguir uma instrução anterior ('implemente isso' / reclamação sobre não executar tool calls), raciocínio avançado, reestruturação profunda do baralho ou elaboração pedagógica complexa: Chame 'handoff_to_gemini_flash' com o motivo detalhado.\n\n" +
    "Sempre priorize economizar tokens do modelo avançado quando você for realmente capaz.";

async function analyzePromptCapability(userPrompt) {
    console.log('[AI Agent Analysis] Iniciando análise de capacidade com modelo padrão (gemini-flash-lite-latest)...');
    console.log('[AI Agent Analysis] Prompt sob análise:', userPrompt);
    try {
        const deckBrief = `Baralho atual: ${deckCards.length} cartões.`;

        const token = await getCurrentUserToken().catch(() => null);
        if (!token) return { handoff: false };

        const res = await fetch(`${BACKEND_URL}/api/ai/generate`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                model: "flash-lite",
                systemInstruction: { parts: [{ text: triageSystemInstruction }] },
                contents: [{ role: 'user', parts: [{ text: `${deckBrief}\nComando do usuário: "${userPrompt}"` }] }],
                tools: handoffTools,
                stream: false,
                isNewDeck: false
            })
        });
        if (!res.ok) return { handoff: false };
        const data = await res.json();
        const candidate = data.candidates?.[0];

        const calls = candidate?.content?.parts?.filter(p => !!p.functionCall) || [];
        const handoffCall = calls.find(c => c.functionCall.name === 'handoff_to_gemini_flash');

        if (handoffCall) {
            const reason = handoffCall.functionCall.args?.reason || 'Complexidade avaliada como superior à capacidade do modelo leve.';
            console.log('[AI Agent Analysis] Tool call disparada: handoff_to_gemini_flash');
            console.log('[AI Agent Analysis] Motivo do handoff:', reason);
            console.log('[AI Agent Analysis] Decisão: Encaminhar execução para gemini-flash-latest');
            return { handoff: true, reason };
        }

        console.log('[AI Agent Analysis] Decisão: gemini-flash-lite-latest é capaz do trabalho. Execução direta com modelo padrão.');
        return { handoff: false };
    } catch (err) {
        console.warn('[AI Agent Analysis] Falha na análise prévia de capacidade (fallback para gemini-flash-lite-latest):', err);
        return { handoff: false };
    }
}

async function checkEditAgentLoopWithFlashLite(token, userPrompt, recentToolTrace, completedSteps) {
    try {
        const recentSlice = recentToolTrace.slice(-15);
        const traceText = recentSlice.map(entry =>
            `Passo ${entry.step}: ${entry.tool}(${entry.argsSummary}) => ${entry.resultSummary}`
        ).join('\n');

        const loopPrompt = `Analise se o agente de edição entrou acidentalmente em um LOOP improdutivo/repetitivo.\n` +
            `Comando original do usuário: "${String(userPrompt || '').slice(0, 300)}"\n` +
            `Total de passos já executados: ${completedSteps}\n` +
            `Histórico recente de chamadas de ferramentas:\n${traceText}\n\n` +
            `Responda APENAS JSON válido no formato {"in_loop": true|false, "reason": "motivo curto"}.\n` +
            `- Marque "in_loop": true SOMENTE se o agente estiver repetindo as mesmas chamadas/erros/edições idênticas sem progredir na tarefa.\n` +
            `- Se ele estiver avançando por cards diferentes, adicionando vários itens ou executando etapas distintas legítimas, marque "in_loop": false.`;

        const res = await fetch(`${BACKEND_URL}/api/ai/generate`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                model: "flash-lite",
                systemInstruction: { parts: [{ text: "Você é um detector objetivo de loops para um agente editor de flashcards. Responda somente JSON válido com as chaves boolean in_loop e string reason." }] },
                contents: [{ role: 'user', parts: [{ text: loopPrompt }] }],
                generationConfig: {
                    temperature: 0.1,
                    responseMimeType: "application/json"
                },
                stream: false,
                isNewDeck: false
            })
        });

        if (!res.ok) return { inLoop: false, reason: '' };
        const data = await res.json();
        const rawText = data.candidates?.[0]?.content?.parts?.find(p => p.text)?.text || '';
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        const result = {
            inLoop: Boolean(parsed?.in_loop),
            reason: typeof parsed?.reason === 'string' ? parsed.reason.trim() : ''
        };
        console.log(`[AI Agent Loop Check @ passo ${completedSteps}]`, result);
        return result;
    } catch (err) {
        console.warn(`[AI Agent Loop Check @ passo ${completedSteps}] Falha na verificação (seguindo execução):`, err?.message || err);
        return { inLoop: false, reason: '' };
    }
}

async function executeAgentChatTurn(modelName, userPrompt, forceLite = false) {
    let history = [];
    if (geminiChatSession && geminiChatSession._history) {
        try {
            history = JSON.parse(JSON.stringify(geminiChatSession._history));
        } catch (_) {
            history = [];
        }
    }
    sanitizeChatHistory(history);
    const historyBeforeTurn = JSON.parse(JSON.stringify(history));

    const toolsForModel = (!forceLite && modelName === "flash-lite")
        ? deckToolsWithHandoff
        : deckTools;

    const contextLines = deckCards.map((c, i) => {
        if (c.type === 'divisor' || c.type === 'divider' || c.type === 'note') {
            return `Item #${i + 1} (index ${i}) (divisor): # ${c.text || c.description || ''}`;
        }
        return `Card #${i + 1} (index ${i}) (${c.type}): ${(c.description || '').substring(0, 60)}... | R: ${c.answer || ''}`;
    }).join('\n');
    const enrichedPrompt = `ATENÇÃO: Os cards exibem na interface o número #1, #2, ... (onde #N corresponde ao index N-1 nas ferramentas). O estado atual do baralho é:\n${contextLines}\n\nComando do Usuário: ${userPrompt}`;

    const token = await getCurrentUserToken().catch(() => null);
    if (!token) throw new Error("Usuário não autenticado.");

    history.push({ role: 'user', parts: [{ text: enrichedPrompt }] });

    try {
        let res = await fetch(`${BACKEND_URL}/api/ai/generate`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                model: modelName,
                systemInstruction: { parts: [{ text: systemInstruction }] },
                tools: toolsForModel,
                contents: history,
                stream: false,
                isNewDeck: false
            })
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.message || `Erro no assistente (${res.status})`);
        }

        let data = await res.json();
        let candidate = data.candidates?.[0];

        const MAX_AGENT_TOOL_STEPS = 30;
        const recentToolTrace = [];
        let loopDetected = null;
        let completedSteps = 0;

        for (let i = 0; i < MAX_AGENT_TOOL_STEPS; i++) {
            const calls = candidate?.content?.parts?.filter(p => !!p.functionCall) || [];
            if (calls.length === 0) break;

            const midHandoff = calls.find(c => c.functionCall.name === 'handoff_to_gemini_flash');
            if (midHandoff && modelName === "flash-lite" && !forceLite) {
                const reason = midHandoff.functionCall.args?.reason || 'Handoff solicitado durante turn';
                console.log('[AI Agent Execution] Lite model acionou handoff_to_gemini_flash durante a execução. Motivo:', reason);
                console.log('[AI Agent Execution] Transferindo execução para modelo avançado (flash)...');
                if (geminiChatSession) geminiChatSession._history = historyBeforeTurn;
                return await executeAgentChatTurn("flash", userPrompt, false);
            }

            if (candidate?.content) {
                history.push(candidate.content);
            }

            const functionResponses = calls.map(call => {
                const { name, args } = call.functionCall;
                console.log(`[AI Agent] [Tool Call ${i + 1}/${MAX_AGENT_TOOL_STEPS}] Invocando ferramenta '${name}':`, args);
                const output = toolFunctions[name] ? toolFunctions[name](args) : { error: "Função não encontrada" };
                recentToolTrace.push({
                    step: i + 1,
                    tool: name,
                    argsSummary: JSON.stringify(args || {}).slice(0, 140),
                    resultSummary: JSON.stringify(output || {}).slice(0, 140)
                });
                return {
                    functionResponse: { name, response: output }
                };
            });

            history.push({ role: 'user', parts: functionResponses });
            completedSteps = i + 1;

            if (completedSteps < MAX_AGENT_TOOL_STEPS && completedSteps % 5 === 0) {
                const loopCheck = await checkEditAgentLoopWithFlashLite(token, userPrompt, recentToolTrace, completedSteps);
                if (loopCheck.inLoop) {
                    loopDetected = loopCheck;
                    break;
                }
            }

            res = await fetch(`${BACKEND_URL}/api/ai/generate`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    model: modelName,
                    systemInstruction: { parts: [{ text: systemInstruction }] },
                    tools: toolsForModel,
                    contents: history,
                    stream: false,
                    isNewDeck: false
                })
            });

            if (!res.ok) break;
            data = await res.json();
            candidate = data.candidates?.[0];
        }

        if (loopDetected) {
            const stopMsg = t('ai_agent_loop_stopped', {
                steps: completedSteps,
                reason: loopDetected.reason || t('ai_agent_loop_default_reason')
            });
            history.push({ role: 'model', parts: [{ text: stopMsg }] });
            if (!geminiChatSession) geminiChatSession = {};
            geminiChatSession._history = history;
            return stopMsg;
        }

        if (candidate?.content) {
            history.push(candidate.content);
        }
        if (!geminiChatSession) geminiChatSession = {};
        geminiChatSession._history = history;

        const textPart = candidate?.content?.parts?.find(p => p.text)?.text || '';
        return textPart || t('action_completed_success');
    } catch (turnErr) {
        if (geminiChatSession) {
            geminiChatSession._history = historyBeforeTurn;
        }
        throw turnErr;
    }
}

async function executePromptWithAnalysisAndFallback(userPrompt) {
    const analysis = await analyzePromptCapability(userPrompt);

    if (analysis.handoff) {
        console.log('[AI Agent Execution] Executando comando com modelo avançado (flash)');
        try {
            const output = await executeAgentChatTurn("flash", userPrompt, false);
            console.log('[AI Agent Execution] Modelo avançado (flash) completou a tarefa com sucesso.');
            return output;
        } catch (flashErr) {
            console.warn('[AI Agent Fallback] Modelo avançado (flash) falhou com erro:', flashErr?.message || flashErr);
            console.log('[AI Agent Fallback] Retornando e forçando modelo leve (flash-lite) a executar o trabalho como puder...');
            const fallbackOutput = await executeAgentChatTurn("flash-lite", userPrompt, true /* forceLite */);
            console.log('[AI Agent Fallback] Modelo leve (flash-lite) concluiu com sucesso a execução forçada.');
            return fallbackOutput;
        }
    } else {
        console.log('[AI Agent Execution] Executando comando com modelo padrão (flash-lite)');
        const output = await executeAgentChatTurn("flash-lite", userPrompt, false);
        console.log('[AI Agent Execution] Modelo padrão (flash-lite) completou a tarefa com sucesso.');
        return output;
    }
}

async function processPromptQueue() {
    if (isProcessingPromptQueue) return;
    if (promptQueue.length === 0) return;

    isProcessingPromptQueue = true;

    while (promptQueue.length > 0) {
        const item = promptQueue[0];
        item.status = 'executing';
        renderPromptQueue();

        console.log('[AI Agent Queue] Iniciando execução do prompt na fila:', item.text);
        showChatTypingIndicator();

        if (!isUserPro()) {
            hideChatTypingIndicator();
            addChatMessage('model', t('subscribe_pro_to_use_assistant'));
            openProModal();
            promptQueue.shift();
            renderPromptQueue();
            break;
        }

        try {
            const responseText = await executePromptWithAnalysisAndFallback(item.text);
            hideChatTypingIndicator();
            // Log on chat the prompt and agent's response
            addChatMessage('user', item.text);
            addChatMessage('model', responseText || t('action_completed_success'));
        } catch (err) {
            console.error('[AI Agent Queue] Erro ao processar prompt:', err);
            hideChatTypingIndicator();
            // Log on chat the prompt and error response
            addChatMessage('user', item.text);
            addChatMessage('error', t('error_processing_prompt', { error: err.message || err }));
        }

        promptQueue.shift();
        renderPromptQueue();
    }

    isProcessingPromptQueue = false;
    hideChatTypingIndicator();
}

chatSendBtn.addEventListener('click', () => {
    const text = chatInput.value.trim();
    if (!text) return;

    if (!isUserPro()) {
        addChatMessage('model', t('ai_assistant_pro_exclusive'));
        openProModal();
        return;
    }

    chatInput.value = '';
    console.log('[AI Agent Queue] Prompt recebido e enfileirado:', text);
    promptQueue.push({
        id: generateSecureId('p'),
        text: text,
        status: 'queued'
    });
    renderPromptQueue();

    processPromptQueue();
});

chatInput.addEventListener('keyup', (e) => {
    if (e.key === 'Enter') chatSendBtn.click();
});

// Quick Action Prompt Chips (Gemini Context Starters — mirrors Game AI Tutor)
document.querySelectorAll('.editor-gemini-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
        const promptKey = chip.getAttribute('data-prompt-key');
        const promptText = promptKey ? t(promptKey) : '';
        if (!promptText || !chatInput) return;
        chatInput.value = promptText;
        chatSendBtn.click();
    });
});

// --- SAVE & PLAY DECK ---
deckTitleDisplay.addEventListener('input', () => {
    document.title = `${deckTitleDisplay.value.trim() || 'Flashcards'} | Editor`;
    syncCurrentDeckToSlotAndCloud();
});

if (shareDeckBtn) {
    shareDeckBtn.addEventListener('click', async () => {
        if (deckCards.length === 0) {
            await appAlert(t('alert_add_card_before_play'), { variant: 'warning' });
            return;
        }
        syncCurrentDeckToSlotAndCloud();
        const title = deckTitleDisplay.value.trim() || t('my_deck');
        const playableCards = deckCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');
        const gameState = {
            questionsPool: playableCards,
            allQuestions: deckCards,
            score: 0,
            deckTitle: title,
            isFreeAiTrial: Boolean(window.currentDeckIsFreeAiTrial || localStorage.getItem('editing_deck_is_free_trial') === 'true'),
            updatedAt: Date.now()
        };
        try {
            const { shareUrl, slotIndex: allocatedSlotIndex } = await shareDeckToCloud(gameState, title, currentEditingSlotIndex);
            if (allocatedSlotIndex !== undefined && allocatedSlotIndex !== null) {
                currentEditingSlotIndex = allocatedSlotIndex;
            }
            showShareSuccessDialog({ shareUrl, title, isNotebook: false });
        } catch (err) {
            if (err.name === 'AbortError') {
                return; // User cancelled the slot replacement dialog cleanly
            }
            console.error('[Share] Erro ao compartilhar baralho:', err);
            await appAlert(t('error_sharing_deck'), { variant: 'warning' });
        }
    });
}

downloadDeckBtn.addEventListener('click', async () => {
    if (deckCards.length === 0) return;
    const isFreeTrial = Boolean(
        window.currentDeckIsFreeAiTrial || 
        deckCards.some(c => c && c.isFreeAiTrial) || 
        localStorage.getItem('editing_deck_is_free_trial') === 'true'
    );
    if (!isUserPro() && isFreeTrial) {
        await appAlert(t('alert_free_trial_no_export'), { variant: 'info' });
        openProModal();
        return;
    }
    syncCurrentDeckToSlotAndCloud();
    const jsonStr = JSON.stringify(deckCards, null, 4);
    const blob = new Blob([jsonStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = encodeURI(url);
    const safeTitle = deckTitleDisplay.value.trim().replace(/[^a-z0-9]/gi, '_').toLowerCase();
    a.download = `${safeTitle || 'flashcards'}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
});

playDeckBtn.addEventListener('click', async () => {
    const playableCards = deckCards.filter(c => c.type !== 'divisor' && c.type !== 'divider' && c.type !== 'note');
    if (playableCards.length === 0) {
        await appAlert(t('alert_add_card_before_play'), { variant: 'warning' });
        return;
    }

    const sanitizeCard = (card) => {
        if (!card || typeof card !== 'object') return card;
        const copy = { ...card };
        delete copy.isBeingCorrected;
        delete copy._lastUserAnswer;
        return copy;
    };

    const isFreeTrial = Boolean(
        window.currentDeckIsFreeAiTrial || 
        deckCards.some(c => c && c.isFreeAiTrial) || 
        localStorage.getItem('editing_deck_is_free_trial') === 'true'
    );

    const title = deckTitleDisplay.value.trim() || (currentEditingMode === 'exam' ? 'Semana de Provas' : 'Meu Baralho');
    const now = Date.now();
    const gameState = {
        questionsPool: playableCards.map(sanitizeCard),
        allQuestions: deckCards.map(c => {
            const sc = sanitizeCard(c);
            if (isFreeTrial && sc && typeof sc === 'object') {
                sc.isFreeAiTrial = true;
            }
            return sc;
        }),
        score: 0,
        deckTitle: title,
        isFreeAiTrial: isFreeTrial,
        updatedAt: now
    };

    try {
        if (title === "Caderno") {
            localStorage.setItem(NOTEBOOK_STORAGE_KEY, encodeStoragePayload(gameState));
            localStorage.setItem('flashcardsActiveMode', 'notebook');
            syncSlotsToCloud();
        } else if (currentEditingMode === 'exam') {
            let existingExam = currentEditingExamData;
            if (!existingExam) {
                try { existingExam = JSON.parse(localStorage.getItem('flashcardsExam') || '{}'); } catch(e){}
            }
            gameState.decks = existingExam?.decks || [];
            gameState.deckId = existingExam?.deckId || `exam_${now}`;
            gameState.isExam = true;
            gameState.mode = 'exam';
            const res = await openDeckInSlots(gameState, title, 'exam', currentEditingSlotIndex);
            if (res === null) return;
            localStorage.setItem('flashcardsExam', encodeStoragePayload(gameState));
            localStorage.setItem('flashcardsActiveMode', 'exam');
            syncSlotsToCloud();
        } else {
            const res = await openDeckInSlots(gameState, title, 'normal', currentEditingSlotIndex);
            if (res === null) return;
            localStorage.setItem('flashcardsSave', encodeStoragePayload(gameState));
            localStorage.setItem('flashcardsActiveMode', 'normal');
            syncSlotsToCloud();
        }
        window.location.href = 'game.html';
    } catch (err) {
        if (err.name === 'QuotaExceededError') {
            await appAlert(t('alert_storage_quota_exceeded'), { variant: 'warning' });
        } else {
            await appAlert(t('exam_error_start', { message: err.message }), { variant: 'warning' });
        }
    }
});

// --- INITIALIZATION ---
window.addEventListener('flashcards:pro-updated', () => {
    updateAiConfigStatusUI();
    updateProPaywalledUI();
});

window.addEventListener('DOMContentLoaded', async () => {
    updateAiConfigStatusUI();

    // Check if loading an existing deck for editing
    const savedDeck = localStorage.getItem('editing_deck');
    const savedTitle = localStorage.getItem('editing_deck_title');
    const savedMode = localStorage.getItem('editing_deck_mode');
    const savedSlotIndex = localStorage.getItem('editing_deck_slot_index');
    const savedExamData = localStorage.getItem('editing_deck_exam_data');

    if (savedDeck) {
        try {
            deckCards = JSON.parse(savedDeck);
            currentEditingMode = (savedMode === 'exam') ? 'exam' : 'normal';
            if (savedSlotIndex !== null && savedSlotIndex !== undefined && savedSlotIndex !== '') {
                currentEditingSlotIndex = parseInt(savedSlotIndex, 10);
            } else {
                try {
                    const slots = getLocalSlots();
                    if (currentEditingMode === 'exam') {
                        const examSlotIdx = slots.findIndex(s => s.isCurrent && (s.isExam || s.mode === 'exam'));
                        currentEditingSlotIndex = examSlotIdx !== -1 ? examSlotIdx : slots.findIndex(s => s.isExam || s.mode === 'exam');
                    } else {
                        const normalSlotIdx = slots.findIndex(s => s.isCurrent && !s.isExam);
                        currentEditingSlotIndex = normalSlotIdx !== -1 ? normalSlotIdx : slots.findIndex(s => !s.isExam && s.title === savedTitle);
                    }
                    if (currentEditingSlotIndex === -1) currentEditingSlotIndex = null;
                } catch (e) {}
            }

            if (savedExamData) {
                try { currentEditingExamData = JSON.parse(savedExamData); } catch (e) {}
            } else if (currentEditingMode === 'exam') {
                try { currentEditingExamData = JSON.parse(localStorage.getItem('flashcardsExam') || '{}'); } catch (e) {}
            }

            const isSavedTrial = localStorage.getItem('editing_deck_is_free_trial') === 'true';
            if (isSavedTrial || deckCards.some(c => c && c.isFreeAiTrial)) {
                window.currentDeckIsFreeAiTrial = true;
            }
            const displayTitle = savedTitle || (currentEditingMode === 'exam' ? "Semana de Provas" : "Flashcards");
            deckTitleDisplay.value = displayTitle;
            document.title = `${displayTitle} | Editor`;

            openEditorView('creator');

            localStorage.removeItem('editing_deck');
            localStorage.removeItem('editing_deck_title');
            localStorage.removeItem('editing_deck_mode');
            localStorage.removeItem('editing_deck_slot_index');
            localStorage.removeItem('editing_deck_exam_data');
        } catch (e) {
            console.error("Erro ao carregar deck salvo:", e);
        } finally {
            hideDeckLoader();
        }
    } else {
        hideDeckLoader();
    }

    // Post-payment checks: URL query parameter ?open_ai_modal=true
    const urlParams = (typeof window !== 'undefined' && window.location) ? new URLSearchParams(window.location.search) : null;
    if (urlParams && urlParams.get('open_ai_modal') === 'true') {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('open_ai_modal');
        window.history.replaceState({}, document.title, cleanUrl.toString());
        handlePostPaymentGeneration();
    }
});

// Interactive Onboarding Tutorial Sample Deck Loader
export function loadTutorialDeck() {
    const isPt = getCurrentLanguage() === 'pt-BR';
    deckCards = isPt ? [
        {
            type: 'open',
            description: 'camada mais superficial da pele, constituída de epitélio pavimentoso estratificado queratinizado. Possui 5 camadas',
            answer: 'Epiderme'
        },
        {
            type: 'open',
            description: 'mais interna, próxima ao tecido conjuntivo (derme), composta por uma única camada de células cúbicas, basófilas e de grandes núcleos',
            answer: 'Camada basal'
        },
        {
            type: 'open',
            description: 'células unidas por desmossomos. Possuitonofilamentos (forma precursora e viva da citoqueratina da camada de queratina epitelial) e feixes de filamentos de queratina, essa composição permite que a epiderme seja resistente a atritos',
            answer: 'Camada espinhosa / Malpighi'
        },
        {
            type: 'open',
            description: 'composta por células achatadas com citoplasma rico em grânulos de querato-hialina + grânulos lamelares (estruturas responsáveis pela liberação de lipídios), os quais formam uma barreira na epiderme promovendo impermeabilização',
            answer: 'Camada granulosa'
        },
        {
            type: 'open',
            description: 'constituída de queratinócitos pavimentosos com núcleo citoqueratinizado e está presente nas regiões em que a pele é mais espessa como, por exemplo, plantas e palmas. e nos lábios',
            answer: 'Camada lúcida'
        }
    ] : [
        {
            type: 'open',
            description: 'Outermost layer of the skin, composed of stratified squamous keratinized epithelium. It has 5 layers',
            answer: 'Epidermis'
        },
        {
            type: 'open',
            description: 'Innermost layer, closest to connective tissue (dermis), composed of a single layer of cuboidal cells with large basophilic nuclei',
            answer: 'Basal layer'
        },
        {
            type: 'open',
            description: 'Cells bound by desmosomes with tonofilaments that allow the epidermis to resist friction',
            answer: 'Stratum spinosum'
        },
        {
            type: 'open',
            description: 'Composed of flattened cells with cytoplasm rich in keratohyalin granules and lamellar granules forming a waterproof epidermal barrier',
            answer: 'Stratum granulosum'
        },
        {
            type: 'open',
            description: 'Consists of flattened keratinocytes present in thick skin areas such as palms and soles',
            answer: 'Stratum lucidum'
        }
    ];

    const title = isPt ? 'Semana de Provas' : 'Exam Week';
    if (deckTitleDisplay) {
        deckTitleDisplay.value = title;
    }
    document.title = `${title} | Editor`;
    openEditorView('creator');
    renderCardsList(true);
}

if (typeof window !== 'undefined') {
    window.loadTutorialDeck = loadTutorialDeck;
}

// PageUp and PageDown keyboard navigation for the cards deck list
document.addEventListener('keydown', (e) => {
    if (e.key !== 'PageUp' && e.key !== 'PageDown') return;

    // Do not interfere if user is typing in inputs or textareas
    const activeEl = document.activeElement;
    if (activeEl && (
        activeEl.tagName === 'INPUT' ||
        activeEl.tagName === 'TEXTAREA' ||
        activeEl.tagName === 'SELECT' ||
        activeEl.isContentEditable
    )) {
        return;
    }

    if (!cardsList) return;

    e.preventDefault();
    if (e.key === 'PageUp') {
        cardsList.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (e.key === 'PageDown') {
        cardsList.scrollTo({ top: cardsList.scrollHeight, behavior: 'smooth' });
    }
});

