import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as zlib from 'zlib';
import { BelkaGame } from './game/BelkaGame';
import { Card, MoveResult } from './types/game.types';
import { Locale } from './i18n';

export interface Table { chatId: number; game: BelkaGame; locale: Locale }

interface WebAppDeps {
    token: string;
    /** Стол, за которым сидит пользователь; startParam — id чата из ссылки t.me/<bot>?startapp=<id>. */
    findTable(userId: number, startParam: string | null): Promise<Table | undefined>;
    play(table: Table, userId: number, card: string): Promise<MoveResult>;
}

const INIT_DATA_MAX_AGE_SEC = 24 * 60 * 60;
const MAX_BODY_LENGTH = 1000;
const EMOTE_COOLDOWN_MS = 900;
const EMOTE_DELIVERY_MS = 15000;
interface Emote {
    kind: 'mock' | 'laugh' | 'toss' | 'cryBaby';
    started: number;
}
// Только последняя реакция каждого участника. В сохранение партии они не попадают.
const emotes = new WeakMap<BelkaGame, Map<number, Emote>>();

// Проверка подписи Telegram: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export function verifyInitData(initData: string, token: string): { userId: number; startParam: string | null } | null {
    const params = new URLSearchParams(initData);
    const hash = Buffer.from(params.get('hash') || '', 'hex');
    params.delete('hash');
    const checkString = [...params].map(([key, value]) => `${key}=${value}`).sort().join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    const expected = crypto.createHmac('sha256', secret).update(checkString).digest();
    if (hash.length !== expected.length || !crypto.timingSafeEqual(hash, expected)) return null;
    if (!(Date.now() / 1000 - Number(params.get('auth_date')) < INIT_DATA_MAX_AGE_SEC)) return null;
    try {
        const userId = JSON.parse(params.get('user') || '')?.id;
        return Number.isSafeInteger(userId) ? { userId, startParam: params.get('start_param') } : null;
    } catch {
        return null;
    }
}

const cardId = (card: Card): string => `${card.suit}${card.rank}`;

// Стол глазами одного игрока: место 0 — он сам, дальше по порядку хода. Чужие карты не отдаём, только их число.
export function tableView({ game, locale }: Table, userId: number) {
    const state = game.getGameState();
    const me = state.players.findIndex(player => player.id === userId);
    const seatOf = (id: number) => (state.players.findIndex(player => player.id === id) - me + 4) % 4;
    const [us, them] = me % 2 === 0
        ? [state.teams.team1, state.teams.team2]
        : [state.teams.team2, state.teams.team1];
    const table = (cards: typeof state.tableCards) => cards.map(({ playerId, card }) => ({ seat: seatOf(playerId), card: cardId(card) }));
    const now = Date.now();
    const reactions = emotes.get(game);
    return {
        locale,
        active: state.isActive,
        round: state.currentRound,
        eyesToWin: state.gameMode === 'belka' ? 12 : 6,
        trump: state.trump,
        turn: state.isActive ? (state.currentPlayerIndex - me + 4) % 4 : null,
        seats: [0, 1, 2, 3].map(seat => {
            const player = state.players[(me + seat) % 4];
            const reaction = player && reactions?.get(player.id);
            // Масти игроков становятся известны только после первого раунда, как и в текстовом режиме.
            return player ? {
                name: player.username,
                emote: reaction && now - reaction.started < EMOTE_DELIVERY_MS ? {
                    kind: reaction.kind, id: reaction.started
                } : undefined,
                cards: player.cards.length,
                suit: state.currentRound > 1 ? state.playerSuitMap.get(player.id) ?? null : null
            } : null;
        }),
        hand: state.players[me].cards.map(cardId),
        table: table(state.tableCards),
        lastTrick: state.lastTrick && { cards: table(state.lastTrick.cards), winner: seatOf(state.lastTrick.winnerId) },
        us: { score: us.score, eyes: us.eyes },
        them: { score: them.score, eyes: them.eyes }
    };
}

