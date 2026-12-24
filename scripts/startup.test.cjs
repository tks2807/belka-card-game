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
function boot({ enabled = true, rows = [savedGame()], launchError, listenError, locale = async () => 'ru', outgoingClock, send, query, mappings = new Map(), timers, api } = {}) {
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
        if (api) { const result = api(method, payload); if (result !== undefined) return result; }
        if (method === 'getMe') return { username: 'offline_test' };
        if (send && method.startsWith('send')) return send(method, payload);
        return { message_id: 1 };
    };
    const middleware = [];
    const bot = {
        telegram,
        use(fn) { middleware.push(fn); }, catch(handler) { handlers.set('catch', handler); }, command(name, handler) { handlers.set(name, handler); }, action(trigger, handler) { handlers.set(String(trigger), handler); }, hears() {}, start() {}, help() {},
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
        return query ? query(sql, params) : { rows: [] };
    } };
    const modules = {
        telegraf: { Telegraf: function () { return bot; }, Markup: require('telegraf').Markup },
        dotenv: { config() {} }, 'telegraf/filters': { message: type => type },
        './game/BelkaGame': { BelkaGame }, './services/StatsService': { StatsService: class {} },
        './services/ChatManager': { chatManager: { getActualChatId: id => mappings.get(id) ?? id, addMapping: (oldId, newId) => mappings.set(oldId, newId) } },
        './services/LocaleService': { LocaleService: class { get(chatId) { return locale(chatId); } async migrate() {} async set() {} } },
        './services/GameCoordinator': require('../dist/services/GameCoordinator'),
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
        setTimeout(fn, ms) { if (timers) { timers.push({ fn, ms }); return 1; } throw new Error('unexpected timer during startup'); }, clearTimeout() {}
    };
    vm.runInNewContext(compiled + '\nthis.state = { games, playerCardsInPrivateChat, emojiStores, getEmojiByCard, getCardByEmoji, applyMove, announceMove, makeAutoMoveLocalized, coordinator, saveGameState, deleteGameState };', sandbox);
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

test('rematch waits for old final-move ELO and records old match exactly once', async () => {
    const deliveries = [];
    const app = boot({ outgoingClock: instantClock(), send: async (_, payload) => { deliveries.push(payload.text); return { message_id: 0 }; } });
    app.database.resolve(); app.restoration.resolve(); await tick();
    const game = app.state.games.get(-1), state = game.state;
    const card = (rank, value) => ({ suit: '♠', rank, value });
    state.players.forEach(p => { p.cards = []; });
    state.players[3].cards = [card('Q', 3)];
    state.tableCards = ['A', 'K', '10'].map((rank, index) => ({ playerId: index + 1, card: card(rank, [11, 4, 10][index]) }));
    state.currentPlayerIndex = 3; state.currentRound = 8; state.trump = '♣';
    state.teams.team1.eyes = 11;
    state.teams.team1.score = 80; state.teams.team1.tricks = 5;
    state.teams.team2.score = 12; state.teams.team2.tricks = 2;
    const elo = deferred(); let ratings = 0, stats = 0, starts = 0; const statRows = [];
    game.statsService.updateTeamRatings = async () => {
        ratings++; await elo.promise;
        return new Map(state.players.map(p => [p.id, { oldElo: 1000, newElo: 1010, delta: 10, gamesPlayed: 1 }]));
    };
    game.statsService.updatePlayerStats = async (...args) => { stats++; statRows.push(args); };
    const start = game.startGame.bind(game);
    game.startGame = (...args) => { starts++; return start(...args); };
    const move = app.web().play({ chatId: -1, game, locale: 'ru' }, 4, '♠Q');
    await tick();
    assert.equal(ratings, 1);
    const rematch = app.handlers.get('rematch')({ chat: { id: -1 }, from: { id: 1 }, reply: async () => ({ message_id: 0 }) });
    await tick();
    assert.equal(starts, 0, 'rematch must not restart while old match awaits ELO');
    elo.resolve(); const finished = await move; await rematch; await tick();
    assert.equal(deliveries.filter(text => text === finished.roundResults).length, 1, 'old-match immutable final result survives rematch exactly once');
    assert.equal(starts, 1); assert.equal(ratings, 1); assert.equal(stats, 4);
    assert.deepEqual(statRows.map(row => [row[0], row[2], row[3], row[7], row[9]]), [
        [1, true, 108, -1, 8], [3, true, 108, -1, 8],
        [2, false, 12, -1, 8], [4, false, 12, -1, 8]
    ], 'stats contain old match totals/round/chat, never rematch zeroes');
    assert.equal(game.getGameState().isActive, true);
    assert.equal(game.getGameState().teams.team1.eyes, 0);
});


