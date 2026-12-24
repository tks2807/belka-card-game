import type { Telegraf, Telegram } from 'telegraf';
import { AsyncLocalStorage } from 'node:async_hooks';

interface Clock { now(): number; sleep(ms: number): Promise<void>; }
type Kind = 'send' | 'edit' | 'delete';
interface Job {
    operation: () => Promise<any>;
    prepare?: () => void;
    current?: () => boolean;
    resolve: (value: any) => void;
    reject: (error: unknown) => void;
    promise: Promise<any>;
    attempts: number;
    units: number;
    kind: Kind;
    key?: string;
    snapshot?: string;
    terminal?: boolean;
    method: string;
    enqueued: number;
}
interface Chat {
    jobs: Job[]; active?: Job; running: boolean; sends: number[]; cooldown: number;
    wake?: () => void;
    reliableRun: number;
}
export interface OutboxEvent {
    event: 'enqueue' | 'start' | 'success' | 'fail' | 'superseded';
    method: string; source: 'snapshot' | 'event' | 'maintenance';
    depth: number; latencyMs: number; attempt: number; code?: number;
}

/** Single in-memory per-chat outbox. No DB durability or exactly-once network claim. */
export class OutgoingQueue {
    private readonly validity = new AsyncLocalStorage<() => boolean>();
    private readonly snapshots = new AsyncLocalStorage<string>();
    private readonly chats = new Map<string, Chat>();
    private readonly tableScope = new AsyncLocalStorage<{ generation: object; closed: boolean }>();
    private readonly tables = new Map<string, { generation: object; messageId: number }>();
    constructor(private readonly clock: Clock = {
        now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
    }, private readonly telemetry: (event: OutboxEvent) => void = () => {}) {}

