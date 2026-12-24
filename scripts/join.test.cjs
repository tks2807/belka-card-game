const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Telegraf, Markup } = require('telegraf');

// Import the real engine only after isolating its persistence dependency.
require.cache[require.resolve('../dist/db')] = { exports: { __esModule: true, default: {
    query: async () => ({ rows: [] })
} } };
const { BelkaGame } = require('../dist/game/BelkaGame');
const i18n = require('../dist/i18n');
const outgoing = require('../dist/services/OutgoingQueue');
const compiled = fs.readFileSync(require.resolve('../dist/index'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve;
    const promise = new Promise(ok => { resolve = ok; });
    return { promise, resolve };
}
function harness(locale, { actualChatId = -1, send, control, api, stats = {}, clock } = {}) {
    const calls = [], errors = [], queries = [], times = [];
    let now = 0;
    const bot = new Telegraf('offline', { telegram: { webhookReply: false } });
    bot.botInfo = { id: 99, is_bot: true, username: 'offline' };
    // VM regex literals are from another realm; normalize callback triggers for Telegraf.
    const action = bot.action.bind(bot);
    bot.action = (trigger, ...handlers) => action(new RegExp(trigger.source, trigger.flags), ...handlers);
    const raw = async (method, payload) => {
        if (api) { const result = api(method, payload); if (result !== undefined) return result; }
        if (method === 'setMyCommands' || method === 'setWebhook') return true;
        if (method === 'getUpdates' && control) return control(payload);
        assert.equal(method, 'sendMessage', 'no live API calls allowed');
        calls.push(payload); times.push(now);
        if (send) await send(payload);
        return { message_id: calls.length };
    };
    bot.telegram.callApi = raw;
    bot.use((ctx, next) => { ctx.telegram.callApi = raw; return next(); });
    const modules = {
        telegraf: { Telegraf: function () { return bot; }, Markup },
        dotenv: { config() {} }, 'telegraf/filters': require('telegraf/filters'),
        './game/BelkaGame': { BelkaGame }, './services/StatsService': { StatsService: class { constructor() { Object.assign(this, stats); } } },
        './services/ChatManager': { chatManager: { getActualChatId: () => actualChatId } },
        './services/LocaleService': { LocaleService: class { async get() { return locale; } } },
        './services/GameCoordinator': require('../dist/services/GameCoordinator'),
        './i18n': i18n, './i18n/titles': require('../dist/i18n/titles'),
        './services/OutgoingQueue': { ...outgoing, OutgoingQueue: class extends outgoing.OutgoingQueue {
            constructor() { super(clock ?? { now: () => now, sleep: async ms => { now += ms; } }); }
        } },
        './webapp': { createWebApp() { throw new Error('MiniApp must stay disabled'); } },
        './db/setupDatabase': { __esModule: true, default: () => new Promise(() => {}) },
        './db': { __esModule: true, default: { async query(...args) { queries.push(args); return { rows: [] }; } } },
        tslib: require('tslib'), https: {}, 'https-proxy-agent': {}, 'node-fetch': {}, 'socks-proxy-agent': {}
    };
    const sandbox = {
        require(name) { assert.ok(Object.hasOwn(modules, name), `unexpected app import: ${name}`); return modules[name]; },
        exports: {}, console: { log() {}, error: (...args) => errors.push(args) },
        process: { env: { MINI_APP_ENABLED: 'false', BOT_TOKEN: 'offline' }, once() {} },
        setTimeout() { throw new Error('unexpected timer'); }, clearTimeout() {}
    };
    vm.runInNewContext(compiled + '\nthis.games = games;', sandbox);
    let updateId = 0;
    async function command(name, id = 1, chatId = -1) {
        const text = `/${name}`;
        await bot.handleUpdate({ update_id: ++updateId, message: {
            message_id: updateId, date: 0, chat: { id: chatId, type: 'supergroup' },
            from: { id, is_bot: false, first_name: `p${id}`, username: `p${id}` },
            text, entities: [{ offset: 0, length: text.length, type: 'bot_command' }]
        } });
        assert.deepEqual(errors, [], 'compiled handler must not swallow an error');
    }
    function lobby(count) {
        const game = new BelkaGame(actualChatId, locale);
        for (let id = 1; id <= count; id++) game.addPlayer({ id, username: `p${id}`, chatId: actualChatId });
        sandbox.games.set(actualChatId, game);
        return game;
    }
    return { command, lobby, games: sandbox.games, calls, queries, bot, times };
}
for (const scope of ['all', 'chat']) test(`real Polling.loop: ${scope} pagination advances batches during a 26s chat cooldown`, async () => {
    let now = 0; const sleepers = [];
    const clock = { now: () => now, sleep: ms => new Promise(resolve => sleepers.push({ at: now + ms, resolve })) };
    const advance = async ms => { now += ms; for (const timer of sleepers.splice(0)) { if (timer.at <= now) timer.resolve(); else sleepers.push(timer); } await tick(); };
    let batches = 0, acknowledgements = 0, edits = 0, attempts = 0, polling;
    const app = harness('ru', { clock, stats: { getLeaderboardAllImproved: async () => [], getLeaderboardChatImproved: async () => [] },
        send: () => { if (++attempts === 1) throw Object.assign(new Error('cooldown'), { response: { error_code: 429, parameters: { retry_after: 26 } } }); },
        api: method => { if (method === 'answerCallbackQuery') { acknowledgements++; return true; } if (method === 'editMessageText') { edits++; return true; } },
        control: payload => {
            if (payload.limit) return [];
            if (++batches === 1) return [{ update_id: 100, callback_query: { id: 'cb', from: { id: 1, is_bot: false, first_name: 'p1' }, chat_instance: '-1', data: `leaderboard${scope}improved:5`, message: { message_id: 99, date: 0, chat: { id: -1, type: 'supergroup' }, text: 'rating' } } }];
            polling.stop(); return [];
        } });
    const warm = app.bot.telegram.sendMessage(-1, 'force cooldown'); await tick();
    const { Polling } = require(require('node:path').join(require.resolve('telegraf'), '../core/network/polling.js'));
    polling = new Polling(app.bot.telegram, []);
    const loop = polling.loop(update => app.bot.handleUpdate(update)); await tick();
    assert.equal(acknowledgements, 1); assert.equal(edits, 0);
    assert.equal(batches, 2, 'pagination delivery must not hold Polling.loop next batch');
    await advance(25999); assert.equal(edits, 0, 'detaching must not bypass shared cooldown');
    await advance(1); await warm; await loop; assert.equal(edits, 1);
});

for (const name of ['start', 'help', 'language', 'warmuty', 'rating', 'ratingall', 'ratingchat', 'ranks', 'myrank', 'titles', 'title', 'alltime', 'history', 'end_season']) {
    test(`/${name} returns before queued read-only/metadata delivery without taking a game lock for stats`, async () => {
        const held = deferred(); let reads = 0;
        const rank = { icon: 'R', name: 'rank', nameKz: 'rank', min: 0, max: 100, description: 'rank' };
        const stats = {
            getLeaderboardAllImproved: async () => { reads++; return []; }, getLeaderboardChatImproved: async () => { reads++; return []; },
            getAllRanks: () => [rank], getPlayerChatELO: async () => 1000,
            getChatFeatures: async () => ({ titles: [], winStreak: 0, bestWinStreak: 0 }),
            getRankByELO: () => rank, getRankProgress: () => ({}),
            getLeaderboardAlltime: async () => [], getChampionsHistory: async () => []
        };
        const app = harness('ru', { stats, send: () => held.promise,
            api: method => method === 'getMe' ? { username: 'offline' } : undefined });
        let settled = false;
        const command = app.command(name).then(() => { settled = true; }); await tick();
        try {
            assert.equal(app.calls.length, 1, 'handler reached real scheduled delivery');
            assert.equal(settled, true, 'handler must not await the held delivery');
            if (name.startsWith('rating')) assert.equal(reads, 1, 'statistics read is still awaited');
        } finally { held.resolve(); await command; await tick(); }
    });
}

test('real Polling.loop requests its next batch despite a hung outbound join reply', async()=>{
 const {Polling}=require(require('node:path').join(require.resolve('telegraf'),'../core/network/polling.js'));
 const hung=deferred();let batches=0,polling;
 const update=id=>({update_id:id,message:{message_id:id,date:0,chat:{id:-1,type:'supergroup'},from:{id,is_bot:false,first_name:'p'+id},text:'/join',entities:[{offset:0,length:5,type:'bot_command'}]}});
 const app=harness('ru',{send:()=>hung.promise,control:payload=>{if(payload.limit)return [];batches++;if(batches<=2)return [update(batches)];polling.stop();return [];}});
 polling=new Polling(app.bot.telegram,[]);await polling.loop(update=>app.bot.handleUpdate(update));
 assert.equal(batches,3);assert.deepEqual(app.games.get(-1).state.players.map(p=>p.id),[1,2]);assert.equal(app.calls.length,1);hung.resolve();await tick();
});
for(const locale of ['ru','kk'])test(`five join replies plus start are low latency in ${locale}`,async()=>{
 const app=harness(locale);for(let id=1;id<=4;id++)await app.command('join',id);await app.command('join',1);await app.command('startbelka',1);await tick();
 assert.equal(app.calls.length,6);assert.ok(app.times[5]<=1200,JSON.stringify(app.times));assert.equal(app.games.get(-1).state.isActive,true);
});
function expected(locale, count) {
    const tr = (key, params) => i18n.translate(locale, key, params);
    const list = tr('lobby.players') + Array.from({ length: count }, (_, i) => `${i + 1}. p${i + 1}\n`).join('');
    return [tr(count === 1 ? 'lobby.created' : 'lobby.joined'), list,
        count === 4 ? tr('lobby.chooseMode') : tr('lobby.waiting', { 0: count })].join('\n\n');
}

for (const locale of ['ru', 'kk']) {
    for (const scenario of ['duplicate', 'full', 'active', 'active-full', 'unknown']) {
        test(`/join ${locale}: ${scenario} keeps its original response and game state`, async () => {
            const app = harness(locale);
            const count = ['full', 'active-full'].includes(scenario) ? 4 : 1;
            const game = app.lobby(count);
            if (scenario.startsWith('active')) game.state.isActive = true;
            const before = JSON.stringify(game.getSerializableState());
            const id = scenario === 'duplicate' ? 1 : scenario === 'unknown' ? 0 : 5;
            const key = scenario === 'duplicate' ? 'lobby.alreadyJoined'
                : scenario === 'unknown' ? 'error.unknownUser'
                : scenario === 'active' ? 'lobby.started' : 'lobby.full';
            await app.command('join', id);
            assert.equal(app.calls.length, 1);
            assert.equal(app.calls[0].text, i18n.translate(locale, key));
            assert.strictEqual(app.games.get(-1), game);
            assert.equal(JSON.stringify(game.getSerializableState()), before);
            assert.deepEqual(app.queries, []);
        });
    }

    test(`/join ${locale}: migrated lobby retains its game and player order`, async () => {
        const app = harness(locale, { actualChatId: -100 });
        const game = app.lobby(1);
        app.games.delete(-100);
        app.games.set(-1, game);
        await app.command('join', 2);
        assert.strictEqual(app.games.get(-100), game);
        assert.equal(app.games.has(-1), false);
        assert.equal(app.calls.length, 1);
        assert.equal(app.calls[0].text, expected(locale, 2));
        assert.deepEqual(game.getGameState().players.map(p => p.id), [1, 2]);
        assert.deepEqual(app.queries, []);
    });

    test(`/join ${locale}: queued concurrent joins preserve coherent independent snapshots`, async () => {
        const held = deferred();
        const app = harness(locale, { send: payload => payload.text === expected(locale, 2) ? held.promise : undefined });
        const game = app.lobby(1);
        const second = app.command('join', 2);
        await tick();
        assert.equal(app.calls.length, 1);
        const third = app.command('join', 3);
        await tick();
        assert.deepEqual(game.getGameState().players.map(p => p.id), [1, 2, 3]);
        assert.equal(app.calls.length, 1, 'existing queue remains FIFO while first delivery is pending');
        held.resolve();
        await Promise.all([second, third]);
        await tick(); // State handlers no longer await Telegram delivery.
        assert.deepEqual(app.calls.map(payload => payload.text), [expected(locale, 2), expected(locale, 3)]);
        assert.equal(game.getGameState().isActive, false);
    });

    test(`/join ${locale}: completed game stays intact and /rematch reuses the same four players and mode`, async () => {
        const app = harness(locale);
        const game = app.lobby(4);
        game.startGame('walka');
        game.statsService.updateTeamRatings = async () => new Map(game.state.players.map(p => [p.id,
            { oldElo: 1000, newElo: 1010, delta: 10, gamesPlayed: 1 }]));
        game.statsService.updatePlayerStats = async () => {};
        await game.endGame(false, 1);
        assert.equal(game.getGameState().isActive, false);
        const before = JSON.stringify(game.getSerializableState());
        await app.command('join', 1);
        await app.command('join', 5);
        assert.deepEqual(app.calls.map(payload => payload.text), [
            i18n.translate(locale, 'lobby.alreadyJoined'), i18n.translate(locale, 'lobby.full')]);
        assert.strictEqual(app.games.get(-1), game);
        assert.equal(JSON.stringify(game.getSerializableState()), before, 'completed game must not be deleted or reset by /join');
        await app.command('rematch', 1);
        assert.strictEqual(app.games.get(-1), game);
        const state = game.getGameState();
        assert.equal(state.isActive, true);
        assert.equal(state.gameMode, 'walka');
        assert.deepEqual(state.players.map(p => p.id), [1, 2, 3, 4]);
        assert.ok(state.players.every(p => p.cards.length === 8));
        assert.equal(app.calls.length, 3);
        assert.equal(app.queries.length, 1, 'new rematch is persisted before its first move');
        assert.equal(JSON.parse(app.queries[0][1][1]).gameMode, 'walka');
    });

    test(`/join ${locale}: failed engine admission keeps the existing error, list and waiting responses`, async () => {
        const app = harness(locale);
        const game = app.lobby(1);
        const before = JSON.stringify(game.getSerializableState());
        game.addPlayer = () => false; // Exercise the existing defensive failure branch.
        await app.command('join', 2);
        assert.deepEqual(app.calls.map(payload => payload.text), [
            i18n.translate(locale, 'lobby.joinError'),
            i18n.translate(locale, 'lobby.players') + '1. p1\n',
            i18n.translate(locale, 'lobby.waiting', { 0: 1 })]);
        assert.equal(JSON.stringify(game.getSerializableState()), before);
    });

    for (const count of [1, 2, 4]) {
        test(`/join ${locale}: player ${count} receives one complete lobby message without starting a game`, async () => {
            const app = harness(locale);
            const existing = count > 1 ? app.lobby(count - 1) : undefined;
            await app.command('join', count);
            assert.equal(app.calls.length, 1, `normal join emitted ${app.calls.length} messages instead of one`);
            assert.equal(app.calls[0].text, expected(locale, count));
            const game = app.games.get(-1), state = game.getGameState();
            if (existing) assert.strictEqual(game, existing);
            assert.deepEqual(state.players.map(p => p.id), Array.from({ length: count }, (_, i) => i + 1));
            assert.equal(state.isActive, false);
            assert.equal(state.deck.length, 0);
            assert.equal(state.trump, null);
            assert.ok(state.players.every(p => p.cards.length === 0));
            assert.deepEqual(state.teams.team1.players.map(p => p.id), [1, 3].filter(id => id <= count));
            assert.deepEqual(state.teams.team2.players.map(p => p.id), [2, 4].filter(id => id <= count));
            assert.deepEqual(app.queries, []);
        });
    }
}
