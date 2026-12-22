import { createScene, SUIT_PATHS, isRed } from './scene.js';

const TEXT = {
  ru: {
    reactions: 'Реакции', mock: 'Подразнить', laugh: 'Расхохотаться', toss: 'Швырнуть карты', cryBaby: 'Поплакать',
    failed: 'Не удалось отправить реакцию',
    trump: 'Козырь', hand: 'Мои карты',
    myTurn: 'Ваш ход', turn: name => `Ходит ${name}`, took: name => `Взятку берёт ${name}`, iTook: 'Взятка ваша',
    waiting: n => `Игроков за столом: ${n} из 4. Остальным нужно написать /join в чате`,
    ready: 'Все за столом. Запустите /startbelka или /startwalka в чате',
    over: 'Партия окончена. Итоги в чате, реванш: /rematch',
    noTable: 'Вы не сидите за этим столом. Напишите /join в чате с ботом',
    auth: 'Откройте игру кнопкой в Telegram', offline: 'Нет связи, пробую снова', no3d: '3D здесь не работает. Играйте картами в чате'
  },
  kk: {
    reactions: 'Реакциялар', mock: 'Мазақтау', laugh: 'Қарқылдап күлу', toss: 'Карталарды лақтыру', cryBaby: 'Жылау',
    failed: 'Реакция жіберілмеді',
    trump: 'Көзір', hand: 'Менің карталарым',
    myTurn: 'Сіздің жүрісіңіз', turn: name => `Жүріс: ${name}`, took: name => `Қолды алған: ${name}`, iTook: 'Қолды сіз алдыңыз',
    waiting: n => `Үстелдегі ойыншылар: ${n} / 4. Қалғандары чатта /join жазуы керек`,
    ready: 'Барлығы жиналды. Чатта /startbelka немесе /startwalka жазыңыз',
    over: 'Ойын аяқталды. Нәтиже чатта, қайта ойнау: /rematch',
    noTable: 'Сіз бұл үстелде отырған жоқсыз. Чатта /join жазыңыз',
    auth: 'Ойынды Telegram батырмасы арқылы ашыңыз', offline: 'Байланыс жоқ, қайта қосылудамыз', no3d: '3D мұнда жұмыс істемейді. Чатта ойнаңыз'
  }
};
const POLL_MS = 1000;
const TRICK_MS = 1800;
const MESSAGE_MS = 2200;

const $ = id => document.getElementById(id);
// Telegram передаёт подписанные данные в хеше адреса, поэтому игра работает и без внешнего скрипта.
const initData = new URLSearchParams(location.hash.slice(1)).get('tgWebAppData') || '';
const telegram = () => window.Telegram?.WebApp;

let text = TEXT[navigator.language.startsWith('kk') ? 'kk' : 'ru'];
let current = null;      // последнее состояние с сервера
let trickTimer = null;   // пока идёт, на столе лежит завершённая взятка
let messageUntil = 0;
let moving = false;
let requests = 0, applied = 0;

function setStatus(value, mine = false) {
  if ($('status').textContent !== value) $('status').textContent = value;
  $('status').classList.toggle('mine', mine);
}
function flash(value) {
  setStatus(value);
  messageUntil = Date.now() + MESSAGE_MS;
  setTimeout(() => current && !trickTimer && render(current), MESSAGE_MS + 50);
}
const suitIcon = suit => `<svg viewBox="0 0 100 100" class="${isRed(suit) ? 'red' : ''}" aria-hidden="true"><path d="${SUIT_PATHS[suit]}"/></svg>`;

// ---------- Имена над белками ----------
const names = [1, 2, 3].map(() => {
  const label = document.createElement('div');
  label.className = 'name';
  label.hidden = true;
  $('names').append(label);
  return label;
});
const anchors = [];
function placeName(seat) {
  const label = names[seat - 1], anchor = anchors[seat];
  if (!anchor || label.hidden) return;
  const half = label.offsetWidth / 2;
  const x = Math.max(half + 6, Math.min(innerWidth - half - 6, anchor.x));
  label.style.transform = `translate(${x - half}px, ${anchor.y - label.offsetHeight}px)`;
}

let scene;
try {
  scene = createScene($('canvas'), {
    onCard: play,
    onReaction(seat, active) { names[seat - 1].classList.toggle('reacting', active); },
    onLabel(seat, x, y) { anchors[seat] = { x, y }; placeName(seat); }
  });
} catch (error) {
  console.error(error);
  setStatus(text.no3d);
}

const toggle = $('reaction-toggle');
const menu = $('reaction-menu');
function closeMenu() {
  menu.hidden = true;
  toggle.setAttribute('aria-expanded', 'false');
}
function showMenu() {
  menu.replaceChildren(...['mock', 'laugh', 'toss', 'cryBaby'].map(key => {
    const button = document.createElement('button');
    button.textContent = text[key];
    button.onclick = () => {
      closeMenu();
      sendReaction(key);
    };
    return button;
  }));
  menu.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
  menu.querySelector('button').focus({ preventScroll: true });
}
toggle.onclick = () => menu.hidden ? showMenu() : closeMenu();
document.addEventListener('pointerdown', event => {
  if (menu.hidden || $('reactions').contains(event.target)) return;
  closeMenu();
  if (event.target === $('canvas')) event.stopPropagation();
}, true);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !menu.hidden) { closeMenu(); toggle.focus(); }
});
async function sendReaction(kind) {
  if (toggle.disabled) return;
  toggle.disabled = true;
  try {
    const result = await request('/api/emote', { method: 'POST', body: JSON.stringify({ kind }) });
    if (result.ok) {
      scene.react(0, { kind, id: result.id });
      telegram()?.HapticFeedback?.impactOccurred('light');
    } else if (result.error !== 'cooldown') flash(text.failed);
  } catch {
    flash(text.failed);
  } finally {
    toggle.disabled = false;
  }
}