    withValidity<T>(isCurrent: () => boolean, operation: () => T): T {
        return this.validity.run(isCurrent, operation);
    }
    withSnapshot<T>(key: string, isCurrent: () => boolean, operation: () => T): T {
        return this.snapshots.run(key, () => this.withValidity(isCurrent, operation));
    }
    withTable<T>(generation: object, isCurrent: () => boolean, operation: () => T): T {
        return this.tableScope.run({ generation, closed: false }, () => this.withSnapshot('current-table', isCurrent, operation));
    }
    /** Close only an already accepted table of this generation; never create a new table. */
    withClosedTable<T>(generation: object, operation: () => T): T {
        return this.tableScope.run({ generation, closed: true }, operation);
    }
    send<T>(chatId: number | string, operation: () => Promise<T>): Promise<T | undefined> {
        return this.enqueue(chatId, 'send', 'sendMessage', operation);
    }
    dispatch(chatId: number | string, method: string, payload: any, operation: (method: string, payload: any) => Promise<any>): Promise<any> {
        const scope = method === 'sendMessage' ? this.tableScope.getStore() : undefined;
        const generation = scope?.generation;
        if (scope?.closed) {
            // Terminal edits survive rematch state invalidation, but can touch only their old ID.
            // They are reliable maintenance, not a coalescible current-table snapshot.
            return this.validity.exit(() => this.snapshots.exit(() => this.withValidity(
                () => this.tables.get(String(chatId))?.generation === generation,
                () => this.enqueue(chatId, 'edit', 'editMessageText', () => operation('editMessageText', {
                    ...payload, message_id: this.tables.get(String(chatId))!.messageId
                }), undefined, job => { job.terminal = true; })
            )));
        }
        if (generation) {
            let target: { generation: object; messageId: number } | undefined;
            let editing = false;
            const prepare = (job: Job) => {
                target = this.tables.get(String(chatId));
                editing = target?.generation === generation;
                job.kind = editing ? 'edit' : 'send';
                job.method = editing ? 'editMessageText' : 'sendMessage';
            };
            return this.enqueue(chatId, 'send', method, async () => {
                const result = await operation(editing ? 'editMessageText' : method, editing ? { ...payload, message_id: target!.messageId } : payload);
                if (!editing && result?.message_id) {
                    this.tables.set(String(chatId), { generation, messageId: result.message_id });
                    if (target && target.messageId !== result.message_id) {
                        const oldId = target.messageId;
                        // Replacement was accepted: only now may cleanup enter this same outbox.
                        this.validity.exit(() => this.snapshots.exit(() => {
                            void this.enqueue(chatId, 'delete', 'deleteMessage',
                                () => operation('deleteMessage', { chat_id: chatId, message_id: oldId }), `delete:${oldId}:`).catch(() => {});
                        }));
                    }
                }
                return result;
            }, undefined, prepare);
        }
        const kind: Kind = method.startsWith('edit') ? 'edit' : method.startsWith('delete') ? 'delete' : 'send';
        const key = kind === 'send' ? undefined : `${kind}:${payload.message_id ?? ''}:${payload.message_ids?.join(',') ?? ''}`;
        const units = kind !== 'send' ? 0 : method === 'sendMediaGroup' ? payload.media.length :
            /^(copy|forward)Messages$/.test(method) ? payload.message_ids.length : 1;
        if (units > 20) return Promise.reject(new RangeError('Outbox bulk request exceeds twenty-message window'));
        return this.enqueue(chatId, kind, method, () => operation(method, payload), key, undefined, units);
    }
    private emit(chat: Chat, job: Job, event: OutboxEvent['event'], code?: number): void {
        // Never log payloads, chat/user IDs, tokens, text, cards or raw errors here.
        try { this.telemetry({ event, method: job.method,
            source: job.snapshot ? 'snapshot' : job.kind === 'send' ? 'event' : 'maintenance',
            depth: chat.jobs.length + (chat.active ? 1 : 0), latencyMs: this.clock.now() - job.enqueued,
            attempt: job.attempts, ...(Number.isInteger(code) ? { code } : {}) }); } catch { /* telemetry cannot break delivery */ }
    }
    private enqueue(chatId: number | string, kind: Kind, method: string, operation: () => Promise<any>, key?: string, prepare?: (job: Job) => void, units = 1): Promise<any> {
        const id = String(chatId);
        let chat = this.chats.get(id);
        if (!chat) {
            chat = { jobs: [], running: false, sends: [], cooldown: 0, reliableRun: 0 };
            this.chats.set(id, chat);
        }
        const state = chat;
        const snapshot = this.snapshots.getStore();
        const same = (job: Job) => key ? job.key === key : !!snapshot && job.snapshot === snapshot;
        if (kind === 'delete') {
            const pending = state.jobs.find(same) ?? (state.active && same(state.active) ? state.active : undefined);
            if (pending) return pending.promise;
        }
        for (const old of state.jobs.filter(same)) {
            state.jobs.splice(state.jobs.indexOf(old), 1); old.resolve(undefined); this.emit(state, old, 'superseded');
        }
        let resolve!: Job['resolve'], reject!: Job['reject'];
        const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
        const job: Job = { operation, resolve, reject, promise, current: this.validity.getStore(), attempts: 0, units,
            kind, key, snapshot, method, enqueued: this.clock.now() };
        if (prepare) job.prepare = () => prepare(job);
        state.jobs.push(job); this.emit(state, job, 'enqueue');
        state.wake?.();
        if (!state.running) {
            state.running = true;
            void Promise.resolve().then(() => this.run(id, state));
        }
        return promise;
    }
    private sendAt(key: string, chat: Chat, units = 1): number {
        const now = this.clock.now();
        chat.sends = chat.sends.filter(at => at > now - 60000);
        const last = chat.sends[chat.sends.length - 1];
        if (!key.startsWith('-') && !key.startsWith('@')) return last === undefined ? now : last + 1100;
        const burst = chat.sends.filter(at => at > now - 1000);
        return Math.max(now, last === undefined ? now : last + 100,
            burst.length + units > Math.max(3, units) ? burst[burst.length - (Math.max(3, units) - units) - 1] + 1000 : now,
            chat.sends.length + units > 20 ? chat.sends[chat.sends.length - (20 - units) - 1] + 60000 : now);
    }
    private async run(key: string, chat: Chat): Promise<void> {
        while (chat.jobs.length) {
            for (const stale of chat.jobs.filter(job => job.current && !job.current())) {
                chat.jobs.splice(chat.jobs.indexOf(stale), 1); stale.resolve(undefined); this.emit(chat, stale, 'superseded');
            }
            if (!chat.jobs.length) break;
            for (const pending of chat.jobs) pending.prepare?.();
            const now = this.clock.now();
            const firstReliableSend = chat.jobs.find(job => job.kind === 'send' && !job.snapshot);
            const sendCandidates = chat.jobs.filter(job => job.kind === 'send' && (!!job.snapshot || job === firstReliableSend));
            const sendAt = Math.min(...sendCandidates.map(job => this.sendAt(key, chat, job.units)));
            const eligible = chat.cooldown > now ? [] : chat.jobs.filter(job => job.kind !== 'send' ||
                (sendCandidates.includes(job) && this.sendAt(key, chat, job.units) <= now));
            const snapshot = eligible.find(job => job.snapshot);
            const reliable = eligible.find(job => !job.snapshot);
            const job = eligible.find(job => job.terminal) ?? (chat.reliableRun >= 3 ? snapshot ?? reliable : reliable ?? snapshot);
            if (!job) {
                const at = Math.max(chat.cooldown, chat.jobs.some(j => j.kind !== 'send') ? now : sendAt);
                await new Promise<void>(resolve => {
                    chat.wake = resolve;
                    void this.clock.sleep(Math.max(1, at - now)).then(resolve);
                });
                chat.wake = undefined;
                continue;
            }
            chat.jobs.splice(chat.jobs.indexOf(job), 1); chat.active = job;
            if (job.kind === 'send') {
                const privateChat = !key.startsWith('-') && !key.startsWith('@');
                for (let i = 0; i < job.units; i++) chat.sends.push(now + (privateChat ? i * 1100 : 0));
            }
            job.attempts++; this.emit(chat, job, 'start');
            chat.reliableRun = job.snapshot ? 0 : chat.reliableRun + 1;
            try {
                const result = await job.operation();
                this.emit(chat, job, 'success'); job.resolve(result);
            } catch (error: any) {
                const seconds = error?.response?.parameters?.retry_after;
                this.emit(chat, job, 'fail', error?.response?.error_code);
                if (error?.response?.error_code === 429 && typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
                    chat.cooldown = Math.max(chat.cooldown, this.clock.now() + Math.max(100, Math.ceil(seconds * 1000)));
                    if (job.attempts < 5) {
                        const replaced = chat.jobs.some(next => job.key ? next.key === job.key : !!job.snapshot && next.snapshot === job.snapshot);
                        if (replaced) { job.resolve(undefined); this.emit(chat, job, 'superseded'); }
                        else chat.jobs.unshift(job);
                        continue;
                    }
                }
                job.reject(error);
            } finally { chat.active = undefined; }
        }
        chat.running = false;
        // Retain attempt history/cooldown across idle periods. No second limiter.
    }
}

