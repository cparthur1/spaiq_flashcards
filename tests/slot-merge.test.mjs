// SPDX-License-Identifier: GPL-2.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { installTestEnv } from './test-env.mjs';

const { localStorage } = installTestEnv();
const {
    mergeDailyStreaks,
    mergeStatsData,
    applyCloudSlotsData,
    getLocalSlots,
    saveLocalSlots
} = await import('../js/slot-manager.js');

test('mergeDailyStreaks and mergeStatsData preserve highest stats across anonymous and cloud accounts', () => {
    const mergedStreak = mergeDailyStreaks(
        {
            streak: 4,
            bestStreak: 11,
            lastStudiedDate: '2026-06-10',
            freezesAvailable: 1,
            frozenDates: ['2026-06-08'],
            goalMetDates: ['2026-06-09'],
            history: { '2026-06-09': 15, '2026-06-10': 8 },
            updatedAt: 2000
        },
        {
            streak: 6,
            bestStreak: 9,
            lastStudiedDate: '2026-06-09',
            freezesAvailable: 2,
            frozenDates: ['2026-06-07'],
            goalMetDates: ['2026-06-10'],
            history: { '2026-06-09': 20, '2026-06-07': 5 },
            updatedAt: 1000
        }
    );

    assert.equal(mergedStreak.streak, 6);
    assert.equal(mergedStreak.bestStreak, 11);
    assert.equal(mergedStreak.lastStudiedDate, '2026-06-10');
    assert.equal(mergedStreak.history['2026-06-09'], 20);
    assert.equal(mergedStreak.history['2026-06-10'], 8);
    assert.equal(mergedStreak.history['2026-06-07'], 5);

    const mergedStats = mergeStatsData(
        {
            currentSession: { id: 's1', cardsAnswered: 3, completed: false },
            history: [{ id: 'h1', startTime: 100, cardsAnswered: 10, correctCount: 8, durationSeconds: 120, bestStreak: 5 }],
            allTime: { totalSessions: 2, totalCardsAnswered: 25, totalCorrect: 20, totalTimeSeconds: 300, bestStreakAllTime: 9 },
            updatedAt: 3000
        },
        {
            currentSession: { id: 's2', cardsAnswered: 12, completed: false },
            history: [{ id: 'h2', startTime: 200, cardsAnswered: 30, correctCount: 25, durationSeconds: 400, bestStreak: 14 }],
            allTime: { totalSessions: 5, totalCardsAnswered: 35, totalCorrect: 28, totalTimeSeconds: 600, bestStreakAllTime: 14 },
            updatedAt: 2000
        }
    );

    assert.equal(mergedStats.currentSession.id, 's2');
    assert.equal(mergedStats.allTime.totalSessions, 5);
    assert.equal(mergedStats.allTime.totalCardsAnswered, 40);
    assert.equal(mergedStats.allTime.totalCorrect, 33);
    assert.equal(mergedStats.allTime.totalTimeSeconds, 600);
    assert.equal(mergedStats.allTime.bestStreakAllTime, 14);
});

test('applyCloudSlotsData selects the most recent deck per slot by updatedAt', () => {
    localStorage.clear();
    const initialSlots = getLocalSlots();
    initialSlots[0] = {
        slotIndex: 0,
        deckId: 'local_newer',
        title: 'Local Newer Deck',
        cardCount: 1,
        isFixed: false,
        isCurrent: true,
        isExam: false,
        mode: 'normal',
        deckData: { deckTitle: 'Local Newer Deck', allQuestions: [{ description: 'Q1', answer: 'A1' }], updatedAt: 5000 },
        updatedAt: 5000
    };
    initialSlots[1] = {
        slotIndex: 1,
        deckId: 'local_older',
        title: 'Local Older Deck',
        cardCount: 1,
        isFixed: false,
        isCurrent: false,
        isExam: false,
        mode: 'normal',
        deckData: { deckTitle: 'Local Older Deck', allQuestions: [{ description: 'Q2', answer: 'A2' }], updatedAt: 1000 },
        updatedAt: 1000
    };
    saveLocalSlots(initialSlots);

    applyCloudSlotsData({
        lastSyncedAt: 6000,
        deckSlots: [
            {
                slotIndex: 0,
                deckId: 'cloud_older',
                title: 'Cloud Older Deck',
                cardCount: 1,
                deckData: { deckTitle: 'Cloud Older Deck', allQuestions: [{ description: 'CQ1', answer: 'CA1' }] },
                updatedAt: 3000
            },
            {
                slotIndex: 1,
                deckId: 'cloud_newer',
                title: 'Cloud Newer Deck',
                cardCount: 1,
                deckData: { deckTitle: 'Cloud Newer Deck', allQuestions: [{ description: 'CQ2', answer: 'CA2' }] },
                updatedAt: 6000
            },
            {
                slotIndex: 2,
                deckId: 'cloud_only',
                title: 'Cloud Only Deck',
                cardCount: 1,
                deckData: { deckTitle: 'Cloud Only Deck', allQuestions: [{ description: 'CQ3', answer: 'CA3' }] },
                updatedAt: 4000
            }
        ]
    });

    const resolved = getLocalSlots();
    assert.equal(resolved[0].deckId, 'local_newer');
    assert.equal(resolved[1].deckId, 'cloud_newer');
    assert.equal(resolved[2].deckId, 'cloud_only');
});
