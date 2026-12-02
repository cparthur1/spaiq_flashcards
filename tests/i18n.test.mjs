import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installTestEnv } from './test-env.mjs';

installTestEnv();
const { TRANSLATIONS, t, setLanguage, getCurrentLanguage } = await import('../js/i18n.js');

test('i18n supports strictly pt-BR and en-US with 100% key parity', () => {
    const locales = Object.keys(TRANSLATIONS);
    assert.deepEqual(locales, ['pt-BR', 'en-US']);

    const ptKeys = new Set(Object.keys(TRANSLATIONS['pt-BR']));
    const enKeys = new Set(Object.keys(TRANSLATIONS['en-US']));

    assert.deepEqual([...ptKeys].filter(k => !enKeys.has(k)), []);
    assert.deepEqual([...enKeys].filter(k => !ptKeys.has(k)), []);
});

test('every static t() key used across frontend JS exists in both locales', () => {
    const ptKeys = new Set(Object.keys(TRANSLATIONS['pt-BR']));
    const enKeys = new Set(Object.keys(TRANSLATIONS['en-US']));

    const jsFiles = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = `${dir}/${entry.name}`;
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) jsFiles.push(full);
        }
    };
    walk('js');

    const missing = [];
    for (const file of jsFiles) {
        if (file === 'js/i18n.js') continue;
        const src = fs.readFileSync(file, 'utf8');
        for (const match of src.matchAll(/\bt\(\s*['"]([a-zA-Z0-9_]+)['"]/g)) {
            const key = match[1];
            if (!ptKeys.has(key) || !enKeys.has(key)) {
                missing.push(`${key} (${file})`);
            }
        }
    }
    assert.deepEqual(missing, []);
});

test('i18n contains no internal AI model SKU leaks and interpolates cards_remaining cleanly', () => {
    for (const loc of ['pt-BR', 'en-US']) {
        for (const [k, val] of Object.entries(TRANSLATIONS[loc])) {
            assert.equal(
                /flash[\s-]*lite|gemini[-\s]+\d|gemini\s+flash/i.test(String(val)),
                false,
                `Unexpected internal model label in ${loc}.${k}: ${val}`
            );
        }
    }

    assert.equal(TRANSLATIONS['pt-BR'].cards_remaining, '{count} cards restantes');
    assert.equal(TRANSLATIONS['en-US'].cards_remaining, '{count} cards remaining');

    setLanguage('pt-BR');
    assert.equal(getCurrentLanguage(), 'pt-BR');
    assert.equal(t('cards_remaining', { count: 14 }), '14 cards restantes');

    setLanguage('en-US');
    assert.equal(getCurrentLanguage(), 'en-US');
    assert.equal(t('cards_remaining', { count: 14 }), '14 cards remaining');
});
