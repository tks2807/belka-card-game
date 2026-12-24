const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const servicePath = '../dist/services/OutgoingQueue';
const tick = () => new Promise(resolve => setImmediate(resolve));
function clock() {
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
function queue() {
    // Missing feature is an assertion, not an import error, for the first RED.
    assert.ok(fs.existsSync(require('node:path').join(__dirname, servicePath + '.js')), 'OutgoingQueue service must exist');
    const { OutgoingQueue } = require(servicePath);
    const time = clock();
    return { q: new OutgoingQueue(time), time };
}

const limited = seconds => Object.assign(new Error('Too Many Requests'), {
    response: { error_code: 429, parameters: { retry_after: seconds } }
});
for (const seconds of [10, 26]) {
    test(`429 retries the same operation after ${seconds}s and holds the shared chat cooldown`, async () => {
        const { q, time } = queue();
        const attempts = [];
        let count = 0;
        const payload = { text: 'final ELO results', extra: { parse_mode: 'HTML' } };
        const first = q.send(-1, async () => {
            attempts.push([payload, time.now()]);
            if (++count < 3) throw limited(seconds);
            return 42;
        });
        first.catch(() => {});
        const second = q.send(-1, async () => { attempts.push(['next', time.now()]); return 43; });
        await tick();
        await time.advance(seconds * 1000 - 1);
        assert.equal(attempts.length, 1);
        await time.advance(1);
        assert.equal(attempts.length, 2);
        await time.advance(seconds * 1000);
        assert.equal(await first, 42);
        assert.deepEqual(attempts, [[payload, 0], [payload, seconds * 1000], [payload, seconds * 2000]]);
        await time.advance(3100);
        assert.equal(await second, 43);
        assert.equal(count, 3, 'success is never repeated');
    });
}

test('repeated 429 is bounded to five attempts and leaves cooldown for the next job', async () => {
    const { q, time } = queue();
    let attempts = 0;
    const failed = q.send(-1, async () => { attempts++; throw limited(10); });
    const rejected = assert.rejects(failed, /Too Many Requests/);
    let nextAt;
    const next = q.send(-1, async () => { nextAt = time.now(); });
    await tick();
    for (let i = 0; i < 4; i++) await time.advance(10000);
    // Observe rejection without hanging the RED when the queue has no bound.
    let settled = false;
    rejected.then(() => { settled = true; });
    await tick();
    assert.equal(settled, true, 'exhaustion must reject instead of retrying forever');
    assert.equal(attempts, 5);
    assert.equal(nextAt, undefined);
    await time.advance(9999);
    assert.equal(nextAt, undefined);
    await time.advance(1);
    await next;
    assert.equal(nextAt, 50000);
});

for (const error of [Object.assign(new Error('400'), { response: { error_code: 400 } }),
    Object.assign(new Error('403'), { response: { error_code: 403 } }), new Error('ECONNRESET'),
    Object.assign(new Error('500'), { response: { error_code: 500 } }), limited(NaN)]) {
    test(`${error.message}: no blind retry; failure does not poison the next job`, async () => {
        const { q, time } = queue();
        let attempts = 0;
        await assert.rejects(q.send(-1, async () => { attempts++; throw error; }), error);
        const next = q.send(-1, async () => 'ok');
        await tick();
        await time.advance(3100);
        assert.equal(await next, 'ok');
        assert.equal(attempts, 1);
    });
}

test('real Telegraf per-update ctx.reply, bot sends and stickers share one queue; control calls bypass it', async () => {
    const { q, time } = queue();
    const { Telegraf } = require('telegraf');
    const { installOutgoingQueue } = require(servicePath);
    assert.equal(typeof installOutgoingQueue, 'function', 'shared Telegraf hook must exist');
    const bot = new Telegraf('offline', { telegram: { webhookReply: false } });
    bot.botInfo = { id: 99, is_bot: true, username: 'offline' };
    const calls = [];
    const raw = async (method, payload) => {
        calls.push([method, payload, time.now()]); return { message_id: calls.length };
    };
    bot.telegram.callApi = raw;
    // Telegraf constructs a NEW Telegram instance per update: no network allowed in this test.
    bot.use((ctx, next) => { ctx.telegram.callApi = raw; return next(); });
    installOutgoingQueue(bot, q);
    let reply;
    bot.on('text', ctx => { reply = ctx.reply('text', { message_thread_id: 7 }); });
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 0,
        chat: { id: -1, type: 'supergroup' }, from: { id: 1, is_bot: false, first_name: 'p' }, text: 'move' } });
    const mini = bot.telegram.sendMessage(-1, 'mini');
    const sticker = bot.telegram.sendSticker(-1, 'sticker');
    await bot.telegram.getMe();
    await tick();
    assert.deepEqual(calls.map(c => c[0]), ['sendMessage', 'getMe']);
    assert.equal(calls[0][1].message_thread_id, 7);
    await time.advance(3100);
    await mini;
    await time.advance(3100);
    await Promise.all([reply, sticker]);
    assert.deepEqual(calls.map(c => [c[0], c[2]]), [['sendMessage', 0], ['getMe', 0], ['sendMessage', 3100], ['sendSticker', 6200]]);
});