function loadAssets() {
    const frontend = path.join(__dirname, '../frontend');
    const three = path.join(__dirname, '../node_modules/three/build');
    const js = 'text/javascript; charset=utf-8';
    const files: Array<[string, string, string, string]> = [
        ['/', path.join(frontend, 'index.html'), 'text/html; charset=utf-8', 'no-cache'],
        ['/main.js', path.join(frontend, 'main.js'), js, 'no-cache'],
        ['/scene.js', path.join(frontend, 'scene.js'), js, 'no-cache'],
        ['/emotes.js', path.join(frontend, 'emotes.js'), js, 'no-cache'],
        ['/vendor/three.module.js', path.join(three, 'three.module.js'), js, 'public, max-age=86400'],
        ['/vendor/three.core.js', path.join(three, 'three.core.js'), js, 'public, max-age=86400']
    ];
    return new Map(files.map(([url, file, type, cache]) => [url, {
        body: zlib.gzipSync(fs.readFileSync(file)),
        headers: { 'Content-Type': type, 'Content-Encoding': 'gzip', 'Cache-Control': cache }
    }]));
}

async function readBody(req: http.IncomingMessage): Promise<any> {
    let body = '';
    for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_BODY_LENGTH) return null;
    }
    try { return JSON.parse(body); } catch { return null; }
}

export function createWebApp({ token, findTable, play }: WebAppDeps): http.Server {
    const assets = loadAssets();

    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const send = (status: number, data: object) => {
            res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(data));
        };
        const route = `${req.method} ${(req.url || '/').split('?')[0]}`;

        const asset = route.startsWith('GET ') && assets.get(route.slice(4));
        if (asset) {
            res.writeHead(200, asset.headers);
            res.end(asset.body);
            return;
        }
        if (!['GET /api/state', 'POST /api/move', 'POST /api/emote'].includes(route)) return send(404, { error: 'not_found' });

        const auth = verifyInitData((req.headers.authorization || '').replace(/^tma /, ''), token);
        if (!auth) return send(401, { error: 'auth' });
        const table = await findTable(auth.userId, auth.startParam);
        if (!table) return send(404, { error: 'no_table' });
        if (route === 'GET /api/state') return send(200, { view: tableView(table, auth.userId) });

        const body = await readBody(req);
        if (route === 'POST /api/emote') {
            const kind = body?.kind;
            if (kind !== 'mock' && kind !== 'laugh' && kind !== 'toss' && kind !== 'cryBaby') return send(400, { error: 'bad_request' });
            const { players } = table.game.getGameState();
            if (!players.some(player => player.id === auth.userId)) return send(403, { error: 'no_table' });
            const active = emotes.get(table.game) ?? new Map<number, Emote>();
            const started = Date.now();
            for (const [id, event] of active) {
                if (started - event.started >= EMOTE_DELIVERY_MS) active.delete(id);
            }
            const previous = active.get(auth.userId);
            const cooldown = previous && previous.kind === kind ? { mock: 2000, laugh: 2600, toss: 1750, cryBaby: 2500 }[previous.kind] : EMOTE_COOLDOWN_MS;
            if (previous && started - previous.started < cooldown) return send(429, { error: 'cooldown' });
            active.set(auth.userId, { kind, started });
            emotes.set(table.game, active);
            return send(200, { ok: true, id: started });
        }
        const card = body?.card;
        if (typeof card !== 'string') return send(400, { error: 'bad_request' });
        const result = await play(table, auth.userId, card);
        send(200, { ok: result.success, message: result.success ? undefined : result.message, view: tableView(table, auth.userId) });
    }

    return http.createServer((req, res) => {
        handle(req, res).catch(error => {
            console.error('[WEBAPP] Ошибка запроса:', error);
            if (!res.headersSent) res.writeHead(500);
            res.end();
        });
    });
}
