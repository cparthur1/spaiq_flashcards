import { registerHooks } from 'node:module';

let hooksInstalled = false;

function makeMemoryStorage() {
    const store = new Map();
    return {
        get length() {
            return store.size;
        },
        key(index) {
            return Array.from(store.keys())[index] ?? null;
        },
        getItem(key) {
            const k = String(key);
            return store.has(k) ? store.get(k) : null;
        },
        setItem(key, value) {
            store.set(String(key), String(value));
        },
        removeItem(key) {
            store.delete(String(key));
        },
        clear() {
            store.clear();
        }
    };
}

export function installTestEnv() {
    const localStorage = makeMemoryStorage();
    const sessionStorage = makeMemoryStorage();
    const eventListeners = new Map();

    globalThis.localStorage = localStorage;
    globalThis.sessionStorage = sessionStorage;
    globalThis.window = {
        location: { hostname: 'localhost', pathname: '/index.html', search: '' },
        addEventListener(type, fn) {
            if (!eventListeners.has(type)) eventListeners.set(type, new Set());
            eventListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            eventListeners.get(type)?.delete(fn);
        },
        dispatchEvent(evt) {
            for (const fn of eventListeners.get(evt?.type) || []) {
                fn(evt);
            }
            return true;
        },
        matchMedia() {
            return { matches: false };
        }
    };
    globalThis.CustomEvent = class CustomEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.detail = init.detail;
        }
    };
    globalThis.document = {
        documentElement: { lang: 'pt-BR' },
        readyState: 'complete',
        addEventListener() {},
        querySelectorAll() { return []; },
        getElementById() { return null; }
    };
    Object.defineProperty(globalThis, 'navigator', {
        value: {
            languages: ['pt-BR'],
            language: 'pt-BR'
        },
        configurable: true,
        writable: true
    });

    if (!hooksInstalled) {
        hooksInstalled = true;
        registerHooks({
            resolve(specifier, context, nextResolve) {
                if (specifier.startsWith('https://www.gstatic.com/firebasejs/')) {
                    return { url: `firebase-stub:${specifier}`, shortCircuit: true };
                }
                return nextResolve(specifier, context);
            },
            load(url, context, nextLoad) {
                if (url.startsWith('firebase-stub:')) {
                    return {
                        format: 'module',
                        shortCircuit: true,
                        source: `
                            export function initializeApp() { return {}; }
                            export function getAuth() { return { currentUser: null }; }
                            export function signInWithPopup() { return Promise.resolve({ user: null }); }
                            export function signOut() { return Promise.resolve(); }
                            export function onAuthStateChanged(_auth, cb) { return () => {}; }
                            export class GoogleAuthProvider { setCustomParameters() {} }
                            export function initializeFirestore() { return {}; }
                            export function getFirestore() { return {}; }
                            export function doc() { return {}; }
                            export function getDoc() { return Promise.resolve({ exists: () => false, data: () => ({}) }); }
                            export function setDoc() { return Promise.resolve(); }
                            export function updateDoc() { return Promise.resolve(); }
                            export function deleteDoc() { return Promise.resolve(); }
                            export function deleteField() { return {}; }
                            export function onSnapshot() { return () => {}; }
                            export function collection() { return {}; }
                            export function serverTimestamp() { return new Date().toISOString(); }
                        `
                    };
                }
                return nextLoad(url, context);
            }
        });
    }

    return { localStorage, sessionStorage };
}
