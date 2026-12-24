import { Telegraf, Markup, Context } from 'telegraf';
import * as dotenv from 'dotenv';
import { message } from 'telegraf/filters';
import { BelkaGame } from './game/BelkaGame';
import { Player, CardSuit, Card, TableCard, GameState, CardRank, MoveResult } from './types/game.types';
import { StatsService } from './services/StatsService';
import { chatManager } from './services/ChatManager';
import { LocaleService } from './services/LocaleService';
import { OutgoingQueue, installOutgoingQueue } from './services/OutgoingQueue';
import { GameCoordinator, OrderedPersistence } from './services/GameCoordinator';
import { Locale, t, translate, localize, withLocale, currentLocale, metadataText, seasonName } from './i18n';
import { titleName, normalizeTitle } from './i18n/titles';
import { createWebApp } from './webapp';
import setupDatabase from './db/setupDatabase';
import pool from './db';
import * as https from 'https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import fetch from 'node-fetch';
import { SocksProxyAgent } from 'socks-proxy-agent';

const localeService = new LocaleService();

// Загружаем переменные окружения
dotenv.config();

// Консоль-логи конфигурации
console.log('Starting bot with environment:');
console.log(`- NODE_ENV: ${process.env['NODE_ENV'] || 'not set'}`);
console.log(`- HTTPS_PROXY: ${process.env['HTTPS_PROXY'] || 'not set'}`);
console.log(`- USE_PROXY: ${process.env['USE_PROXY'] || 'not set'}`);
console.log(`- TELEGRAM_API_URL: ${process.env['TELEGRAM_API_URL'] || 'https://api.telegram.org'}`);

// Настройка агента для прокси, если указан
let agent: any = undefined;
const useProxy = process.env['USE_PROXY'] === 'true';

if (useProxy && process.env['HTTPS_PROXY']) {
  const proxyUrl = process.env['HTTPS_PROXY'];
  console.log(`Using proxy: ${proxyUrl}`);
  
  try {
    if (proxyUrl.startsWith('socks')) {
      console.log('Using SOCKS proxy agent');
      agent = new SocksProxyAgent(proxyUrl);
    } else {
      console.log('Using HTTPS proxy agent');
      agent = new HttpsProxyAgent(proxyUrl);
    }
    
    // Проверка proxy подключения
    console.log('Testing proxy connection...');
    fetch(`${process.env['TELEGRAM_API_URL'] || 'https://api.telegram.org'}/getMe`, {
      agent,
      timeout: 10000
    }).then((res: any) => {
      console.log(`Proxy test status: ${res.status}`);
    }).catch((err: any) => {
      console.error('Proxy test error:', err.message);
    });
  } catch (err) {
    console.error('Error creating proxy agent:', err);
    console.log('Falling back to direct connection');
    agent = undefined;
  }
}

// Настраиваем параметры HTTP запросов с увеличенным тайм-аутом
const httpOptions = {
  agent,
  timeout: 60000, // 60 секунд тайм-аут
  keepAlive: true
};

// Инициализируем базу данных перед запуском бота
const databaseReady = setupDatabase()
  .then(() => {
    console.log('Database initialized successfully');
  });

// Инициализируем бота с дополнительными настройками
const bot = new Telegraf(process.env['BOT_TOKEN'] || '', {
  telegram: {
    apiRoot: process.env['TELEGRAM_API_URL'] || 'https://api.telegram.org',
    webhookReply: false,
    agent: httpOptions.agent,
    // @ts-ignore - timeoutMs поддерживается, но не объявлен в типах
    timeoutMs: httpOptions.timeout
  },
  // Расширенное логирование для отладки проблем соединения
  // @ts-ignore
  debug: true,
  // Добавляем обработку супергрупп
  handleSupergroups: true
});

const coordinator = new GameCoordinator(id => chatManager.getActualChatId(id),
    error => console.error('[NOTIFY] Deferred delivery failed:', error));
const persistence = new OrderedPersistence(error => console.error('[PERSIST] Ordered write failed:', error));

const acknowledgedCallbacks = new WeakSet<object>();
function acknowledgeCallback(ctx: any, force = false): void {
    if ((!ctx.callbackQuery && !force) || typeof ctx.answerCbQuery !== 'function' || acknowledgedCallbacks.has(ctx)) return;
    acknowledgedCallbacks.add(ctx);
    try { void Promise.resolve(ctx.answerCbQuery()).catch(() => console.error('[OUTBOX] Callback acknowledgement failed')); }
    catch { console.error('[OUTBOX] Callback acknowledgement failed'); }
}

// Read-only/statistics handlers await their reads, never queued delivery. No game lock.
// Keep real delivery promises inside the operation (no synthetic message IDs).
function deliverReadonly(operation: () => unknown): void {
    try { void Promise.resolve(operation()).catch(error => console.error('[NOTIFY] Read-only delivery failed:', error)); }
    catch (error) { console.error('[NOTIFY] Read-only delivery failed:', error); }
}

// Stage immutable transport arguments, never delivery promises, during state work.
function stagedContext(ctx: any): any {
    return new Proxy(ctx, { get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === 'answerCbQuery' && acknowledgedCallbacks.has(target)) return () => Promise.resolve();
        if (typeof value !== 'function') return value;
        if (typeof property === 'string' && /^(reply|editMessage|answerCbQuery)/.test(property)) {
            return (...args: any[]) => {
                const snapshot = JSON.parse(JSON.stringify(args));
                if (coordinator.effect(() => value.apply(target, snapshot))) return Promise.resolve({ message_id: 0 });
                return value.apply(target, args);
            };
        }
        return value.bind(target);
    } });
}
function gameHandler(handler: (ctx: any) => unknown, callback = false) {
    return async (ctx: any) => {
        acknowledgeCallback(ctx, callback);
        return ctx.chat?.id === undefined ? handler(ctx) : coordinator.run(ctx.chat.id, () => handler(stagedContext(ctx)));
    };
}

const outgoingQueue = new OutgoingQueue(undefined, event => console.log('[OUTBOX]', JSON.stringify(event)));
installOutgoingQueue(bot, outgoingQueue);
// Acknowledge before locale middleware can wait for game ownership. No game reads.
bot.use((ctx, next) => { acknowledgeCallback(ctx); return next(); });
// All handlers and helpers inherit the locale of the source chat, not the user.
bot.use(async (ctx, next) => {
    const sourceChatId = ctx.chat?.id ?? playerCardsInPrivateChat.get(ctx.from?.id ?? 0)?.gameId;
    const chatId = sourceChatId === undefined ? undefined : chatManager.getActualChatId(sourceChatId);
    const locale = chatId === undefined ? 'ru' : await localeService.get(chatId);
    if (chatId !== undefined && !ctx.inlineQuery) await coordinator.run(chatId, () => { games.get(chatId)?.setLocale(locale); });
    return withLocale(locale, () => next());
});

// Перехватываем методы отправки сообщений для проверки ID чата
const originalSendMessage = bot.telegram.sendMessage.bind(bot.telegram);
bot.telegram.sendMessage = async (chatId: number | string, text: string, extra?: any) => {
  try {
    // Если это числовой ID и отрицательный (группа), проверяем актуальность
    if (typeof chatId === 'number' && chatId < 0) {
      const actualChatId = chatManager.getActualChatId(chatId);
      if (chatId !== actualChatId) {
        console.log(`[MIGRATION] Автоматически заменяем ID чата для отправки сообщения: ${chatId} -> ${actualChatId}`);
        chatId = actualChatId;
      }
    }
    return await originalSendMessage(chatId, text, extra);
  } catch (error: any) {
    // Если есть ошибка миграции, пробуем перехватить её здесь
    if (error && 
        typeof error === 'object' && 
        'description' in error && 
        typeof error.description === 'string' && 
        error.description.includes('upgraded to a supergroup chat') && 
        'parameters' in error && 
        error.parameters && 
        typeof error.parameters === 'object' &&
        'migrate_to_chat_id' in error.parameters) {
      
      const oldChatId = chatId;
      const newChatId = error.parameters.migrate_to_chat_id as number;
      
      console.log(`[MIGRATION] Обнаружена миграция чата при отправке сообщения: ${oldChatId} -> ${newChatId}`);
      
      // Сохраняем новое сопоставление
      if (typeof oldChatId === 'number') {
        await migrateGame(oldChatId, newChatId);
      }
      
      // Пробуем отправить сообщение в новый чат
      console.log(`[MIGRATION] Повторная отправка сообщения в новый чат: ${newChatId}`);
      return await originalSendMessage(newChatId, text, extra);
    }
    
    throw error; // Переброс других ошибок
  }
};

// Аналогично для других методов отправки
const originalReplyWithSticker = bot.telegram.sendSticker.bind(bot.telegram);
bot.telegram.sendSticker = async (chatId: number | string, sticker: string, extra?: any) => {
  try {
    // Если это числовой ID и отрицательный (группа), проверяем актуальность
    if (typeof chatId === 'number' && chatId < 0) {
      const actualChatId = chatManager.getActualChatId(chatId);
      if (chatId !== actualChatId) {
        console.log(`[MIGRATION] Автоматически заменяем ID чата для отправки стикера: ${chatId} -> ${actualChatId}`);
        chatId = actualChatId;
      }
    }
    return await originalReplyWithSticker(chatId, sticker, extra);
  } catch (error: any) {
    // Если есть ошибка миграции, пробуем перехватить её здесь
    if (error && 
        typeof error === 'object' && 
        'description' in error && 
        typeof error.description === 'string' && 
        error.description.includes('upgraded to a supergroup chat') && 
        'parameters' in error && 
        error.parameters && 
        typeof error.parameters === 'object' &&
        'migrate_to_chat_id' in error.parameters) {
      
      const oldChatId = chatId;
      const newChatId = error.parameters.migrate_to_chat_id as number;
      
      console.log(`[MIGRATION] Обнаружена миграция чата при отправке стикера: ${oldChatId} -> ${newChatId}`);
      
      // Сохраняем новое сопоставление
      if (typeof oldChatId === 'number') {
        await migrateGame(oldChatId, newChatId);
      }
      
      // Пробуем отправить стикер в новый чат
      console.log(`[MIGRATION] Повторная отправка стикера в новый чат: ${newChatId}`);
      return await originalReplyWithSticker(newChatId, sticker, extra);
    }
    
    throw error; // Переброс других ошибок
  }
};

// Добавляем обработчик ошибок для бота
bot.catch(async (err, ctx) => {
  console.error('Bot error:', err);
  
  // Если пользователь заблокировал бота, логируем и не прерываем работу
  if (err && typeof err === 'object' && 'description' in err && 
      typeof err.description === 'string' && err.description.includes('bot was blocked by the user')) {
    
    // Извлекаем ID пользователя, если возможно
    let userId = localize('log.unknownUser');
    if (err && typeof err === 'object' && 'on' in err && 
        typeof err.on === 'object' && err.on !== null && 'payload' in err.on && 
        typeof err.on.payload === 'object' && err.on.payload !== null && 'chat_id' in err.on.payload) {
      userId = String((err.on.payload as any).chat_id);
    }
    
    console.log(`[BLOCKED] Пользователь ${userId} заблокировал бота. Пропускаем сообщение.`);
    return; // Просто логируем и продолжаем работу
  }
  
  // Обработка ошибки миграции чата в супергруппу
  if (err && typeof err === 'object' && 'description' in err && typeof err.description === 'string') {
    // Поиск нового ID чата в сообщении об ошибке
    const migrationMatch = err.description.match(/migrate to chat id (-\d+)/i);
    if (migrationMatch && migrationMatch[1]) {
      const oldChatId = ctx.chat?.id;
      const newChatId = parseInt(migrationMatch[1], 10);
      
      console.log(`[MIGRATION] Обнаружена миграция чата из ${oldChatId} в супергруппу ${newChatId}`);
      
      if (oldChatId) {
        // Сохраняем сопоставление в ChatManager
        await migrateGame(oldChatId, newChatId);
        
        // Пробуем отправить сообщение в новый чат
        try {
          if (ctx.message && 'text' in ctx.message) {
            bot.telegram.sendMessage(
              newChatId,
              ctx.message.text
            );
          }
        } catch (sendError) {
          console.error('[MIGRATION] Ошибка при отправке сообщения в новый чат:', sendError);
        }
      }
    }
  }
});

// Хранилище игр
const games = new Map<number, BelkaGame>();
const latestAnnouncement = new WeakMap<BelkaGame, object>();
const tableGenerations = new WeakMap<BelkaGame, object>();
function tableGeneration(game: BelkaGame): object {
    let generation = tableGenerations.get(game);
    if (!generation) { generation = {}; tableGenerations.set(game, generation); }
    return generation;
}
// Called under ownership: capture text, markup and generation now, deliver after release.
function publishTable(ctx: any, chatId: number, game: BelkaGame, text: string, extra?: any): void {
    const generation = tableGeneration(game), version = {};
    latestAnnouncement.set(game, version);
    const frozen = extra === undefined ? undefined : JSON.parse(JSON.stringify(extra));
    const deliver = () => outgoingQueue.withTable(generation,
        () => games.get(chatId) === game && tableGenerations.get(game) === generation && latestAnnouncement.get(game) === version,
        () => safeSendMessage(ctx, text, frozen));
    if (!coordinator.effect(deliver)) void deliver();
}