// ---------- Отрисовка состояния ----------
function statusFor(view) {
  if (view.active) return view.turn === 0 ? text.myTurn : text.turn(view.seats[view.turn].name);
  if (view.lastTrick) return text.over;
  const seated = view.seats.filter(Boolean).length;
  return seated === 4 ? text.ready : text.waiting(seated);
}

function renderHand(cards) {
  scene.setHand(cards);
  const key = cards.join();
  if ($('cards').dataset.key === key) return;
  $('cards').dataset.key = key;
  $('cards').setAttribute('aria-label', text.hand);
  $('cards').replaceChildren(...cards.map(card => {
    const button = document.createElement('button');
    button.textContent = card;
    button.onclick = () => play(card);
    button.onfocus = () => { $('cards').dataset.focus = card; };
    return button;
  }));
}

function render(view) {
  scene.setSeats(view.seats);
  scene.setTurn(view.turn);
  scene.setTable(view.table);
  renderHand(view.hand);

  $('score').hidden = !view.trump;
  if (view.trump) {
    for (const [side, first, second] of [['us', 0, 2], ['them', 1, 3]]) {
      const names = $(`${side}-name`).children;
      names[0].textContent = view.seats[first]?.name ?? '';
      names[1].textContent = view.seats[second]?.name ?? '';
      $(`${side}-eyes`).textContent = `${view[side].eyes}/${view.eyesToWin}`;
    }
    $('trump-suit').innerHTML = suitIcon(view.trump);
    $('trump-suit').setAttribute('aria-label', `${text.trump} ${view.trump}`);
  }
  names.forEach((label, i) => {
    const seat = view.seats[i + 1];
    label.hidden = !seat;
    if (!seat) return;
    const name = document.createElement('span');
    name.textContent = seat.name;
    label.replaceChildren(name);
    if (seat.suit) label.insertAdjacentHTML('beforeend', suitIcon(seat.suit));
    label.classList.toggle('turn', view.turn === i + 1);
    placeName(i + 1);
  });
  if (Date.now() >= messageUntil) setStatus(statusFor(view), view.turn === 0);
}

const trickKey = view => view.lastTrick ? view.lastTrick.cards.map(({ card }) => card).join() : '';

function apply(view) {
  text = TEXT[view.locale];
  document.documentElement.lang = view.locale;
  const finished = current && trickKey(view) && trickKey(view) !== trickKey(current);
  current = view;
  $('reactions').hidden = !view.seats[0];
  toggle.title = text.reactions;
  toggle.setAttribute('aria-label', text.reactions);
  // Ответ может прийти уже после сворачивания. Не помечаем жесты просмотренными в фоне.
  if (!document.hidden) view.seats.forEach((seat, i) => {
    if (seat?.emote) scene.react(i, seat.emote);
  });
  if (finished) {
    clearTimeout(trickTimer);
    const { cards, winner } = view.lastTrick;
    // Сначала показываем четыре карты взятки, и только потом новое состояние.
    scene.setTable(cards);
    scene.setTurn(null);
    names.forEach(label => label.classList.remove('turn'));
    renderHand(view.hand.length === 8 || !view.active ? [] : view.hand);
    setStatus(winner === 0 ? text.iTook : text.took(view.seats[winner].name), winner === 0);
    messageUntil = 0;
    trickTimer = setTimeout(endTrick, TRICK_MS);
  } else if (!trickTimer) {
    render(view);
  }
}

function endTrick() {
  if (!trickTimer) return;
  clearTimeout(trickTimer);
  trickTimer = null;
  scene.sweep(current.lastTrick.winner);
  render(current);
}

// ---------- Сеть ----------
async function request(path, options = {}) {
  const id = ++requests;
  const response = await fetch(path, { ...options, headers: { Authorization: `tma ${initData}` }, signal: AbortSignal.timeout?.(10000) });
  const data = await response.json();
  // Ответ, обогнавший более новый, не должен вернуть стол назад.
  if (data.view && id > applied) { applied = id; apply(data.view); }
  return data;
}

async function play(card) {
  if (moving || !current?.active) return;
  endTrick();
  moving = true;
  try {
    const result = await request('/api/move', { method: 'POST', body: JSON.stringify({ card }) });
    if (result.ok) {
      telegram()?.HapticFeedback?.impactOccurred('light');
    } else {
      scene.wag();
      telegram()?.HapticFeedback?.notificationOccurred('error');
      flash(result.message || text.offline);
    }
  } catch {
    flash(text.offline);
  } finally {
    moving = false;
  }
}

// shortcut: опрос раз в секунду, при сотнях одновременных столов перейти на WebSocket.
let pollTimer;
let polling = false;
async function poll() {
  clearTimeout(pollTimer);
  if (polling || document.hidden) return;
  let retry = true;
  if (!moving) {
    polling = true;
    try {
      const { error } = await request('/api/state');
      if (error === 'auth') { setStatus(text.auth); retry = false; }
      if (error === 'no_table') setStatus(text.noTable);
    } catch {
      setStatus(text.offline);
    } finally {
      polling = false;
    }
  }
  if (retry && !document.hidden) pollTimer = setTimeout(poll, POLL_MS);
}

addEventListener('load', () => {
  telegram()?.ready();
  telegram()?.expand();
  telegram()?.disableVerticalSwipes?.();
});
if (scene) {
  document.addEventListener('visibilitychange', poll);
  poll();
}
