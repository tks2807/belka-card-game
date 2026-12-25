const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
// Isolate persistence before importing the real game engine.
require.cache[require.resolve('../dist/db')] = { exports: { __esModule: true, default: {} } };
const { BelkaGame } = require('../dist/game/BelkaGame');
const i18n = require('../dist/i18n');
const compiled = fs.readFileSync(require.resolve('../dist/index'), 'utf8');
const start = compiled.indexOf("bot.command('join',");
const end = compiled.indexOf("bot.command('warmuty',", start);
assert.ok(start >= 0 && end > start);
function harness(locale) {
    const games = new Map(), messages = [], errors = [];
    let join;
    vm.runInNewContext(compiled.slice(start, end), {
        bot: { command(name, handler) { assert.equal(name, 'join'); join = handler; } },
        games, BelkaGame_1: { BelkaGame },
        ChatManager_1: { chatManager: { getActualChatId: id => id } },
        localeService: { get: async () => locale },
        i18n_1: { localize: (key, params) => i18n.translate(locale, key, params) },
        safeSendMessage: async (ctx, text) => { messages.push(text); return { message_id: messages.length }; },
        console: { log() {}, error: (...args) => errors.push(args) }
    });
    const enter = async id => {
        messages.length = 0;
        await join({ chat: { id: -1 }, from: { id, username: `p${id}` } });
        return messages.slice();
    };
    return { games, enter, errors };
}
for (const locale of ['ru', 'kk']) {
    test(`${locale}: each successful join sends one complete lobby message`, async () => {
        const h = harness(locale);
        for (let id = 1; id <= 4; id++) {
            const messages = await h.enter(id);
            assert.equal(messages.length, 1);
            const text = messages[0];
            assert.ok(text.includes(i18n.translate(locale, id === 1 ? 'lobby.created' : 'lobby.joined')));
            for (let p = 1; p <= id; p++) assert.ok(text.includes(`${p}. p${p}`));
            assert.ok(text.includes(i18n.translate(locale, id === 4 ? 'lobby.chooseMode' : 'lobby.waiting', { 0: id })));
            assert.equal(h.games.get(-1).getGameState().players.length, id);
            assert.equal(h.games.get(-1).getGameState().isActive, false);
        }
        assert.deepEqual(h.errors, []);
    });
    test(`${locale}: duplicate and full lobby replies stay unchanged`, async () => {
        const h = harness(locale);
        await h.enter(1);
        assert.deepEqual(await h.enter(1), [i18n.translate(locale, 'lobby.alreadyJoined')]);
        for (let id = 2; id <= 4; id++) await h.enter(id);
        assert.deepEqual(await h.enter(5), [i18n.translate(locale, 'lobby.full')]);
        assert.equal(h.games.get(-1).getGameState().players.length, 4);
        assert.deepEqual(h.errors, []);
    });
}