// Captured generation survives rematch; the outbox closes only that generation's accepted ID.
function closeCurrentTable(chatId: number, game: BelkaGame, text = localize('error.noActiveGame')): void {
    latestAnnouncement.delete(game); // Invalidate queued active snapshots, not the captured terminal generation.
    const generation = tableGeneration(game);
    const deliver = () => outgoingQueue.withClosedTable(generation, () => bot.telegram.sendMessage(chatId, text, {
        reply_markup: { inline_keyboard: [] }
    }));
    if (!coordinator.effect(deliver)) deliverReadonly(deliver);
}

// Acquire both identities before publishing a migration, so old/new updates share state.
async function migrateGame(oldChatId: number, newChatId: number): Promise<void> {
    const ids = [...new Set([chatManager.getActualChatId(oldChatId), chatManager.getActualChatId(newChatId)])].sort((a, b) => a - b);
    const transfer = async () => {
        const source = chatManager.getActualChatId(oldChatId);
        const game = games.get(source) ?? games.get(oldChatId);
        if (game && games.has(newChatId) && games.get(newChatId) !== game) throw new Error('Migration target already has a game');
        await localeService.migrate(oldChatId, newChatId);
        chatManager.addMapping(oldChatId, newChatId);
        if (!game || source === newChatId) return;
        game.migrateChatId(newChatId);
        games.set(newChatId, game);
        if (source !== newChatId) games.delete(source);
        if (oldChatId !== newChatId) games.delete(oldChatId);
        for (const player of game.getGameState().players) {
            const info = playerCardsInPrivateChat.get(player.id);
            if (info && (info.gameId === oldChatId || info.gameId === source)) info.gameId = newChatId;
        }
        const tokens = emojiStores.get(source);
        if (tokens) { emojiStores.set(newChatId, tokens); emojiStores.delete(source); }
        const swap = pendingSwap.get(source);
        if (swap) { pendingSwap.set(newChatId, swap); pendingSwap.delete(source); }
        clearMoveTimer(source);
        void deleteGameState(source);
        if (game.getGameState().isActive) void saveGameState(newChatId, game);
    };
    await coordinator.run(ids[0], () => ids.length === 1 ? transfer() : coordinator.run(ids[1], transfer));
    if (games.has(newChatId)) void bot.telegram.sendMessage(newChatId, localize('chat.migrated')).catch(error => console.error('[MIGRATION] Notification failed:', error));
}

// === State persistence helpers (#6) ===
function saveGameState(chatId: number, game: BelkaGame): Promise<void> {
    // Serialize NOW: getSerializableState contains references to mutable engine data.
    let snapshot: string;
    try { snapshot = JSON.stringify(game.getSerializableState()); }
    catch (error) { console.error('[PERSIST] Snapshot failed:', error); return Promise.resolve(); }
    return persistence.schedule(chatId, () => pool.query(`
        INSERT INTO active_games (chat_id, game_state, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (chat_id) DO UPDATE SET game_state = $2, updated_at = NOW()
    `, [chatId, snapshot]));
}

function deleteGameState(chatId: number): Promise<void> {
    return persistence.schedule(chatId, () => pool.query('DELETE FROM active_games WHERE chat_id = $1', [chatId]));
}

async function loadSavedGames(): Promise<void> {
    try {
        const result = await pool.query('SELECT chat_id, game_state FROM active_games');
        for (const row of result.rows) {
            const chatId = Number(row.chat_id);
            const data = row.game_state;
            if (!data || typeof data.isActive !== 'boolean') {
                throw new Error(`[PERSIST] Invalid saved game for chat ${chatId}`);
            }
            if (!data.isActive) {
                continue;
            }
            const game = new BelkaGame(chatId, await localeService.get(chatId));
            game.restoreFromSerializedState(data);
            games.set(chatId, game);
            initEmojiMapForDeal(chatId);
            game.getGameState().players.forEach(player => {
                playerCardsInPrivateChat.set(player.id, { cards: [...player.cards], gameId: chatId });
            });
            console.log(`[PERSIST] Restored game for chat ${chatId}`);
        }
        console.log(`[PERSIST] Loaded ${result.rows.length} saved game(s)`);
    } catch (err) {
        console.error('[PERSIST] Error loading saved games:', err);
        throw err;
    }
}

// Хранилище информации о картах игроков в личных чатах
const playerCardsInPrivateChat = new Map<number, { cards: Card[], gameId: number }>();

// ================= Emoji token mapping per deal =================
// Ровно 36 эмодзи — по одной на карту. Мы будем их перетасовывать на каждую раздачу.
const EMOJI_TOKENS: string[] = [
  '🐝', '🪱', '🐛', '🦋', '🐌', '🐞', '🐜', '🪰', '🪲', '🪳', 
  '🦟', '🦗', '🕷', '🦂', '🐢', '🐍', '🦎', '🦖', '🦕', '🐙', 
  '🦑', '🦐', '🦞', '🦀', '🪼', '🪸', '🐡', '🦧', '🦍', '🦬', 
  '🐖', '🫎', '🐀', '🐁', '🦉', '🦅', '🦆', '🦇'
];

// --- Ключ карты и хранилище эмодзи ---
type CardKey = string; // например "♠7", "♥K"
const cardKey = (c: Card): CardKey => `${c.suit}${c.rank}`;

type EmojiStore = {
  e2c: Map<string, Card>;     // emoji -> Card
  c2e: Map<CardKey, string>;  // "♠7" -> emoji
};

// На каждую игру (чат) — свой стор
const emojiStores = new Map<number, EmojiStore>(); // chatId -> store

function getCardByEmoji(chatId: number, emoji: string): Card | null {
  const store = emojiStores.get(chatId);
  if (!store) return null;
  return store.e2c.get(emoji) || null;
}

function getEmojiByCard(chatId: number, card: Card): string | null {
  const store = emojiStores.get(chatId);
  if (!store) return null;
  return store.c2e.get(cardKey(card)) || null;
}

function removeByEmoji(chatId: number, emoji: string) {
  const store = emojiStores.get(chatId);
  if (!store) return;
  const card = store.e2c.get(emoji);
  if (!card) return;
  store.e2c.delete(emoji);
  store.c2e.delete(cardKey(card));
}

function clearEmojiStore(chatId: number) {
  emojiStores.delete(chatId);
}

function initEmojiMapForDeal(chatId: number) {
  const game = games.get(chatId);
  if (game) latestAnnouncement.delete(game);
  const shuffled = shuffleArray(EMOJI_TOKENS);
  const store: EmojiStore = { e2c: new Map(), c2e: new Map() };

  const allCardKeys = Object.keys(cardStickers); // ["♠7", "♠8", ..., "♦A"]
  const keysShuffled = shuffleArray(allCardKeys); // доп. случайность

  const len = Math.min(shuffled.length, keysShuffled.length);
  for (let i = 0; i < len; i++) {
    const key = keysShuffled[i];
    const suit = key[0] as CardSuit;
    const rank = key.substring(1) as CardRank;
    const card = { suit, rank, value: 0 } as Card; // value не используется для маппинга

    const emoji = shuffled[i];
    store.e2c.set(emoji, card);
    store.c2e.set(key, emoji);
  }

  emojiStores.set(chatId, store);
}

