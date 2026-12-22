import * as THREE from '/vendor/three.module.js';

const { smoothstep: smooth, lerp, clamp } = THREE.MathUtils;
const up = new THREE.Vector3(0, 1, 0);
const duration = { mock: 2, laugh: 2.6, toss: 1.75, cryBaby: 2.5 };
const release = 0.36;
const exitTime = 0.16;

// Один исполнитель на место. Повторные сетевые снимки не перезапускают жест.
// При смене жеста старая поза уходит в нейтральную за 160 мс, очередь не растёт.
export function startReaction(animal, event, now) {
  const rig = animal.userData;
  if (!Object.hasOwn(duration, event.kind) || event.id <= rig.lastEvent) return false;
  rig.lastEvent = event.id;
  if (rig.reaction) {
    rig.reaction.exit ??= now;
    rig.reaction.next = event.kind;
  } else {
    rig.reaction = { kind: event.kind, start: now };
  }
  return true;
}

export function clearReaction(animal) {
  const rig = animal.userData;
  rig.reaction = null;
  rig.deck.visible = false;
  rig.lastEvent = 0;
  pose(rig, 0, 0, 0, '', 0, 0, true);
}

// Две равные секции длиной 0.51. Локоть выбирается на окружности пересечения
// двух сфер. Ограничиваем досягаемость, не меняя длину или толщину лапы.
function solve(arm, x, y, z) {
  const { shoulder, hand, axis, pole, elbow, side, upper, lower } = arm;
  axis.set(x, y, z).sub(shoulder);
  const distance = clamp(axis.length(), 0.32, 1.005);
  axis.normalize();
  hand.position.copy(shoulder).addScaledVector(axis, distance);
  pole.set(side, -0.52, 0.12);
  pole.addScaledVector(axis, -axis.dot(pole)).normalize();
  elbow.copy(shoulder).addScaledVector(axis, distance / 2)
    .addScaledVector(pole, Math.sqrt(0.51 ** 2 - distance ** 2 / 4));
  upper.position.lerpVectors(shoulder, elbow, 0.5);
  lower.position.lerpVectors(elbow, hand.position, 0.5);
  upper.quaternion.setFromUnitVectors(up, axis.subVectors(elbow, shoulder).normalize());
  lower.quaternion.setFromUnitVectors(up, axis.subVectors(hand.position, elbow).normalize());
}

function face(rig, kind, w, beat, blink) {
  const { eyes, mouth, teeth, tongue, brows } = rig;
  const laugh = kind === 'laugh', mock = kind === 'mock', angry = kind === 'toss';
  const cry = kind === 'cryBaby';
  const squint = cry ? 0.9 : laugh ? 0.85 : mock ? 0.22 : 0.37;
  // Веки сжимаются вокруг центра каждого глаза. Расстояние между глазами постоянно.
  for (const eye of eyes.children) {
    const wink = mock && eye.position.x > 0 ? 0.27 : 0;
    eye.scale.y = 1.17 * lerp(1 - blink, 1 - squint - wink, w);
    eye.scale.x = 1 + (laugh ? 0.16 : 0) * w;
    eye.rotation.z = Math.sign(eye.position.x) * (cry ? 0.34 : laugh ? -0.29 : angry ? 0.23 : 0) * w;
  }
  mouth.visible = w > 0.02;
  mouth.position.set(mock ? 0.056 * w : 0, -0.303, 0.707);
  const opening = cry ? 0.68 + beat * 0.2 : laugh ? 0.87 + beat * 0.14 : angry ? 0.4 : 0.29;
  mouth.scale.set(1 + (cry ? -0.22 : 0.22) * w, Math.max(0.01, w * opening), 0.37);
  mouth.rotation.z = mock ? 0.32 * w : 0;
  tongue.visible = (laugh || cry) && mouth.visible;
  teeth.visible = !cry;
  teeth.position.y = angry ? 0 : 0.061;
  teeth.scale.y = angry ? 0.6 : 0.31;
  for (const brow of brows) {
    const side = Math.sign(brow.position.x);
    brow.visible = w > 0.03;
    const y = angry ? 0.17 : mock ? 0.25 - side * 0.063 : 0.25 + beat * 0.022;
    // Опора на поверхность эллипсоида головы, даже у поднятой брови.
    const z = 0.672 * Math.sqrt(1 - (0.29 / 0.728) ** 2 - (y / 0.686) ** 2);
    brow.position.set(side * 0.29, y, z + 0.012);
    brow.rotation.set(0, side * 0.39, side * (cry ? -0.56 : angry ? 0.46 : -0.22));
    brow.scale.x = w;
  }
}