test('migration waits for old chat state work before publishing its new canonical identity', async () => {
    const mappings = new Map(), app = boot({ mappings });
    app.database.resolve(); app.restoration.resolve(); await tick();
    const held = deferred();
    const work = app.state.coordinator.run(-1, () => held.promise);
    await tick();
    const migration = app.handlers.get('catch')({ description: 'migrate to chat id -100' }, { chat: { id: -1 } });
    await tick();
    assert.equal(mappings.has(-1), false, 'mapping must not move ownership before in-flight work finishes');
    assert.equal(app.state.games.has(-1), true);
    held.resolve(); await work; await migration;
    assert.equal(mappings.get(-1), -100);
    assert.equal(app.state.games.has(-1), false);
    assert.equal(app.state.games.get(-100).getGameState().players[0].chatId, -100);
});


function instantClock() { let now = 0; return { now: () => now, sleep: async ms => { now += ms; } }; }
function finalTrick(game, eggs = false) {
    const state = game.state;
    const card = (rank, value) => ({ suit: '♠', rank, value });
    state.players.forEach(p => { p.cards = []; });
    state.players[3].cards = [card('Q', 3)];
    state.tableCards = ['A', 'K', '10'].map((rank, index) => ({ playerId: index + 1, card: card(rank, [11, 4, 10][index]) }));
    state.currentPlayerIndex = 3; state.currentRound = 8; state.trump = '♣';
    state.teams.team1.eyes = eggs ? 0 : 11;
    state.teams.team1.score = eggs ? 32 : 80; state.teams.team1.tricks = 4;
    state.teams.team2.score = eggs ? 60 : 12; state.teams.team2.tricks = 3;
    return state;
}

for (const transport of ['text', 'mini']) {
    test(`${transport} queued move validates its card and turn AFTER eggs stats and real redeal`, async () => {
        const app = boot({ outgoingClock: instantClock() });
        app.database.resolve(); app.restoration.resolve(); await tick();
        const game = app.state.games.get(-1), state = finalTrick(game, true);
        const held = deferred(); let stats = 0, calls = 0;
        game.statsService.updatePlayerStats = async () => { if (++stats === 1) await held.promise; };
        const move = game.makeMove.bind(game);
        game.makeMove = (...args) => { calls++; return move(...args); };
        const first = app.web().play({ chatId: -1, game, locale: 'ru' }, 4, '♠Q');
        await tick(); assert.equal(stats, 1);
        // Force a deterministic new hand after the REAL deal/sort, with old card absent.
        const deal = game.dealCards.bind(game);
        game.dealCards = () => { deal(); state.players[3].cards = [{ suit: '♥', rank: '7', value: 7 }]; };
        let done = false;
        const second = transport === 'mini'
            ? app.web().play({ chatId: -1, game, locale: 'ru' }, 4, '♠Q')
            : [...app.handlers].find(([key]) => Array.isArray(key))[1]({ chat: { id: -1 }, from: { id: 4 }, message: { text: '♠Q' }, reply: async () => ({ message_id: 0 }) });
        second.then(() => { done = true; }); await tick();
        assert.equal(done, false); assert.equal(calls, 1);
        held.resolve(); await first; const result = await second;
        if (transport === 'mini') assert.equal(result.success, false);
        assert.equal(calls, 1, 'stale old hand selection must never enter engine after redeal');
        assert.equal(stats, 4); assert.equal(state.eggsTiebreaker, true);
        assert.deepEqual(state.players[3].cards.map(c => `${c.suit}${c.rank}`), ['♥7']);
    });
}