function shuffleArray<T>(array: T[]): T[] {
  const result = [...array]; // копируем, чтобы не мутировать оригинал
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// Префикс, чтобы уверенно отличать токен-сообщение от обычного текста
const EMOJI_PREFIX = '§:';

// Интерфейс для группировки карт по масти
interface CardsBySuit {
    [suit: string]: Card[] | undefined;
}

// Отображение карт на стикеры
interface CardSticker {
    fileId: string;    // ID стикера в Telegram
    card: Card;        // Соответствующая карта
}

// Хранилище соответствий карт и стикеров
const cardStickers: { [key: string]: string } = {
    // Пики
    '♠7': 'CAACAgUAAxkDAAIEOWfZCtljnc0MneX4xhYL4-0bVT9wAAJfAQACVyrBVZgoDoBoN4s0NgQ',
    '♠8': 'CAACAgUAAxkDAAIEJ2fZCIOcAYEphhdKZD1CSFYwqbnaAALmAQACkYDAVVhfNhGDmXaFNgQ',
    '♠9': 'CAACAgUAAxkDAAIEO2fZCtozPWxrftTAJ9x4Y_I4sZYqAAJMAQACVNvBVQ6J5yTZpE90NgQ',
    '♠10': 'CAACAgUAAxkDAAIEPGfZCtpFa0XrQEn70i9Jh4ci2guzAAJ-AQACMRxxVqvHRoEJTsHcNgQ',
    '♠J': 'CAACAgUAAxkDAAIERmfZCvCCv2I-y_P7peIsmOtbeLdDAAKBAQACDXPAVWos8ldKhjasNgQ',
    '♠Q': 'CAACAgUAAxkDAAIER2fZCvHAF8g0TlyFPeipR6kofyC9AAKpAgACiZPAVVigAmH3ZQUuNgQ',
    '♠K': 'CAACAgUAAxkDAAIEEGfZBo-xn9j7o-ekIX1Duma-Ibj5AAKlAQACa2nAVeCjtI0sCyCoNgQ',
    '♠A': 'CAACAgUAAxkDAAIESWfZCvG3xEaFHj_7bb82MxtSdKgnAAJ7AQACgJnAVeD42v7uFlqgNgQ',
    
    // Крести
    '♣7': 'CAACAgUAAxkDAAIEKGfZCIMB9sGkXrYBjquHLhTxM9YaAALpAAOanMBV-p6MpO8DT3E2BA',
    '♣8': 'CAACAgUAAxkDAAIETGfZCvJjzgHB2akLC0UUyk9ZigIJAAJlAQACayfAVfMNtS82uVIgNgQ',
    '♣9': 'CAACAgUAAxkDAAIETWfZCvLzGrFrozQu2oWWCH4JZRfXAAIfAQACg9PBVfRdtJ1hlPBrNgQ',
    '♣10': 'CAACAgUAAxkDAAIETmfZCvJopSrAat6OSnRF7rrMk9RUAAJYAQACkIzAVWqaKiO5FRmdNgQ',
    '♣J': 'CAACAgUAAxkDAAIEKWfZCIRISyc3nO0XzVuNgyfYXD4FAAJKAQACtVLBVacmKs428ayMNgQ',
    '♣Q': 'CAACAgUAAxkDAAIEUGfZCvKN232BJmtrx-pGZUfvn02ZAAJjAQAC1lTBVUH0muvr30MGNgQ',
    '♣K': 'CAACAgUAAxkDAAIEUWfZCvOZa5hQfYy3MqaYOq8Gow-pAAJqAQACtXXAVSxTAh2tsevONgQ',
    '♣A': 'CAACAgUAAxkDAAIEUmfZCvPg3hEudQjuvFwpCaoEjH-sAAJWAQACTsrAVR2w87xsPLfNNgQ',
    
    // Черви
    '♥7': 'CAACAgUAAxkDAAIEFGfZBo-Zwnq1M2du_6GKRzdEKaG2AAJkAQAC1X3BVVzY34i5GXHQNgQ',
    '♥8': 'CAACAgUAAxkDAAIEFWfZBo9iiRS8OqteSopTOMzGz7mOAAJYAQACT7rBVQLR8GSac1m8NgQ',
    '♥9': 'CAACAgUAAxkDAAIELGfZCIQ3WcS369M1sdeMbXCwWWh2AAKkAQACgPLBVdxX6QUuXgajNgQ',
    '♥10': 'CAACAgUAAxkDAAIEF2fZBo8WD73xI96vqrInR1f0rKgIAAIRAQACQVvAVW6I30V-k1lZNgQ',
    '♥J': 'CAACAgUAAxkDAAIELmfZCIS9A-LmwSZFoooxBosa-MRtAAJPAQAC5nrBVV4dVDLw60NkNgQ',
    '♥Q': 'CAACAgUAAxkDAAIEYmfZCveUZptceq0Ubi-SByu1MAk1AAJXAQACGB7AVZwo_L8w7QUCNgQ',
    '♥K': 'CAACAgUAAxkDAAIEFmfZBo9aet9zu_gTtSqAEYNlyQABNgACGQEAAhRTwVWjUBF47pA6ETYE',
    '♥A': 'CAACAgUAAxkDAAIEZGfZCveUCGfxMF26aZLPWkZV1JJHAAKKAQAC9IjAVUr-jhrgPNBoNgQ',
    
    // Буби
    '♦7': 'CAACAgUAAxkDAAIEEWfZBo8oKUKp-5Y2jiZFbw1YDc1QAAKNAQACslbAVbRxwx7tNKAqNgQ',
    '♦8': 'CAACAgUAAxkDAAIEVWfZCvN0gwJAax8mYIgHgvdvGfWRAAJdAQACa0TAVaOlxOpPw2PhNgQ',
    '♦9': 'CAACAgUAAxkDAAIEEmfZBo8xq3zSfrsL1EVobe1oZEEsAAI1AQAC5CTBVVWD4WjnG1dCNgQ',
    '♦10': 'CAACAgUAAxkDAAIEKmfZCISH02EU3UvZfj5OdCWx6a99AAJSAQACGVvAVXyb4ntYTbUqNgQ',
    '♦J': 'CAACAgUAAxkDAAIEWGfZCvQ33_UAAY8sMzaQ8kVyb-aTwwACTQEAAnHCyVW3tBaN5V6XEDYE',
    '♦Q': 'CAACAgUAAxkDAAIEE2fZBo8TAAHkLJ_Z90QCGAdnrsbpVAACuAEAArhlwFVXtlTiCEWnDTYE',
    '♦K': 'CAACAgUAAxkDAAIEWmfZCvWrrApNbx_UHIORg5KJbB3oAAJ-AQACuf7BVYGHtHzfhYbPNgQ',
    '♦A': 'CAACAgUAAxkDAAIEW2fZCvUwObpoPRbYEx9yTL5ebj0kAAJMAQACuWvBVQKMX0_5YOpsNgQ'
};

// Соответствие стикеров картам
const stickerToCard: Map<string, { suit: CardSuit, rank: CardRank }> = new Map();

// Дополнительная Map для поиска по file_unique_id (будет заполнена при логировании стикеров)
const uniqueIdToCard: Map<string, { suit: CardSuit, rank: CardRank }> = new Map();



function scheduleDeleteMessage(chatId: number, messageId: number, delayMs = 3000) {
  setTimeout(async () => {
    try {
      await bot.telegram.deleteMessage(chatId, messageId);
    } catch (e) {
      console.log(`[LOG] Не удалось удалить сообщение ${messageId} в чате ${chatId}:`, (e as any)?.message || e);
    }
  }, delayMs);
}

// Заполнение соответствия стикеров картам
for (const key in cardStickers) {
    const [suit, rank] = [key[0] as CardSuit, key.substring(1) as CardRank];
    stickerToCard.set(cardStickers[key], { suit, rank });
}

// Включаем inline режим
function commandsFor(locale: Locale) {
  return [
    { command: 'start', description: translate(locale, 'menu.start') },
    { command: 'help', description: translate(locale, 'menu.help') },
    { command: 'join', description: translate(locale, 'menu.join') },
    { command: 'startbelka', description: translate(locale, 'menu.startbelka') },
    { command: 'startwalka', description: translate(locale, 'menu.startwalka') },
    { command: 'rematch', description: translate(locale, 'menu.rematch') },
    { command: 'lasttrick', description: translate(locale, 'menu.lasttrick') },
    //{ command: 'time', description: 'Включить автоматические ходы (30 сек)' },
    { command: 'swap', description: translate(locale, 'menu.swap') },
    { command: 'swapcancel', description: translate(locale, 'menu.swapcancel') },
    { command: 'ratingall', description: translate(locale, 'menu.ratingall') },
    { command: 'ratingchat', description: translate(locale, 'menu.ratingchat') },
    { command: 'alltime', description: translate(locale, 'menu.alltime') },
    { command: 'history', description: translate(locale, 'menu.history') },
    { command: 'giveup', description: translate(locale, 'menu.giveup') },
    { command: 'clearbot', description: translate(locale, 'menu.clearbot') },
    { command: 'warmuty', description: translate(locale, 'menu.warmuty') },
    { command: 'ranks', description: translate(locale, 'menu.ranks') },
    { command: 'myrank', description: translate(locale, 'menu.myrank') },
    { command: 'language', description: translate(locale, 'menu.language') },
    { command: 'state', description: translate(locale, 'menu.state') },
    { command: 'rating', description: translate(locale, 'menu.rating') },
    { command: 'titles', description: translate(locale, 'menu.titles') },
    { command: 'title', description: translate(locale, 'menu.title') }
];
}
async function updateChatMenu(chatId: number, locale: Locale): Promise<void> {
    await bot.telegram.setMyCommands(commandsFor(locale), { scope: { type: 'chat', chat_id: chatId } });
}
bot.telegram.setMyCommands(commandsFor('ru')).then(() => {
    // Включаем инлайн-режим
    return bot.telegram.setWebhook(''); // Сбрасываем вебхук для long polling
}).then(() => {
    // Активируем инлайн-режим
    console.log('Инлайн-режим активирован');
}).catch(err => {
    console.error('Ошибка при настройке команд бота:', err);
});

// Активируем режим inline для бота
bot.on('inline_query', async (ctx) => {
    try {
        const userId = ctx.from.id;
        console.log(`[LOG] Получен inline запрос от пользователя: ${userId}`);
        
        // Получаем информацию о картах игрока из хранилища
        const playerInfo = playerCardsInPrivateChat.get(userId);
        
        if (!playerInfo || !playerInfo.cards || playerInfo.cards.length === 0) {
            console.log(`[LOG] Карты не найдены для пользователя ${userId}`);
            
            // Проверяем, есть ли виртуальные игроки, связанные с этим пользователем
            const virtualIds = [userId + 1000, userId + 2000, userId + 3000];
            let virtualPlayerCards: Card[] = [];
            let virtualPlayerId: number | null = null;
            
            for (const vId of virtualIds) {
                const vPlayerInfo = playerCardsInPrivateChat.get(vId);
                if (vPlayerInfo && vPlayerInfo.cards && vPlayerInfo.cards.length > 0) {
                    virtualPlayerCards = vPlayerInfo.cards;
                    virtualPlayerId = vId;
                    break;
                }
            }
            
            if (virtualPlayerCards.length > 0 && virtualPlayerId) {
                console.log(`[LOG] Найдены карты виртуального игрока ${virtualPlayerId}`);
                
                // Готовим результаты для inline query из карт виртуального игрока
                const results: InlineQueryResultCachedSticker[] = virtualPlayerCards.map((card, index) => {
                    const stickerKey = `${card.suit}${card.rank}`;
                    const stickerId = cardStickers[stickerKey];
                    
                    if (!stickerId) {
                        console.log(`[LOG] Стикер для карты ${stickerKey} не найден`);
                        return null as unknown as InlineQueryResultCachedSticker;
                    }
                    
                    return {
                        type: 'sticker' as const,
                        id: `card_${index}`,
                        sticker_file_id: stickerId,
                        input_message_content: {
                            message_text: `${card.suit}${card.rank}`
                        }
                    };
                }).filter(item => item !== null);
                
                console.log(`[LOG] Отправляем ${results.length} стикеров виртуального игрока в ответ на inline запрос`);
                
                await ctx.answerInlineQuery(results, {
                    cache_time: 1, // Минимальное время кеширования для обновления в реальном времени
                    is_personal: true // Результаты персонализированы для этого пользователя
                });
                return;
            }
            
            // Если карты не найдены, отправляем пустой результат
            await ctx.answerInlineQuery([], {
                cache_time: 0
            });
            return;
        }
        
        console.log(`[LOG] Найдено ${playerInfo.cards.length} карт для пользователя ${userId}`);
        
        // Готовим результаты для inline query
        const results: InlineQueryResultCachedSticker[] = playerInfo.cards.map((card, index) => {
            const stickerKey = `${card.suit}${card.rank}`;
            const stickerId = cardStickers[stickerKey];
            
            if (!stickerId) {
                console.log(`[LOG] Стикер для карты ${stickerKey} не найден`);
                return null as unknown as InlineQueryResultCachedSticker;
            }
            
            return {
                type: 'sticker' as const,
                id: `card_${index}`,
                sticker_file_id: stickerId,
                input_message_content: {
                    message_text: `${EMOJI_PREFIX}${getEmojiByCard(playerInfo.gameId, card)}`
                }
            };
        }).filter(item => item !== null);
        
        console.log(`[LOG] Отправляем ${results.length} стикеров в ответ на inline запрос`);
        
        await ctx.answerInlineQuery(results, {
            cache_time: 1, // Минимальное время кеширования для обновления в реальном времени
            is_personal: true // Результаты персонализированы для этого пользователя
        });
    } catch (error) {
        console.error('Ошибка при обработке inline запроса:', error);
    }
});

const miniAppEnabled = process.env['MINI_APP_ENABLED'] === 'true';

// Клавиатура партии. Ссылка на 3D-стол нужна на старте и в итогах раунда, в каждом ходе она лишняя. В группах кнопки web_app недоступны, поэтому Mini App открывается прямой ссылкой.
function gameKeyboard(chatId: number, withTable = false) {
  const chooseCard = [{ text: localize('game.chooseCard'), switch_inline_query_current_chat: '' }];
  if (!withTable || !miniAppEnabled || !bot.botInfo) return { inline_keyboard: [chooseCard] };
  return {
    inline_keyboard: [
      [{ text: localize('game.openTable'), url: `https://t.me/${bot.botInfo.username}?startapp=${chatId}` }],
      chooseCard
    ]
  };
}

// Безопасная отправка сообщений
async function safeSendMessage(ctx: any, text: string, extra?: any) {
  const snapshot = extra === undefined ? undefined : JSON.parse(JSON.stringify(extra));
  if (coordinator.effect(() => safeSendMessage(ctx, text, snapshot))) return { message_id: 0 };
  try {
    return await ctx.reply(text, extra);
  } catch (error: any) {
    if (error && 
        typeof error === 'object' && 
        'description' in error && 
        typeof error.description === 'string' && 
        error.description.includes('bot was blocked by the user')) {
      let userId = localize('log.unknownUser');
      if (error.on && typeof error.on === 'object' && 'payload' in error.on && 
          typeof error.on.payload === 'object' && error.on.payload && 'chat_id' in error.on.payload) {
        userId = String(error.on.payload.chat_id);
      }
      console.log(`[BLOCKED] Пользователь ${userId} заблокировал бота. Пропускаем сообщение.`);
      return null;
    }
    
    // Для ошибок миграции чата
    if (error && 
        typeof error === 'object' && 
        'description' in error && 
        typeof error.description === 'string' && 
        error.description.includes('upgraded to a supergroup chat') && 
        'parameters' in error && 
        error.parameters && 
        typeof error.parameters === 'object' &&
        'migrate_to_chat_id' in error.parameters) {
      
      const oldChatId = ctx.chat?.id;
      const newChatId = error.parameters.migrate_to_chat_id as number;
      
      console.log(`[MIGRATION] Обнаружена миграция чата при выполнении команды: ${oldChatId} -> ${newChatId}`);
      
      // Сохраняем новое сопоставление
      if (oldChatId && typeof oldChatId === 'number') {
        await migrateGame(oldChatId, newChatId);
        
        // Пробуем отправить сообщение в новый чат
        try {
          console.log(`[MIGRATION] Повторная отправка сообщения в новый чат: ${newChatId}`);
          return await bot.telegram.sendMessage(newChatId, text, extra);
        } catch (retryError) {
          console.error('[MIGRATION] Ошибка при повторной отправке:', retryError);
        }
      }
    }
    
    // Логируем другие ошибки, но не останавливаем бота
    console.error('Ошибка при отправке сообщения:', error);
    return null;
  }
}

// Обработчик команды /start
bot.start(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        const locale = await localeService.get(actualChatId);
        deliverReadonly(() => safeSendMessage(ctx, t(locale, 'start')));
    } catch (error) {
        console.error('Ошибка в команде /start:', error);
    }
});

bot.command('language', async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const actualChatId = chatManager.getActualChatId(chatId);
    const locale = await localeService.get(actualChatId);
    deliverReadonly(() => ctx.reply(t(locale, 'languagePrompt'), {
        reply_markup: {
            inline_keyboard: [[
                { text: t(locale, 'languageRussian'), callback_data: 'language:ru' },
                { text: t(locale, 'languageKazakh'), callback_data: 'language:kk' }
            ]]
        }
    }));
});

// Обработчик команды /help
bot.help(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        const helpText = t(await localeService.get(actualChatId), 'help');
        deliverReadonly(() => safeSendMessage(ctx, helpText));
    } catch (error) {
        console.error('Ошибка в команде /help:', error);
    }
});

