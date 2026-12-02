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
test('played ace may still be discarded with other cards remaining', async () => {
    const g = fixture([{ suit: '♣', rank: '7', value: 7 }]);
    g.state.startedSuits.push('♠');
    assert.equal((await g.makeMove(3, 0)).success, true);
});
