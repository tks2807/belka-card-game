import type { Telegraf, Telegram } from 'telegraf';
import { AsyncLocalStorage } from 'node:async_hooks';

interface Clock {
    now(): number;
    sleep(ms: number): Promise<void>;
}

/** In-memory, per-chat attempt limiter. Only transport operations belong here. */
export class OutgoingQueue {
    private readonly validity = new AsyncLocalStorage<() => boolean>();
    private readonly chats = new Map<string, { tail: Promise<void>; nextAt: number }>();

    constructor(private readonly clock: Clock = {
        now: () => Date.now(),
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
    }) {}

    withValidity<T>(isCurrent: () => boolean, operation: () => T): T {
        return this.validity.run(isCurrent, operation);
    }

    send<T>(chatId: number | string, operation: () => Promise<T>): Promise<T | undefined> {
        const isCurrent = this.validity.getStore();
        const key = String(chatId);
        let chat = this.chats.get(key);
        if (!chat) {
            chat = { tail: Promise.resolve(), nextAt: 0 };
            this.chats.set(key, chat);
        }
        const state = chat;
        const result = state.tail.then(async () => {
            for (let attempt = 1; ; attempt++) {
                if (isCurrent && !isCurrent()) return undefined;
                while (state.nextAt > this.clock.now()) {
                    await this.clock.sleep(state.nextAt - this.clock.now());
                }
                if (isCurrent && !isCurrent()) return undefined;
                state.nextAt = this.clock.now() + (key.startsWith('-') || key.startsWith('@') ? 3100 : 1100);
                try {
                    return await operation();
                } catch (error: any) {
                    const seconds = error?.response?.parameters?.retry_after;
                    if (error?.response?.error_code !== 429 || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
                        throw error;
                    }
                    state.nextAt = Math.max(state.nextAt, this.clock.now() + Math.ceil(seconds * 1000));
                    if (attempt >= 5) throw error;
                }
            }
        });
        state.tail = result.then(() => undefined, () => undefined);
        return result;
    }
}

/** Telegraf creates a separate Telegram client for every update; hook both clients. */
export function installOutgoingQueue(bot: Telegraf, queue: OutgoingQueue): void {
    const installed = new WeakSet<Telegram>();
    const attach = (telegram: Telegram) => {
        if (installed.has(telegram)) return;
        installed.add(telegram);
        const callApi = telegram.callApi.bind(telegram);
        telegram.callApi = ((method: any, payload: any, options: any) => {
            if (payload?.chat_id !== undefined && /^(send(?!ChatAction)|copyMessage|forwardMessage)/.test(method)) {
                return queue.send(payload.chat_id, () => callApi(method, payload, options))
                    .then(sent => sent ?? { message_id: 0 });
            }
            return callApi(method, payload, options);
        }) as typeof telegram.callApi;
    };
    attach(bot.telegram);
    bot.use((ctx, next) => { attach(ctx.telegram); return next(); });
}