// Обработчик команды /join
bot.command('join', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        const userId = ctx.from?.id;
        const username = ctx.from?.username || `Player${userId}`;
        
        if (!userId) {
            await safeSendMessage(ctx, localize('error.unknownUser'));
            return;
        }

        // Проверяем, есть ли уже игра с актуальным ID чата
        let game = games.get(actualChatId);
        
        // Если игры нет с актуальным ID, проверяем старый ID
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                // Если нашли игру со старым ID, переносим её на новый
                games.set(actualChatId, game);
                games.delete(chatId);
                console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
            }
        }
        
        let confirmation: string | undefined;
        if (!game) {
            game = new BelkaGame(actualChatId, await localeService.get(actualChatId));
            games.set(actualChatId, game);
            // Добавляем пользователя в игру
            const success = game.addPlayer({ id: userId, username, chatId: actualChatId });
            if (success) {
                confirmation = localize('lobby.created');
            } else {
                await safeSendMessage(ctx, localize('lobby.joinError'));
            }
        } else {
            // Игра уже существует, добавляем игрока
            const gameState = game.getGameState();
            
            // Проверяем, не в игре ли уже этот игрок
            const playerExists = gameState.players.some(p => p.id === userId);
            
            if (playerExists) {
                await safeSendMessage(ctx, localize('lobby.alreadyJoined'));
                return;
            }
            
            // Проверяем, не заполнена ли уже игра
            if (gameState.players.length >= 4) {
                await safeSendMessage(ctx, localize('lobby.full'));
                return;
            }
            
            // Проверяем, не активна ли уже игра
            if (gameState.isActive) {
                await safeSendMessage(ctx, localize('lobby.started'));
                return;
            }
            
            // Добавляем игрока
            const success = game.addPlayer({ id: userId, username, chatId: actualChatId });
            
            if (success) {
                confirmation = localize('lobby.joined');
            } else {
                await safeSendMessage(ctx, localize('lobby.joinError'));
            }
        }

        const gameState = game.getGameState();
        let playersList = localize('lobby.players');
        gameState.players.forEach((player, index) => {
          playersList += `${index + 1}. ${player.username}\n`;
        });

        const status = gameState.players.length === 4
          ? localize('lobby.chooseMode')
          : localize('lobby.waiting', { 0: gameState.players.length });
        if (confirmation !== undefined) {
          await safeSendMessage(ctx, [confirmation, playersList, status].join('\n\n'));
        } else {
          await safeSendMessage(ctx, playersList);
          await safeSendMessage(ctx, status);
        }
    } catch (error) {
        console.error('Ошибка в команде /join:', error);
        // Не выбрасываем ошибку дальше, чтобы не останавливать бота
    }
}));

// Обработка команды /warmuty - для благодарностей участникам проекта
bot.command('warmuty', async (ctx) => {
  try {
      const thanksMessage = localize('credits.thanks');
      
      deliverReadonly(() => safeSendMessage(ctx, thanksMessage));
  } catch (error) {
      console.error('Ошибка при выполнении команды warmuty: ', error);
      deliverReadonly(() => safeSendMessage(ctx, localize('credits.error')));
  }
});

// Обработчик команды /startbelka
bot.command('startbelka', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        // Проверяем, есть ли уже игра с актуальным ID чата
        let game = games.get(actualChatId);
        
        // Если игры нет с актуальным ID, проверяем старый ID
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                // Если нашли игру со старым ID, переносим её на новый
                games.set(actualChatId, game);
                games.delete(chatId);
                console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
            }
        }
        
        if (!game) {
            await safeSendMessage(ctx, localize('error.noGameJoin'));
            return;
        }
        
        const gameState = game.getGameState();
        
        if (gameState.isActive) {
            await safeSendMessage(ctx, localize('error.alreadyStarted'));
            return;
        }
        
        if (gameState.players.length < 4) {
            await safeSendMessage(ctx, localize('lobby.notEnoughPlayers', { 0: gameState.players.length }));
            return;
        }
        
        // Запускаем игру в режиме "белка" (до 12 глаз)
        const gameSummary = game.startGame('belka');
        tableGenerations.set(game, {});
        void saveGameState(actualChatId, game);
        
        // Получаем обновленное состояние игры
        const updatedState = game.getGameState();

        // Инициализируем эмодзи-отображение для этой раздачи
        initEmojiMapForDeal(actualChatId);
        
        // Помещаем карты всех игроков в хранилище для инлайн-режима
        updatedState.players.forEach(player => {
            console.log(`[LOG] Добавляем карты игрока ${player.username} в хранилище для инлайн-режима`);
            playerCardsInPrivateChat.set(player.id, {
                cards: [...player.cards],
                gameId: actualChatId
            });
        });
        
        // Отправляем информацию о начальном состоянии игры в чат
        publishTable(ctx, actualChatId, game, gameSummary, {
          reply_markup: gameKeyboard(actualChatId, true)
      });

        // Запускаем таймер для первого игрока
        const firstPlayer = updatedState.players[updatedState.currentPlayerIndex];
        if (firstPlayer) {
            setMoveTimer(actualChatId, firstPlayer.id);
        }
    } catch (error) {
        console.error('Ошибка в команде /startbelka:', error);
        // Не выбрасываем ошибку дальше, чтобы не останавливать бота
    }
}));

// Обработчик команды /startwalka
bot.command('startwalka', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        // Проверяем, есть ли уже игра с актуальным ID чата
        let game = games.get(actualChatId);
        
        // Если игры нет с актуальным ID, проверяем старый ID
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                // Если нашли игру со старым ID, переносим её на новый
                games.set(actualChatId, game);
                games.delete(chatId);
                console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
            }
        }
        
        if (!game) {
            await safeSendMessage(ctx, localize('error.noGameJoin'));
            return;
        }
        
        const gameState = game.getGameState();
        
        if (gameState.isActive) {
            await safeSendMessage(ctx, localize('error.alreadyStarted'));
            return;
        }
        
        if (gameState.players.length < 4) {
            await safeSendMessage(ctx, localize('lobby.notEnoughPlayers', { 0: gameState.players.length }));
            return;
        }
        
        // Запускаем игру в режиме "Шалқа" (до 6 глаз)
        const gameSummary = game.startGame('walka');
        tableGenerations.set(game, {});
        void saveGameState(actualChatId, game);
        
        // Получаем обновленное состояние игры
        const updatedState = game.getGameState();

        // Инициализируем эмодзи-отображение для этой раздачи
        initEmojiMapForDeal(actualChatId);
        
        // Помещаем карты всех игроков в хранилище для инлайн-режима
        updatedState.players.forEach(player => {
            console.log(`[LOG] Добавляем карты игрока ${player.username} в хранилище для инлайн-режима (режим: Шалқа)`);
            playerCardsInPrivateChat.set(player.id, {
                cards: [...player.cards],
                gameId: actualChatId
            });
        });
        
        // Отправляем информацию о начальном состоянии игры в чат
        publishTable(ctx, actualChatId, game, gameSummary, {
          reply_markup: gameKeyboard(actualChatId, true)
      });

        // Запускаем таймер для первого игрока
        const firstPlayer = updatedState.players[updatedState.currentPlayerIndex];
        if (firstPlayer) {
            setMoveTimer(actualChatId, firstPlayer.id);
        }
    } catch (error) {
        console.error('Ошибка в команде /startwalka:', error);
        // Не выбрасываем ошибку дальше, чтобы не останавливать бота
    }
}));

// Быстрый реванш теми же четырьмя игроками и в том же режиме.
bot.command('rematch', gameHandler(async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const actualChatId = chatManager.getActualChatId(chatId);
    const game = games.get(actualChatId);
    if (!game) return await safeSendMessage(ctx, localize('rematch.noPreviousGame'));
    const state = game.getGameState();
    if (state.isActive || state.players.length !== 4) return await safeSendMessage(ctx, localize('rematch.unavailable'));
    const summary = game.startGame(state.gameMode);
    tableGenerations.set(game, {});
    void saveGameState(actualChatId, game);
    const next = game.getGameState();
    initEmojiMapForDeal(actualChatId);
    next.players.forEach(player => playerCardsInPrivateChat.set(player.id, { cards: [...player.cards], gameId: actualChatId }));
    publishTable(ctx, actualChatId, game, localize('rematch.started', { 0: summary }), { reply_markup: gameKeyboard(actualChatId, true) });
    const first = next.players[next.currentPlayerIndex];
    if (first) setMoveTimer(actualChatId, first.id);
}));

// Обработчик команды /state
bot.command('state', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        // Проверяем, есть ли уже игра с актуальным ID чата
        let game = games.get(actualChatId);
        
        // Если игры нет с актуальным ID, проверяем старый ID
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                // Если нашли игру со старым ID, переносим её на новый
                games.set(actualChatId, game);
                games.delete(chatId);
                console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
            }
        }

        if (!game) {
            await safeSendMessage(ctx, localize('error.noGameStart'));
            return;
        }

        // Получаем и отправляем информацию о текущем состоянии игры
        const gameSummary = game.getGameSummary();
        publishTable(ctx, actualChatId, game, gameSummary, {
            reply_markup: gameKeyboard(actualChatId, true)
        });
    } catch (error) {
        console.error('Ошибка в команде /state:', error);
        // Не выбрасываем ошибку дальше, чтобы не останавливать бота
    }
}));

// Обработчик команды /lasttrick
bot.command('lasttrick', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        // Проверяем, есть ли уже игра с актуальным ID чата
        let game = games.get(actualChatId);

        // Если игры нет с актуальным ID, проверяем старый ID
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                // Если нашли игру со старым ID, переносим её на новый
                games.set(actualChatId, game);
                games.delete(chatId);
                console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
            }
        }

        if (!game) {
            await safeSendMessage(ctx, localize('error.noGameJoin'));
            return;
        }

        const summary = game.getLastTrickSummary();
        coordinator.effect(async () => {
            const sent = await safeSendMessage(ctx, summary);
            if (sent?.message_id) scheduleDeleteMessage(actualChatId, sent.message_id, 3000);
        });
    } catch (error) {
        console.error('Ошибка в команде /lasttrick:', error);
        await safeSendMessage(ctx, localize('lastTrick.error'));
    }
}));

const statsService = new StatsService();

// --- Leaderboard Pagination ---

const LEADERBOARD_LIMIT = 5;

// Helper to send leaderboard (all) - старая версия


// Helper to send improved leaderboard (all) - новая версия с комплексным рейтингом
async function sendLeaderboardAllImproved(ctx: any, offset = 0, isEdit = false) {
  console.log('sendLeaderboardAllImproved called with offset:', offset, 'isEdit:', isEdit);
  const limit = LEADERBOARD_LIMIT;
  const leaderboardEntries = await statsService.getLeaderboardAllImproved(offset, limit);
  console.log('Fetched improved leaderboardEntries.length:', leaderboardEntries.length);
  if (leaderboardEntries.length === 0 && offset === 0) {
      deliverReadonly(() => ctx.reply(localize('rating.emptyGlobal')));
      return;
    }
    let message = localize('rating.globalHeader');
    leaderboardEntries.forEach(([playerId, stats], index) => {
    const s = stats as typeof stats & { winrate: number, complexRating: number, isQualified: boolean, eloRating: number, rank: any };
    const position = offset + index + 1;
    const statusIcon = s.isQualified ? '🎯' : '🎲';
    
    const seasonGamesPlayed = (s as any).seasonGamesPlayed || 0;
    const seasonGamesWon = (s as any).seasonGamesWon || 0;
    const seasonGolayaCount = (s as any).seasonGolayaCount || 0;
    const seasonEggsCount = (s as any).seasonEggsCount || 0;
    if (s.isQualified) {
      message += `*${position}. ${s.username}* ${statusIcon}\n` +
        localize('rating.elo', { 0: s.eloRating }) +
        localize('rating.seasonGames', { 0: seasonGamesPlayed, 1: seasonGamesWon }) +
        localize('rating.specialWins', { 0: seasonGolayaCount, 1: seasonEggsCount });
    } else {
      message += `*${position}. ${s.username}* ${statusIcon}\n` +
        localize('rating.calibration', { 0: s.eloRating, 1: seasonGamesPlayed }) +
        localize('rating.seasonGames', { 0: seasonGamesPlayed, 1: seasonGamesWon }) +
        localize('rating.specialWins', { 0: seasonGolayaCount, 1: seasonEggsCount });
    }
  });
  
  // Navigation buttons
  const keyboard = [];
  if (offset > 0) keyboard.push({ text: localize('pagination.previous'), callback_data: `leaderboardallimproved:${offset - limit}` });
  if (leaderboardEntries.length === limit) keyboard.push({ text: localize('pagination.next'), callback_data: `leaderboardallimproved:${offset + limit}` });
  console.log('Improved leaderboard keyboard:', keyboard);
  const replyMarkup = { inline_keyboard: [keyboard] };
  if (isEdit) {
    console.log('Editing improved leaderboard message...');
    deliverReadonly(() => ctx.editMessageText(message, { reply_markup: replyMarkup, parse_mode: 'Markdown' }));
  } else {
    console.log('Sending new improved leaderboard message...');
    deliverReadonly(() => ctx.reply(message, { reply_markup: replyMarkup, parse_mode: 'Markdown' }));
  }
}



