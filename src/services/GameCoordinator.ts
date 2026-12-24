import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';

interface Ownership {
    chatId: number;
    active: boolean;
    effects: Array<() => unknown>;
}

/** Serializes state, not delivery. Ownership expires even in inherited detached tasks. */
export class GameCoordinator {
    private readonly tails = new Map<number, Promise<void>>();
    private readonly ownership = new AsyncLocalStorage<Ownership>();

    constructor(private readonly canonical: (id: number) => number = id => id,
        private readonly onError: (error: unknown) => void = error => console.error('[NOTIFY]', error)) {}

    owns(chatId: number): boolean {
        const owner = this.ownership.getStore();
        return !!owner?.active && owner.chatId === this.canonical(chatId);
    }

    effect(operation: () => unknown): boolean {
        const owner = this.ownership.getStore();
        if (!owner?.active) return false;
        owner.effects.push(AsyncResource.bind(operation));
        return true;
    }

    async run<T>(chatId: number, operation: () => T | Promise<T>): Promise<T> {
        const key = this.canonical(chatId);
        if (this.owns(key)) return operation();
        const previous = this.tails.get(key) ?? Promise.resolve();
        let release!: () => void;
        const tail = new Promise<void>(resolve => { release = resolve; });
        this.tails.set(key, tail);
        await previous;
        // A mapping may have changed while this operation was waiting.
        if (this.canonical(chatId) !== key) {
            release();
            if (this.tails.get(key) === tail) this.tails.delete(key);
            return this.run(chatId, operation);
        }
        const owner: Ownership = { chatId: key, active: true, effects: [] };
        try {
            return await this.ownership.run(owner, operation);
        } finally {
            owner.active = false;
            release();
            if (this.tails.get(key) === tail) this.tails.delete(key);
            for (const effect of owner.effects) {
                try { Promise.resolve(effect()).catch(this.onError); }
                catch (error) { this.onError(error); }
            }
        }
    }
}

/** Immutable snapshots must be captured by the caller before entering this queue. */
export class OrderedPersistence {
    private readonly tails = new Map<number, Promise<void>>();
    constructor(private readonly onError: (error: unknown) => void) {}

    schedule(chatId: number, operation: () => Promise<unknown>): Promise<void> {
        const next = (this.tails.get(chatId) ?? Promise.resolve()).then(operation).then(
            () => undefined, error => { this.onError(error); });
        this.tails.set(chatId, next);
        void next.then(() => { if (this.tails.get(chatId) === next) this.tails.delete(chatId); });
        return next;
    }
}
