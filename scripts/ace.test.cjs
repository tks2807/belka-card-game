const { test } = require('node:test');
const assert = require('node:assert/strict');
// Never initialize the real DB or load credentials.
require.cache[require.resolve('../dist/db')] = { exports: { __esModule: true, default: {} } };
const { BelkaGame } = require('../dist/game/BelkaGame');
function fixture(extra = []) {
    const g = new BelkaGame(1);
    for (let id = 1; id <= 4; id++) g.addPlayer({ id, username: `p${id}`, chatId: 1 });
    Object.assign(g.state, {
        isActive: true, currentPlayerIndex: 2, trump: '♦', startedSuits: ['♥'],
        tableCards: [
            { playerId: 1, card: { suit: '♥', rank: 'A', value: 13 } },
            { playerId: 2, card: { suit: '♥', rank: '7', value: 7 } },
        ],
    });
    g.state.players[2].cards = [{ suit: '♠', rank: 'A', value: 13 }, ...extra];
    return g;
}
test('last unplayed non-trump ace can be discarded under teammate lead', async () => {
    const g = fixture();
    const result = await g.makeMove(3, 0);
    assert.equal(result.success, true);
    assert.equal(g.state.players[2].cards.length, 0);
    assert.equal(g.state.tableCards.at(-1).card.suit, '♠');
    assert.equal(g.state.currentPlayerIndex, 3);
});
test('unplayed ace remains forbidden when another discard is available', async () => {
    const g = fixture([{ suit: '♣', rank: '7', value: 7 }]);
    assert.equal((await g.makeMove(3, 0)).success, false);
    assert.equal(g.state.players[2].cards.length, 2);
    assert.equal((await g.makeMove(3, 1)).success, true);
});
test('unplayed ace cannot be discarded under an opponent lead; rejection changes no state', async () => {
    const g = fixture([{ suit: '♣', rank: '7', value: 7 }]);
    g.state.currentPlayerIndex = 1;
    g.state.tableCards.pop();
    g.state.players[1].cards = g.state.players[2].cards;
    g.state.players[2].cards = [{ suit: '♥', rank: '7', value: 7 }];
    const before = structuredClone(g.state);
    assert.equal((await g.makeMove(2, 0)).success, false);
    assert.deepEqual(g.state, before);
});
for (const lead of [{ suit: '♥', rank: 'A', value: 13 }, { suit: '♦', rank: '7', value: 7 }, { suit: '♠', rank: 'J', value: 14 }]) {
    for (const count of [2, 3]) {
        if (count === 3 && lead.suit === '♥') continue; // Only two nontrump suits are off this lead.
        test(`forced discard allowed with ${count} unplayed aces under ${lead.suit}${lead.rank}`, async () => {
            const extra = [{ suit: '♣', rank: 'A', value: 13 }];
            if (count === 3) extra.push({ suit: '♥', rank: 'A', value: 13 });
            const g = fixture(extra);
            g.state.tableCards[0].card = lead;
            if (lead.suit === '♥') g.state.tableCards[1].card = { suit: '♥', rank: '7', value: 7 };
            else g.state.tableCards[1].card = { suit: '♦', rank: '8', value: 8 };
            g.state.startedSuits = lead.rank === 'J' ? [] : [lead.suit];
            const beforeStarted = [...g.state.startedSuits];
            assert.equal((await g.makeMove(3, 0)).success, true);
            assert.equal(g.state.players[2].cards.length, count - 1);
            assert.equal(g.state.currentPlayerIndex, 3);
            assert.deepEqual(g.state.startedSuits, beforeStarted);
        });
    }
}
const card = (suit, rank) => ({ suit, rank, value: { '7': 7, '8': 8, Q: 10, A: 13, J: 14 }[rank] });
const leads = [card('♥', 'A'), card('♦', '7'), card('♠', 'J')];
function underLead(lead, extra) {
    const g = fixture(extra);
    g.state.tableCards[0].card = lead;
    g.state.tableCards[1].card = lead.suit === '♥' ? card('♥', '7') : card('♦', '8');
    g.state.startedSuits = lead.rank === 'J' ? [] : [lead.suit];
    return g;
}
async function assertBlocked(g, index = 0, playerId = 3) {
    const before = structuredClone(g.state);
    assert.equal((await g.makeMove(playerId, index)).success, false);
    assert.deepEqual(g.state, before);
}
for (const lead of leads) {
    for (const alternative of [card('♣', '7'), card('♣', 'A'), card('♦', 'Q'), card('♣', 'J')]) {
        test(`alternative ${alternative.suit}${alternative.rank} blocks unplayed ace under ${lead.suit}${lead.rank}`, async () => {
            const g = underLead(lead, [alternative]);
            if (alternative.rank === 'A') g.state.startedSuits.push(alternative.suit);
            await assertBlocked(g);
            assert.equal((await g.makeMove(3, 1)).success, true);
        });
    }
    test(`last ace allowed under ${lead.suit}${lead.rank} without marking its suit as led`, async () => {
        const g = underLead(lead, []);
        const started = [...g.state.startedSuits];
        assert.equal((await g.makeMove(3, 0)).success, true);
        assert.equal(g.state.players[2].cards.length, 0);
        assert.equal(g.state.currentPlayerIndex, 3);
        assert.deepEqual(g.state.startedSuits, started);
    });
}
test('cut teammate trick still blocks an unplayed ace', async () => {
    const g = fixture([card('♣', '7')]);
    g.state.tableCards[1].card = card('♦', '7');
    await assertBlocked(g);
});
test('opponent overtaking teammate in lead suit still blocks an unplayed ace', async () => {
    const g = fixture([card('♣', '7')]);
    g.state.tableCards[0].card = card('♥', '7');
    g.state.tableCards[1].card = card('♥', 'A');
    await assertBlocked(g);
});
test('own-suit ace can follow even with other cards remaining', async () => {
    const g = fixture([card('♣', '7')]);
    g.state.tableCards = [{ playerId: 1, card: card('♠', '7') }, { playerId: 2, card: card('♠', '8') }];
    g.state.startedSuits = ['♠'];
    assert.equal((await g.makeMove(3, 0)).success, true);
});
test('leading an ace is allowed and records its suit', async () => {
    const g = fixture([card('♣', '7')]);
    g.state.tableCards = [];
    assert.equal((await g.makeMove(3, 0)).success, true);
    assert.deepEqual(g.state.startedSuits, ['♥', '♠']);
});
test('leading a jack does not record its printed suit', async () => {
    const g = fixture([card('♣', 'J')]);
    g.state.tableCards = [];
    assert.equal((await g.makeMove(3, 1)).success, true);
    assert.deepEqual(g.state.startedSuits, ['♥']);
});
test('trump ace may be discarded under another suit', async () => {
    const g = fixture([card('♣', '7')]);
    g.state.players[2].cards[0] = card('♦', 'A');
    assert.equal((await g.makeMove(3, 0)).success, true);
    assert.deepEqual(g.state.startedSuits, ['♥']);
});
test('ordinary following suit is mandatory before the ace discard exception', async () => {
    const g = fixture([card('♣', 'A'), card('♥', 'A')]);
    // Move the led ace back into the hand: no duplicate card in this position.
    g.state.tableCards[0].card = card('♥', '8');
    await assertBlocked(g);
    assert.equal((await g.makeMove(3, 2)).success, true);
});
for (const lead of [card('♦', '7'), card('♠', 'J')]) {
    test(`ordinary trump following is mandatory with unplayed aces under ${lead.suit}${lead.rank}`, async () => {
        const g = underLead(lead, [card('♣', 'A'), card('♦', 'A')]);
        await assertBlocked(g);
        assert.equal((await g.makeMove(3, 2)).success, true);
    });
}
test('played ace may still be discarded with other cards remaining', async () => {
    const g = fixture([{ suit: '♣', rank: '7', value: 7 }]);
    g.state.startedSuits.push('♠');
    assert.equal((await g.makeMove(3, 0)).success, true);
});