// Helper to send improved leaderboard (chat) - новая версия с комплексным рейтингом
async function sendLeaderboardChatImproved(ctx: any, chatId: number, offset = 0, isEdit = false) {
  console.log('sendLeaderboardChatImproved called with chatId:', chatId, 'offset:', offset, 'isEdit:', isEdit);
  const limit = LEADERBOARD_LIMIT;
  const leaderboardEntries = await statsService.getLeaderboardChatImproved(chatId, offset, limit);
  console.log('Fetched improved chat leaderboardEntries.length:', leaderboardEntries.length);
  if (leaderboardEntries.length === 0 && offset === 0) {
    deliverReadonly(() => safeSendMessage(ctx, localize('rating.emptyChat')));
    return;
  }
  let message = localize('rating.chatHeader');
  leaderboardEntries.forEach(([playerId, stats], index) => {
    const s = stats as typeof stats & { winrate: number, complexRating: number, isQualified: boolean, eloRating: number, rank: any };
    const position = offset + index + 1;
    const statusIcon = s.isQualified ? '🎯' : '🎲';
    
    const seasonGamesPlayedC = (s as any).seasonGamesPlayed || 0;
    const seasonGamesWonC = (s as any).seasonGamesWon || 0;
    const seasonGolayaCountC = (s as any).seasonGolayaCount || 0;
    const seasonEggsCountC = (s as any).seasonEggsCount || 0;
    if (s.isQualified) {
      message += `*${position}. ${s.username}* ${statusIcon}\n` +
        localize('rating.elo', { 0: s.eloRating }) +
        localize('rating.rank', { 0: s.rank.icon, 1: (currentLocale() === 'kk' ? s.rank.nameKz : s.rank.name) }) +
        localize('rating.seasonGames', { 0: seasonGamesPlayedC, 1: seasonGamesWonC }) +
        localize('rating.specialWins', { 0: seasonGolayaCountC, 1: seasonEggsCountC });
    } else {
      message += `*${position}. ${s.username}* ${statusIcon}\n` +
        localize('rating.calibration', { 0: s.eloRating, 1: seasonGamesPlayedC }) +
        localize('rating.rank', { 0: s.rank.icon, 1: (currentLocale() === 'kk' ? s.rank.nameKz : s.rank.name) }) +
        localize('rating.seasonGames', { 0: seasonGamesPlayedC, 1: seasonGamesWonC }) +
        localize('rating.specialWins', { 0: seasonGolayaCountC, 1: seasonEggsCountC });
    }
    });
  
  // Navigation buttons
  const keyboard = [];
  if (offset > 0) keyboard.push({ text: localize('pagination.previous'), callback_data: `leaderboardchatimproved:${offset - limit}` });
  if (leaderboardEntries.length === limit) keyboard.push({ text: localize('pagination.next'), callback_data: `leaderboardchatimproved:${offset + limit}` });
  console.log('Improved chat leaderboard keyboard:', keyboard);
  const replyMarkup = { inline_keyboard: [keyboard] };
  if (isEdit) {
    console.log('Editing improved chat leaderboard message...');
    deliverReadonly(() => ctx.editMessageText(message, { reply_markup: replyMarkup, parse_mode: 'Markdown' }));
  } else {
    console.log('Sending new improved chat leaderboard message...');
    deliverReadonly(() => safeSendMessage(ctx, message, { reply_markup: replyMarkup, parse_mode: 'Markdown' }));
  }
}

// --- Bot commands ---

// Команды рейтинга
bot.command('rating', async (ctx) => {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  await sendLeaderboardChatImproved(ctx, chatManager.getActualChatId(chatId), 0);
});

bot.command('ratingall', async (ctx) => {
  await sendLeaderboardAllImproved(ctx, 0);
});

bot.command('ratingchat', async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
  const actualChatId = chatManager.getActualChatId(chatId);
  await sendLeaderboardChatImproved(ctx, actualChatId, 0);
});

// --- Callback handlers for pagination ---
bot.action(/leaderboardallimproved:(\d+)/, async (ctx) => {
  const offset = parseInt(ctx.match[1], 10) || 0;
  await sendLeaderboardAllImproved(ctx, Math.max(0, offset), true);
});

bot.action(/leaderboardchatimproved:(\d+)/, async (ctx) => {
  const offset = parseInt(ctx.match[1], 10) || 0;
  const chatId = ctx.chat?.id;
  if (!chatId) return;
    const actualChatId = chatManager.getActualChatId(chatId);
  await sendLeaderboardChatImproved(ctx, actualChatId, Math.max(0, offset), true);
});

bot.action(/^language:(ru|kk)$/, gameHandler(async (ctx) => {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const locale = ctx.match[1] as Locale;
  await localeService.set(chatManager.getActualChatId(chatId), locale);
    games.get(chatManager.getActualChatId(chatId))?.setLocale(locale);
  await ctx.answerCbQuery();
  await ctx.editMessageText(t(locale, 'languageChanged'));
  const actualChatId = chatManager.getActualChatId(chatId);
  coordinator.effect(() => updateChatMenu(actualChatId, locale));
}, true));

// --- Auto-move system ---

interface GameTimer {
  chatId: number;
  playerId: number;
  timeout: NodeJS.Timeout;
}

const activeTimers = new Map<number, GameTimer>();
const MOVE_TIMEOUT = 60000; // 60 секунд

// Функция для установки таймера хода
function setMoveTimer(_chatId: number, _playerId: number) {
  // AFK таймер временно отключён
}

// Функция для очистки таймера
function clearMoveTimer(_chatId: number) {
  // AFK таймер временно отключён
}

// Функция для автоматического хода
async function makeAutoMove(chatId: number, playerId: number) {
  const locale = await localeService.get(chatManager.getActualChatId(chatId));
  await coordinator.run(chatId, () => { games.get(chatManager.getActualChatId(chatId))?.setLocale(locale); });
  return withLocale(locale, () => makeAutoMoveLocalized(chatId, playerId));
}
async function makeAutoMoveLocalized(chatId: number, playerId: number): Promise<void> {
  if (!coordinator.owns(chatId)) return coordinator.run(chatId, () => makeAutoMoveLocalized(chatId, playerId));
  chatId = chatManager.getActualChatId(chatId);
  try {
    const game = games.get(chatId);
    if (!game) {
      console.log(`[TIMER] Игра не найдена для чата ${chatId}`);
      return;
    }
    
    const gameState = game.getGameState();
    if (!gameState.isActive) {
      console.log(`[TIMER] Игра неактивна в чате ${chatId}`);
      return;
    }
    
    const currentPlayer = gameState.players[gameState.currentPlayerIndex];
    if (!currentPlayer || currentPlayer.id !== playerId) {
      console.log(`[TIMER] Игрок ${playerId} больше не на ходу в чате ${chatId}`);
      return;
    }
    
    // Находим оптимальную карту для автохода
    const cardIndex = findOptimalCardForAutoMove(currentPlayer, gameState);
    if (cardIndex === -1) {
      console.log(`[TIMER] Не удалось найти карту для автохода игрока ${playerId}`);
      return;
    }
    
    const selectedCard = currentPlayer.cards[cardIndex];
    console.log(`[TIMER] Автоматический ход игрока ${currentPlayer.username}: ${selectedCard.suit}${selectedCard.rank}`);
    
    // Делаем ход
    const result = await applyMove(chatId, game, playerId, cardIndex);
    
    // Очищаем старый таймер (он уже сработал, но нужно убрать из map)
    activeTimers.delete(chatId);

    if (result.success) {
      // Отправляем уведомление об автоматическом ходе
      const autoMessage = localize('timer.autoMove', { 0: currentPlayer.username, 1: selectedCard.suit, 2: selectedCard.rank });
      coordinator.effect(() => bot.telegram.sendMessage(chatId, autoMessage));
      announceMove(chatId, game, result, (text, extra) => bot.telegram.sendMessage(chatId, text, extra))
        .catch(error => console.error('[NOTIFY] Auto-move announcement failed:', error));
      
      // Устанавливаем таймер для следующего игрока (если игра ещё активна)
      const updatedStateAfterAuto = game.getGameState();
      if (updatedStateAfterAuto.isActive) {
        const nextPlayer = updatedStateAfterAuto.players[updatedStateAfterAuto.currentPlayerIndex];
        if (nextPlayer) {
          setMoveTimer(chatId, nextPlayer.id);
        }
      }
    }
    
  } catch (error) {
    console.error('[TIMER] Ошибка при выполнении автоматического хода:', error);
  }
}

// Функция для поиска оптимальной карты для автохода
function findOptimalCardForAutoMove(player: Player, gameState: GameState): number {
  const cards = player.cards;
  if (!cards || cards.length === 0) return -1;
  
  // Если на столе нет карт, играем минимальную не козырную карту
  if (gameState.tableCards.length === 0) {
    // Ищем минимальную не козырную и не валет
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.suit !== gameState.trump && card.rank !== 'J') {
        return i;
      }
    }
    // Если только козыри и валеты, берем первую карту
    return 0;
  }
  
  const firstCard = gameState.tableCards[0].card;
  const firstCardSuit = firstCard.suit;
  const isFirstCardTrump = firstCardSuit === gameState.trump || firstCard.rank === 'J';
  
  if (isFirstCardTrump) {
    // Нужно ходить козырем или валетом
    const trumpCards: { index: number; value: number }[] = [];
    
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.suit === gameState.trump || card.rank === 'J') {
        // Определяем силу карты для сортировки (меньше = слабее)
        let value = 0;
        if (card.rank === 'J') {
          // Валеты: крести=4, пики=3, черви=2, буби=1
          switch (card.suit) {
            case '♣': value = 14; break;
            case '♠': value = 13; break;
            case '♥': value = 12; break;
            case '♦': value = 11; break;
          }
        } else {
          // Обычные козыри: 7=1, 8=2, 9=3, Д=4, К=5, 10=6, Т=7
          switch (card.rank) {
            case '7': value = 1; break;
            case '8': value = 2; break;
            case '9': value = 3; break;
            case 'Q': value = 4; break;
            case 'K': value = 5; break;
            case '10': value = 6; break;
            case 'A': value = 7; break;
          }
        }
        trumpCards.push({ index: i, value });
      }
    }
    
    if (trumpCards.length > 0) {
      // Сортируем по силе (слабые первыми) и возвращаем индекс самой слабой
      trumpCards.sort((a, b) => a.value - b.value);
      return trumpCards[0].index;
    }
  } else {
    // Нужно ходить в масть (не валетом)
    const suitCards: { index: number; value: number }[] = [];
    
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (card.suit === firstCardSuit && card.rank !== 'J') {
        // Определяем силу карты
        let value = 0;
        switch (card.rank) {
          case '7': value = 1; break;
          case '8': value = 2; break;
          case '9': value = 3; break;
          case 'Q': value = 4; break;
          case 'K': value = 5; break;
          case '10': value = 6; break;
          case 'A': value = 7; break;
        }
        suitCards.push({ index: i, value });
      }
    }
    
    if (suitCards.length > 0) {
      // Возвращаем самую слабую карту нужной масти
      suitCards.sort((a, b) => a.value - b.value);
      return suitCards[0].index;
    }
  }
  
  // Если подходящих карт нет, ищем любую минимальную карту
  const otherCards: { index: number; value: number }[] = [];
  
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    let value = 0;
    
    if (card.rank === 'J') {
      // Валеты в последнюю очередь
      value = 100;
    } else if (card.suit === gameState.trump) {
      // Козыри тоже в последнюю очередь
      value = 50;
    } else {
      // Обычные карты
      switch (card.rank) {
        case '7': value = 1; break;
        case '8': value = 2; break;
        case '9': value = 3; break;
        case 'Q': value = 4; break;
        case 'K': value = 5; break;
        case '10': value = 6; break;
        case 'A': value = 7; break;
      }
    }
    
    otherCards.push({ index: i, value });
  }
  
  if (otherCards.length > 0) {
    otherCards.sort((a, b) => a.value - b.value);
    return otherCards[0].index;
  }
  
  // В крайнем случае возвращаем первую карту
  return 0;
}

// Команда /time для включения/выключения таймера
// bot.command('time', async (ctx) => {
//   try {
//     const chatId = ctx.chat?.id;
//     if (!chatId) return;
    
//     const actualChatId = chatManager.getActualChatId(chatId);
//     const game = games.get(actualChatId);
    
//     if (!game) {
//       return await safeSendMessage(ctx, 'В этом чате нет активной игры');
//     }
    
//     const gameState = game.getGameState();
//     if (!gameState.isActive) {
//       return await safeSendMessage(ctx, 'Игра не начата. Запустите игру командой /startbelka или /startwalka');
//     }
    
//     const currentPlayer = gameState.players[gameState.currentPlayerIndex];
//     if (!currentPlayer) {
//       return await safeSendMessage(ctx, 'Не удалось определить текущего игрока');
//     }
    
//     // Проверяем, есть ли уже активный таймер
//     const existingTimer = activeTimers.get(actualChatId);
    
//     if (existingTimer) {
//       clearMoveTimer(actualChatId);
//       await safeSendMessage(ctx, '⏰ Таймер отключен для текущей игры');
//     } else {
//       setMoveTimer(actualChatId, currentPlayer.id);
//       await safeSendMessage(ctx, `⏰ Таймер включен! Игрок ${currentPlayer.username} должен сделать ход в течение 30 секунд, иначе ход будет сделан автоматически`);
//     }
    
