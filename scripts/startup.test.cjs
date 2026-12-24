const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Only the real engine/i18n are imported; app dependencies below cannot reach live services.
require.cache[require.resolve('../dist/db')] = { exports: { __esModule: true, default: {
    query: async () => ({ rows: [] })
} } };
const { BelkaGame } = require('../dist/game/BelkaGame');
const i18n = require('../dist/i18n');
const titles = require('../dist/i18n/titles');
const compiled = fs.readFileSync(require.resolve('../dist/index'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve, reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
}
function savedGame(chatId = -1) {
    const game = new BelkaGame(chatId);
    for (let id = 1; id <= 4; id++) game.addPlayer({ id, username: `p${id}`, chatId });
    game.startGame();
    return { chat_id: String(chatId), game_state: JSON.parse(JSON.stringify(game.getSerializableState())) };
}
function boot({ enabled = true, rows = [savedGame()], launchError, listenError, locale = async () => 'ru', outgoingClock, send } = {}) {
    const database = deferred();
    const restoration = deferred();
    const events = [];
    const queries = [];
    const errors = [];
    const exits = [];
    const handlers = new Map();
    const launch = deferred(); // Telegraf long polling normally never resolves while running.
    let webOptions;
    const telegram = new (require('telegraf').Telegram)('offline');
    telegram.callApi = async (method, payload) => {
        if (method === 'getMe') return { username: 'offline_test' };
        if (send && method.startsWith('send')) return send(method, payload);
        return { message_id: 1 };
    };
    const middleware = [];
    const bot = {
        telegram,
        use(fn) { middleware.push(fn); }, catch() {}, command() {}, action() {}, hears() {}, start() {}, help() {},
        on(event, handler) { handlers.set(event, handler); },
        launch(onLaunch) {
            events.push('polling');
            if (launchError) return Promise.reject(launchError);
            onLaunch?.();
            return launch.promise;
        },
        stop() { events.push('stop'); }
    };
    const server = {
        on() {},
        listen() { events.push('listen'); if (listenError) throw listenError; return this; },
        close() { events.push('close'); }, closeAllConnections() {}
    };
    const pool = { query: async (sql, params) => {
        queries.push([sql, params]);
        if (sql.startsWith('SELECT chat_id, game_state')) {
            events.push('restore');
            await restoration.promise;
            return { rows };
        }
        return { rows: [] };
    } };
    const modules = {
        telegraf: { Telegraf: function () { return bot; }, Markup: require('telegraf').Markup },
        dotenv: { config() {} }, 'telegraf/filters': { message: type => type },
        './game/BelkaGame': { BelkaGame }, './services/StatsService': { StatsService: class {} },
        './services/ChatManager': { chatManager: { getActualChatId: id => id } },
        './services/LocaleService': { LocaleService: class { get(chatId) { return locale(chatId); } } },
        './i18n': i18n, './i18n/titles': titles,
        './services/OutgoingQueue': { ...require('../dist/services/OutgoingQueue'),
            OutgoingQueue: class extends require('../dist/services/OutgoingQueue').OutgoingQueue {
                constructor() { super(outgoingClock); }
            } },
        './webapp': { createWebApp(options) { webOptions = options; return server; } },
        './db/setupDatabase': { __esModule: true, default: () => database.promise },
        './db': { __esModule: true, default: pool },
        tslib: require('tslib'), https: {}, 'https-proxy-agent': {}, 'node-fetch': {}, 'socks-proxy-agent': {}
    };
    const sandbox = {
        require(name) { assert.ok(Object.hasOwn(modules, name), `unexpected app import: ${name}`); return modules[name]; },
        exports: {}, console: { log() {}, error: (...args) => errors.push(args) },
        process: { env: { MINI_APP_ENABLED: String(enabled), BOT_TOKEN: 'offline-test' }, once() {}, exit: code => exits.push(code) },
        setTimeout() { throw new Error('unexpected timer during startup'); }, clearTimeout() {}
    };
    vm.runInNewContext(compiled + '\nthis.state = { games, playerCardsInPrivateChat, emojiStores, getEmojiByCard, getCardByEmoji, applyMove, announceMove, makeAutoMoveLocalized };', sandbox);
    return { database, restoration, events, queries, errors, exits, handlers, bot, middleware, state: sandbox.state,
        web: () => webOptions, rows, launch, process: sandbox.process };
}

function fakeClock() {
    let now = 0;
    const timers = [];
    return { now: () => now, sleep: ms => new Promise(resolve => timers.push({ at: now + ms, resolve })),
        async advance(ms) {
            now += ms;
            for (const timer of timers.splice(0)) {
                if (timer.at <= now) timer.resolve(); else timers.push(timer);
            }
            await tick();
        } };
}

test('entrypoint installs the shared queue before any game or command sends', async () => {
    const time = fakeClock();
    const calls = [];
    const app = boot({ rows: [], outgoingClock: time, send: async (_, payload) => {
        calls.push([payload.text, time.now()]); return { message_id: calls.length };
    } });
    const a = app.bot.telegram.sendMessage(-1, 'a');
    const b = app.bot.telegram.sendMessage(-1, 'b');
    await tick();
    assert.deepEqual(calls, [['a', 0]]);
    await time.advance(3100);
    await Promise.all([a, b]);
    assert.deepEqual(calls, [['a', 0], ['b', 3100]]);
});

for (const code of [400, 403]) {
    test(`announceMove still attempts final results when summary fails with ${code}`, async () => {
        const app = boot({ rows: [] });
        const calls = [];
        const game = { getGameState: () => ({ isActive: false, players: [], currentPlayerIndex: 0 }) };
        await app.state.announceMove(-1, game, { success: true, isRoundComplete: true, isGameRoundComplete: true,
            roundSummary: 'summary', roundResults: 'final ELO results' }, async text => {
            calls.push(text);
            if (text === 'summary') throw Object.assign(new Error('summary failed'), { response: { error_code: code } });
            return { message_id: 1 };
        }).catch(() => {});
        assert.deepEqual(calls, ['summary', 'final ELO results']);
    });
}

test('announceMove still attempts final results when summary throws synchronously', async () => {
    const app = boot({ rows: [] });
    const calls = [];
    const failure = new Error('synchronous summary failure');
    const game = { getGameState: () => ({ isActive: false, players: [], currentPlayerIndex: 0 }) };
    const announcement = app.state.announceMove(-1, game, { success: true, isRoundComplete: true,
        isGameRoundComplete: true, roundSummary: 'summary', roundResults: 'final ELO results' }, text => {
        calls.push(text);
        if (text === 'summary') throw failure;
        return Promise.resolve({ message_id: 1 });
    });
    await announcement.catch(() => {});
    assert.deepEqual(calls, ['summary', 'final ELO results']);
    await assert.doesNotReject(announcement);
    assert.ok(app.errors.some(args => args[0] === '[NOTIFY] Round notification failed:' && args[1] === failure));
});

test('announceMove enqueues final results independently of a still pending summary', async () => {
    const app = boot({ rows: [] });
    const summary = deferred();
    const calls = [];
    const game = { getGameState: () => ({ isActive: false, players: [], currentPlayerIndex: 0 }) };
    const announcement = app.state.announceMove(-1, game, { success: true, isRoundComplete: true,
        isGameRoundComplete: true, roundSummary: 'summary', roundResults: 'results' }, text => {
        calls.push(text);
        return text === 'summary' ? summary.promise : Promise.resolve({ message_id: 1 });
    });
    await tick();
    assert.deepEqual(calls, ['summary', 'results']);
    summary.resolve({ message_id: 2 });
    await announcement;
});

for (const finish of [false, true]) {
    test(`announceMove discards obsolete burst snapshots${finish ? ' at match end, keeping final results' : ', keeping only the latest'}`, async () => {
        const time = fakeClock();
        const calls = [];
        const app = boot({ rows: [], outgoingClock: time, send: async (_, payload) => {
            calls.push(payload.text); return { message_id: calls.length };
        } });
        const state = { isActive: true, players: [], currentPlayerIndex: 0, tableCards: [] };
        const game = { getGameState: () => state };
        app.state.games.set(-1, game);
        await app.bot.telegram.sendMessage(-1, 'warm');
        const deliveries = [];
        for (let i = 1; i <= 3; i++) {
            state.players = [{ id: i, username: `p${i}` }];
            deliveries.push(app.state.announceMove(-1, game, { success: true },
                (text, extra) => app.bot.telegram.sendMessage(-1, text, extra)));
        }
        if (finish) {
            state.isActive = false;
            deliveries.push(app.state.announceMove(-1, game, { success: true, isRoundComplete: true,
                isGameRoundComplete: true, roundSummary: 'summary', roundResults: 'results' },
                (text, extra) => app.bot.telegram.sendMessage(-1, text, extra)));
        }
        await tick();
        await time.advance(3100);
        if (finish) {
            assert.deepEqual(calls, ['warm', 'summary']);
            await time.advance(3100);
            assert.deepEqual(calls, ['warm', 'summary', 'results']);
        } else {
            assert.equal(calls.length, 2);
            assert.ok(calls[1].includes('p3'), 'only the latest next-player snapshot should be delivered');
        }
        await Promise.all(deliveries);
    });
}

for (const transport of ['text', 'mini']) {
    test(`${transport} move commits and returns while outgoing chat queue is paused`, async () => {
        const time = fakeClock();
        const calls = [];
        const app = boot({ outgoingClock: time, send: async (_, payload) => {
            calls.push(payload); return { message_id: calls.length };
        } });
        app.database.resolve(); app.restoration.resolve(); await tick();
        const game = app.state.games.get(-1);
        const player = game.getGameState().players[0];
        const before = player.cards.length;
        const card = `${player.cards[0].suit}${player.cards[0].rank}`;
        await app.bot.telegram.sendMessage(-1, 'warm');
        let settled = false;
        const action = transport === 'mini'
            ? app.web().play({ chatId: -1, game, locale: 'ru' }, player.id, card)
            : [...app.handlers].find(([key]) => Array.isArray(key))[1]({
                chat: { id: -1 }, from: { id: player.id }, message: { text: card },
                reply: (text, extra) => app.bot.telegram.sendMessage(-1, text, extra)
            });
        action.then(() => { settled = true; });
        await tick();
        assert.equal(player.cards.length, before - 1);
        assert.equal(game.getGameState().currentPlayerIndex, 1);
        assert.equal(settled, true, 'move acceptance must not wait for notification cooldown');
        assert.equal(calls.length, 1);
        await time.advance(3100);
        await action;
        assert.equal(calls.length, 2);
        assert.match(calls[1].text, /p2/);
        assert.equal(calls[1].reply_markup.inline_keyboard.length, 1);
    });
}

for (const failure of [400, 403, 10, 26]) {
    test(`real final move + announce queue: ${failure < 100 ? `429/${failure}s` : `summary ${failure}`} never replays engine or ratings`, async () => {
        const time = fakeClock();
        const attempts = [];
        let resultAttempts = 0;
        const app = boot({ outgoingClock: time, send: async (_, payload) => {
            attempts.push({ payload, at: time.now() });
            if (payload.text.includes('ELO')) {
                if (++resultAttempts === 1 && failure < 100) throw Object.assign(new Error('limited'), {
                    response: { error_code: 429, parameters: { retry_after: failure } }
                });
            } else if (failure >= 100) throw Object.assign(new Error('bad summary'), { response: { error_code: failure } });
            return { message_id: attempts.length };
        } });
        app.database.resolve(); app.restoration.resolve(); await tick();
        const game = app.state.games.get(-1);
        const state = game.state;
        const card = (rank, value) => ({ suit: '♠', rank, value });
        state.players.forEach(p => { p.cards = []; });
        state.players[3].cards = [card('Q', 3)];
        state.tableCards = ['A', 'K', '10'].map((rank, index) => ({ playerId: index + 1, card: card(rank, [11, 4, 10][index]) }));
        state.currentPlayerIndex = 3;
        state.currentRound = 8;
        state.trump = '♣';
        state.teams.team1.eyes = 11;
        state.teams.team1.score = 80; state.teams.team1.tricks = 5;
        state.teams.team2.score = 12; state.teams.team2.tricks = 2;
        let ratings = 0, stats = 0, moves = 0, ends = 0;
        game.statsService.updateTeamRatings = async () => {
            ratings++;
            return new Map(state.players.map(p => [p.id, { oldElo: 1000, newElo: 1010, delta: 10, gamesPlayed: 1 }]));
        };
        game.statsService.updatePlayerStats = async () => { stats++; };
        const makeMove = game.makeMove.bind(game), endGame = game.endGame.bind(game);
        game.makeMove = (...args) => { moves++; return makeMove(...args); };
        game.endGame = (...args) => { ends++; return endGame(...args); };
        const result = await app.web().play({ chatId: -1, game, locale: 'ru' }, 4, '♠Q');
        await tick();
        assert.equal(result.success, true);
        assert.equal(state.isActive, false);
        assert.match(result.roundResults, /ELO/);
        const stateAfter = JSON.stringify(game.getSerializableState());
        await time.advance(3100);
        if (failure < 100) {
            assert.equal(attempts.length, 2);
            await time.advance(failure * 1000 - 1);
            assert.equal(attempts.length, 2);
            await time.advance(1);
            assert.equal(attempts.length, 3);
            assert.equal(attempts[2].at, 3100 + failure * 1000);
            assert.strictEqual(attempts[1].payload, attempts[2].payload, 'retry the exact transport payload');
        } else {
            assert.equal(attempts.length, 2, 'summary failure cannot suppress final results');
        }
        assert.equal(moves, 1); assert.equal(ends, 1); assert.equal(ratings, 1); assert.equal(stats, 4);
        assert.equal(JSON.stringify(game.getSerializableState()), stateAfter);
        assert.equal(app.queries.filter(([sql]) => sql.startsWith('DELETE FROM active_games')).length, 1);
    });
}

test('auto-move notification uses the same independent final-result announcement path', async () => {
    const time = fakeClock(), calls = [];
    const app = boot({ rows: [], outgoingClock: time, send: async (_, payload) => {
        calls.push(payload.text);
        if (payload.text === 'summary') throw Object.assign(new Error('bad summary'), { response: { error_code: 400 } });
        return { message_id: calls.length };
    } });
    const state = { isActive: true, currentPlayerIndex: 0, tableCards: [],
        players: [{ id: 1, username: 'p1', cards: [{ suit: '♠', rank: 'Q' }] }] };
    let moves = 0;
    app.state.games.set(-1, { getGameState: () => state, async makeMove() {
        moves++; state.isActive = false;
        return { success: true, isRoundComplete: true, isGameRoundComplete: true, roundSummary: 'summary', roundResults: 'results' };
    } });
    const action = app.state.makeAutoMoveLocalized(-1, 1);
    await tick();
    await time.advance(3100);
    assert.equal(calls[1], 'summary');
    await time.advance(3100);
    assert.equal(calls[2], 'results');
    await action;
    assert.equal(moves, 1);
});

test('DB and complete restoration gate polling and MiniApp, even when launch never resolves', async () => {
    const app = boot({ rows: [savedGame(-1), savedGame(-2)] });
    await tick();
    assert.deepEqual(app.events, [], 'no moves accepted before DB setup');
    app.database.resolve();
    await tick();
    assert.deepEqual(app.events, ['restore'], 'neither transport starts while saved rows are loading');
    app.restoration.resolve();
    await tick();
    assert.equal(app.state.games.size, 2, 'every saved match is restored without awaiting long polling');
    assert.ok(app.events.includes('polling'));
    assert.ok(app.events.includes('listen'));
    assert.deepEqual(app.errors, []);
    assert.equal(app.queries.filter(([sql]) => !sql.startsWith('SELECT')).length, 0, 'restoration does not rewrite rows');
});

test('restored real match has inline cards and fresh token mapping and accepts its next move', async () => {
    const app = boot({ enabled: false });
    app.database.resolve();
    app.restoration.resolve();
    await tick();
    assert.equal(app.web(), undefined, 'disabled MiniApp is not constructed');
    assert.ok(!app.events.includes('listen'));
    const game = app.state.games.get(-1);
    const state = game.getGameState();
    const player = state.players[state.currentPlayerIndex];
    const handSize = player.cards.length;
    const card = player.cards[0];
    assert.deepEqual(Array.from(app.state.playerCardsInPrivateChat.get(player.id)?.cards ?? []), player.cards,
        'private hand cache must exist immediately after restore');
    const emoji = app.state.getEmojiByCard(-1, card);
    assert.ok(emoji, 'restored cards have usable text-selection tokens');
    assert.equal(app.state.getCardByEmoji(-1, emoji).suit, card.suit);
    assert.equal(app.state.getCardByEmoji(-1, emoji).rank, card.rank);
    let answer;
    await app.handlers.get('inline_query')({ from: { id: player.id }, answerInlineQuery: async result => { answer = result; } });
    assert.equal(answer.length, handSize);
    assert.ok(answer.every(result => !result.input_message_content.message_text.endsWith('null')));
    const result = await app.state.applyMove(-1, game, player.id, 0);
    assert.equal(result.success, true);
    assert.equal(player.cards.length, handSize - 1);
    assert.equal(game.getGameState().currentPlayerIndex, 1);
    assert.equal(game.getGameState().tableCards.length, 1);
    assert.ok(app.queries.some(([sql]) => sql.includes('INSERT INTO active_games')), 'move is persisted through real app helper');
    assert.equal(app.state.playerCardsInPrivateChat.get(player.id).cards.length, handSize - 1);
});

test('inactive rows are left intact even if a later saved match is corrupt', async () => {
    const inactive = savedGame(-2);
    inactive.game_state.isActive = false;
    const broken = savedGame(-3);
    broken.game_state.playerSuitMap = {};
    const app = boot({ rows: [savedGame(-1), inactive, broken] });
    const before = JSON.stringify(app.rows);
    app.database.resolve();
    app.restoration.resolve();
    await tick();
    assert.ok(!app.events.includes('listen'));
    assert.ok(!app.events.includes('polling'));
    assert.equal(app.process.exitCode, 1);
    assert.ok(app.queries.every(([sql]) => sql.startsWith('SELECT')), 'failed recovery must not delete even inactive rows');
    assert.equal(JSON.stringify(app.rows), before);
});

test('missing saved state is not treated as an empty table that can be overwritten', async () => {
    const app = boot({ rows: [{ chat_id: '-1', game_state: null }] });
    app.database.resolve();
    app.restoration.resolve();
    await tick();
    assert.ok(!app.events.includes('listen'));
    assert.ok(!app.events.includes('polling'));
    assert.equal(app.process.exitCode, 1);
    assert.ok(app.queries.every(([sql]) => sql.startsWith('SELECT')));
});

test('both transports wait for the last match, not only the active_games query', async () => {
    const lastLocale = deferred();
    const app = boot({ rows: [savedGame(-1), savedGame(-2)], locale: async id => id === -2 ? lastLocale.promise : 'ru' });
    app.database.resolve();
    app.restoration.resolve();
    await tick();
    assert.equal(app.state.games.size, 1);
    assert.deepEqual(app.events, ['restore']);
    lastLocale.resolve('kk');
    await tick();
    assert.equal(app.state.games.size, 2);
    assert.ok(app.events.includes('listen'));
    assert.ok(app.events.includes('polling'));
});

test('empty storage starts normally with MiniApp disabled', async () => {
    const app = boot({ rows: [], enabled: false });
    app.database.resolve();
    app.restoration.resolve();
    await tick();
    assert.deepEqual(app.events, ['restore', 'polling']);
    assert.deepEqual(app.errors, []);
});

for (const stage of ['launch', 'listen']) {
    test(`${stage} rejection is handled and closes MiniApp without an unhandled rejection`, async () => {
        const failure = new Error(`offline ${stage} failure`);
        const app = boot({ [`${stage}Error`]: failure });
        app.database.resolve();
        app.restoration.resolve();
        await tick();
        assert.equal(app.state.games.size, 1, 'failure happens only after restoration');
        assert.ok(app.events.includes('close'));
        assert.equal(app.process.exitCode, 1);
        assert.ok(app.errors.some(args => args.includes(failure)));
        assert.ok(app.queries.every(([sql]) => sql.startsWith('SELECT')));
        if (stage === 'listen') assert.ok(!app.events.includes('polling'));
    });
}

test('DB setup rejection never attempts restoration or starts a transport', async () => {
    const app = boot();
    const failure = new Error('offline DB setup failure');
    app.database.reject(failure);
    await tick();
    assert.deepEqual(app.events.filter(event => event !== 'close'), []);
    assert.equal(app.queries.length, 0);
    assert.equal(app.process.exitCode, 1);
    assert.ok(app.errors.some(args => args.includes(failure)));
});

test('failed restoration query fails closed and never changes saved rows', async () => {
    const app = boot();
    const before = JSON.stringify(app.rows);
    app.database.resolve();
    await tick();
    const failure = new Error('offline restore query failure');
    app.restoration.reject(failure);
    await tick();
    assert.ok(!app.events.includes('polling'), 'no Telegram moves on restore failure');
    assert.ok(!app.events.includes('listen'), 'no MiniApp moves on restore failure');
    assert.equal(app.process.exitCode, 1);
    assert.ok(app.errors.some(args => args.includes(failure)));
    assert.equal(JSON.stringify(app.rows), before);
    assert.ok(app.queries.every(([sql]) => sql.startsWith('SELECT')));
});