test('real persistence captures deep JSON synchronously and cannot resurrect after ordered delete', async () => {
    const held = deferred(), writes = []; let stored;
    const app = boot({ rows: [], query: async (sql, params) => {
        writes.push([sql, params]);
        if (writes.length === 1) await held.promise;
        if (sql.includes('INSERT INTO')) stored = JSON.parse(params[1]); else stored = undefined;
        return { rows: [] };
    } });
    const game = new BelkaGame(-1); game.addPlayer({ id: 1, username: 'old', chatId: -1 });
    const old = app.state.saveGameState(-1, game);
    game.state.players[0].username = 'new';
    const newer = app.state.saveGameState(-1, game);
    game.state.players[0].username = 'mutated after scheduling';
    const remove = app.state.deleteGameState(-1);
    await tick(); assert.equal(writes.length, 1);
    assert.equal(JSON.parse(writes[0][1][1]).players[0].username, 'old');
    held.resolve(); await Promise.all([old, newer, remove]);
    assert.equal(writes.length, 3);
    assert.equal(JSON.parse(writes[1][1][1]).players[0].username, 'new');
    assert.match(writes[2][0], /DELETE/); assert.equal(stored, undefined);
});

for (const name of ['join', 'startbelka', 'startwalka', 'rematch', 'giveup', 'clearbot', 'swap', 'swapcancel', 'state', 'lasttrick']) {
    test(`registered /${name} waits for canonical chat lock without blocking another chat`, async () => {
        const mappings = new Map([[-9, -1]]);
        const app = boot({ mappings, outgoingClock: instantClock() });
        app.database.resolve(); app.restoration.resolve(); await tick();
        const held = deferred();
        const first = app.state.coordinator.run(-1, () => held.promise);
        await tick(); let done = false;
        const action = app.handlers.get(name)({ chat: { id: -9 }, from: { id: 1, username: 'p1' }, reply: async () => ({ message_id: 0 }) });
        action.then(() => { done = true; }); await tick(); assert.equal(done, false);
        let other = false; await app.state.coordinator.run(-2, () => { other = true; });
        assert.equal(other, true);
        held.resolve(); await first; await action;
        assert.equal(done, true); assert.deepEqual(app.errors, []);
    });
}

test('a hung command reply leaves the real next MiniApp move unblocked and runs outside ownership', async () => {
    const hung = deferred(), app = boot({ outgoingClock: instantClock() });
    app.database.resolve(); app.restoration.resolve(); await tick();
    const game = app.state.games.get(-1), player = game.state.players[0], card = player.cards[0];
    let sending = false;
    await app.handlers.get('join')({ chat: { id: -1 }, from: { id: 1 }, reply: () => {
        assert.equal(app.state.coordinator.owns(-1), false); sending = true; return hung.promise;
    } });
    assert.equal(sending, true);
    const result = await app.web().play({ chatId: -1, game, locale: 'ru' }, 1, `${card.suit}${card.rank}`);
    assert.equal(result.success, true); hung.resolve({ message_id: 0 });
});

test('endGame exception releases actual handler lock for clearbot', async () => {
    const app = boot({ outgoingClock: instantClock() });
    app.database.resolve(); app.restoration.resolve(); await tick();
    const game = app.state.games.get(-1); finalTrick(game);
    const failure = new Error('ELO offline');
    // endGame itself normally catches rating errors; force an outer engine failure.
    game.endGame = async () => { throw failure; };
    await assert.rejects(app.web().play({ chatId: -1, game, locale: 'ru' }, 4, '♠Q'), error => error === failure);
    await app.handlers.get('clearbot')({ chat: { id: -1 }, from: { id: 1 }, reply: async () => ({ message_id: 0 }) });
    assert.equal(app.state.games.has(-1), false);
});

test('lasttrick keeps deletion scheduling after delivery outside the game lock', async () => {
    const timers = [], app = boot({ timers });
    app.database.resolve(); app.restoration.resolve(); await tick();
    await app.handlers.get('lasttrick')({ chat: { id: -1 }, from: { id: 1 }, reply: async () => ({ message_id: 42 }) });
    await tick();
    assert.equal(timers.length, 1); assert.equal(timers[0].ms, 3000);
    assert.deepEqual(app.errors, []);
});