//   } catch (error) {
//     console.error('Ошибка в команде /time:', error);
//     await safeSendMessage(ctx, 'Произошла ошибка при работе с таймером');
//   }
// });

// Сдача засчитывается только при подтверждении обоих игроков одной команды.
bot.command('giveup', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        const userId = ctx.from?.id;
        if (!chatId || !userId) return;

        const actualChatId = chatManager.getActualChatId(chatId);
        let game = games.get(actualChatId);
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                games.set(actualChatId, game);
                games.delete(chatId);
            }
        }
        if (!game) return await safeSendMessage(ctx, localize('error.noActiveGame'));

        const result = await game.giveUp(userId);
        const username = ctx.from.username || localize('game.playerFallback');
        switch (result.status) {
            case 'not_player':
                await safeSendMessage(ctx, localize('giveup.notPlayer'));
                break;
            case 'no_round_points':
                await safeSendMessage(ctx, localize('giveup.noPoints'));
                break;
            case 'already_voted':
                await safeSendMessage(ctx, localize('giveup.alreadyVoted'));
                break;
            case 'other_team_pending':
                await safeSendMessage(ctx, localize('giveup.otherTeamPending'));
                break;
            case 'voted':
                saveGameState(actualChatId, game).catch(console.error);
                await safeSendMessage(ctx, localize('giveup.vote', { 0: username, 1: result.surrenderingTeam }));
                break;
            case 'surrendered': {
                closeCurrentTable(actualChatId, game);
                clearMoveTimer(actualChatId);
                deleteGameState(actualChatId).catch(console.error);
                const winner = result.surrenderingTeam === 1 ? 2 : 1;
                await safeSendMessage(ctx, localize('giveup.surrendered', { 0: result.surrenderingTeam, 1: winner, 2: result.eloSummary || '' }));
                break;
            }
        }
    } catch (error) {
        console.error('Ошибка в команде /giveup:', error);
        await safeSendMessage(ctx, localize('giveup.error'));
    }
}));

// Обработчик команды /clearbot
bot.command('clearbot', gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        if (!chatId) return;

        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);

        const userId = ctx.from?.id;
        if (!userId) {
            await ctx.reply(localize('error.unknownUser'));
            return;
        }

        // Проверяем, существует ли игра для этого чата (с учетом обоих ID)
        let gameExists = games.has(actualChatId);
        let gameToClean = games.get(actualChatId);
        
        // Проверяем старый ID, если не нашли с актуальным
        if (!gameExists && chatId !== actualChatId) {
            gameExists = games.has(chatId);
            gameToClean = games.get(chatId);
        }
        
        if (gameExists && gameToClean) {
            closeCurrentTable(actualChatId, gameToClean);
            const gameState = gameToClean.getGameState();
            // Очищаем карты всех игроков из хранилища
            gameState.players.forEach(player => {
                playerCardsInPrivateChat.delete(player.id);
            });
            
            console.log(`[LOG] Хранилище карт очищено для всех игроков из чата ${actualChatId}`);
            
            // Удаляем игру из хранилища (обоих ID)
            games.delete(actualChatId);
            if (chatId !== actualChatId) {
                games.delete(chatId);
            }
            
            // Удаляем сохранённое состояние (#6)
            deleteGameState(actualChatId).catch(console.error);
            
            // Очищаем таймеры для этого чата
            clearMoveTimer(actualChatId);
            console.log(`[TIMER] Таймеры очищены для чата ${actualChatId}`);
            
            await ctx.reply(localize('clearbot.cleared'));
        } else {
            await ctx.reply(localize('clearbot.noGame'));
        }
    } catch (error) {
        console.error('Ошибка в команде /clearbot:', error);
        await ctx.reply(localize('clearbot.error'));
    }
}));

// Команда для отображения системы рангов
bot.command('ranks', async (ctx) => {
    const statsService = new StatsService();
    const allRanks = statsService.getAllRanks();
    const chatId = ctx.chat?.id;
    const locale = await localeService.get(chatManager.getActualChatId(chatId || 0));
    
    let message = t(locale, 'rankSystem');
    
    allRanks.forEach((rank) => {
        message += `${rank.icon} **${locale === 'kk' ? rank.nameKz : rank.name}**\n`;
        message += t(locale, 'rankLine', { current: rank.min, total: rank.max, description: metadataText(rank.description, locale) });
    });
    
    message += t(locale, 'rankTip');
    
    deliverReadonly(() => ctx.reply(message, { parse_mode: 'Markdown' }));
});

// Команда для просмотра персонального ранга в чате
bot.command('myrank', async (ctx) => {
    const userId = ctx.from?.id;
    const username = ctx.from?.username || ctx.from?.first_name || localize('user.unknown');
    const chatId = ctx.chat?.id;
    
    if (!userId) {
        deliverReadonly(() => ctx.reply(localize('error.unknownUserSentence')));
        return;
    }
    
    if (!chatId || chatId > 0) {
        deliverReadonly(() => ctx.reply(localize('rank.groupOnly')));
        return;
    }
    
    const statsService = new StatsService();
    const locale = await localeService.get(chatManager.getActualChatId(chatId));
    
    const playerELO = await statsService.getPlayerChatELO(userId, chatId);
    const features = await statsService.getChatFeatures(userId, chatId);
    const rank = statsService.getRankByELO(playerELO);
    const progress = statsService.getRankProgress(playerELO);
    
    let message = t(locale, 'myRankHeader', { username });
    message += `${rank.icon} **${locale === 'kk' ? rank.nameKz : rank.name}**\n`;
    message += `⚔️ ELO: ${playerELO}\n`;
    message += t(locale, 'streak', { current: features.winStreak, best: features.bestWinStreak });
    if (features.activeTitle) message += localize('rank.activeTitle', { 0: titleName(features.activeTitle) });
    message += `📝 ${metadataText(rank.description, locale)}\n\n`;
    
    if (progress.next) {
        const progressBar = '▓'.repeat(Math.floor(progress.progress / 10)) + '░'.repeat(10 - Math.floor(progress.progress / 10));
        message += t(locale, 'rankProgress', { rank: locale === 'kk' ? progress.next.nameKz : progress.next.name }) + '\n';
        message += `${progressBar} ${progress.progress}%\n`;
        message += t(locale, 'rankNeeded', { points: progress.eloToNext }) + '\n\n';
    } else {
        message += t(locale, 'rankMax') + '\n\n';
    }

    message += t(locale, 'rankMotivation');
    
    deliverReadonly(() => ctx.reply(message, { parse_mode: 'Markdown' }));
});

bot.command('titles', async (ctx) => {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!userId || !chatId) return;
    const features = await new StatsService().getChatFeatures(userId, chatManager.getActualChatId(chatId));
    const list = features.titles.length ? features.titles.map(title => `• ${titleName(title)}`).join('\n') : localize('titles.empty');
    deliverReadonly(() => ctx.reply(localize('titles.list', { 0: features.activeTitle ? titleName(features.activeTitle) : localize('titles.none'), 1: list })));
});

bot.command('title', async (ctx) => {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    const title = normalizeTitle(ctx.message.text.replace(/^\/title(?:@\w+)?(?:\s+|$)/i, '').trim());
    if (!userId || !chatId || !title) {
        deliverReadonly(() => ctx.reply(localize('titles.usage')));
        return;
    }
    const ok = await new StatsService().setActiveTitle(userId, chatManager.getActualChatId(chatId), title);
    deliverReadonly(() => ctx.reply(ok ? localize('titles.selected', { 0: titleName(title) }) : localize('titles.locked')));
});

// === Season commands (#11) ===

// ID @t0ksss (единственный, кто может завершить сезон)
const T0KSSS_ID = 407279899;

// /alltime — Показать alltime статистику (без ELO)
bot.command('alltime', async (ctx) => {
  try {
    const entries = await statsService.getLeaderboardAlltime(0, 10);
    if (entries.length === 0) {
      deliverReadonly(() => safeSendMessage(ctx, localize('alltime.empty')));
      return;
    }
    let msg = localize('alltime.header');
    entries.forEach((row, idx) => {
      const winrate = row.games_played > 0 ? Math.round((row.games_won / row.games_played) * 100) : 0;
      msg += `${idx + 1}. *@${row.username}*\n` +
        localize('alltime.games', { 0: row.games_played, 1: row.games_won, 2: winrate }) +
        localize('alltime.specialStats', { 0: row.golaya_count, 1: row.eggs_count, 2: row.total_tricks });
    });
    deliverReadonly(() => safeSendMessage(ctx, msg, { parse_mode: 'Markdown' }));
  } catch (error) {
    console.error('Ошибка /alltime:', error);
    deliverReadonly(() => safeSendMessage(ctx, localize('alltime.error')));
  }
});

// /history — Показать историю чемпионов
bot.command('history', async (ctx) => {
  try {
    const history = await statsService.getChampionsHistory();
    if (history.length === 0) {
      deliverReadonly(() => safeSendMessage(ctx, localize('history.empty')));
      return;
    }
    let msg = localize('history.header');
    history.forEach(season => {
      if (season.is_current) {
        msg += localize('history.inProgress', { 0: seasonName(season.season_name) });
      } else if (season.champion_username) {
        msg += `👑 ${seasonName(season.season_name)} — @${season.champion_username} 🏆\n`;
      } else {
        msg += localize('history.noChampion', { 0: seasonName(season.season_name) });
      }
    });
    deliverReadonly(() => safeSendMessage(ctx, msg, { parse_mode: 'Markdown' }));
  } catch (error) {
    console.error('Ошибка /history:', error);
    deliverReadonly(() => safeSendMessage(ctx, localize('history.error')));
  }
});

// /end_season — Завершить сезон (только @t0ksss)
bot.command('end_season', async (ctx) => {
  try {
    const userId = ctx.from?.id;
    if (!userId || userId !== T0KSSS_ID) {
      deliverReadonly(() => safeSendMessage(ctx, localize('season.unauthorized')));
      return;
    }

    deliverReadonly(() => safeSendMessage(ctx, localize('season.ending')));

    const result = await statsService.endSeason();
    const champMsg = result.champion
      ? `@${result.champion.username} (ELO: ${result.champion.elo})`
      : localize('season.noChampion');

    const announcement = localize('season.ended', { 0: seasonName(result.endedSeasonName) }) +
      localize('season.champion', { 0: champMsg }) +
      localize('season.started', { 0: seasonName(result.newSeasonName) }) +
      localize('season.eloReset') +
      localize('season.goodLuck');

    deliverReadonly(() => safeSendMessage(ctx, announcement, { parse_mode: 'Markdown' }));
  } catch (error) {
    console.error('Ошибка /end_season:', error);
    deliverReadonly(() => safeSendMessage(ctx, localize('season.error', { 0: localize('error.commandFailed') })));
  }
});

// Ожидание пары для обмена местами: chatId -> playerId (инициатор ожидания)
const pendingSwap = new Map<number, {id: number, username: string;}>();

// Обработчик команды /swap
// Поведение: первый игрок пишет /swap — встаёт "в очередь" на обмен.
// Следующий игрок, который напишет /swap, меняется с ним местами.
// Обмен разрешён только между взятками (когда стол пуст).
// Обработчик команды /swap (обмен местами игроков)
bot.command('swap', gameHandler(async (ctx) => {
  try {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    const username = ctx.from?.username || `Player${userId}`;
    if (!chatId || !userId) return;

    const actualChatId = chatManager.getActualChatId(chatId);
    
    // Проверяем, есть ли уже игра с актуальным ID чата
    let game = games.get(actualChatId);
    
    // Если игры нет с актуальным ID, проверяем старый ID
    if (!game && chatId !== actualChatId) {
        game = games.get(chatId);
        if (game) {
            // Если нашли игру со старым ID, переносим её на новый
            games.set(actualChatId, game);
            games.delete(chatId);
            console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
        }
    }

    if (!game) {
      await safeSendMessage(ctx, localize('swap.noGame'));
      return;
    }

    const state = game.getGameState();
    
    // Состав и места фиксируются сразу после /startbelka или /startwalka.
    if (state.isActive) {
      await safeSendMessage(ctx, localize('swap.beforeGameOnly'));
      return;
    }

    // Если уже кто-то ожидает обмена
    const pending = pendingSwap.get(actualChatId);

    if (!pending) {
      // Если нет ожидания, ставим пользователя в очередь
      pendingSwap.set(actualChatId, { id: userId, username });
      await safeSendMessage(ctx, localize('swap.waiting'));
      return;
    }

    // Если пользователь сам себя вызывает
    if (pending.id === userId) {
      await safeSendMessage(ctx, localize('swap.alreadyWaiting'));
      return;
    }

    // Выполняем обмен
    const firstPlayer = pending;
    const secondPlayer = { id: userId, username };

    const result = game.swapPlayers(firstPlayer, secondPlayer, actualChatId);

    // Очищаем ожидание обмена
    pendingSwap.delete(actualChatId);

    if (result.success) {
      await safeSendMessage(ctx, localize('swap.completed', { 0: firstPlayer.username, 1: secondPlayer.username }));
    } else {
      await safeSendMessage(ctx, result.message || localize('swap.failed'));
    }

    const updatedState = game.getGameState();
    updatedState.players.forEach(player => {
        console.log(`[LOG] Добавляем карты игрока ${player.username} в хранилище для инлайн-режима`);
        playerCardsInPrivateChat.set(player.id, {
            cards: [...player.cards],
            gameId: actualChatId
        });
    });

    // Получаем и отправляем информацию о текущем состоянии игры
    const gameSummary = game.getGameSummary();
    publishTable(ctx, actualChatId, game, gameSummary, {
        reply_markup: gameKeyboard(actualChatId)
    });
  } catch (error) {
    console.error('Ошибка в команде /swap:', error);
    await safeSendMessage(ctx, localize('swap.error'));
  }
}));

