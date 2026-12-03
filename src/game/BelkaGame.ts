import { Card, Player, CardSuit, CardRank, TableCard, LastTrick } from '../types/game.types';
import { StatsService } from '../services/StatsService';
import { MoveResult } from '../types/game.types';
import * as crypto from 'crypto';
import { Locale, translate } from '../i18n';

// Перемещаем интерфейс GameState в отдельный файл types/game.types.ts
// и расширяем его здесь для внутреннего использования
interface ExtendedGameState {
    players: Player[];
    currentPlayerIndex: number;
    deck: Card[];
    tableCards: TableCard[];
    lastTrick: LastTrick | null;
    isActive: boolean;
    trump: CardSuit | null;
    currentRound: number;
    trickWinner: Player | null;
    chatId: number;
    giveUpVotes: Set<number>;
    teams: {
        team1: {
            players: Player[];
            score: number;    // Очки в текущей раздаче
            tricks: number;   // Количество взяток в текущей раздаче
            eyes: number;     // Количество "глаз"
            totalScore: number;   // Общие очки за всю игру
            totalTricks: number;  // Общие взятки за всю игру
        };
        team2: {
            players: Player[];
            score: number;
            tricks: number;
            eyes: number;
            totalScore: number;   // Общие очки за всю игру
            totalTricks: number;  // Общие взятки за всю игру
        };
    };
    clubJackHolder: Player | null; // Держатель валета крести
    initialClubJackHolder: Player | null; // Игрок, у которого был валет крести в первой раздаче
    playerSuitMap: Map<number, CardSuit>; // Соответствие игроков и мастей для козырей
    hideClubJackHolder: boolean;
    eggsTiebreaker: boolean;
    startedSuits: CardSuit[]; // Масти, с которых уже заходили первым в текущем раунде
    gameMode: 'belka' | 'walka'; // Режим игры: "белка" до 12 глаз или "Шалқа" до 6 глаз
    matchHistory: {
        // Match-only MVP counters; absent on legacy saved games (do not award partial MVP).
        contributions?: Record<string, { opponentPoints: number; supportPoints: number; tricks: number }>;
        highestTrick: { playerId: number; points: number } | null;
        trumpPlays: Record<string, number>;
        cuts: Record<string, number>;
        maxDeficitTeam1: number;
        maxDeficitTeam2: number;
    };
}

export class BelkaGame {
    private state: ExtendedGameState;
    private statsService: StatsService;
    private locale: Locale;

    constructor(chatId: number, locale: Locale = 'ru') {
        this.statsService = new StatsService();
        this.locale = locale;
        this.state = {
            players: [],
            currentPlayerIndex: 0,
            deck: [],
            tableCards: [],
            lastTrick: null,
            isActive: false,
            trump: null,
            currentRound: 1,
            trickWinner: null,
            chatId: chatId,
            giveUpVotes: new Set(),
            teams: {
                team1: {
                    players: [],
                    score: 0,
                    tricks: 0,
                    eyes: 0,
                    totalScore: 0,
                    totalTricks: 0
                },
                team2: {
                    players: [],
                    score: 0,
                    tricks: 0,
                    eyes: 0,
                    totalScore: 0,
                    totalTricks: 0
                }
            },
            clubJackHolder: null,
            initialClubJackHolder: null,
            playerSuitMap: new Map(),
            hideClubJackHolder: true,
            eggsTiebreaker: false,
            startedSuits: [],
            gameMode: 'belka', // По умолчанию режим "белка"
            matchHistory: { contributions: {}, highestTrick: null, trumpPlays: {}, cuts: {}, maxDeficitTeam1: 0, maxDeficitTeam2: 0 }
        };
    }

    public setLocale(locale: Locale): void {
        this.locale = locale;
    }


    private createDeck(): Card[] {
        const suits: CardSuit[] = ['♠', '♣', '♦', '♥'];
        const ranks: CardRank[] = ['7', '8', '9', 'Q', 'K', '10', 'A', 'J'];
        const values: { [key in CardRank]: number } = {
            '7': 7, '8': 8, '9': 9,
            'Q': 10, 'K': 11, '10': 12,
            'A': 13, 'J': 14
        };

        const deck: Card[] = [];
        for (const suit of suits) {
            for (const rank of ranks) {
                deck.push({ suit, rank, value: values[rank] });
            }
        }
        return this.shuffleDeck(deck);
    }

