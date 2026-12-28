export async function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('https://www.gstatic.com/firebasejs/')) {
        return { url: `firebase-stub:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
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