// Команда /swapcancel для отмены ожидания обмена
bot.command('swapcancel', gameHandler(async (ctx) => {
  try {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    if (!chatId || !userId) return;

    const actualChatId = chatManager.getActualChatId(chatId);

    const waiterId = pendingSwap.get(actualChatId);
    if (!waiterId) {
      await safeSendMessage(ctx, localize('swap.noPending'));
      return;
    }

    // Только инициатор может отменить свой запрос
    if (waiterId.id !== userId) {
      await safeSendMessage(ctx, localize('swap.onlyInitiator', { 0: waiterId.username }));
      return;
    }

    pendingSwap.delete(actualChatId);
    await safeSendMessage(ctx, localize('swap.cancelled'));
  } catch (error) {
    console.error('Ошибка в команде /swapcancel:', error);
    await safeSendMessage(ctx, localize('swap.cancelError'));
  }
}));


// Функция для форматирования карт игрока
function formatPlayerCards(player: Player, state: GameState): string {
    // Группировка и сортировка карт по масти
    const cardsBySuit = player.cards.reduce((acc: CardsBySuit, card) => {
        if (!acc[card.suit]) {
            acc[card.suit] = [];
        }
        acc[card.suit]!.push(card);
        return acc;
    }, {});

    // Сортировка карт в каждой масти по значению
    Object.values(cardsBySuit).forEach(cards => {
        cards?.sort((a, b) => a.value - b.value);
    });

    // Формируем сообщение с картами
    let message = localize('hand.header', { 0: player.username, 1: player.cards.length });
    
    // Отображение карт по мастям
    const suits: CardSuit[] = ['♠', '♣', '♦', '♥'];
    suits.forEach(suit => {
        if (cardsBySuit[suit] && cardsBySuit[suit]!.length > 0) {
            const cardsInSuit = cardsBySuit[suit]!.map(card => {
                const index = player.cards.findIndex(c => c === card) + 1;
                return `${index}) ${card.rank}`;
            }).join(', ');
            message += `\n${suit}: ${cardsInSuit}`;
        }
    });

    message += `\n\n${state.trump === null ? localize('hand.noTrump') : localize('hand.trump', { 0: state.trump })}`;
    
    // Показываем значок козыря для держателя валета крести
    if (state.clubJackHolder && !state.hideClubJackHolder && player.id === state.clubJackHolder.id) {
        message += " 🃏";
    }
    
    // Добавляем информацию о мастях игроков только после первого раунда
    if (state.currentRound > 1 && state.playerSuitMap && state.playerSuitMap.has(player.id)) {
        message += ` (${state.playerSuitMap.get(player.id)})`;
    }
    
    const isCurrentPlayer = state.players[state.currentPlayerIndex]?.id === player.id;
    
    if (isCurrentPlayer) {
        message += localize('hand.yourTurn');
        
        if (state.tableCards.length > 0) {
            const firstCard = state.tableCards[0].card;
            const firstCardSuit = firstCard.suit;
            const isFirstCardTrump = firstCardSuit === state.trump || firstCard.rank === 'J';
            
            if (isFirstCardTrump) {
                // Если первая карта козырная или валет
                
                // Проверяем, есть ли у игрока козыри (включая вальтов)
                const hasTrump = player.cards.some(c => 
                    c.suit === state.trump || c.rank === 'J'
                );
                
                if (hasTrump) {
                    message += localize('hand.mustPlayTrump');
                } else {
                    message += localize('hand.noTrumpPlayAny');
                }
            } else {
                // Если первая карта не козырная и не валет
                
                // Проверяем, есть ли у игрока карты масти первой карты
                const hasSuit = player.cards.some(c => c.suit === firstCardSuit && c.rank !== 'J');
                
                if (hasSuit) {
                    message += localize('hand.mustFollowSuit', { 0: firstCardSuit });
                } else {
                    message += localize('hand.noSuitPlayAny', { 0: firstCardSuit });
                }
            }
        }
    } else {
        message += localize('hand.waitYourTurn');
    }

    return message;
}

// Функция для получения публичного состояния игры
function getPublicGameState(state: GameState): string {
    let message = localize('state.round', { 0: state.currentRound });
    message += localize('state.trump', { 0: state.trump });
    
    // Показываем значок козыря для держателя валета крести
    if (state.clubJackHolder && !state.hideClubJackHolder) {
        message += localize('state.trumpHolder', { 0: state.clubJackHolder.username });
    }
    
    message += `\n\n`;

    // Информация о командах
    message += localize('state.team1');
    for (const playerId of state.teams.team1.players.map(p => p.id)) {
        const player = state.players.find(p => p.id === playerId);
        if (player) {
            let playerName = player.username;
            
            // Показываем значок козыря для держателя валета крести
            if (state.clubJackHolder && !state.hideClubJackHolder && player.id === state.clubJackHolder.id) {
                playerName += " 🃏";
            }
            
            // Добавляем информацию о мастях игроков только после первого раунда
            if (state.currentRound > 1 && state.playerSuitMap && state.playerSuitMap.has(player.id)) {
                playerName += ` (${state.playerSuitMap.get(player.id)})`;
            }
            
            message += localize('state.playerCards', { 0: playerName, 1: player.cards.length });
            
            message += `\n`;
        }
    }
    message += localize('state.roundScore', { 0: state.teams.team1.score });
    message += localize('state.tricks', { 0: state.teams.team1.tricks });
    message += localize('state.eyes', { 0: state.teams.team1.eyes });

    message += localize('state.team2');
    for (const playerId of state.teams.team2.players.map(p => p.id)) {
        const player = state.players.find(p => p.id === playerId);
        if (player) {
            let playerName = player.username;
            
            // Показываем значок козыря для держателя валета крести
            if (state.clubJackHolder && !state.hideClubJackHolder && player.id === state.clubJackHolder.id) {
                playerName += " 🃏";
            }
            
            // Добавляем информацию о мастях игроков только после первого раунда
            if (state.currentRound > 1 && state.playerSuitMap && state.playerSuitMap.has(player.id)) {
                playerName += ` (${state.playerSuitMap.get(player.id)})`;
            }
            
            message += localize('state.playerCards', { 0: playerName, 1: player.cards.length });
            
            message += `\n`;
        }
    }
    message += localize('state.roundScore', { 0: state.teams.team2.score });
    message += localize('state.tricks', { 0: state.teams.team2.tricks });
    message += localize('state.eyes', { 0: state.teams.team2.eyes });

    // Информация о текущем ходе
    if (state.tableCards.length > 0) {
        message += localize('state.table');
        state.tableCards.forEach(tableCard => {
            if (!tableCard) return; // Пропускаем, если карта не определена
            
            const player = state.players.find(p => p && p.id === tableCard.playerId);
            if (player) {
                message += `${player.username}: ${tableCard.card.suit}${tableCard.card.rank}\n`;
            } else {
                message += localize('state.unknownPlayerCard', { 0: tableCard.card.suit, 1: tableCard.card.rank });
            }
        });
    }

    // Информация о текущем игроке
    const currentPlayer = state.players[state.currentPlayerIndex];
    if (currentPlayer) {
        message += localize('state.currentTurn', { 0: currentPlayer.username });
    }

    return message;
}

// После импортов добавим объявление типа для InlineQueryResultCachedSticker
interface InlineQueryResultCachedSticker {
    type: 'sticker';
    id: string;
    sticker_file_id: string;
    input_message_content?: {
        message_text: string;
    };
}

// Модифицируем функцию отправки карт игрока в виде стикеров
async function sendPlayerCardsAsStickers(ctx: any, player: Player, gameState: GameState) {
    try {
        // Группировка карт по масти для сортировки
        const cardsBySuit = player.cards.reduce((acc: CardsBySuit, card) => {
            if (!acc[card.suit]) {
                acc[card.suit] = [];
            }
            acc[card.suit]!.push(card);
            return acc;
        }, {});

        // Сортировка карт в каждой масти по значению
        Object.values(cardsBySuit).forEach(cards => {
            cards?.sort((a, b) => a.value - b.value);
        });

        // Объединяем все карты в отсортированном порядке
        const sortedCards: Card[] = [];
        const suits: CardSuit[] = ['♠', '♣', '♦', '♥'];
        
        for (const suit of suits) {
            const cardsInSuit = cardsBySuit[suit];
            if (cardsInSuit && cardsInSuit.length > 0) {
                sortedCards.push(...cardsInSuit);
            }
        }

        // Отправляем стикеры для каждой карты
        if (sortedCards.length > 0) {
            // Обновляем информацию о картах игрока в хранилище
            playerCardsInPrivateChat.set(player.id, {
                cards: [...sortedCards], // Копируем массив
                gameId: ctx.chat?.id // Используем chatId из контекста вместо gameState.chatId
            });
            
            // Добавляем информацию об inline режиме
            await ctx.reply(localize('hand.inlineHint'));
            
            for (const card of sortedCards) {
                const stickerKey = `${card.suit}${card.rank}`;
                const stickerId = cardStickers[stickerKey];
                
                if (stickerId) {
                    // Сохраняем индекс карты в player.cards для дальнейшего использования
                    const index = player.cards.findIndex(c => c.suit === card.suit && c.rank === card.rank);
                    
                    // Отправляем стикер
                    await ctx.replyWithSticker(stickerId);
                } else {
                    console.error(`Стикер для карты ${stickerKey} не найден`);
                }
            }
        } else {
            await ctx.reply(localize('hand.empty'));
            
            // Очищаем информацию о картах в хранилище
            playerCardsInPrivateChat.delete(player.id);
        }
    } catch (error) {
        console.error('Ошибка при отправке стикеров карт:', error);
        await ctx.reply(localize('hand.error'));
    }
}

// Общий для чата и Mini App путь хода: движок, сохранение партии и карты для инлайн-режима.
async function applyMove(chatId: number, game: BelkaGame, playerId: number, cardIndex: number): Promise<MoveResult> {
    if (!coordinator.owns(chatId)) return coordinator.run(chatId, () => applyMove(chatId, game, playerId, cardIndex));
    chatId = chatManager.getActualChatId(chatId);
    if (games.get(chatId) !== game) return { success: false, message: localize('move.staleSelection') };
    const result = await game.makeMove(playerId, cardIndex);

    console.log(`[LOG] Результат хода:`, JSON.stringify(result, null, 2));
    
    // Добавляем детальное логирование объекта result
    console.log(`[LOG] Свойства объекта result:`);
    console.log(`- success: ${result.success}`);
    console.log(`- message: ${result.message || 'отсутствует'}`);
    console.log(`- isRoundComplete: ${result.isRoundComplete}`);
    console.log(`- isGameRoundComplete: ${result.isGameRoundComplete}`);
    console.log(`- roundSummary: ${result.roundSummary ? 'присутствует' : 'отсутствует'}`);
    console.log(`- roundResults: ${result.roundResults ? 'присутствует' : 'отсутствует'}`);

    if (!result.success) return result;

    // Очищаем таймер текущего игрока, так как ход был сделан
    clearMoveTimer(chatId);

    // Сохраняем/удаляем состояние игры (#6)
    {
        const stateAfterMove = game.getGameState();
        if (stateAfterMove.isActive) {
            saveGameState(chatId, game).catch(console.error);
        } else {
            deleteGameState(chatId).catch(console.error);
        }
    }

    // Обновляем карты в хранилище для всех игроков
    game.getGameState().players.forEach(player => {
        if (player.cards.length > 0) {
            playerCardsInPrivateChat.set(player.id, {
                cards: [...player.cards],
                gameId: chatId
            });
        } else {
            playerCardsInPrivateChat.delete(player.id);
        }
    });

    return result;
}