// Точки касания следуют за наклоном головы. Лапки идут в противофазе,
// сначала огибают щёки и только потом касаются внешних уголков глаз.
function rubEyes(rig, t, w, rest, motion) {
  const lift = smooth(w, 0.18, 1);
  const phase = clamp((t - 0.16) / 0.63, 0, 1) * Math.PI * 10;
  const rub = Math.sin(phase) * motion;
  const reach = Math.sin(lift * Math.PI);
  for (const arm of [rig.left, rig.right]) {
    const { side, hand, axis } = arm;
    const stroke = side * rub;
    const tip = axis.set(side * (0.378 + 0.074 * stroke), -0.045 + 0.05 * stroke, 0.778 - 0.036 * stroke)
      .applyQuaternion(rig.head.quaternion).add(rig.head.position);
    solve(arm, lerp(side * rest, tip.x, lift) + side * 0.16 * reach,
      lerp(1.025, tip.y, lift), lerp(side > 0 ? 0.85 : 0.81, tip.z, lift) + 0.1 * reach);
    hand.rotation.set(-0.25 * lift, -side * 0.74 * lift, side * (0.46 + stroke * 0.29) * lift);
  }
  rig.palm.visible = lift < 0.12;
  rig.folded.visible = !rig.palm.visible;
  const tuck = smooth(w, 0, 0.3);
  rig.fan.visible = rig.count > 0 && tuck < 1;
  rig.fan.scale.setScalar(1 - 0.98 * tuck);
}

// Все трансформации задаются заново из базовой позы. Дыхание, ход и моргание
// имеют вес только в той части позы, которую не занимает реакция.
function pose(rig, seat, idle, active, kind, t, w, reduced) {
  const { torso, head, body, tail, wrist, index, fan, left, right, relaxed, fist } = rig;
  const mock = kind === 'mock', laugh = kind === 'laugh', toss = kind === 'toss';
  const cry = kind === 'cryBaby';
  const motion = reduced ? 0 : 1;
  const beat = Math.sin(t * Math.PI * 16) * motion;
  const stroke = smooth(t, 0.22, release);
  const settle = smooth(t, 0.46, 0.72);
  const burst = smooth(t, 0.1, 0.28) * (1 - smooth(t, 0.7, 0.88));
  const nod = Math.sin((t - 0.19) * Math.PI * 8) * motion;
  const sob = beat * burst;
  const lean = cry ? 0.1 + 0.031 * sob : laugh ? -0.055 + burst * (0.148 + beat * 0.028)
    : toss ? 0.094 - 0.18 * stroke + 0.13 * settle : -0.026;
  const bob = cry ? 0.042 * sob : laugh ? 0.045 * beat * burst : toss ? -0.048 + 0.097 * stroke - 0.06 * settle : 0;
  torso.rotation.x = lean * w;
  torso.position.y = bob * w;
  body.scale.y = 1 + Math.sin(idle * 2.2) * 0.012 * (1 - w);
  tail.rotation.z = Math.sin(idle * 1.3) * 0.055 + w * (toss ? 0.16 * (stroke - settle) : 0.034 * beat);
  const pitch = cry ? 0.36 + 0.05 * sob : laugh ? -0.21 + nod * 0.16 : toss ? 0.13 - 0.33 * stroke + 0.28 * settle : -0.14;
  const roll = cry ? 0.07 * nod : laugh ? beat * 0.075 : mock ? 0.13 : -0.075;
  const sway = Math.sin(idle * 0.9) * 0.02 + active * Math.sin(idle * 2) * 0.025;
  head.rotation.set(lerp(rig.pitch, -0.57 + pitch, w), (cry ? 0 : mock ? -0.23 : -0.08) * w, lerp(sway, roll, w));
  const blink = 0.91 * Math.max(0, 1 - Math.abs(idle % 4.3 - 4.17) / 0.11);
  face(rig, kind, w, beat, blink);

  // Хват остаётся у нижнего угла карты при любом количестве карт.
  if (!kind && rig.restCount === rig.count) return;
  rig.restCount = kind ? undefined : rig.count;
  const spread = Math.max(0, rig.count - 1) * 0.0525;
  const rest = rig.count ? 0.12 + spread : 0.43;
  left.hand.rotation.set(0, 0, 0);
  rig.palm.visible = true;
  rig.folded.visible = false;
  fan.position.set(-0.11, -0.016, 0.116);
  fan.rotation.set(-0.34, 0, -0.16 * w);
  fan.scale.setScalar(1 - (toss ? 0.98 : 0.21) * w);
  fan.visible = rig.count > 0 && (!toss || w < 0.96);
  if (cry) {
    rubEyes(rig, t, w, rest, motion);
    return;
  }
  solve(left, lerp(rest, 0.56, w), 1.025 + 0.04 * w, 0.85);

  let x = -rest, y = 1.025, z = 0.81;
  let rx = 0, ry = 0, rz = 0;
  if (mock) {
    // Подъём 320 мс, четыре движения у подбородка, возврат 420 мс.
    const phase = clamp((t - 0.16) / 0.63, 0, 1);
    const reach = (1 - Math.cos(phase * Math.PI * 8)) * (reduced ? 0.028 : 0.133);
    x = -0.374 - 0.55 * reach;
    y = 1.606;
    z = 0.934 + 0.82 * reach;
    ry = -0.54;
    rz = -0.14;
  } else if (laugh) {
    // Указываем вниз на стол. Локоть остаётся снаружи веера.
    const jab = burst * (0.5 + 0.5 * nod);
    x = -0.53 + (seat === 1 ? 0.18 : -0.06) * jab;
    y = 1.17 - 0.11 * jab;
    z = 0.92 + jab * 0.34;
    rx = 0.34 + 0.18 * jab;
    ry = seat === 1 ? 0.46 : seat === 3 ? -0.26 : 0.16;
  } else if (toss) {
    const follow = smooth(t, release, 0.47);
    x = -0.765 + 0.127 * stroke - 0.17 * follow;
    y = 0.936 + 0.702 * stroke + 0.146 * follow - 0.754 * settle;
    z = 0.64 + 0.416 * stroke - 0.27 * follow - 0.23 * settle;
    rx = 0.21 - 0.69 * stroke - 0.45 * follow + 0.9 * settle;
    rz = -0.84 * settle;
  }
  // Выводим кисть вбок перед подъёмом, обходя щёку и кромку веера.
  solve(right, lerp(-rest, x, w) - 0.145 * Math.sin(w * Math.PI),
    lerp(1.025, y, w), lerp(0.81, z, w));
  wrist.rotation.set(rx * w, ry * w, rz * w);
  index.rotation.y = Math.PI / 2 * (laugh ? 1 - w : 1);
  const curl = mock ? smooth(w, 0.15, 0.8) : 0;
  relaxed.visible = curl < 1;
  relaxed.scale.setScalar(1 - curl * 0.45);
  fist.visible = curl > 0;
  fist.scale.setScalar(curl);
}