test('language callback stages even command-menu API outside ownership without waiting for it', async () => {
    const hung = deferred(); let inside, settled = false;
    const app = boot({ api: (method, payload) => {
        if (method === 'setMyCommands' && payload.scope) {
            inside = app.state.coordinator.owns(-1); return hung.promise;
        }
    } });
    const language = [...app.handlers].find(([key]) => String(key).includes('language:'))[1];
    const action = language({ chat: { id: -1 }, match: ['', 'kk'], answerCbQuery: async () => {}, editMessageText: async () => {} });
    action.then(() => { settled = true; }); await tick();
    assert.equal(inside, false); assert.equal(settled, true);
    hung.resolve(true); await action;
});


for (const transport of ['text', 'mini', 'auto']) {
    test(`${transport} real transport attempts are outside state ownership`, async () => {
        let sends = 0;
        const app = boot({ outgoingClock: instantClock(), send: async () => {
            assert.equal(app.state.coordinator.owns(-1), false); sends++; return { message_id: 0 };
        } });
        app.database.resolve(); app.restoration.resolve(); await tick();
        const game = app.state.games.get(-1), player = game.state.players[0], card = player.cards[0];
        if (transport === 'auto') await app.state.makeAutoMoveLocalized(-1, player.id);
        else if (transport === 'mini') await app.web().play({ chatId: -1, game, locale: 'ru' }, player.id, `${card.suit}${card.rank}`);
        else await [...app.handlers].find(([key]) => Array.isArray(key))[1]({
            chat: { id: -1 }, from: { id: player.id }, message: { text: `${card.suit}${card.rank}` },
            reply: (text, extra) => app.bot.telegram.sendMessage(-1, text, extra)
        });
        await tick(); assert.ok(sends > 0); assert.equal(game.state.currentPlayerIndex, 1);
        assert.deepEqual(app.errors, []);
    });
}

test('entrypoint persistence logs a rejected save and the next save/delete still complete', async () => {
    let writes = 0;
    const app = boot({ rows: [], query: async () => { if (++writes === 1) throw new Error('offline write'); return { rows: [] }; } });
    const game = new BelkaGame(-1);
    const first = app.state.saveGameState(-1, game);
    const next = app.state.saveGameState(-1, game);
    const remove = app.state.deleteGameState(-1);
    await Promise.all([first, next, remove]);
    assert.equal(writes, 3);
    assert.equal(app.errors.length, 1);
    assert.match(String(app.errors[0][1]), /offline write/);
});


test('canonical auto-move waits for state lock and rechecks the current turn inside it', async () => {
    const app = boot({ mappings: new Map([[-9, -1]]), outgoingClock: instantClock() });
    app.database.resolve(); app.restoration.resolve(); await tick();
    const game = app.state.games.get(-1), held = deferred(); let moves = 0;
    const make = game.makeMove.bind(game); game.makeMove = (...args) => { moves++; return make(...args); };
    const first = app.state.coordinator.run(-1, async () => { await held.promise; game.state.currentPlayerIndex = 1; });
    await tick(); const auto = app.state.makeAutoMoveLocalized(-9, 1);
    await tick(); assert.equal(moves, 0);
    held.resolve(); await first; await auto;
    assert.equal(moves, 0, 'timer for previous player becomes a no-op after queued turn change');
});

test('real swap seat changes are serialized with a queued start and cannot edit the started match', async () => {
    const app = boot({ outgoingClock: instantClock() });
    app.database.resolve(); app.restoration.resolve(); await tick();
    const game = app.state.games.get(-1); game.state.isActive = false;
    const context = id => ({ chat: { id: -1 }, from: { id, username: `p${id}` }, reply: async () => ({ message_id: 0 }) });
    await app.handlers.get('swap')(context(1));
    const swap = app.handlers.get('swap')(context(2));
    const start = app.handlers.get('startbelka')(context(1));
    await Promise.all([swap, start]);
    assert.deepEqual(game.state.players.map(p => p.id), [2, 1, 3, 4]);
    assert.equal(game.state.isActive, true);
    await app.handlers.get('swap')(context(3));
    assert.deepEqual(game.state.players.map(p => p.id), [2, 1, 3, 4]);
    assert.deepEqual(app.errors, []);
});