// Рассказывает чату об успешном ходе, откуда бы он ни был сделан.
async function announceMove(
    chatId: number, game: BelkaGame, result: MoveResult,
    reply: (text: string, extra?: any) => Promise<{ message_id: number }>
): Promise<void> {
    result = JSON.parse(JSON.stringify(result));
    // Capture the complete old-match presentation before releasing state ownership.
    const updatedState: GameState = JSON.parse(JSON.stringify(game.getGameState()));
    const next = updatedState.players[updatedState.currentPlayerIndex];
    if (updatedState.isActive && next) setMoveTimer(chatId, next.id);
    const version = {};
    latestAnnouncement.set(game, version);
    const generation = tableGeneration(game);
    const snapshotReply = (text: string, extra?: any) => outgoingQueue.withTable(generation,
        () => latestAnnouncement.get(game) === version && tableGenerations.get(game) === generation && games.get(chatId) === game && game.getGameState().isActive,
        () => reply(text, extra)
    );
    if (!updatedState.isActive) closeCurrentTable(chatId, game);
    const deliver = async () => {
    let historyOutcomes: Promise<PromiseSettledResult<unknown>[]> = Promise.resolve([]);
    // Добавляем подробное логирование
    console.log(`[LOG] isRoundComplete: ${result.isRoundComplete}`);
    console.log(`[LOG] isGameRoundComplete: ${result.isGameRoundComplete}`);
    console.log(`[LOG] roundSummary exists: ${!!result.roundSummary}`);
    console.log(`[LOG] roundResults exists: ${!!result.roundResults}`);

    // Queue summary and results independently: a rejected summary must not lose results.
    if (result.isRoundComplete) {
        // Reliable history events are never coalesced or removed as table snapshots.
        const deliveries: Promise<unknown>[] = [];
        const deliver = async (send: () => Promise<{ message_id: number }>) => send();
        if (result.roundSummary) {
            deliveries.push(deliver(() => reply(result.roundSummary!, {
                reply_markup: gameKeyboard(chatId)
            })));
        }
        if (result.roundResults) {
            deliveries.push(deliver(() => reply(result.roundResults!, result.isGameRoundComplete ? {
                reply_markup: gameKeyboard(chatId, true)
            } : undefined)));
        }
        // Attach rejection handlers immediately, but never block table edits on history sends.
        historyOutcomes = Promise.allSettled(deliveries);

    }


    const newCurrentPlayer = updatedState.players[updatedState.currentPlayerIndex];

    // Refresh the current table even when a trick/deal completed; history stays separate.
    if (updatedState.isActive) {
        // Current-table replacement/editing is owned by the outbox, not a deletion timer.
        // Формируем сообщение о ходе в новом формате
        let moveMessage = localize('state.table');
        updatedState.tableCards.forEach(tableCard => {
            if (!tableCard) return; // Пропускаем, если карта не определена
            
            const player = updatedState.players.find(p => p && p.id === tableCard.playerId);
            if (player) {
                moveMessage += `${player.username}: ${tableCard.card.suit}${tableCard.card.rank}\n`;
            } else {
                moveMessage += localize('state.unknownPlayerCard', { 0: tableCard.card.suit, 1: tableCard.card.rank });
            }
        });

        // Добавляем информацию о следующем игроке
        if (newCurrentPlayer) {
            moveMessage += localize('state.currentTurn', { 0: newCurrentPlayer.username });
        }

        await snapshotReply(moveMessage, {
          reply_markup: gameKeyboard(chatId)
        });
        // The outbox owns the current table message and post-replacement cleanup.
    }
    for (const outcome of await historyOutcomes) {
        if (outcome.status === 'rejected') console.error('[NOTIFY] Round notification failed:', outcome.reason);
    }
    };
    if (!coordinator.effect(deliver)) await deliver();
}

// Обработчик стикеров и текста для ходов в игре
bot.on(['sticker', 'text'], gameHandler(async (ctx) => {
    try {
        const chatId = ctx.chat?.id;
        const userId = ctx.from?.id;
        if (!chatId || !userId) return;
        
        // Используем ChatManager для получения актуального ID чата
        const actualChatId = chatManager.getActualChatId(chatId);
        
        // Проверяем, является ли сообщение стикером или текстом с информацией о карте
        let stickerId: string | null = null;
        let fileUniqueId: string | null = null;
        let cardInfo: { suit: CardSuit, rank: CardRank } | null = null;
        
        if ('sticker' in ctx.message) {
            // Если это стикер
            stickerId = ctx.message.sticker.file_id;
            fileUniqueId = ctx.message.sticker.file_unique_id;
            
            // Логирование стикера
            console.log(`[LOG] Получен стикер с ID: ${stickerId}`);
            console.log(`[LOG] Стикер от пользователя: ${userId}, в чате: ${actualChatId}`);
            
            // Ищем карту по стикеру
            if (stickerId && stickerToCard.has(stickerId)) {
                cardInfo = stickerToCard.get(stickerId) || null;
            } else if (fileUniqueId && uniqueIdToCard.has(fileUniqueId)) {
                cardInfo = uniqueIdToCard.get(fileUniqueId) || null;
            }
        } else if ('text' in ctx.message) {
            // Если это текстовое сообщение, проверяем, содержит ли оно информацию о карте
            const cardMatch = ctx.message.text.match(/[♠♣♦♥][7-9JQKA]|[♠♣♦♥]10/);
            
            if (ctx.message.text.startsWith(EMOJI_PREFIX)) {
                const emoji = ctx.message.text.slice(EMOJI_PREFIX.length);
                const resolved = getCardByEmoji(actualChatId, emoji);
                if (resolved) {
                  console.log(`[LOG] Эмодзи-токен распознан: ${emoji} -> ${resolved.suit}${resolved.rank}`);
                  cardInfo = { suit: resolved.suit, rank: resolved.rank } as { suit: CardSuit, rank: CardRank };
                } else {
                  console.log(`[LOG] Эмодзи-токен ${emoji} не найден в текущем сторе`);
                  await ctx.reply(localize('move.staleSelection'));
                  return;
                }
            } else if (cardMatch) {
                const card = cardMatch[0];
                const suit = card[0] as CardSuit;
                const rank = card.substring(1) as CardRank;
                
                console.log(`[LOG] Найдена карта в тексте: ${suit}${rank}`);
                cardInfo = { suit, rank };
            } else {
                // Это обычное текстовое сообщение, пропускаем
                return;
            }
        } else {
            // Не стикер и не текст с информацией о карте, пропускаем
            return;
        }
        
        // Проверка на игру в обоих ID (старом и новом)
        let game = games.get(actualChatId);
        
        // Если игры нет с актуальным ID, проверяем старый ID
        if (!game && chatId !== actualChatId) {
            game = games.get(chatId);
            if (game) {
                // Если нашли игру со старым ID, переносим её на новый
                games.set(actualChatId, game);
                games.delete(chatId);
                console.log(`[MIGRATION] Игра перенесена со старого ID ${chatId} на новый ${actualChatId}`);
            }
        }
        
        if (!game) {
            console.log(`[LOG] Игра не найдена в чате ${actualChatId}`);
            return; // Игры нет, просто пропускаем стикер
        }

        // Получаем состояние игры
        const gameState = game.getGameState();
        if (!gameState.isActive) {
            console.log(`[LOG] Игра не активна в чате ${actualChatId}`);
            return; // Игра не активна, пропускаем
        }

        // Получаем текущего игрока
        const currentPlayerId = gameState.players[gameState.currentPlayerIndex]?.id;
        const currentPlayer = gameState.players[gameState.currentPlayerIndex];
        console.log(`[LOG] Текущий ход игрока: ${currentPlayer?.username} (ID: ${currentPlayerId})`);
        
        if (!currentPlayer) {
            console.log(`[LOG] Текущий игрок не найден`);
            return;
        }

        // Проверяем, чей сейчас ход
        if (userId !== currentPlayerId) {
            console.log(`[LOG] Не ход пользователя ${userId}, сейчас ход игрока ${currentPlayer.username}`);
            await ctx.reply(localize('move.currentPlayer', { 0: currentPlayer.username }));
            return;
        }

        if (cardInfo) {
            console.log(`[LOG] Определена карта: ${cardInfo.suit}${cardInfo.rank}`);
            
            // Находим индекс карты в руке игрока
            const cardIndex = currentPlayer.cards.findIndex(c => 
                c.suit === cardInfo!.suit && c.rank === cardInfo!.rank);
            
            console.log(`[LOG] Индекс карты в руке игрока: ${cardIndex}`);
            console.log(`[LOG] Карты игрока:`, currentPlayer.cards.map(c => `${c.suit}${c.rank}`).join(', '));
            
            if (cardIndex === -1) {
                console.log(`[LOG] Карта не найдена в руке игрока ${currentPlayer.username}`);
                await ctx.reply(localize('move.noSuchCard'));
                return;
            }

            // Логируем информацию о ходе
            console.log(`[LOG] Делаем ход игроком ${currentPlayer.username} картой ${cardInfo.suit}${cardInfo.rank} (индекс: ${cardIndex})`);
            
            // Делаем ход и получаем результат
            const result = await applyMove(actualChatId, game, currentPlayer.id, cardIndex);

            if (!result.success) {
                console.log(`[LOG] Ход не удался: ${result.message}`);
                await ctx.reply(result.message || localize('move.failed'));
                return;
            }

            announceMove(actualChatId, game, result, (text, extra) => ctx.reply(text, extra))
                .catch(error => console.error('[NOTIFY] Move notification failed:', error));
        } else {
            // Стикер не распознан как карта
            console.log(`[LOG] Не удалось определить карту по стикеру или тексту`);
            
            if ('sticker' in ctx.message) {
                await ctx.reply(localize('move.unknownSticker'));
            }
            return;
        }
    } catch (error) {
        console.error('Ошибка при обработке сообщения:', error);
        await ctx.reply(localize('move.error'));
    }
}));

// Mini App с 3D-столом: те же партии, что и в чатах
const webApp = miniAppEnabled ? createWebApp({
    token: process.env['BOT_TOKEN'] || '',
    async findTable(userId, startParam) {
        const seated = [...games].filter(([, game]) => game.getGameState().players.some(player => player.id === userId));
        // Из ссылки чата открываем только стол этого чата, из профиля бота — текущую партию игрока.
        const found = startParam
            ? seated.find(([chatId]) => chatId === chatManager.getActualChatId(Number(startParam)))
            : seated.find(([, game]) => game.getGameState().isActive) ?? seated[0];
        return found && { chatId: found[0], game: found[1], locale: await localeService.get(found[0]) };
    },
    play({ chatId, game, locale }, userId, card) {
        return coordinator.run(chatId, () => withLocale(locale, async () => {
            chatId = chatManager.getActualChatId(chatId);
            const currentGame = games.get(chatId);
            if (!currentGame || currentGame !== game) return { success: false, message: localize('move.staleSelection') };
            game = currentGame;
            game.setLocale(locale);
            const player = game.getGameState().players.find(item => item.id === userId);
            const cardIndex = player ? player.cards.findIndex(item => cardKey(item) === card) : -1;
            if (cardIndex === -1) return { success: false, message: localize('move.noSuchCard') };
            const result = await applyMove(chatId, game, userId, cardIndex);
            // Ход уже сделан: ответ игроку не ждёт Telegram и не зависит от его ошибок.
            if (result.success) {
                announceMove(chatId, game, result, (text, extra) => bot.telegram.sendMessage(chatId, text, extra))
                    .catch(error => console.error('[WEBAPP] Не удалось отправить ход в чат:', error));
            }
            return result;
        }));
    }
}) : undefined;
webApp?.on('error', error => console.error('[WEBAPP] Ошибка сервера:', error));

// Запускаем бота
databaseReady.then(async () => {
    await loadSavedGames();
    webApp?.listen(Number(process.env['PORT']) || 3000);
    return bot.launch(async () => {
        console.log('Бот запущен!');

        try {
            // Проверяем и включаем инлайн-режим
            const botInfo = await bot.telegram.getMe();
            console.log(`Бот ${botInfo.username} успешно запущен!`);

            console.log(`Для активации инлайн-режима, если он еще не активирован:`);
            console.log(`1. Откройте чат с @BotFather в Telegram`);
            console.log(`2. Отправьте команду /mybots`);
            console.log(`3. Выберите вашего бота @${botInfo.username}`);
            console.log(`4. Нажмите на "Bot Settings"`);
            console.log(`5. Нажмите на "Inline Mode"`);
            console.log(`6. Нажмите на "Turn on" и настройте параметры инлайн-режима`);
        } catch (err) {
            console.error('Ошибка при получении информации о боте:', err);
        }
    });
}).catch(err => {
    console.error('Ошибка при запуске бота:', err);
    closeWebApp();
    process.exitCode = 1;
});

// Добавим команду для получения инструкции по активации инлайн-режима
bot.command('inline_setup', async (ctx) => {
    try {
        const botInfo = await ctx.telegram.getMe();
        
        deliverReadonly(() => ctx.reply(localize('inline.setupInstructions', { 0: botInfo.username })));
    } catch (error) {
        console.error('Ошибка при выполнении команды inline_setup:', error);
        deliverReadonly(() => ctx.reply(localize('inline.setupError')));
    }
});

// Обработка остановки бота
function closeWebApp() {
    webApp?.close();
    webApp?.closeAllConnections();
}
process.once('SIGINT', () => { closeWebApp(); bot.stop('SIGINT'); });
process.once('SIGTERM', () => { closeWebApp(); bot.stop('SIGTERM'); });