/** Copy plain transport structures, retaining opaque upload buffers/streams. */
function freezePayload(value: any): any {
    if (Array.isArray(value)) return value.map(freezePayload);
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freezePayload(item)]));
    }
    return value;
}

/** Hook both Telegraf clients. The captured raw callApi is used only by the scheduler. */
export function installOutgoingQueue(bot: Telegraf, queue: OutgoingQueue): void {
    const installed = new WeakSet<Telegram>();
    const attach = (telegram: Telegram) => {
        if (installed.has(telegram)) return;
        installed.add(telegram);
        const callApi = telegram.callApi.bind(telegram);
        telegram.callApi = ((method: any, payload: any, options: any) => {
            if (payload?.chat_id !== undefined && /^(send(?!ChatAction)|copyMessages?$|forwardMessages?$|editMessage|deleteMessages?$)/.test(method)) {
                // Freeze caller-owned transport data before it waits in memory.
                const frozen = freezePayload(payload);
                return queue.dispatch(frozen.chat_id, method, frozen, (actualMethod, actualPayload) => callApi(actualMethod as any, actualPayload, options))
                    .then(sent => sent ?? { message_id: 0 });
            }
            return callApi(method, payload, options);
        }) as typeof telegram.callApi;
    };
    attach(bot.telegram);
    bot.use((ctx, next) => { attach(ctx.telegram); return next(); });
}
