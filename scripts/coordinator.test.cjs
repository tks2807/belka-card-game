const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GameCoordinator, OrderedPersistence } = require('../dist/services/GameCoordinator');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; }

test('nested ownership releases on exception, isolates chats and expires in detached tasks', async () => {
    const coordinator = new GameCoordinator(id => id === -9 ? -1 : id);
    const held = deferred(), detached = deferred(), events = [];
    let late;
    const first = coordinator.run(-1, async () => {
        await coordinator.run(-9, async () => events.push('nested'));
        late = detached.promise.then(() => coordinator.run(-1, () => events.push('late')));
        await held.promise;
        throw new Error('end failed');
    });
    const rejection = assert.rejects(first, /end failed/);
    await tick();
    await coordinator.run(-2, () => events.push('other'));
    assert.deepEqual(events, ['nested', 'other']);
    held.resolve(); await rejection;
    const blocking = deferred();
    const second = coordinator.run(-1, () => blocking.promise);
    await tick(); detached.resolve(); await tick();
    assert.deepEqual(events, ['nested', 'other']);
    blocking.resolve(); await second; await late;
    assert.deepEqual(events, ['nested', 'other', 'late']);
});

test('effects run after release and a hung delivery cannot hold game ownership', async () => {
    const coordinator = new GameCoordinator();
    const hung = deferred(), events = [];
    await coordinator.run(-1, () => {
        coordinator.effect(() => { assert.equal(coordinator.owns(-1), false); events.push('send'); return hung.promise; });
        events.push('state');
    });
    await coordinator.run(-1, () => events.push('next'));
    assert.deepEqual(events, ['state', 'send', 'next']);
    hung.resolve();
});

test('ordered persistence serializes deletion after slow save and recovers after failure', async () => {
    const errors = [], events = [], held = deferred();
    const queue = new OrderedPersistence(error => errors.push(error));
    const first = queue.schedule(-1, async () => { events.push('old'); await held.promise; });
    const next = queue.schedule(-1, async () => { events.push('new'); throw new Error('disk'); });
    const remove = queue.schedule(-1, async () => events.push('delete'));
    await tick(); assert.deepEqual(events, ['old']);
    await queue.schedule(-2, async () => events.push('other'));
    held.resolve(); await Promise.all([first, next, remove]);
    assert.deepEqual(events, ['old', 'other', 'new', 'delete']); assert.equal(errors.length, 1);
});