// Косметическая колода живёт только в локальных координатах персонажа.
// Один материал и восемь мешей переиспользуются при всех следующих бросках.
function scatter(rig, seat, t, w, reduced, reaction) {
  const { deck, wrist, torso } = rig;
  if (!deck.children.length) {
    const material = rig.back.clone();
    material.transparent = true;
    material.depthWrite = false;
    material.alphaTest = 0.01;
    for (let i = 0; i < 8; i++) {
      const card = new THREE.Mesh(rig.cardGeometry, material);
      card.scale.setScalar(0.36);
      deck.add(card);
    }
  }
  const flight = clamp((t - release) / 0.56, 0, 1);
  deck.visible = w > 0.04 && flight < 1;
  if (!deck.visible) return;
  // Снимок кисти строго в момент выпуска, независимо от частоты кадров.
  if (!reaction.released) {
    deck.position.copy(wrist.position).applyQuaternion(torso.quaternion).add(torso.position);
    deck.quaternion.multiplyQuaternions(torso.quaternion, wrist.quaternion);
    deck.userData.inverse ??= new THREE.Quaternion();
    deck.userData.inverse.copy(deck.quaternion).invert();
    reaction.released = t >= release;
  }
  deck.children[0].material.opacity = smooth(w, 0.3, 0.92) * (1 - smooth(flight, 0.52, 0.9));
  const drift = seat === 1 ? 1.7 : seat === 3 ? 0.04 : 0.95;
  const u = flight * (reduced ? 0.44 : 1);
  for (let i = 0; i < deck.children.length; i++) {
    const card = deck.children[i];
    const spread = (i - 3.5) / 3.5;
    const spin = reduced ? u : u * (8 + i);
    // Сначала разлетаются вверх и вперёд, затухают над столом до падения.
    const dx = u * (drift + spread * 2.35 + 0.15 * Math.sin(flight * 13 + i));
    const dy = u * (7.9 + Math.sin(i * 2) - 9.5 * flight);
    const dz = u * (2.15 + 0.55 * Math.cos(i));
    card.position.set(dx, dy, dz).applyQuaternion(deck.userData.inverse);
    card.position.x += spread * 0.105;
    card.position.y += 0.17;
    card.position.z += 0.085 + i * 0.009;
    card.rotation.set(spin * 0.67, 0.57 * Math.sin(spin), spread * (spin - 0.28));
  }
}

export function animateSquirrel(animal, seat, now, delta, active, reduced) {
  const rig = animal.userData;
  const idle = reduced ? 0 : now + seat * 1.7;
  rig.pitch = lerp(rig.pitch, -0.57 + active * 0.1, reduced ? 1 : 1 - Math.exp(-delta * 10));
  const action = rig.reaction;
  if (!action) {
    pose(rig, seat, idle, active, '', 0, 0, reduced);
    return false;
  }
  const { kind, start, exit } = action;
  const t = clamp(((exit ?? now) - start) / duration[kind], 0, 1);
  const fade = exit === undefined ? 1 : 1 - smooth(now - exit, 0, exitTime);
  const w = smooth(t, 0, 0.16) * (1 - smooth(t, 0.79, 1)) * fade;
  if (kind === 'toss' && t >= release && !action.released && fade === 1) {
    pose(rig, seat, idle, active, kind, release, 1, reduced);
    scatter(rig, seat, release, 1, reduced, action);
  }
  pose(rig, seat, idle, active, kind, t, w, reduced);
  if (kind === 'toss') scatter(rig, seat, t, w, reduced, action);
  if (t < 1 && fade > 0) return false;
  rig.deck.visible = false;
  rig.reaction = action.next ? { kind: action.next, start: now } : null;
  return !rig.reaction;
}
