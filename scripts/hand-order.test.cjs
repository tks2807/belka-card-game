const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
// Import real game logic without initializing a database or loading credentials.
require.cache[require.resolve('../dist/db')] = { exports: { __esModule: true, default: {} } };
const { BelkaGame } = require('../dist/game/BelkaGame');
const suits = ['♣', '♠', '♥', '♦'];
const ranks = ['A', '10', 'K', 'Q', '9', '8', '7'];
const card = (suit, rank) => ({ suit, rank, value: rank === 'J' ? 14 : 13 - ranks.indexOf(rank) });
const labels = cards => cards.map(c => `${c.suit}${c.rank}`);
const deck = () => [...suits].reverse().flatMap(suit => ['7', 'J', 'Q', 'A', '8', 'K', '9', '10'].map(rank => card(suit, rank)));
function expected(cards, trump) {
    const present = new Set(labels(cards));
    return [
        ...suits.filter(suit => suit !== trump).flatMap(suit => ranks.map(rank => `${suit}${rank}`)),
        ...suits.map(suit => `${suit}J`),
        ...(trump ? ranks.map(rank => `${trump}${rank}`) : []),
    ].filter(label => present.has(label));
}
function fixture() {
    const game = new BelkaGame(1);
    for (let id = 1; id <= 4; id++) game.addPlayer({ id, username: `p${id}`, chatId: 1 });
    return game;
}
for (const trump of [...suits, null]) {
    test(`ordinary hand order clubs/spades/hearts/diamonds; trump ${trump} stays last with jacks first`, () => {
        const game = fixture();
        game.state.trump = trump;
        const cards = deck();
        const originals = [...cards];
        game.sortPlayerHand(cards);
        assert.deepEqual(labels(cards), expected(originals, trump));
        assert.deepEqual(new Set(cards), new Set(originals), 'sort keeps original cards');
        const once = [...cards];
        game.sortPlayerHand(cards);
        assert.deepEqual(cards, once, 'sorting is idempotent');
    });
}

test('start, next deal and move keep the same hand ordering', async () => {
    const game = fixture();
    // Deterministic complete deck: exercise real deal and lifecycle sorting, not shuffle luck.
    const mixedDeck = () => ['7', 'J', 'Q', 'A', '8', 'K', '9', '10'].flatMap(rank => [...suits].reverse().map(suit => card(suit, rank)));
    game.createDeck = mixedDeck;
    game.checkForReshuffle = () => false;
    game.startGame();
    function checkHands() {
        for (const player of game.getGameState().players) {
            assert.deepEqual(labels(player.cards), expected(player.cards, game.state.trump));
        }
    }
    checkHands();
    game.startNewRound();
    checkHands();
    const player = game.state.players[game.state.currentPlayerIndex];
    player.cards = mixedDeck().slice(0, 12); // Deliberately unsorted before the real move re-sort.
    const played = player.cards[0];
    assert.equal((await game.makeMove(player.id, 0)).success, true);
    assert.ok(!player.cards.includes(played));
    checkHands();
});

test('normal inline hand exposes sorted game cards without regrouping (including text selection)', async () => {
    // Execute only the actual registered inline callback, never the bot bootstrap/network.
    const filename = path.join(__dirname, '../src/index.ts');
    const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
    const registration = source.statements.find(node => ts.isExpressionStatement(node)
        && ts.isCallExpression(node.expression)
        && node.expression.expression.getText(source) === 'bot.on'
        && node.expression.arguments[0]?.text === 'inline_query');
    assert.ok(registration, 'actual inline handler exists');
    const callback = registration.expression.arguments[1];
    const compiled = ts.transpileModule(`const handler = ${callback.getText(source)};`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS }
    }).outputText;
    for (const trump of suits) {
        const game = fixture();
        game.state.trump = trump;
        const player = game.state.players[0];
        player.cards = deck();
        game.sortPlayerHand(player.cards);
        const stickers = Object.fromEntries(deck().map(c => [`${c.suit}${c.rank}`, `sticker:${c.suit}${c.rank}`]));
        const sandbox = {
            console: { log() {}, error(error) { throw error; } },
            playerCardsInPrivateChat: new Map([[player.id, { cards: [...player.cards], gameId: 1 }]]),
            cardStickers: stickers, EMOJI_PREFIX: 'select:', getEmojiByCard: (_chat, c) => `${c.suit}${c.rank}`,
        };
        vm.createContext(sandbox);
        vm.runInContext(`${compiled}\nthis.handler = handler;`, sandbox);
        let answer;
        await sandbox.handler({ from: { id: player.id }, answerInlineQuery: async results => { answer = results; } });
        const order = expected(player.cards, trump);
        assert.deepEqual(Array.from(answer, result => result.sticker_file_id), order.map(label => `sticker:${label}`));
        assert.deepEqual(Array.from(answer, result => result.input_message_content.message_text), order.map(label => `select:${label}`));
        assert.deepEqual(Array.from(answer, result => result.id), order.map((_label, index) => `card_${index}`));
    }
});
