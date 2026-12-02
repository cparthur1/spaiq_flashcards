import test from 'node:test';
import assert from 'node:assert/strict';
import { installTestEnv } from './test-env.mjs';

const { localStorage } = installTestEnv();
const {
    getYesterdayDateString,
    addDaysToDateString,
    calculateNotebookNextSchedule,
    getDailyStreak,
    recordDailyCardAnswered,
    diffInDays
} = await import('../js/engine/notebook-scheduler.js');

test('getYesterdayDateString & addDaysToDateString handle boundaries without DST drift', () => {
    assert.equal(getYesterdayDateString('2026-03-01'), '2026-02-28');
    assert.equal(getYesterdayDateString('2024-03-01'), '2024-02-29'); // leap year
    assert.equal(getYesterdayDateString('2026-01-01'), '2025-12-31');

    assert.equal(addDaysToDateString('2026-06-15', 0), '2026-06-15');
    assert.equal(addDaysToDateString('2026-10-15', 20), '2026-11-04');
    assert.equal(addDaysToDateString('2026-01-02', -3), '2026-01-02');
    assert.equal(diffInDays('2026-01-06', '2026-01-01'), 5);
    assert.equal(diffInDays('2026-01-01', '2026-01-06'), -5);
});

test('calculateNotebookNextSchedule clamps FSRS difficulty/retention and updates review counters', () => {
    const scheduleHigh = calculateNotebookNextSchedule({
        card: { fsrsDifficulty: 99, fsrsStability: 5, repetitions: 2 },
        quality: 'good',
        todayStr: '2026-05-10',
        schedulerMode: 'fsrs',
        desiredRetention: 2.5,
        applyFuzz: false
    });
    assert.ok(scheduleHigh.fsrsDifficulty >= 1 && scheduleHigh.fsrsDifficulty <= 10);
    assert.equal(scheduleHigh.totalReviews, 3);
    assert.equal(scheduleHigh.totalCorrect, 3);

    const scheduleLow = calculateNotebookNextSchedule({
        card: { fsrsDifficulty: -10, fsrsStability: 2, totalReviews: 4, totalCorrect: 3, historicalWrongs: 1 },
        quality: 'again',
        todayStr: '2026-05-10',
        schedulerMode: 'fsrs',
        desiredRetention: 0.1,
        applyFuzz: false
    });
    assert.ok(scheduleLow.fsrsDifficulty >= 1 && scheduleLow.fsrsDifficulty <= 10);
    assert.equal(scheduleLow.totalReviews, 5);
    assert.equal(scheduleLow.totalCorrect, 3);
    assert.equal(scheduleLow.historicalWrongs, 2);
});

test('recordDailyCardAnswered preserves streak under backward clock skew and freeze protection', () => {
    localStorage.clear();
    const futureDate = '2099-12-31';
    localStorage.setItem('flashcards_daily_streak', JSON.stringify({
        streak: 7,
        bestStreak: 12,
        lastStudiedDate: futureDate,
        freezesAvailable: 1,
        frozenDates: [],
        goalMetDates: [],
        history: {},
        updatedAt: Date.now()
    }));

    globalThis.window.dispatchEvent(new globalThis.CustomEvent('flashcards:sync-updated', { detail: { source: 'session-cleared' } }));
    const dataBefore = getDailyStreak();
    assert.equal(dataBefore.streak, 7);

    // Recording today while lastStudiedDate > today must NOT wipe streak to 0
    const res = recordDailyCardAnswered();
    assert.equal(res.streak, 7);
    assert.equal(res.bestStreak, 12);

    // Also test Streak Freeze recovery (1 missed day = yesterday, lastStudiedDate = two days ago)
    const todayStr = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;
    const yesterdayStr = getYesterdayDateString(todayStr);
    const twoDaysAgoStr = getYesterdayDateString(yesterdayStr);

    localStorage.setItem('flashcards_daily_streak', JSON.stringify({
        streak: 5,
        bestStreak: 8,
        lastStudiedDate: twoDaysAgoStr,
        freezesAvailable: 1,
        frozenDates: [],
        goalMetDates: [],
        history: {},
        updatedAt: Date.now()
    }));
    globalThis.window.dispatchEvent(new globalThis.CustomEvent('flashcards:sync-updated', { detail: { source: 'session-cleared' } }));

    const freezeRecovery = getDailyStreak();
    assert.equal(freezeRecovery.streak, 5);
    assert.equal(freezeRecovery.streakProtectedByFreeze, true);
    assert.equal(freezeRecovery.freezesAvailable, 0);
    assert.deepEqual(freezeRecovery.frozenDates, [yesterdayStr]);
});
