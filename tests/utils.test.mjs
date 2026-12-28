import test from 'node:test';
import assert from 'node:assert/strict';
import {
    sanitizeImageUrl,
    sanitizeHttpUrl,
    sanitizeHexColor,
    safeJsonParse,
    safeLocalStorageSet,
    sanitizeHtml,
    encodeStoragePayload,
    normalizeCard,
    normalizeDeckCards,
    parseStructuredTxtCards,
    parseDeckBackupPayload,
    renderMathAndMarkdown
} from '../js/utils.js';
import { convertAnkiHtmlToText } from '../js/engine/apkg-importer.js';
import { normalizeChartConfig } from '../js/chart-renderer.js';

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

    const selectAllParsed = parseStructuredTxtCards('(select-all) Mitocôndria; Cloroplasto : Organelas com DNA próprio');
    assert.equal(selectAllParsed.length, 1);
    assert.equal(selectAllParsed[0].type, 'select_all');
    assert.deepEqual(selectAllParsed[0].correctOptionIndices, [0, 1]);
    assert.equal(selectAllParsed[0].options[0], 'Mitocôndria');
    assert.equal(selectAllParsed[0].options[1], 'Cloroplasto');
});

test('normalizeCard normalizes select_all cards and aliases safely', () => {
    const c1 = normalizeCard({
        type: 'select-all',
        description: 'Marque os gases nobres:',
        options: ['Hélio', 'Oxigênio', 'Neônio', 'Argônio'],
        correctOptionIndices: [3, 0, 2, 2, 99]
    });
    assert.equal(c1.type, 'select_all');
    assert.deepEqual(c1.correctOptionIndices, [0, 2, 3]);
    assert.equal(c1.answer, 'Hélio; Neônio; Argônio');

    const c2 = normalizeCard({
        type: 'select_all',
        description: 'Quais são pares?',
        options: ['2', '3', '4', '5'],
        answer: '2; 4'
    });
    assert.deepEqual(c2.correctOptionIndices, [0, 2]);
});

test('renderMathAndMarkdown extracts ```chart blocks into spaiq-chart-host elements', () => {
    const prevDomPurify = globalThis.DOMPurify;
    try {
        globalThis.DOMPurify = { sanitize: (h) => h, addHook: () => {} };
        const md = 'Analise o gráfico:\n```chart\n{"type":"bar","data":{"labels":["A","B"],"datasets":[{"label":"X","data":[1,2]}]}}\n```';
        const html = renderMathAndMarkdown(md);
        assert.equal(html.includes('spaiq-chart-host'), true);
        assert.equal(html.includes('data-chart-config='), true);
    } finally {
        if (prevDomPurify !== undefined) globalThis.DOMPurify = prevDomPurify;
        else delete globalThis.DOMPurify;
    }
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

test('sanitizeHttpUrl, sanitizeImageUrl traversal guard, and Anki/Chart hardening hold', () => {
    assert.equal(sanitizeHttpUrl('https://invoice.stripe.com/i/acct_123'), 'https://invoice.stripe.com/i/acct_123');
    assert.equal(sanitizeHttpUrl('data:image/png;base64,iVBORw0KGgo='), '');
    assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
    assert.equal(sanitizeImageUrl('assets/../../etc/passwd'), '');
    assert.equal(sanitizeImageUrl('https://example.com/a.png\n'), 'https://example.com/a.png');

    const cleanedAnki = convertAnkiHtmlToText('<style>body{color:red}</style><script>alert(1)</script><iframe src="x">evil</iframe><p>Hello <b>World</b></p>');
    assert.equal(cleanedAnki.includes('alert'), false);
    assert.equal(cleanedAnki.includes('color:red'), false);
    assert.equal(cleanedAnki.includes('evil'), false);
    assert.equal(cleanedAnki.includes('Hello'), true);
    assert.equal(cleanedAnki.includes('World'), true);

    const chart = normalizeChartConfig({
        type: 'bar',
        data: { labels: ['A', 'B'], datasets: [{ label: 'Test', data: [1, 2] }] },
        options: { devicePixelRatio: 50, indexAxis: 'y', scales: { y: { beginAtZero: true } } }
    });
    assert.equal(chart.options.devicePixelRatio, undefined);
    assert.equal(chart.options.indexAxis, 'y');
    assert.equal(chart.options.scales.y.beginAtZero, true);

    assert.equal(typeof safeLocalStorageSet, 'function');
});
