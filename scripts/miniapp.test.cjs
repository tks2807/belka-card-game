const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
// Tests never contact Telegram or the database.
require.cache[require.resolve('../dist/db')] = { exports: { __esModule: true, default: { query: async () => ({ rows: [] }) } } };
const { BelkaGame } = require('../dist/game/BelkaGame');
const { createWebApp, tableView, verifyInitData } = require('../dist/webapp');
console.log = () => {};

const TOKEN = 'offline-test';
const card = id => ({ suit: id[0], rank: id.slice(1), value: 1 });
function sign(fields = {}, token = TOKEN) {
    const data = { auth_date: String(Math.floor(Date.now() / 1000)), user: '{"id":1}', ...fields };
    const check = Object.keys(data).sort().map(key => `${key}=${data[key]}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    return new URLSearchParams({ ...data, hash: crypto.createHmac('sha256', secret).update(check).digest('hex') }).toString();
}
function startedGame() {
    const game = new BelkaGame(-1);
    for (let id = 1; id <= 4; id++) game.addPlayer({ id, username: `p${id}`, chatId: -1 });
    game.startGame('belka');
    return game;
}

test('initData: accepts only fresh data signed with the bot token', () => {
    assert.deepEqual(verifyInitData(sign({ start_param: '-100' }), TOKEN), { userId: 1, startParam: '-100' });
    assert.equal(verifyInitData(sign({}, 'other-token'), TOKEN), null);
    assert.equal(verifyInitData(sign().replace('%3A1%7D', '%3A2%7D'), TOKEN), null, 'tampered user id');
    assert.equal(verifyInitData(sign({ auth_date: '1000' }), TOKEN), null, 'expired');
    assert.equal(verifyInitData(sign({ auth_date: 'x' }), TOKEN), null);
    assert.equal(verifyInitData(sign({ user: 'null' }), TOKEN), null);
    assert.equal(verifyInitData('', TOKEN), null);
});

test('table view: own hand only, seats rotate, hidden suits stay hidden', () => {
    const game = startedGame();
    const { players } = game.getGameState();
    for (const [index, player] of players.entries()) {
        const view = tableView({ chatId: -1, game, locale: 'ru' }, player.id);
        assert.deepEqual(view.hand, player.cards.map(c => c.suit + c.rank));
        assert.equal(view.seats[0].name, player.username);
        assert.equal(view.seats[1].name, players[(index + 1) % 4].username);
        assert.equal(view.turn, (4 - index) % 4);
        assert.ok(view.seats.every(seat => seat.suit === null), 'first-round suits reveal the ♣J holder');
        const json = JSON.stringify(view);
        for (const other of players.filter(p => p !== player)) {
            for (const c of other.cards) assert.equal(json.includes(`"${c.suit}${c.rank}"`), false, 'leaked card');
        }
    }
});

test('table view: works in a lobby with empty seats', () => {
    const game = new BelkaGame(-1);
    game.addPlayer({ id: 1, username: 'p1', chatId: -1 });
    game.addPlayer({ id: 2, username: 'p2', chatId: -1 });
    const view = tableView({ chatId: -1, game, locale: 'kk' }, 2);
    assert.deepEqual(view.seats.map(seat => seat?.name), ['p2', undefined, undefined, 'p1']);
    assert.equal(view.turn, null);
});

test('HTTP: auth, seating, illegal and legal moves, static files', async () => {
    const game = startedGame();
    const { players } = game.getGameState();
    players[0].cards = ['♠9', '♥K'].map(card);
    players[1].cards = ['♠7', '♥7'].map(card);
    const server = createWebApp({
        token: TOKEN,
        findTable: async id => players.some(p => p.id === id) ? { chatId: -1, game, locale: 'ru' } : undefined,
        play: (_table, id, wanted) => game.makeMove(id, players.find(p => p.id === id).cards.findIndex(c => c.suit + c.rank === wanted))
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, user, body) => {
        const response = await fetch(base + path, {
            method: body === undefined ? 'GET' : 'POST', body,
            headers: user ? { Authorization: `tma ${sign({ user: `{"id":${user}}` })}` } : {}
        });
        return { status: response.status, data: await response.json() };
    };
    const move = (user, id) => call('/api/move', user, JSON.stringify({ card: id }));
    try {
        assert.equal((await call('/api/state')).status, 401);
        assert.equal((await call('/api/state', 99)).status, 404);
        assert.equal((await call('/api/move', 1, 'not json')).status, 400);
        assert.equal((await call('/api/move', 1, JSON.stringify({ card: 'x'.repeat(5000) }))).status, 400);

        assert.equal((await move(2, '♠7')).data.ok, false, 'not your turn');
        assert.equal((await move(1, '♠A')).data.ok, false, 'card not in hand');
        const lead = await move(1, '♠9');
        assert.equal(lead.data.ok, true);
        assert.deepEqual(lead.data.view.table, [{ seat: 0, card: '♠9' }]);

        const illegal = await move(2, '♥7');
        assert.equal(illegal.data.ok, false);
        assert.match(illegal.data.message, /Нельзя/);
        assert.deepEqual(illegal.data.view.hand, ['♠7', '♥7'], 'illegal card stays in hand');
        assert.deepEqual((await move(2, '♠7')).data.view.table, [{ seat: 3, card: '♠9' }, { seat: 0, card: '♠7' }]);

        for (const file of ['/', '/main.js', '/scene.js', '/vendor/three.module.js', '/vendor/three.core.js']) {
            assert.equal((await fetch(base + file)).status, 200, file);
        }
        for (const file of ['/package.json', '/%2e%2e/package.json', '/../.env']) assert.equal((await fetch(base + file)).status, 404, file);
    } finally {
        server.close();
        server.closeAllConnections();
    }
});