test('obsolete queued snapshots and 429 retries are skipped without consuming another attempt slot', async () => {
    const { q, time } = queue();
    assert.equal(typeof q.withValidity, 'function', 'snapshot validity scope must exist');
    let current = true;
    const calls = [];
    const old = q.withValidity(() => current, () => q.send(-1, async () => {
        calls.push('old'); throw limited(10);
    }));
    await tick();
    current = false;
    const stale = q.withValidity(() => false, () => q.send(-1, async () => { calls.push('stale'); }));
    const final = q.send(-1, async () => { calls.push('final'); return 7; });
    await time.advance(10000);
    assert.equal(await old, undefined);
    assert.equal(await stale, undefined);
    assert.equal(await final, 7);
    assert.deepEqual(calls, ['old', 'final']);
});

test('private chats pace at 1100ms, independently of groups', async () => {
    const { q, time } = queue();
    const calls = [];
    await q.send(1, async () => calls.push(time.now()));
    const next = q.send('1', async () => calls.push(time.now()));
    await tick();
    await time.advance(1099);
    assert.deepEqual(calls, [0]);
    await time.advance(1);
    await next;
    assert.deepEqual(calls, [0, 1100]);
});

test('in-flight operation holds its chat even when pacing interval has elapsed', async () => {
    const { q, time } = queue();
    let release;
    const held = q.send(-1, () => new Promise(resolve => { release = resolve; }));
    let nextAt;
    const next = q.send(-1, async () => { nextAt = time.now(); });
    await tick();
    await time.advance(10000);
    assert.equal(nextAt, undefined);
    assert.equal(await q.send(-2, async () => 'independent'), 'independent');
    release();
    await Promise.all([held, next]);
    assert.equal(nextAt, 10000);
});

test('zero retry_after cannot create a busy loop or bypass group pacing', async () => {
    const { q, time } = queue();
    const calls = [];
    const job = q.send(-1, async () => {
        calls.push(time.now());
        if (calls.length === 1) throw limited(0);
        return 'ok';
    });
    await tick();
    await time.advance(3099);
    assert.deepEqual(calls, [0]);
    await time.advance(1);
    assert.equal(await job, 'ok');
    assert.deepEqual(calls, [0, 3100]);
});

test('serializes a group burst, pacing attempts 3100ms apart; other chats are independent', async () => {
    const { q, time } = queue();
    const calls = [];
    const send = label => () => { calls.push([label, time.now()]); return Promise.resolve(label); };
    const jobs = [q.send(-1, send('a')), q.send('-1', send('b')), q.send(-1, send('c')), q.send(-2, send('other'))];
    await tick();
    assert.deepEqual(calls, [['a', 0], ['other', 0]]);
    await time.advance(3099);
    assert.equal(calls.length, 2);
    await time.advance(1);
    assert.deepEqual(calls[2], ['b', 3100]);
    await time.advance(3100);
    assert.deepEqual(calls[3], ['c', 6200]);
    assert.deepEqual(await Promise.all(jobs), ['a', 'b', 'c', 'other']);
});
