import test from 'node:test';
import assert from 'node:assert/strict';
import {
    sanitizeImageUrl,
    sanitizeHexColor,
    safeJsonParse,
    sanitizeHtml,
    encodeStoragePayload,
    normalizeCard,
    normalizeDeckCards,
    parseStructuredTxtCards,
    parseDeckBackupPayload
} from '../js/utils.js';

test('sanitizeImageUrl allows safe schemes and blocks XSS/SVG payloads', () => {
    assert.equal(sanitizeImageUrl('https://example.com/pic.png'), 'https://example.com/pic.png');
    assert.equal(sanitizeImageUrl('http://localhost:8000/assets/img/logo.png'), 'http://localhost:8000/assets/img/logo.png');
    assert.equal(sanitizeImageUrl('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
    assert.equal(sanitizeImageUrl('../assets/img/trophy.svg'), '../assets/img/trophy.svg');

    assert.equal(sanitizeImageUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeImageUrl('vbscript:msgbox(1)'), '');
    assert.equal(sanitizeImageUrl('data:image/svg+xml,<svg onload=alert(1)>'), '');
    assert.equal(sanitizeImageUrl('data:text/html,<script>alert(1)</script>'), '');
});

test('sanitizeHexColor validates 6-digit hex color strings strictly', () => {
    assert.equal(sanitizeHexColor('#3b82f7'), '#3b82f7');
    assert.equal(sanitizeHexColor('#aabbcc'), '#aabbcc');
    assert.equal(sanitizeHexColor('#abc', '#112233'), '#112233');
    assert.equal(sanitizeHexColor('red; background:url(javascript:alert(1))', '#ef4444'), '#ef4444');
    assert.equal(sanitizeHexColor('', '#112233'), '#112233');
});

test('safeJsonParse returns parsed value or fallback without throwing', () => {
    assert.deepEqual(safeJsonParse('{"a":1,"b":[2,3]}', null), { a: 1, b: [2, 3] });
    assert.deepEqual(safeJsonParse('{bad-json', { ok: false }), { ok: false });
    assert.equal(safeJsonParse(null, 'default'), 'default');
    assert.equal(safeJsonParse('', 'default'), 'default');
});

test('encodeStoragePayload produces clean JSON string even with unpaired surrogates', () => {
    const payload = { text: 'Ok\uD800Text', count: 2 };
    const encoded = encodeStoragePayload(payload);
    assert.equal(typeof encoded, 'string');
    const decoded = JSON.parse(encoded);
    assert.equal(decoded.count, 2);
});

test('sanitizeHtml escapes unsafe HTML when DOMPurify is absent', () => {
    const prevDomPurify = globalThis.DOMPurify;
    try {
        delete globalThis.DOMPurify;
        const output = sanitizeHtml('<img src=x onerror=alert(1)>');
        assert.equal(output.includes('<img'), false);
        assert.equal(output.includes('&lt;img'), true);
    } finally {
        if (prevDomPurify !== undefined) globalThis.DOMPurify = prevDomPurify;
    }
});

test('normalizeCard & normalizeDeckCards normalize card structures safely', () => {
    const cards = normalizeDeckCards([
        { description: 'Pergunta 1', answer: 'Resposta 1', image: 'javascript:alert(1)' },
        { type: 'image_arrows', description: 'Img', answer: 'A', imageArrows: [{ x: 10, y: 20, label: 'A', color: 'bad-color' }] },
        null
    ]);
    assert.equal(cards.length, 2);
    assert.equal(cards[0].type, 'open');
    assert.ok(cards[0].id);
    assert.equal(cards[0].image, undefined);
    assert.equal(cards[1].imageArrows[0].color, '#3b82f7');

    const single = normalizeCard({ type: 'fill', description: 'A _ é azul', answers: ['cor'] }, { index: 0 });
    assert.equal(single.answer, 'cor');
});

test('parseStructuredTxtCards parses canonical TXT syntaxes accurately', () => {
    const raw = [
        '# Comentário ignorado',
        'divisor: Seção 1',
        'Mitocôndria : Organela geradora de ATP',
        '(fill) A {água} ferve a {100} graus.',
        '(open_double) Sódio; Potássio : Principais íons da bomba Na/K',
        '(multiple_choice) Insulina : Hormônio hipoglicemiante',
        '(anki_like) Frente Anki : Verso Anki'
    ].join('\n');

    const parsed = parseStructuredTxtCards(raw);
    assert.equal(parsed.length, 6);
    assert.equal(parsed[0].type, 'divisor');
    assert.equal(parsed[1].type, 'open');
    assert.equal(parsed[1].answer, 'Mitocôndria');
    assert.equal(parsed[2].type, 'fill');
    assert.deepEqual(parsed[2].answers, ['água', '100']);
    assert.equal(parsed[3].type, 'open_double');
    assert.equal(parsed[3].answer2, 'Potássio');
    assert.equal(parsed[4].type, 'multiple_choice');
    assert.equal(parsed[4].options[0], 'Insulina');
    assert.equal(parsed[5].type, 'anki');
});

test('parseDeckBackupPayload validates array and object backup payloads', () => {
    const arrRes = parseDeckBackupPayload([{ description: 'Q', answer: 'A' }]);
    assert.equal(arrRes.valid, true);
    assert.equal(arrRes.cards.length, 1);

    const objRes = parseDeckBackupPayload({ deckTitle: 'Meu Caderno', cards: [{ description: 'Q2', answer: 'A2' }] });
    assert.equal(objRes.valid, true);
    assert.equal(objRes.meta.deckTitle, 'Meu Caderno');

    assert.equal(parseDeckBackupPayload({ foo: 'bar' }).valid, false);
    assert.equal(parseDeckBackupPayload(null).valid, false);
});