    private shuffleDeck(deck: Card[]): Card[] {
        // Один проход Fisher-Yates даёт равновероятную перестановку, если
        // индекс выбирается равномерно. crypto.randomInt использует rejection
        // sampling и поэтому не вносит modulo bias.
        for (let i = deck.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1);
            [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        return deck;
    }

    private selectTrump(): CardSuit {
        const suits: CardSuit[] = ['♠', '♣', '♦', '♥'];
        return suits[crypto.randomInt(suits.length)];
    }

    private calculateCardValue(card: Card): number {
        // Специальная логика для вальтов (они всегда козыри)
        if (card.rank === 'J') {
            switch (card.suit) {
                case '♣': return 1000; // Валет крести - самый старший
                case '♠': return 900;  // Валет пики - второй по старшинству
                case '♥': return 800;  // Валет черви - третий
                case '♦': return 700;  // Валет буби - младший из вальтов
            }
        }

        // Для остальных карт
        const baseValue = card.value;
        return card.suit === this.state.trump ? baseValue + 100 : baseValue;
    }

    public addPlayer(player: { id: number; username: string; chatId: number }): boolean {
        if (this.state.isActive || this.state.players.length >= 4) {
            return false;
        }

        const newPlayer = {
            ...player,
            cards: [],
            score: 0,
            tricks: 0,
            totalTricks: 0,
            chatId: this.state.chatId,
            matchPointsTaken: 0,
            matchTricksTaken: 0,
            handStrengthSum: 0,
            handStrengthRounds: 0
        };

        this.state.players.push(newPlayer);

        // Распределяем игроков по командам
        if (this.state.players.length === 1 || this.state.players.length === 3) {
            this.state.teams.team1.players.push(newPlayer);
        } else {
            this.state.teams.team2.players.push(newPlayer);
        }

        return true;
    }

    public startGame(mode: 'belka' | 'walka' = 'belka'): string {
        if (this.state.isActive) {
            return translate(this.locale, 'game.alreadyStarted');
        }

        this.state.isActive = true;
        this.state.currentRound = 1;
        // Начальный ход всегда у первого игрока (индекс 0)
        this.state.currentPlayerIndex = 0;
        this.state.tableCards = [];
        this.state.lastTrick = null;
        // startGame используется и для реванша: новый матч всегда начинается
        // с чистого счёта, сохраняя только состав и места игроков.
        for (const team of [this.state.teams.team1, this.state.teams.team2]) {
            team.score = 0;
            team.tricks = 0;
            team.eyes = 0;
            team.totalScore = 0;
            team.totalTricks = 0;
        }
        this.state.eggsTiebreaker = false;
        this.state.startedSuits = [];
        this.state.hideClubJackHolder = true;
        this.state.giveUpVotes.clear();
        this.state.matchHistory = { contributions: {}, highestTrick: null, trumpPlays: {}, cuts: {}, maxDeficitTeam1: 0, maxDeficitTeam2: 0 };
        this.state.playerSuitMap.clear();
        this.state.initialClubJackHolder = null;
        this.state.clubJackHolder = null;
        this.state.gameMode = mode;

        // Сбрасываем матчевые персональные метрики для ELO
        for (const player of this.state.players) {
            player.matchPointsTaken = 0;
            player.matchTricksTaken = 0;
            player.handStrengthSum = 0;
            player.handStrengthRounds = 0;
        }

        console.log(`[LOG] Запуск игры в режиме: ${mode}`);
        console.log(`[LOG] Первый ход в первом раунде передан игроку ${this.state.players[0].username}`);

        // Создаем и перемешиваем колоду
        this.state.deck = this.createDeck();

        // Раздаем карты игрокам
        this.dealCards();

        // Проверяем, нужна ли пересдача (до 5 повторных раздач)
        for (let reshuffleAttempt = 0; reshuffleAttempt < 5; reshuffleAttempt++) {
            let needReshuffle = false;
            for (const player of this.state.players) {
                if (this.checkForReshuffle(player.id)) {
                    needReshuffle = true;
                    console.log(`[LOG] Требуется пересдача для игрока ${player.username}`);
                    break;
                }
            }
            if (!needReshuffle) break;
            console.log(`[LOG] Выполняем пересдачу карт (попытка ${reshuffleAttempt + 1})`);
            this.state.deck = this.createDeck();
            this.dealCards();
        }

        // Находим игрока с валетом крести и устанавливаем его как initialClubJackHolder
        for (const player of this.state.players) {
            if (player.cards.some(card => card.rank === 'J' && card.suit === '♣')) {
                console.log(`[LOG] Валет крести у игрока ${player.username}`);
                this.state.clubJackHolder = player;
                this.state.initialClubJackHolder = player;
                break;
            }
        }

        // Устанавливаем соответствие мастей для каждого игрока
        this.setupPlayerSuitMap();

        // Определяем козырь для первого раунда (всегда крести)
        this.state.trump = '♣';

        console.log(`[LOG] Инициализация игры завершена. Козырь: ${this.state.trump}, держатель валета крести: ${this.state.clubJackHolder?.username || 'не найден'}`);

        // Пересортировываем карты всех игроков после определения козыря
        for (const player of this.state.players) {
            this.sortPlayerHand(player.cards);
        }

        // Фиксируем силу стартовых рук текущего раунда для ELO-оценки
        this.captureRoundHandStrength();

        // Возвращаем информацию о начальном состоянии игры
        return this.getGameSummary();
    }

    private dealCards(): void {
        const cardsPerPlayer = 8;
        for (const player of this.state.players) {
            player.cards = this.state.deck.splice(0, cardsPerPlayer);
            // Сортировку выполняем только после определения козыря
        }
    }

    // Сортировка карт в руке игрока
    private sortPlayerHand(cards: Card[]): void {
        cards.sort((a, b) => {
            const aIsJack = a.rank === 'J';
            const bIsJack = b.rank === 'J';
            const aTrump = a.suit === this.state.trump || aIsJack; // Валеты всегда козыри
            const bTrump = b.suit === this.state.trump || bIsJack; // Валеты всегда козыри

            // Если одна карта козырь, а другая нет - козыри в конец
            if (aTrump && !bTrump) return 1;
            if (!aTrump && bTrump) return -1;

            // Если обе карты некозырные - сортируем по масти, затем по силе (от старших к младшим)
            if (!aTrump && !bTrump) {
                if (a.suit !== b.suit) {
                    const suitOrder: CardSuit[] = ['♣', '♠', '♥', '♦'];
                    return suitOrder.indexOf(a.suit) - suitOrder.indexOf(b.suit);
                }
                return this.getCardValue(b) - this.getCardValue(a); // Обратный порядок для убывания
            }

            // Если обе карты козыри - особая логика сортировки
            if (aTrump && bTrump) {
                // Если один валет, а другой нет - валеты вперед
                if (aIsJack && !bIsJack) return -1;
                if (!aIsJack && bIsJack) return 1;

                // Если оба валета - сортируем по иерархии валетов (от сильного к слабому)
                if (aIsJack && bIsJack) {
                    return this.getJackValue(b.suit) - this.getJackValue(a.suit);
                }

                // Если обе карты обычные козыри - по силе (от старших к младшим)
                return this.getCardValue(b) - this.getCardValue(a);
            }

            return 1;
        });
    }

    public async makeMove(playerId: number, cardIndex: number): Promise<MoveResult> {
        // Проверка, активна ли игра
        if (!this.state.isActive) {
            return { success: false, message: translate(this.locale, 'move.inactive') };
        }

        const playerIndex = this.state.players.findIndex(p => p.id === playerId);

        if (playerIndex === -1) {
            return { success: false, message: translate(this.locale, 'move.playerNotFound') };
        }

        const player = this.state.players[playerIndex];

        if (playerIndex !== this.state.currentPlayerIndex) {
            return {
                success: false,
                message: translate(this.locale, 'move.notYourTurn', { 0: this.state.players[this.state.currentPlayerIndex].username })
            };
        }

        if (cardIndex < 0 || cardIndex >= player.cards.length) {
            return { success: false, message: translate(this.locale, 'move.invalidCardIndex') };
        }

        const card = player.cards[cardIndex];

        // Проверка хода в масть
        if (this.state.tableCards.length > 0) {
            const firstCard = this.state.tableCards[0].card;
            const firstCardSuit = firstCard.suit;
            const isFirstCardTrump = firstCardSuit === this.state.trump || firstCard.rank === 'J';

            if (isFirstCardTrump) {
                // Если первая карта козырная или валет

                // Проверяем, есть ли у игрока козыри (включая вальтов)
                const hasTrump = player.cards.some(c =>
                    c.suit === this.state.trump || c.rank === 'J'
                );

                // Проверяем, является ли текущая карта козырем или валетом
                const isCardTrump = card.suit === this.state.trump || card.rank === 'J';

                if (hasTrump && !isCardTrump) {
                    // Если у игрока есть козыри (включая вальтов), но он пытается ходить не козырем
                    return {
                        success: false,
                        message: translate(this.locale, 'move.illegal')
                    };
                }
            } else {
                // Если первая карта не козырная и не валет

                // Проверяем, есть ли у игрока карты масти первой карты
                const hasSuit = player.cards.some(c => c.suit === firstCardSuit && c.rank !== 'J');

                if (hasSuit) {
                    // Если у игрока есть карты масти первой карты
                    if (card.suit !== firstCardSuit || card.rank === 'J') {
                        // Если игрок пытается ходить другой мастью или валетом
                        return {
                            success: false,
                            message: translate(this.locale, 'move.illegal')
                        };
                    }
                }
                // Если у игрока нет карт масти первой карты, он может ходить любой картой (включая валетов)
            }

            const leadPlayerId = this.state.tableCards[0].playerId;
            const leadPlayerIsTeammate = this.areTeammates(playerId, leadPlayerId);
            const leadIsNonTrumpSuit = firstCard.rank !== 'J' && firstCard.suit !== this.state.trump;
            const playerHasLeadSuit = player.cards.some(c => c.suit === firstCardSuit && c.rank !== 'J');
            const isOffSuitNonTrumpAce = card.rank === 'A' && card.suit !== this.state.trump;

            // Нельзя сливать неигранного туза под взятку напарника. Масть считается
            // сыгранной только после захода с неё первым, а не после простого сброса.
            if (
                player.cards.length > 1 &&
                leadPlayerIsTeammate &&
                leadIsNonTrumpSuit &&
                !playerHasLeadSuit &&
                isOffSuitNonTrumpAce &&
                !this.state.startedSuits.includes(card.suit) &&
                this.isLeadPlayerCurrentlyWinning()
            ) {
                return {
                    success: false,
                    message: translate(this.locale, 'move.illegal')
                };
            }
        }

        const isTrickLead = this.state.tableCards.length === 0;
        // Удаляем карту из руки игрока
        player.cards.splice(cardIndex, 1);
        // Пересортировываем оставшиеся карты
        this.sortPlayerHand(player.cards);

        // Добавляем карту на стол
        this.state.tableCards.push({ card, playerId });
        if (isTrickLead && card.rank !== 'J' && !this.state.startedSuits.includes(card.suit)) {
            this.state.startedSuits.push(card.suit);
        }

        // Если все игроки сделали ходы, разрешаем раунд
        if (this.state.tableCards.length === this.state.players.length) {
            // Создаем сводку раунда перед разрешением
            const roundSummary = this.createRoundSummary();

            // Разрешаем раунд и определяем победителя
            this.resolveRound();

            // Проверяем, закончились ли карты у всех игроков
            const allCardsPlayed = this.state.players.every(player => player.cards.length === 0);

            console.log(`[LOG] Проверка окончания карт у всех игроков: ${allCardsPlayed}`);

            if (allCardsPlayed) {
                // Если все карты сыграны, подводим итоги раунда
                console.log(`[LOG] Все карты сыграны, формируем результаты раунда`);
                const roundResults = await this.finishRound();
                console.log(`[LOG] Результаты раунда сформированы, длина: ${roundResults.length}`);

                return {
                    success: true,
                    isRoundComplete: true,
                    isGameRoundComplete: true,
                    roundSummary,
                    roundResults
                };
            }

            return {
                success: true,
                isRoundComplete: true,
                roundSummary
            };
        } else {
            // Передаем ход следующему игроку
            this.state.currentPlayerIndex = (this.state.currentPlayerIndex + 1) % this.state.players.length;
            return {
                success: true,
                message: translate(this.locale, 'move.nextPlayer', { 0: this.state.players[this.state.currentPlayerIndex].username })
            };
        }
    }

    private resolveRound(): void {
        if (this.state.tableCards.length !== 4) {
            throw new Error("Невозможно завершить раунд: на столе не 4 карты");
        }

        // Определяем победителя, используя вспомогательный метод
        // Так как мы уже проверили, что на столе 4 карты, метод determineRoundWinner() вернет правильного победителя
        const winningPlayerId = this.determineRoundWinner();
        const winningPlayer = this.state.players.find(p => p.id === winningPlayerId);

        if (!winningPlayer) {
            throw new Error("Не удалось найти победителя раунда");
        }

        this.state.lastTrick = {
            cards: this.state.tableCards.map(tableCard => ({
                playerId: tableCard.playerId,
                card: { ...tableCard.card }
            })),
            winnerId: winningPlayerId
        };

        winningPlayer.tricks = (winningPlayer.tricks || 0) + 1;
        winningPlayer.matchTricksTaken = (winningPlayer.matchTricksTaken || 0) + 1;

        // Определяем команду победителя
        const winningTeam = this.state.teams.team1.players.some(p => p.id === winningPlayerId) ? 1 : 2;

        // Credit opponents' cards to the taker and the partner's card to its owner.
        // The taker's own card is deliberately excluded; no points are counted twice.
        const contributions = this.state.matchHistory.contributions;
        if (contributions) {
            const team = winningTeam === 1 ? this.state.teams.team1 : this.state.teams.team2;
            const metric = (id: number) => contributions[id] || (contributions[id] = {
                opponentPoints: 0, supportPoints: 0, tricks: 0
            });
            metric(winningPlayerId).tricks += 1;
            for (const played of this.state.tableCards) {
                const points = this.getCardPoints(played.card);
                if (!team.players.some(player => player.id === played.playerId)) {
                    metric(winningPlayerId).opponentPoints += points;
                } else if (played.playerId !== winningPlayerId) {
                    metric(played.playerId).supportPoints += points;
                }
            }
        }

        // Начисляем очки команде победителя
        let roundScore = 0;
        for (const tableCard of this.state.tableCards) {
            roundScore += this.getCardPoints(tableCard.card);
            if (tableCard.card.rank === 'J' || tableCard.card.suit === this.state.trump) {
                this.state.matchHistory.trumpPlays[tableCard.playerId] = (this.state.matchHistory.trumpPlays[tableCard.playerId] || 0) + 1;
            }
        }
        if (!this.state.matchHistory.highestTrick || roundScore > this.state.matchHistory.highestTrick.points) {
            this.state.matchHistory.highestTrick = { playerId: winningPlayerId, points: roundScore };
        }
        const lead = this.state.tableCards[0].card;
        const winningCard = this.state.tableCards.find(tableCard => tableCard.playerId === winningPlayerId)?.card;
        const leadIsTrump = lead.rank === 'J' || lead.suit === this.state.trump;
        const winningWithTrump = winningCard && (winningCard.rank === 'J' || winningCard.suit === this.state.trump);
        if (!leadIsTrump && winningWithTrump) {
            this.state.matchHistory.cuts[winningPlayerId] = (this.state.matchHistory.cuts[winningPlayerId] || 0) + 1;
        }
        winningPlayer.matchPointsTaken = (winningPlayer.matchPointsTaken || 0) + roundScore;

        if (winningTeam === 1) {
            this.state.teams.team1.score += roundScore;
            this.state.teams.team1.tricks += 1;
        } else {
            this.state.teams.team2.score += roundScore;
            this.state.teams.team2.tricks += 1;
        }

        // Устанавливаем следующего игрока (победитель ходит первым в следующей взятке)
        this.state.currentPlayerIndex = this.state.players.findIndex(p => p.id === winningPlayerId);
        console.log(`[LOG] Взятку выиграл игрок ${winningPlayer.username}, он ходит первым в следующей взятке`);
      
        // Очищаем стол
        this.state.tableCards = [];
    }

    // Вспомогательный метод для определения значения валета по масти
    private getJackValue(suit: CardSuit): number {
        const jackHierarchy: { [key in CardSuit]?: number } = {
            '♣': 4, // крести (высший)
            '♠': 3, // пики
            '♥': 2, // черви
            '♦': 1  // буби (низший)
        };

        return jackHierarchy[suit] || 0;
    }

    // Вспомогательный метод для определения значения карты
    private getCardValue(card: Card): number {
        const valueMap: { [key: string]: number } = {
            '7': 1,
            '8': 2,
            '9': 3,
            'Q': 4,
            'K': 5,
            '10': 6,
            'A': 7,
            'J': 8 // Валеты имеют наивысшее значение
        };

        return valueMap[card.rank] || 0;
    }

    private formatCardForMessage(card: Card): string {
        return `${card.suit}\uFE0F${card.rank}`;
    }

    private createRoundSummary(): string {
        let summary = translate(this.locale, 'game.table');

        // Показываем все карты на столе
        this.state.tableCards.forEach(tableCard => {
            if (!tableCard) return; // Пропускаем, если карта не определена

            const player = this.state.players.find(p => p.id === tableCard.playerId);
            if (!player) return; // Пропускаем, если игрок не найден

            summary += `${player.username}: ${tableCard.card.suit}${tableCard.card.rank}\n`;
        });

        // Определяем победителя или следующего игрока
        const nextPlayerId = this.determineRoundWinner();
        const nextPlayer = this.state.players.find(p => p.id === nextPlayerId);

        if (nextPlayer) {
            // Если на столе уже все карты, показываем, кто забирает взятку
            if (this.state.tableCards.length === this.state.players.length) {
                summary += translate(this.locale, 'game.trickWinner', { 0: nextPlayer.username });
            }
            // В любом случае показываем, чей следующий ход
            summary += translate(this.locale, 'game.nextTurn', { 0: nextPlayer.username });
        }

        return summary;
    }

    private areTeammates(playerAId: number, playerBId: number): boolean {
        const inTeam1 = this.state.teams.team1.players.some(player => player.id === playerAId) ===
            this.state.teams.team1.players.some(player => player.id === playerBId);
        return inTeam1;
    }

    private isLeadPlayerCurrentlyWinning(): boolean {
        const lead = this.state.tableCards[0];
        if (!lead) return false;

        let winningCard = lead;
        for (const tableCard of this.state.tableCards.slice(1)) {
            if (this.beatsCard(tableCard.card, winningCard.card, lead.card)) {
                winningCard = tableCard;
            }
        }
        return winningCard.playerId === lead.playerId;
    }

    private beatsCard(candidate: Card, currentWinner: Card, lead: Card): boolean {
        const candidateIsJack = candidate.rank === 'J';
        const winnerIsJack = currentWinner.rank === 'J';
        const candidateIsTrump = candidateIsJack || candidate.suit === this.state.trump;
        const winnerIsTrump = winnerIsJack || currentWinner.suit === this.state.trump;

        if (candidateIsJack && !winnerIsJack) return true;
        if (!candidateIsJack && winnerIsJack) return false;
        if (candidateIsJack && winnerIsJack) {
            return this.getJackValue(candidate.suit) > this.getJackValue(currentWinner.suit);
        }
        if (candidateIsTrump && !winnerIsTrump) return true;
        if (!candidateIsTrump && winnerIsTrump) return false;
        return candidate.suit === lead.suit && this.getCardValue(candidate) > this.getCardValue(currentWinner);
    }

    // Вспомогательный метод для определения победителя раунда
    private determineRoundWinner(): number {
        if (this.state.tableCards.length !== 4) {
            // Если на столе еще не все карты, "победителя" еще нет
            // Возвращаем ID текущего игрока как "следующего"
            return this.state.players[this.state.currentPlayerIndex].id;
        }

        // Определяем первую карту и ее масть
        const firstCard = this.state.tableCards[0].card;
        const leadSuit = firstCard.suit;

        // Определяем козырную масть
        const trumpSuit = this.state.trump;

        let winningCardIndex = 0;
        let highestValue = this.getCardValue(this.state.tableCards[0].card);

        for (let i = 1; i < this.state.tableCards.length; i++) {
            const currentCard = this.state.tableCards[i].card;

            // Проверяем, является ли карта валетом (валеты всегда козыри)
            const isCurrentJack = currentCard.rank === 'J';
            const isWinningJack = this.state.tableCards[winningCardIndex].card.rank === 'J';

            // Проверяем, является ли карта козырем
            const isCurrentTrump = currentCard.suit === trumpSuit || isCurrentJack;
            const isWinningTrump = this.state.tableCards[winningCardIndex].card.suit === trumpSuit || isWinningJack;

            // Если текущая карта - валет, а выигрывающая - нет, или текущая карта - козырь, а выигрывающая - нет
            if ((isCurrentJack && !isWinningJack) || (isCurrentTrump && !isWinningTrump)) {
                winningCardIndex = i;
                highestValue = this.getCardValue(currentCard);
                continue;
            }

            // Если обе карты - валеты, сравниваем их по иерархии
            if (isCurrentJack && isWinningJack) {
                const currentJackValue = this.getJackValue(currentCard.suit);
                const winningJackValue = this.getJackValue(this.state.tableCards[winningCardIndex].card.suit);

                if (currentJackValue > winningJackValue) {
                    winningCardIndex = i;
                    highestValue = this.getCardValue(currentCard);
                }
                continue;
            }

            // Если обе карты - козыри (но не валеты), сравниваем их по значению
            if (isCurrentTrump && isWinningTrump && !isCurrentJack && !isWinningJack) {
                if (this.getCardValue(currentCard) > highestValue) {
                    winningCardIndex = i;
                    highestValue = this.getCardValue(currentCard);
                }
                continue;
            }

            // Если ни одна из карт не козырь и не валет, и текущая карта той же масти, что и первая
            if (!isCurrentTrump && !isWinningTrump && currentCard.suit === leadSuit) {
                if (this.getCardValue(currentCard) > highestValue) {
                    winningCardIndex = i;
                    highestValue = this.getCardValue(currentCard);
                }
            }
        }

        // Возвращаем ID победителя
        return this.state.tableCards[winningCardIndex].playerId;
    }

    private getJackPriority(suit: CardSuit): number {
        switch (suit) {
            case '♣': return 4; // Крести (самый старший)
            case '♠': return 3; // Пики
            case '♥': return 2; // Черви
            case '♦': return 1; // Буби (самый младший)
            default: return 0;
        }
    }

    private calculatePoints(tableCards: TableCard[]): number {
        let points = 0;
        for (const tableCard of tableCards) {
            const card = tableCard.card;
            switch (card.rank) {
                case 'A': points += 11; break;
                case '10': points += 10; break;
                case 'K': points += 4; break;
                case 'Q': points += 3; break;
                case 'J': points += 2; break;
                default: break;
            }
        }
        return points;
    }

    // Рассчитываем относительную силу стартовой руки игрока в текущем раунде (0..1)
    private calculateHandStrength(cards: Card[]): number {
        if (!cards.length) return 0.5;

        const rankBase: { [key in CardRank]: number } = {
            '7': 0.2,
            '8': 0.35,
            '9': 0.6,
            'Q': 1.2,
            'K': 1.5,
            '10': 2.2,
            'A': 2.5,
            'J': 2.8
        };

        const jackBonus: { [key in CardSuit]: number } = {
            '♣': 3.5,
            '♠': 3.0,
            '♥': 2.5,
            '♦': 2.2
        };

        let total = 0;
        for (const card of cards) {
            if (card.rank === 'J') {
                total += rankBase[card.rank] + jackBonus[card.suit];
                continue;
            }

            const isTrump = this.state.trump !== null && card.suit === this.state.trump;
            total += rankBase[card.rank] * (isTrump ? 1.55 : 1.0);
        }

        // Практический диапазон для 8 карт: примерно 10..45
        const normalized = (total - 10) / 35;
        return Math.max(0, Math.min(1, normalized));
    }

    // Сохраняем силу стартовой руки по каждому раунду для итоговой матчевой оценки
    private captureRoundHandStrength(): void {
        for (const player of this.state.players) {
            const strength = this.calculateHandStrength(player.cards);
            player.handStrengthSum = (player.handStrengthSum || 0) + strength;
            player.handStrengthRounds = (player.handStrengthRounds || 0) + 1;
        }
    }

    private startNewRound(): void {
        // Увеличиваем номер раунда
        this.state.currentRound++;
        console.log(`[LOG] Начинается раунд ${this.state.currentRound}`);

        // Сбрасываем счет и взятки для нового раунда
        this.state.teams.team1.score = 0;
        this.state.teams.team1.tricks = 0;
        this.state.teams.team2.score = 0;
        this.state.teams.team2.tricks = 0;
        this.state.startedSuits = [];

        // Сбрасываем индивидуальные взятки игроков для нового раунда
        for (const player of this.state.players) {
            player.tricks = 0;
        }

        // Передаем первый ход следующему игроку по порядку
        // Раунд 1 - игрок 0, Раунд 2 - игрок 1, Раунд 3 - игрок 2, Раунд 4 - игрок 3, Раунд 5 - снова игрок 0 и т.д.
        this.state.currentPlayerIndex = (this.state.currentRound - 1) % this.state.players.length;
        console.log(`[LOG] Первый ход в раунде ${this.state.currentRound} передан игроку ${this.state.players[this.state.currentPlayerIndex].username}`);

        // Создаем новую колоду, перемешиваем и раздаем карты
        this.state.deck = this.createDeck();
        console.log('[DEBUG] deck[0] after shuffle:', this.state.deck[0]);
        console.log('[DEBUG] deck[31] after shuffle:', this.state.deck[31]);
        this.dealCards();

        // Проверяем, нужна ли пересдача (до 5 повторных раздач)
        for (let reshuffleAttempt = 0; reshuffleAttempt < 5; reshuffleAttempt++) {
            let needReshuffle = false;
            for (const player of this.state.players) {
                if (this.checkForReshuffle(player.id)) {
                    needReshuffle = true;
                    console.log(`[LOG] Требуется пересдача для игрока ${player.username}`);
                    break;
                }
            }
            if (!needReshuffle) break;
            console.log(`[LOG] Выполняем пересдачу карт (попытка ${reshuffleAttempt + 1})`);
            this.state.deck = this.createDeck();
            this.dealCards();
        }

        // Сначала сбрасываем держателя валета крести
        this.state.clubJackHolder = null;

        // Находим игрока с валетом крести
        for (const player of this.state.players) {
            if (player.cards.some(card => card.rank === 'J' && card.suit === '♣')) {
                console.log(`[LOG] Валет крести у игрока ${player.username}`);
                this.state.clubJackHolder = player;
                break;
            }
        }
        console.log('[DEBUG] ♣J holder:', this.state.clubJackHolder?.username);

        // После первого раунда показываем, чей козырь
        if (this.state.currentRound > 1) {
            this.state.hideClubJackHolder = false;
        }

        // Определяем козырь для нового раунда
        this.determineNewTrump();

        // Пересортировываем карты всех игроков после определения козыря
        for (const player of this.state.players) {
            this.sortPlayerHand(player.cards);
        }

        // Фиксируем силу стартовых рук текущего раунда для ELO-оценки
        this.captureRoundHandStrength();

        console.log(`[LOG] Раунд ${this.state.currentRound} инициализирован. Козырь: ${this.state.trump}, держатель валета крести: ${this.state.clubJackHolder?.username || 'не найден'}`);
    }

    private determineNewTrump(): void {
        // Находим игрока с валетом крести
        let clubJackHolder: Player | null = null;
        for (const player of this.state.players) {
            if (player.cards.some(card => card.rank === 'J' && card.suit === '♣')) {
                clubJackHolder = player;
                break;
            }
        }

        if (clubJackHolder) {
            // Сохраняем текущего держателя валета крести
            this.state.clubJackHolder = clubJackHolder;

            // В первом раунде козырь всегда крести
            if (this.state.currentRound === 1) {
                this.state.trump = '♣';
                return;
            }

            // Определяем масть козыря по карте игрока
            if (this.state.playerSuitMap && this.state.playerSuitMap.has(clubJackHolder.id)) {
                this.state.trump = this.state.playerSuitMap.get(clubJackHolder.id)!;
            } else {
                // Если по какой-то причине нет соответствия, устанавливаем крести
                this.state.trump = '♣';
            }
        } else {
            // Если валет крести не найден, выбираем случайный козырь
            this.state.trump = this.selectTrump();
        }
    }

    private async finishRound(): Promise<string> {
        // Определяем, кто выиграл раунд
        const team1Won = this.state.teams.team1.score > this.state.teams.team2.score;
        const team2Won = this.state.teams.team2.score > this.state.teams.team1.score;
        const isTie = this.state.teams.team1.score === this.state.teams.team2.score;

        // Инициализируем переменные для глаз
        let team1Eyes = 0;
        let team2Eyes = 0;
        const isEggsTiebreaker = this.state.eggsTiebreaker;

        // Накапливаем общие очки и взятки за всю игру перед проверками
        this.state.teams.team1.totalScore += this.state.teams.team1.score;
        this.state.teams.team1.totalTricks += this.state.teams.team1.tricks;
        this.state.teams.team2.totalScore += this.state.teams.team2.score;
        this.state.teams.team2.totalTricks += this.state.teams.team2.tricks;

        // Накапливаем индивидуальные взятки игроков
        for (const player of this.state.players) {
            player.totalTricks += player.tricks || 0;
        }

        // Проверка на "голую" (все взятки + 120 очков)
        if (this.state.teams.team1.score === 120 && this.state.teams.team2.tricks === 0) {
            const eloSummary = await this.endGame(true, 1);
            return translate(this.locale, 'game.team1Golden') + eloSummary;
        }

        if (this.state.teams.team2.score === 120 && this.state.teams.team1.tricks === 0) {
            const eloSummary = await this.endGame(true, 2);
            return translate(this.locale, 'game.team2Golden') + eloSummary;
        }

        // Проверка на "яйца" (по 60 очков)
        if (this.state.teams.team1.score === 60 && this.state.teams.team2.score === 60) {
            // Устанавливаем флаг переигровки
            this.state.eggsTiebreaker = true;
            // Увеличиваем "яйца" всем игрокам, не увеличивая количество игр
            for (const player of this.state.players) {
                await this.statsService.updatePlayerStats(
                    player.id,
                    player.username,
                    false, // не победа
                    0,     // очки не важны
                    0,     // взятки не важны
                    true,  // isEggs = true
                    false, // isGolden
                    this.state.chatId,
                    false,
                    0      // не добавляем раунды для яиц
                );
            }
            // Просто переигрываем раунд
            // Уменьшаем номер раунда на 1, чтобы при увеличении в startNewRound он остался тем же
            this.state.currentRound--;
            // Сбрасываем счет и взятки для переигровки
            this.state.teams.team1.score = 0;
            this.state.teams.team1.tricks = 0;
            this.state.teams.team2.score = 0;
            this.state.teams.team2.tricks = 0;
            this.state.startedSuits = [];

            // Сбрасываем индивидуальные взятки игроков для переигровки
            for (const player of this.state.players) {
                player.tricks = 0;
            }
            // Создаем новую колоду и раздаем карты
            this.state.deck = this.createDeck();
            this.dealCards();
            // Проверяем, нужна ли пересдача (до 5 повторных раздач)
            for (let reshuffleAttempt = 0; reshuffleAttempt < 5; reshuffleAttempt++) {
                let needReshuffle = false;
                for (const player of this.state.players) {
                    if (this.checkForReshuffle(player.id)) {
                        needReshuffle = true;
                        console.log(`[LOG] Требуется пересдача для игрока ${player.username}`);
                        break;
                    }
                }
                if (!needReshuffle) break;
                console.log(`[LOG] Выполняем пересдачу карт (попытка ${reshuffleAttempt + 1})`);
                this.state.deck = this.createDeck();
                this.dealCards();
            }
            
            // Передаем первый ход следующему игроку по порядку
            this.state.currentPlayerIndex = (this.state.currentRound) % this.state.players.length;
            console.log(`[LOG] Первый ход при переигровке раунда ${this.state.currentRound+1} передан игроку ${this.state.players[this.state.currentPlayerIndex].username}`);
            
            // Находим игрока с валетом крести
            this.state.clubJackHolder = null;
            for (const player of this.state.players) {
                if (player.cards.some(card => card.rank === 'J' && card.suit === '♣')) {
                    console.log(`[LOG] Валет крести у игрока ${player.username}`);
                    this.state.clubJackHolder = player;
                    // Определяем масть козыря по карте игрока
                    this.state.trump = this.state.playerSuitMap.get(player.id) || '♣';
                    break;
                }
            }

            // Козырь для переигровки определён — сортируем новые руки сразу,
            // не дожидаясь следующего обычного раунда.
            for (const player of this.state.players) {
                this.sortPlayerHand(player.cards);
            }

            // Увеличиваем номер раунда ПОСЛЕ всех настроек
            this.state.currentRound++;
            
            // Добавляем сводку состояния игры после переигровки "яиц"
            const summary = this.getGameSummary();
            return translate(this.locale, 'game.eggs') + summary;
        }

        // Проверка, является ли этот раунд переигровкой после "яиц"
        if (isEggsTiebreaker) {
            if (team1Won) {
                this.state.teams.team1.eyes += 4;
                team1Eyes = 4;
            } else if (team2Won) {
                this.state.teams.team2.eyes += 4;
                team2Eyes = 4;
            }
        } else {
            // После 1-го раунда выигравшей команде всегда 2 глаза
            if (this.state.currentRound === 1) {
                if (team1Won) {
                    this.state.teams.team1.eyes += 2;
                    team1Eyes = 2;
                } else if (team2Won) {
                    this.state.teams.team2.eyes += 2;
                    team2Eyes = 2;
                }
            } else {
                // Обычный подсчет глаз для последующих раундов
                if (this.state.teams.team1.score >= 91) {
                    this.state.teams.team1.eyes += 2;
                    team1Eyes = 2;
                } else if (this.state.teams.team1.score >= 61) {
                    this.state.teams.team1.eyes += 1;
                    team1Eyes = 1;
                }

                if (this.state.teams.team2.score >= 91) {
                    this.state.teams.team2.eyes += 2;
                    team2Eyes = 2;
                } else if (this.state.teams.team2.score >= 61) {
                    this.state.teams.team2.eyes += 1;
                    team2Eyes = 1;
                }
            }
        }

        // Проверяем, у кого валет крести и добавляем дополнительный глаз (только не в первом раунде)
        if (this.state.clubJackHolder && this.state.currentRound > 1 && !isEggsTiebreaker) {
            const isClubJackInTeam1 = this.state.teams.team1.players.some(p => p.id === this.state.clubJackHolder!.id);

            // Если валет крести у команды 2, а выиграла команда 1
            if (!isClubJackInTeam1 && team1Won) {
                this.state.teams.team1.eyes += 1;
                team1Eyes += 1;
            }

            // Если валет крести у команды 1, а выиграла команда 2
            if (isClubJackInTeam1 && team2Won) {
                this.state.teams.team2.eyes += 1;
                team2Eyes += 1;
            }
        }
        
        this.state.eggsTiebreaker = false; // Сбрасываем флаг переигровки, если он был установлен
        this.state.matchHistory.maxDeficitTeam1 = Math.max(this.state.matchHistory.maxDeficitTeam1, this.state.teams.team2.eyes - this.state.teams.team1.eyes);
        this.state.matchHistory.maxDeficitTeam2 = Math.max(this.state.matchHistory.maxDeficitTeam2, this.state.teams.team1.eyes - this.state.teams.team2.eyes);

        // Формируем сообщение с результатами раунда
        let results = translate(this.locale, 'round.results', { 0: this.state.currentRound });

        // Добавляем информацию о победителе раунда
        if (team1Won) {
            results += translate(this.locale, 'round.team1Winner');
        } else if (team2Won) {
            results += translate(this.locale, 'round.team2Winner');
        } else if (isTie) {
            results += translate(this.locale, 'round.tie', { 0: this.state.teams.team1.score });
        }

        results += translate(this.locale, 'state.team1');
        // Список игроков команды 1
        this.state.teams.team1.players.forEach(player => {
            let playerName = player.username;

            // Показываем значок козыря для держателя валета крести
            if (this.state.clubJackHolder && !this.state.hideClubJackHolder && player.id === this.state.clubJackHolder.id) {
                playerName += " 🃏";
            }

            // Добавляем информацию о мастях игроков только после первого раунда
            if (this.state.currentRound > 1) {
                if (this.state.initialClubJackHolder && player.id === this.state.initialClubJackHolder.id) {
                    playerName += ` (♣)`;
                } else if (this.state.playerSuitMap.has(player.id)) {
                    playerName += ` (${this.state.playerSuitMap.get(player.id)})`;
                }
            }

            results += `- ${playerName}\n`;
        });

        results += translate(this.locale, 'round.score', { 0: this.state.teams.team1.score });
        results += translate(this.locale, 'round.tricks', { 0: this.state.teams.team1.tricks });

        // Добавляем информацию о глазах
        if (isEggsTiebreaker && team1Won) {
            results += translate(this.locale, 'round.eyes', { 0: team1Eyes });
        } else if (this.state.currentRound === 1 && team1Won) {
            results += translate(this.locale, 'round.firstRoundEyes', { 0: team1Eyes });
        } else if (this.state.currentRound > 1 && this.state.clubJackHolder &&
            !this.state.teams.team1.players.some(p => p.id === this.state.clubJackHolder!.id) &&
            team1Won) {
            results += translate(this.locale, 'round.clubJackBonus', { 0: team1Eyes });
        } else {
            results += translate(this.locale, 'round.eyes', { 0: team1Eyes });
        }

        results += translate(this.locale, 'round.totalEyesSpacing', { 0: this.state.teams.team1.eyes });

        results += translate(this.locale, 'state.team2');
        // Список игроков команды 2
        this.state.teams.team2.players.forEach(player => {
            let playerName = player.username;

            // Показываем значок козыря для держателя валета крести
            if (this.state.clubJackHolder && !this.state.hideClubJackHolder && player.id === this.state.clubJackHolder.id) {
                playerName += " 🃏";
            }

            // Добавляем информацию о мастях игроков только после первого раунда
            if (this.state.currentRound > 1) {
                if (this.state.initialClubJackHolder && player.id === this.state.initialClubJackHolder.id) {
                    playerName += ` (♣)`;
                } else if (this.state.playerSuitMap.has(player.id)) {
                    playerName += ` (${this.state.playerSuitMap.get(player.id)})`;
                }
            }

            results += `- ${playerName}\n`;
        });

        results += translate(this.locale, 'round.score', { 0: this.state.teams.team2.score });
        results += translate(this.locale, 'round.tricks', { 0: this.state.teams.team2.tricks });

        // Добавляем информацию о глазах
        if (isEggsTiebreaker && team2Won) {
            results += translate(this.locale, 'round.eyes', { 0: team2Eyes });
        } else if (this.state.currentRound === 1 && team2Won) {
            results += translate(this.locale, 'round.firstRoundEyes', { 0: team2Eyes });
        } else if (this.state.currentRound > 1 && this.state.clubJackHolder &&
            this.state.teams.team1.players.some(p => p.id === this.state.clubJackHolder!.id) &&
            team2Won) {
            results += translate(this.locale, 'round.clubJackBonus', { 0: team2Eyes });
        } else {
            results += translate(this.locale, 'round.eyes', { 0: team2Eyes });
        }

        results += translate(this.locale, 'round.totalEyes', { 0: this.state.teams.team2.eyes });

        // Определяем необходимое количество глаз для победы в зависимости от режима игры
        const eyesToWin = this.state.gameMode === 'belka' ? 12 : 6;

        // Проверка на победу по глазам
        if (this.state.teams.team1.eyes >= eyesToWin) {
            const eloSummary = await this.endGame(false, 1);
            results += translate(this.locale, 'match.team1Won', { 0: this.state.teams.team1.eyes, 1: eyesToWin }) + eloSummary;
        } else if (this.state.teams.team2.eyes >= eyesToWin) {
            const eloSummary = await this.endGame(false, 2);
            results += translate(this.locale, 'match.team2Won', { 0: this.state.teams.team2.eyes, 1: eyesToWin }) + eloSummary;
        } else {
            // Если никто не выиграл, начинаем новый раунд
            this.startNewRound();
            results += translate(this.locale, 'round.nextRound', { 0: this.state.currentRound });

            // Добавляем информацию о новом раунде из getGameSummary()
            const newRoundSummary = this.getGameSummary();
            results += newRoundSummary;
        }

        return results;
    }

    private getMatchHistorySummary(winningTeam: 1 | 2, isGolden: boolean): string {
        const history = this.state.matchHistory;
        const winner = winningTeam === 1 ? this.state.teams.team1 : this.state.teams.team2;
        const loser = winningTeam === 1 ? this.state.teams.team2 : this.state.teams.team1;
        let summary = translate(this.locale, 'match.summary', { 0: winner.eyes, 1: loser.eyes, 2: isGolden ? translate(this.locale, 'match.goldenSuffix') : '' });
        const contributions = history.contributions;
        if (contributions) {
            const candidates = winner.players.map(player => ({
                player,
                ...(contributions[player.id] || { opponentPoints: 0, supportPoints: 0, tricks: 0 })
            })).map(item => ({ ...item, score: item.opponentPoints + item.supportPoints }))
                .sort((a, b) => b.score - a.score || b.tricks - a.tricks);
            const best = candidates[0];
            if (best && Object.values(contributions).some(item => item.tricks > 0)) {
                // Exact ties share MVP; seat order must not decide the award.
                const names = candidates.filter(item => item.score === best.score && item.tricks === best.tricks)
                    .map(item => `@${item.player.username.replace(/^@/, '')}`).join(', ');
                summary += translate(this.locale, 'match.mvp', { 0: names, 1: best.score });
            }
        }
        if (history.highestTrick) {
            const player = this.state.players.find(item => item.id === history.highestTrick!.playerId);
            summary += translate(this.locale, 'match.highestTrick', { 0: history.highestTrick.points, 1: player?.username || translate(this.locale, 'game.playerFallback') });
        }
        const topCutter = Object.entries(history.cuts).sort((a, b) => b[1] - a[1])[0];
        if (topCutter) {
            const player = this.state.players.find(item => item.id === Number(topCutter[0]));
            summary += translate(this.locale, 'match.topCutter', { 0: player?.username || translate(this.locale, 'game.playerFallback'), 1: topCutter[1] });
        }
        const comeback = winningTeam === 1 ? history.maxDeficitTeam1 : history.maxDeficitTeam2;
        if (comeback >= 3) summary += translate(this.locale, 'match.comeback', { 0: winningTeam, 1: comeback });
        return summary;
    }

    private async endGame(isGolden: boolean, winningTeam: 1 | 2): Promise<string> {
        this.state.isActive = false;

        const winners = winningTeam === 1 ? this.state.teams.team1.players : this.state.teams.team2.players;
        const losers = winningTeam === 1 ? this.state.teams.team2.players : this.state.teams.team1.players;
        const winningTeamData = winningTeam === 1 ? this.state.teams.team1 : this.state.teams.team2;
        const losingTeamData = winningTeam === 1 ? this.state.teams.team2 : this.state.teams.team1;

        // ELO change results for summary (#12)
        const winnerEloChanges: Array<{ username: string; oldElo: number; newElo: number; delta: number; gamesPlayed: number }> = [];
        const loserEloChanges: Array<{ username: string; oldElo: number; newElo: number; delta: number; gamesPlayed: number }> = [];

        try {
            // Рейтинг считается один раз для обеих пар из одного снимка до
            // обновления статистики. Личные очки/взятки на ELO не влияют.
            const eloChanges = await this.statsService.updateTeamRatings(
                winners.map(player => ({ id: player.id, username: player.username })),
                losers.map(player => ({ id: player.id, username: player.username })),
                isGolden,
                this.state.chatId,
                this.state.gameMode
            );

            // Обновляем статистику для победителей
            for (const player of winners) {
                await this.statsService.updatePlayerStats(
                    player.id, player.username, true,
                    winningTeamData.totalScore, player.totalTricks || 0,
                    false, isGolden, this.state.chatId, true, this.state.currentRound
                );
                winnerEloChanges.push({ username: player.username, ...eloChanges.get(player.id)! });
            }

            // Обновляем статистику для проигравших
            for (const player of losers) {
                await this.statsService.updatePlayerStats(
                    player.id, player.username, false,
                    losingTeamData.totalScore, player.totalTricks || 0,
                    false, false, this.state.chatId, true, this.state.currentRound
                );
                loserEloChanges.push({ username: player.username, ...eloChanges.get(player.id)! });
            }

            if (isGolden) {
                this.state.clubJackHolder = winners[0];
            }
        } catch (error) {
            console.error('Ошибка при обновлении статистики игроков:', error);
            return this.getMatchHistorySummary(winningTeam, isGolden);
        }

        // Показываем звание и изменение ELO.
        const rankName = (elo: number) => {
            const rank = this.statsService.getRankByELO(elo);
            return `${rank.icon} ${this.locale === 'kk' ? rank.nameKz : rank.name}`;
        };
        let eloSummary = translate(this.locale, 'match.rankChanges');
        eloSummary += translate(this.locale, 'match.winners');
        for (const c of winnerEloChanges) {
            const sign = c.delta >= 0 ? '+' : '';
            eloSummary += `• @${c.username}: ${rankName(c.newElo)} · ELO ${c.newElo} (${sign}${c.delta})\n`;
        }
        eloSummary += translate(this.locale, 'match.losers');
        for (const c of loserEloChanges) {
            const sign = c.delta >= 0 ? '+' : '';
            eloSummary += `• @${c.username}: ${rankName(c.newElo)} · ELO ${c.newElo} (${sign}${c.delta})\n`;
        }
        return eloSummary + this.getMatchHistorySummary(winningTeam, isGolden);
    }

    public getGameState(): Omit<ExtendedGameState, 'giveUpVotes'> {
        // Возвращаем состояние игры без внутренних полей
        const { giveUpVotes, ...gameState } = this.state;
        return gameState;
    }

    public getLastTrickSummary(): string {
        const lastTrick = this.state.lastTrick;

        if (!lastTrick || lastTrick.cards.length === 0) {
            return translate(this.locale, 'game.noLastTrick');
        }

        let summary = translate(this.locale, 'game.lastTrickTable');
        for (const tableCard of lastTrick.cards) {
            const player = this.state.players.find(p => p.id === tableCard.playerId);
            const username = player?.username || translate(this.locale, 'game.unknownPlayer');
            summary += `${username}: ${this.formatCardForMessage(tableCard.card)}\n`;
        }

        const winner = this.state.players.find(p => p.id === lastTrick.winnerId);
        summary += `\n🏆 ${translate(this.locale, 'game.lastTrickWinner')}: ${winner?.username || translate(this.locale, 'game.lastTrickUnknownPlayer')}`;

        return summary;
    }

    // === State persistence (#6) ===

    // Serialize game state to JSON-safe object
    public getSerializableState(): object {
        const { giveUpVotes, playerSuitMap, ...rest } = this.state;
        return {
            ...rest,
            playerSuitMap: Array.from(playerSuitMap.entries()),
            giveUpVotes: Array.from(giveUpVotes)
        };
    }

    // Restore game state from deserialized JSON
    public restoreFromSerializedState(data: any): void {
        const playerSuitMap = new Map<number, CardSuit>(
            (data.playerSuitMap || []).map(([k, v]: [any, any]) => [Number(k), v as CardSuit])
        );
        const giveUpVotes = new Set<number>(data.giveUpVotes || []);
        const { endVotes: _legacyEndVotes, ...restoredData } = data;
        this.state = {
            ...restoredData,
            lastTrick: data.lastTrick || null,
            matchHistory: data.matchHistory || { highestTrick: null, trumpPlays: {}, cuts: {}, maxDeficitTeam1: 0, maxDeficitTeam2: 0 },
            startedSuits: data.startedSuits || [],
            playerSuitMap,
            giveUpVotes
        };
    }

    public getGameSummary(): string {
        // Определяем необходимое количество глаз для победы в зависимости от режима игры
        const eyesToWin = this.state.gameMode === 'belka' ? 12 : 6;
        const gameModeName = this.state.gameMode === 'belka' ? translate(this.locale, 'mode.belka') : translate(this.locale, 'mode.walka');

        let summary = translate(this.locale, 'game.mode', { 0: gameModeName, 1: eyesToWin });
        summary += translate(this.locale, 'game.roundNumber', { 0: this.state.currentRound });
        
        // Добавляем информацию, что раунд переигрывается из-за "яиц"
        if (this.state.eggsTiebreaker) {
            summary += translate(this.locale, 'game.eggsReplay');
        }
        
        summary += translate(this.locale, 'game.trump', { 0: this.state.trump });

        // Показываем информацию о держателе валета крести только после первого раунда
        if (this.state.clubJackHolder && !this.state.hideClubJackHolder) {
            summary += translate(this.locale, 'state.trumpHolder', { 0: this.state.clubJackHolder.username });
        }

        summary += `\n\n`;

        // Информация о командах
        summary += translate(this.locale, 'game.team1');
        this.state.teams.team1.players.forEach(player => {
            let playerName = player.username;

            // Показываем значок козыря для держателя валета крести
            if (this.state.clubJackHolder && !this.state.hideClubJackHolder && player.id === this.state.clubJackHolder.id) {
                playerName += " 🃏";
            }

            // Добавляем информацию о мастях игроков только после первого раунда
            if (this.state.currentRound > 1) {
                if (this.state.initialClubJackHolder && player.id === this.state.initialClubJackHolder.id) {
                    playerName += ` (♣)`;
                } else if (this.state.playerSuitMap.has(player.id)) {
                    playerName += ` (${this.state.playerSuitMap.get(player.id)})`;
                }
            }

            summary += `- ${playerName}\n`;
        });

        // Добавляем отступ между списком игроков и информацией о глазах
        summary += translate(this.locale, 'game.team1Eyes', { 0: this.state.teams.team1.eyes, 1: eyesToWin });

        summary += translate(this.locale, 'game.team2');
        this.state.teams.team2.players.forEach(player => {
            let playerName = player.username;

            // Показываем значок козыря для держателя валета крести
            if (this.state.clubJackHolder && !this.state.hideClubJackHolder && player.id === this.state.clubJackHolder.id) {
                playerName += " 🃏";
            }

            // Добавляем информацию о мастях игроков только после первого раунда
            if (this.state.currentRound > 1) {
                if (this.state.initialClubJackHolder && player.id === this.state.initialClubJackHolder.id) {
                    playerName += ` (♣)`;
                } else if (this.state.playerSuitMap.has(player.id)) {
                    playerName += ` (${this.state.playerSuitMap.get(player.id)})`;
                }
            }

            summary += `- ${playerName}\n`;
        });

        // Добавляем отступ между списком игроков и информацией о глазах
        summary += translate(this.locale, 'game.team2Eyes', { 0: this.state.teams.team2.eyes, 1: eyesToWin });

        // Добавляем информацию о том, чей первый ход
        const currentPlayer = this.state.players[this.state.currentPlayerIndex];
        if (currentPlayer) {
            summary += translate(this.locale, 'game.firstTurn', { 0: currentPlayer.username });
        }

        return summary;
    }

    public async giveUp(playerId: number): Promise<{
        status: 'not_player' | 'no_round_points' | 'already_voted' | 'voted' | 'other_team_pending' | 'surrendered';
        surrenderingTeam?: 1 | 2;
        eloSummary?: string;
    }> {
        if (!this.state.isActive) return { status: 'not_player' };

        const team1HasPlayer = this.state.teams.team1.players.some(player => player.id === playerId);
        const team2HasPlayer = this.state.teams.team2.players.some(player => player.id === playerId);
        if (!team1HasPlayer && !team2HasPlayer) return { status: 'not_player' };
        if (this.state.giveUpVotes.has(playerId)) return { status: 'already_voted' };

        const surrenderingTeam: 1 | 2 = team1HasPlayer ? 1 : 2;
        const surrenderingPlayers = surrenderingTeam === 1
            ? this.state.teams.team1.players
            : this.state.teams.team2.players;
        const surrenderingTeamScore = surrenderingTeam === 1
            ? this.state.teams.team1.score
            : this.state.teams.team2.score;

        // Нулевая команда не может сдаться и лишить соперников возможности
        // закончить раунд «голой».
        if (surrenderingTeamScore === 0) {
            return { status: 'no_round_points', surrenderingTeam };
        }

        // Нельзя одним голосованием смешать сдачу двух разных команд.
        if (this.state.giveUpVotes.size > 0 &&
            ![...this.state.giveUpVotes].every(id => surrenderingPlayers.some(player => player.id === id))) {
            return { status: 'other_team_pending' };
        }

        this.state.giveUpVotes.add(playerId);
        if (this.state.giveUpVotes.size < surrenderingPlayers.length) {
            return { status: 'voted', surrenderingTeam };
        }

        const winningTeam: 1 | 2 = surrenderingTeam === 1 ? 2 : 1;
        const eloSummary = await this.endGame(false, winningTeam);
        return { status: 'surrendered', surrenderingTeam, eloSummary };
    }

    public checkForReshuffle(_playerId: number): boolean {
        // Пересдача отключена: играем полностью рандомными раздачами без фильтрации по руке.
        return false;
    }

    private getCardPoints(card: Card): number {
        switch (card.rank) {
            case 'A': return 11;
            case '10': return 10;
            case 'K': return 4;
            case 'Q': return 3;
            case 'J': return 2;
            default: return 0;
        }
    }

    private setupPlayerSuitMap(): void {
        if (!this.state.initialClubJackHolder) return;

        // Определяем индекс игрока с валетом крести
        const initialHolderIndex = this.state.players.findIndex(
            p => p.id === this.state.initialClubJackHolder!.id
        );

        if (initialHolderIndex === -1) return;

        // Устанавливаем масти для каждого игрока
        // Порядок мастей: ♣ (крести), ♥ (черви), ♠ (пики), ♦ (буби)
        const suits: CardSuit[] = ['♣', '♥', '♠', '♦'];

        // Очищаем предыдущую карту мастей
        this.state.playerSuitMap.clear();

        // Игрок с валетом крести всегда отвечает за крести
        for (let i = 0; i < this.state.players.length; i++) {
            const player = this.state.players[i];
            // Вычисляем смещение от игрока с валетом крести
            const suitIndex = (i - initialHolderIndex + 4) % 4;
            // Присваиваем масть каждому игроку
            this.state.playerSuitMap.set(player.id, suits[suitIndex]);
        }

        // Выводим отладочную информацию
        console.log(`[LOG] Установлено соответствие игроков и мастей:`);
        this.state.players.forEach(player => {
            console.log(`[LOG] ${player.username}: ${this.state.playerSuitMap.get(player.id)}`);
        });
    }

    public setGameMode(mode: 'belka' | 'walka'): void {
        this.state.gameMode = mode;
        console.log(`[LOG] Установлен режим игры: ${mode}`);
    }

    /**
     * Заменяет игрока за столом (playerIdOut) на НОВОГО пользователя, который не сидит за столом.
     * Условия:
     *  - Игра активна
     *  - На столе нет карт (между взятками)
     *  - Новый пользователь не участвует уже в игре
     * Поведение:
     *  - Новый игрок занимает то же сиденье и наследует карты/счёт/взятки
     *  - Команды пересобираются по сиденьям (0,2 → team1; 1,3 → team2)
     *  - Переносятся привязки: playerSuitMap, clubJackHolder/initialClubJackHolder
     */
    public swapPlayers(
        firstPlayerData: { id: number; username: string;},
        secondPlayerData: { id: number; username: string;},
        chatId: number,
    ): { success: boolean; message: string } {
        if (this.state.isActive) {
            return { success: false, message: translate(this.locale, 'swap.beforeStart') };
        }
        const { id: id1, username: username1 } = firstPlayerData;
        const { id: id2, username: username2 } = secondPlayerData;

        // Найти индексы игроков
        let idx1 = this.state.players.findIndex(p => p.id === id1);
        let idx2 = this.state.players.findIndex(p => p.id === id2);

        // Проверка: оба игрока за столом
        const is1Player = idx1 !== -1;
        const is2Player = idx2 !== -1;

        // Если оба игрока за столом — просто меняем местами
        if (is1Player && is2Player) {
            // Меняем местами объекты игроков
            [this.state.players[idx1], this.state.players[idx2]] = [this.state.players[idx2], this.state.players[idx1]];

            // Обновляем индексы после обмена
            const tmp = idx1;
            idx1 = idx2;
            idx2 = tmp; 

            // Пересобираем команды по сиденьям (0,2 team1; 1,3 team2)
            this.state.teams.team1.players = [this.state.players[0], this.state.players[2]];
            this.state.teams.team2.players = [this.state.players[1], this.state.players[3]];

             // Обновляем clubJackHolder и initialClubJackHolder если нужно
            if (this.state.clubJackHolder && this.state.clubJackHolder.id === id1) {
                this.state.clubJackHolder = this.state.players[idx1];
            } else if (this.state.clubJackHolder && this.state.clubJackHolder.id === id2) {
                this.state.clubJackHolder = this.state.players[idx2];
            }
            if (this.state.initialClubJackHolder && this.state.initialClubJackHolder.id === id1) {
                this.state.initialClubJackHolder = this.state.players[idx1];
            } else if (this.state.initialClubJackHolder && this.state.initialClubJackHolder.id === id2) {
                this.state.initialClubJackHolder = this.state.players[idx2];
            }

            // Пересобираем playerSuitMap
            this.setupPlayerSuitMap();

            this.determineNewTrump(); // Определяем козырь заново
            
            // Пересортировываем карты всех игроков после определения козыря
            for (const player of this.state.players) {
                this.sortPlayerHand(player.cards);
            }

            return { success: true, message: translate(this.locale, 'swap.playersSwapped', { 0: username1, 1: username2 }) };
        }

        // Если только первый игрок за столом — заменяем его на второго (нового)
        if (is1Player && !is2Player) {
            const oldPlayer = this.state.players[idx1];
            const newPlayer = {
                ...oldPlayer,
                id: id2,
                username: username2,
                chatId,
            };
            this.state.players[idx1] = newPlayer;

            // Пересобираем команды по сиденьям
            this.state.teams.team1.players = [this.state.players[0], this.state.players[2]];
            this.state.teams.team2.players = [this.state.players[1], this.state.players[3]];

            // Обновляем clubJackHolder/initialClubJackHolder если нужно
            if (this.state.clubJackHolder && this.state.clubJackHolder.id === id1) {
                this.state.clubJackHolder = newPlayer;
            }
            if (this.state.initialClubJackHolder && this.state.initialClubJackHolder.id === id1) {
                this.state.initialClubJackHolder = newPlayer;
            }

            // Пересобираем playerSuitMap
            this.setupPlayerSuitMap();
            
            this.determineNewTrump(); // Определяем козырь заново

            return { success: true, message: translate(this.locale, 'swap.playerReplaced', { 0: username1, 1: username2 }) };
        }

        // Если только второй игрок за столом — заменяем его на первого (нового)
        if (!is1Player && is2Player) {
            const oldPlayer = this.state.players[idx2];
            const newPlayer = {
                ...oldPlayer,
                id: id1,
                username: username1,
                chatId,
            };
            this.state.players[idx2] = newPlayer;

            // Пересобираем команды по сиденьям
            this.state.teams.team1.players = [this.state.players[0], this.state.players[2]];
            this.state.teams.team2.players = [this.state.players[1], this.state.players[3]];

            // Обновляем clubJackHolder/initialClubJackHolder если нужно
            if (this.state.clubJackHolder && this.state.clubJackHolder.id === id2) {
                this.state.clubJackHolder = newPlayer;
            }
            if (this.state.initialClubJackHolder && this.state.initialClubJackHolder.id === id2) {
                this.state.initialClubJackHolder = newPlayer;
            }

            // Пересобираем playerSuitMap
            this.setupPlayerSuitMap();

            this.determineNewTrump(); // Определяем козырь заново

            return { success: true, message: translate(this.locale, 'swap.playerReplaced', { 0: username2, 1: username1 }) };
        }

        // Если ни один не за столом — ничего не делаем
        return { success: false, message: translate(this.locale, 'swap.neitherPlaying') };
    }
} 
