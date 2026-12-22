import { animateSquirrel, startReaction, clearReaction } from './emotes.js';
import * as THREE from '/vendor/three.module.js';

export const SUIT_PATHS = {
  '♥': 'M50 90C20 64 8 48 8 31C8 17 19 8 30 8C39 8 46 13 50 21C54 13 61 8 70 8C81 8 92 17 92 31C92 48 80 64 50 90Z',
  '♦': 'M50 5L84 50L50 95L16 50Z',
  '♠': 'M50 6C80 33 92 47 92 61C92 74 82 81 72 81C64 81 57 77 53 70C54 81 58 89 64 95L36 95C42 89 46 81 47 70C43 77 36 81 28 81C18 81 8 74 8 61C8 47 20 33 50 6Z',
  '♣': 'M50 6A21 21 0 0 1 66 41A21 21 0 1 1 54 69C55 81 58 89 64 95L36 95C42 89 45 81 46 69A21 21 0 1 1 34 41A21 21 0 0 1 50 6Z'
};
export const isRed = suit => suit === '♥' || suit === '♦';

const RUST = { fur: 0xb76a39, light: 0xe8bd89, dark: 0x904422 };
const CHESTNUT = { fur: 0x85492e, light: 0xdcb184, dark: 0x66341e };
const HAZEL = { fur: 0x9a5d38, light: 0xe3b682, dark: 0x703b24 };
const UP = new THREE.Vector3(0, 1, 0);
const vec = (x, y, z) => new THREE.Vector3(x, y, z);
// Места по порядку хода: я, слева, напротив (партнёр), справа.
const SEATS = [vec(0, 0, 3), vec(-2.3, 0, -0.55), vec(0, 0, -2.7), vec(2.3, 0, -0.55)];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

// ---------- Карты ----------
const cardGeometry = new THREE.PlaneGeometry(1, 1.45);
const cardMaterials = new Map();

function drawSuit(ctx, suit, x, y, size) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 100, size / 100);
  ctx.fill(new Path2D(SUIT_PATHS[suit]));
  ctx.restore();
}

function canvasTexture(width, height, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext('2d'));
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function cardMaterial(card) {
  if (!cardMaterials.has(card)) {
    const map = canvasTexture(256, 371, ctx => {
      const outline = new Path2D('M26 3H230A23 23 0 0 1 253 26V345A23 23 0 0 1 230 368H26A23 23 0 0 1 3 345V26A23 23 0 0 1 26 3Z');
      ctx.fillStyle = card === 'back' ? '#503329' : '#f4ebd9';
      ctx.fill(outline);
      ctx.lineWidth = 4;
      ctx.strokeStyle = card === 'back' ? '#d1ae75' : '#c3a499';
      ctx.stroke(outline);
      if (card === 'back') {
        ctx.clip(outline);
        ctx.fillStyle = '#78513b';
        for (let y = 0; y < 8; y++) for (let x = 0; x < 6; x++) drawSuit(ctx, '♦', x * 44 + (y % 2) * 22 - 8, y * 46 + 4, 26);
        ctx.fillStyle = '#ddba81';
        ctx.beginPath();
        ctx.ellipse(128, 201, 48, 54, 0, 0, 2 * Math.PI);
        ctx.fill();
        ctx.fill(new Path2D('M113 142 Q110 100 153 108 Q155 141 113 142'));
        ctx.fillStyle = '#aa7448';
        ctx.fill(new Path2D('M67 179 Q67 125 128 125 Q189 125 189 179 Q128 194 67 179'));
        return;
      }
      const suit = card[0];
      ctx.fillStyle = isRed(suit) ? '#af3830' : '#252a28';
      ctx.font = '700 84px Georgia, "Segoe UI", sans-serif';
      ctx.letterSpacing = '-6px';
      ctx.fillText(card.slice(1), 12, 84, 101);
      drawSuit(ctx, suit, 16, 102, 62);
      drawSuit(ctx, suit, 96, 175, 140);
    });
    cardMaterials.set(card, new THREE.MeshBasicMaterial({ map, alphaTest: 0.5, side: THREE.DoubleSide }));
  }
  return cardMaterials.get(card);
}

function cardMesh(card, width) {
  const mesh = new THREE.Mesh(cardGeometry, cardMaterial(card));
  mesh.scale.setScalar(width);
  mesh.userData = { card, width, position: vec(0, 0, 0), rotation: new THREE.Euler(), scale: width };
  return mesh;
}

// Каждая карта сама доезжает до своей цели.
function approach(mesh, k) {
  const target = mesh.userData;
  mesh.position.lerp(target.position, k);
  mesh.quaternion.slerp(new THREE.Quaternion().setFromEuler(target.rotation), k);
  mesh.scale.setScalar(THREE.MathUtils.lerp(mesh.scale.x, target.scale, k));
}

// ---------- Белка ----------
// Небольшие неровности матовой глины, общая карта для всех фигурок.
const clay = canvasTexture(128, 128, ctx => {
  const pixels = ctx.createImageData(128, 128);
  for (let i = 0; i < pixels.data.length; i += 4) {
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 100 + Math.random() * 55;
    pixels.data[i + 3] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
});
clay.colorSpace = THREE.NoColorSpace;
clay.wrapS = clay.wrapT = THREE.RepeatWrapping;
clay.repeat.set(2, 1);
const furMaterial = color => new THREE.MeshStandardMaterial({
  color, roughness: 0.86, bumpMap: clay, bumpScale: 0.014
});

function ball(material, radius, x, y, z, sx = 1, sy = 1, sz = 1) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 24, 18), material);
  mesh.position.set(x, y, z);
  mesh.scale.set(sx, sy, sz);
  mesh.castShadow = true;
  return mesh;
}

function limb(material, from, to, radius) {
  const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(radius, from.distanceTo(to), 6, 14), material);
  mesh.position.lerpVectors(from, to, 0.5);
  mesh.quaternion.setFromUnitVectors(UP, to.clone().sub(from).normalize());
  mesh.castShadow = true;
  return mesh;
}

function bushyTail(material) {
  const path = new THREE.CatmullRomCurve3([
    vec(0, 0.25, -0.35), vec(0.25, 0.45, -0.95), vec(0.55, 1.3, -1.05), vec(0.75, 2.15, -0.8), vec(1.05, 2.45, -0.6), vec(1.3, 2.2, -0.55)
  ]);
  const segments = 40, ring = 17;
  const geometry = new THREE.TubeGeometry(path, segments, 1, ring - 1);
  const points = geometry.attributes.position;
  const point = new THREE.Vector3();
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const center = path.getPointAt(t);
    const radius = 0.02 + 0.47 * Math.pow(Math.sin(Math.PI * Math.pow(t, 0.8)), 0.6);
    for (let j = 0; j < ring; j++) {
      point.fromBufferAttribute(points, i * ring + j).sub(center).multiplyScalar(radius).add(center);
      points.setXYZ(i * ring + j, point.x, point.y, point.z);
    }
  }
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true;
  return mesh;
}

function squirrel(palette, seat) {
  const coat = furMaterial(palette.fur), pale = furMaterial(palette.light);
  const inner = furMaterial(0x9c5840);
  const espresso = new THREE.MeshStandardMaterial({ color: 0x23170f, roughness: 0.29 });
  const root = new THREE.Group();
  const tail = new THREE.Group();
  tail.add(bushyTail(furMaterial(palette.dark)));
  tail.scale.set(seat === 1 ? -0.82 : 0.82, 0.79, 0.75);

  const torso = new THREE.Group();
  const body = new THREE.Group();
  body.add(ball(coat, 0.57, 0, 0.68, 0, 1, 1.15, 0.9),
    ball(pale, 0.42, 0, 0.63, 0.24, 1, 1.1, 0.78));
  const head = new THREE.Group();
  head.position.set(0, 1.72, 0.08);
  head.rotation.x = -0.57;
  const eyes = new THREE.Group();
  eyes.position.y = 0.035;
  head.add(ball(coat, 0.7, 0, 0, 0, 1.04, 0.98, 0.96), eyes);
  for (const side of [-1, 1]) {
    const ear = new THREE.Group();
    ear.position.set(side * 0.44, 0.54, -0.085);
    ear.rotation.z = -side * 0.29;
    ear.add(ball(coat, 0.2, 0, 0, 0, 1, 1.74, 0.74),
      ball(inner, 0.117, 0, 0.012, 0.103, 1, 1.92, 0.6));
    head.add(ear);
    // Отдельные объёмные детали мордочки, прищур меняет только глаза.
    eyes.add(ball(espresso, 0.086, side * 0.307, 0, 0.595, 1, 1.17, 0.88));
    head.add(ball(pale, 0.23, side * 0.128, -0.206, 0.539, 1.06, 0.87, 0.91));
    root.add(ball(pale, 0.22, side * 0.34, 0.22, 0.29, 1, 0.86, 1.28));
  }
  head.add(ball(espresso, 0.092, 0, -0.094, 0.731, 1.17, 0.79, 0.81));
  const fan = new THREE.Group();
  const grip = new THREE.Group();
  const palm = ball(coat, 0.154, 0, 0, 0);
  grip.add(palm, fan);
  torso.add(body, head, grip);
  root.add(tail, torso);
  const mouth = ball(espresso, 0.16, 0, -0.31, 0.729, 1, 1, 0.37);
  mouth.visible = false;
  const tongue = ball(furMaterial(0xe38270), 0.093, 0, -0.075, 0.13, 1, 0.55, 0.55);
  const teeth = ball(furMaterial(0xffefce), 0.134, 0, 0.063, 0.133, 1, 0.32, 0.43);
  mouth.add(tongue, teeth);
  const brows = [-1, 1].map(side => ball(espresso, 0.125, side * 0.29, 0.22, 0.585, 1, 0.26, 0.32));
  brows.forEach(brow => { brow.visible = false; });
  head.add(mouth, ...brows);
  const arm = (side, hand) => {
    const upper = ball(coat, 1, 0, 0, 0, 0.167, 0.35, 0.167);
    const lower = ball(coat, 1, 0, 0, 0, 0.14, 0.345, 0.14);
    torso.add(upper, lower);
    return { side, hand, upper, lower, shoulder: vec(0.45 * side, 1.04, 0.28),
      axis: vec(0, 0, 0), elbow: vec(0, 0, 0), pole: vec(0, 0, 0) };
  };
  const wrist = new THREE.Group();
  const pawTone = furMaterial(palette.light);
  const index = new THREE.Group();
  index.position.set(-0.075, 0.085, 0.09);
  index.add(limb(pawTone, vec(0, 0, 0), vec(0, 0, 0.15), 0.053));
  index.rotation.y = Math.PI / 2;
  const relaxed = new THREE.Group();
  relaxed.add(ball(coat, 0.153, 0, 0, 0), index,
    ball(pawTone, 0.078, 0.116, 0.083, -0.03, 0.92, 1, 1.4));
  for (const y of [-0.085, -0.028, 0.029]) relaxed.add(ball(pawTone, 0.055, 0, y, 0.102, 1.8, 0.85, 1));
  const folded = relaxed.clone();
  folded.scale.x = -1;
  folded.visible = false;
  grip.add(folded);
  const fist = new THREE.Group();
  fist.add(ball(coat, 0.14, -0.075, -0.077, 0, 0.87, 0.73, 1.28));
  // Пальцы охватывают горизонтальную ось кисти. Большой палец со стороны подбородка.
  for (let i = 0; i < 4; i++) {
    const finger = new THREE.Mesh(new THREE.TorusGeometry(0.117 - i * 0.006, 0.044, 10, 24, 4.85), pawTone);
    finger.position.set(0, 0.038, -0.118 + i * 0.078);
    finger.rotation.z = -0.33;
    fist.add(finger);
  }
  fist.add(limb(pawTone, vec(-0.026, -0.089, -0.148), vec(0.113, -0.01, -0.148), 0.053));
  fist.visible = false;
  wrist.add(relaxed, fist);
  torso.add(wrist);
  const right = arm(-1, wrist), left = arm(1, grip);
  const deck = new THREE.Group();
  root.add(deck);
  root.userData = { tail, torso, body, head, eyes, fan, count: 0, mouth, tongue, teeth, brows,
    right, left, wrist, index, relaxed, fist, palm, folded, deck, back: cardMaterial('back'), cardGeometry,
    pitch: -0.57, reaction: null, lastEvent: 0 };
  return root;
}

function setFan(fan, count) {
  // Веер крепится к левой лапе. При смене числа карт хват остаётся на краю.
  while (fan.children.length > count) fan.remove(fan.children.at(-1));
  while (fan.children.length < count) fan.add(new THREE.Mesh(cardGeometry, cardMaterial('back')));
  fan.children.forEach((card, i) => {
    const offset = i - (count - 1) / 2;
    card.scale.setScalar(0.37);
    card.position.set((i - count + 1) * 0.105, 0.19 - offset * offset * 0.004, i * 0.007);
    card.rotation.z = -offset * 0.105;
  });
}

// Плюшевые лапки с подушечками.
function paw(raised) {
  const coat = furMaterial(RUST.fur), cream = furMaterial(RUST.light);
  const pads = furMaterial(0xa46650);
  const root = new THREE.Group();
  root.add(limb(coat, vec(0, -2.6, 0), vec(0, -0.38, 0), 0.32),
    ball(cream, 0.42, 0, 0, 0, 1, 0.9, 0.65));
  if (raised) root.add(ball(pads, 0.19, 0, -0.04, 0.25, 1, 0.85, 0.3));
  for (const x of [-0.25, 0, 0.25]) {
    const y = x ? 0.22 : 0.3;
    root.add(ball(cream, 0.165, x, y, 0.045));
    if (raised) root.add(ball(pads, 0.085, x, y, 0.2, 1, 1, 0.5));
  }
  return root;
}

// ---------- Поляна ----------
function stumpTop() {
  return canvasTexture(512, 512, ctx => {
    ctx.fillStyle = '#975b36';
    ctx.fillRect(0, 0, 512, 512);
    for (let r = 250; r > 6; r -= 24) {
      ctx.beginPath();
      for (let a = 0; a <= 96; a++) {
        const angle = a / 96 * Math.PI * 2;
        const wobble = r + Math.sin(angle * 3 + r * 0.02) * 4 + Math.sin(angle * 7) * 1.5;
        ctx.lineTo(262 + Math.cos(angle) * wobble, 250 + Math.sin(angle) * wobble);
      }
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(60, 24, 14, .23)';
      ctx.stroke();
    }
  });
}

function clearing(scene) {
  const grass = new THREE.Mesh(new THREE.CircleGeometry(40, 40), furMaterial(0x344939));
  grass.rotation.x = -Math.PI / 2;
  grass.position.y = -1.35;
  grass.receiveShadow = true;

  const bark = furMaterial(0x492c21);
  const wood = new THREE.MeshStandardMaterial({ map: stumpTop(), roughness: 0.9 });
  const stump = new THREE.Mesh(new THREE.CylinderGeometry(1.9, 2, 1.35, 96), [bark, wood, bark]);
  stump.position.y = -0.675;
  stump.castShadow = stump.receiveShadow = true;
  const rim = new THREE.Mesh(new THREE.TorusGeometry(1.84, 0.062, 10, 96), furMaterial(0xad7442));
  rim.rotation.x = -Math.PI / 2;
  rim.position.y = -0.015;
  const desk = new THREE.Group();
  desk.position.z = 1.9;
  desk.scale.z = 2;
  desk.add(stump, rim);
  scene.add(grass, desk);

  const greens = [0x253d34, 0x334e3c, 0x41553d, 0x263e32].map(furMaterial);
  for (let i = 0; i < 32; i++) {
    const a = i * Math.PI / 16;
    const x = Math.cos(a) * (6.4 + Math.sin(i * 7) * 0.48);
    const z = Math.sin(a) * 7.4 - 0.8;
    const size = 1.18 + 0.35 * Math.sin(i * 13);
    const bush = ball(greens[i % 4], size, x, -1.15, z, 1.1, 0.92, 1.2);
    bush.castShadow = false;
    scene.add(bush);
  }
  return { desk, stump };
}

function sunlight(scene) {
  scene.add(new THREE.HemisphereLight(0xfff1dd, 0xc79c82, 1.25));
  const sun = new THREE.DirectionalLight(0xffebce, 2.05);
  sun.position.set(-5, 9, 5);
  const rim = new THREE.DirectionalLight(0xffdab0, 1.35);
  rim.position.set(4, 3, -5);
  scene.add(sun, rim);
  return sun;
}

// ---------- Сцена ----------
export function createScene(canvas, { onCard, onLabel, onReaction }) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.autoClear = false;

  const world = new THREE.Scene();
  world.background = new THREE.Color(0x192820);
  world.fog = new THREE.Fog(0x192820, 13.5, 20);
  const camera = new THREE.OrthographicCamera(-4, 4, 4, -4, 0.1, 60);
  const { desk, stump } = clearing(world);
  const sun = sunlight(world);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -5, right: 5, top: 5, bottom: -5 });
  sun.shadow.bias = -0.002;

  // Своя белка видна только во время реакции, поверх поля, рядом с кнопкой.
  const preview = new THREE.Scene();
  const previewCamera = new THREE.OrthographicCamera(0, 1, 1, 0, 0.1, 1000);
  previewCamera.position.z = 500;
  sunlight(preview);
  const self = squirrel(RUST, 0);
  self.rotation.x = 0.42;
  self.visible = false;
  preview.add(self);
  const rivals = [self, ...[1, 2, 3].map(seat => {
    const animal = squirrel([null, CHESTNUT, RUST, HAZEL][seat], seat);
    // Нижние углы крайних карт веера должны оставаться выше кромки спила.
    animal.position.copy(SEATS[seat]).setY(-0.62);
    // Пенёк движется вместе с местом игрока при изменении ширины экрана.
    const stool = stump.clone();
    const ground = -1.35 - animal.position.y;
    const seatTop = 0.06;
    stool.scale.set(0.41, (seatTop - ground) / 1.35, 0.41);
    stool.position.y = (seatTop + ground) / 2;
    animal.add(stool);
    animal.rotation.y = -Math.sign(animal.position.x) * 0.48;
    animal.visible = false;
    world.add(animal);
    return animal;
  })];

  // Рука рисуется вторым проходом поверх стола, со своей камерой, чтобы размер карт не зависел от вида на поляну.
  const handScene = new THREE.Scene();
  const handCamera = new THREE.PerspectiveCamera(40, 1, 0.1, 20);
  handCamera.position.z = 7;
  sunlight(handScene);
  const leftPaw = paw(false), rightPaw = paw(false), wagPaw = paw(true);
  leftPaw.scale.x = -1;
  leftPaw.userData.home = vec(0, 0, 0);
  rightPaw.userData.home = vec(0, 0, 0);
  wagPaw.visible = false;
  handScene.add(leftPaw, rightPaw, wagPaw);

  const hand = new Map();
  const table = new Map();
  const leaving = new Set();
  let view = { width: 1, height: 1 };
  let hovered = null;
  let turn = null;
  let wagStart = -Infinity;
  let now = 0;

  function layoutHand() {
    const cards = [...hand.values()];
    const cardWidth = Math.min(0.82, view.width * 0.235);
    leftPaw.visible = rightPaw.visible = cards.length > 0;
    const step = Math.min(cardWidth * 0.72, (view.width * 0.95 - cardWidth) / Math.max(cards.length - 1, 1));
    cards.forEach((mesh, i) => {
      const offset = i - (cards.length - 1) / 2;
      const lift = mesh.userData.card === hovered ? cardWidth * 0.32 : 0;
      mesh.userData.position.set(offset * step, -view.height / 2 + cardWidth * 0.86 - offset * offset * cardWidth * 0.012 + lift, i * 0.012);
      mesh.userData.rotation.set(0, 0, -offset * 0.035);
      mesh.userData.scale = cardWidth;
    });
    const size = cardWidth * 0.62;
    const spread = Math.max(cardWidth * 0.8, Math.min(view.width * 0.4, step * (cards.length - 1) / 2));
    leftPaw.userData.home = vec(-spread * 0.8, -view.height / 2 + size * 0.15, 0.35);
    rightPaw.userData.home = vec(spread * 0.8, -view.height / 2 + size * 0.15, 0.35);
    for (const item of [leftPaw, rightPaw]) item.scale.set(Math.sign(item.scale.x) * size, size, size);
    leftPaw.rotation.z = -0.3;
    rightPaw.rotation.z = 0.3;
    wagPaw.scale.setScalar(Math.min(1.05, view.width * 0.3));
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    const aspect = width / height;
    const hud = document.getElementById('hud');
    const split = getComputedStyle(hud).display === 'flex';
    const inset = parseFloat(getComputedStyle(hud).paddingTop);
    const top = (split ? inset : hud.offsetHeight) + (height <= 540 ? 25 : 32);
    const bottom = Math.min(height * 0.26, width * 0.38);
    previewCamera.right = width;
    previewCamera.top = height;
    previewCamera.updateProjectionMatrix();
    const size = Math.min(62, width * 0.125, height * 0.095);
    self.position.set(56 + size, bottom + 12, 0);
    self.scale.setScalar(size);
    const available = Math.max(1, height - top - bottom);
    const unit = Math.min(width / 6.45, available / 5.05);
    // На широких экранах раздвигаем боковые места и расширяем стол.
    const halfWidth = width / (2 * unit);
    const side = Math.min(3.55, halfWidth - 0.86);
    desk.scale.x = (side - 0.13) / 1.9;
    for (const seat of [1, 3]) {
      SEATS[seat].x = seat === 1 ? -side : side;
      SEATS[seat].z = -1.05;
      rivals[seat].position.x = SEATS[seat].x;
      rivals[seat].position.z = SEATS[seat].z;
    }
    const spare = Math.max(0, available - 5.05 * unit);
    camera.left = -width / (2 * unit);
    camera.right = -camera.left;
    camera.top = 3.36 + (top + spare * 0.42) / unit;
    camera.bottom = camera.top - height / unit;
    camera.position.set(0, 8, 9);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    handCamera.aspect = aspect;
    handCamera.updateProjectionMatrix();
    const visible = 2 * handCamera.position.z * Math.tan(THREE.MathUtils.degToRad(handCamera.fov / 2));
    view = { width: visible * aspect, height: visible };
    layoutHand();
    rivals.forEach((animal, seat) => {
      if (!seat) return;
      const point = SEATS[seat].clone().setY(2.08).project(camera);
      const x = (point.x + 1) / 2 * width;
      const y = (1 - point.y) / 2 * height;
      const gap = height <= 540 ? 26 : 32;
      const shift = seat !== 2 && 1.43 * unit < gap ? Math.sign(point.x) * 70 : 0;
      onLabel(seat, x + shift, y);
    });
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  observer.observe(document.getElementById('hud'));
  resize();

  // ---------- Ввод ----------
  const raycaster = new THREE.Raycaster();
  function cardAt(event) {
    const box = canvas.getBoundingClientRect();
    const pointer = new THREE.Vector2((event.clientX - box.left) / box.width * 2 - 1, 1 - (event.clientY - box.top) / box.height * 2);
    raycaster.setFromCamera(pointer, handCamera);
    return raycaster.intersectObjects([...hand.values()])[0]?.object.userData.card ?? null;
  }
  function hover(card) {
    if (hovered === card) return;
    hovered = card;
    canvas.style.cursor = card ? 'pointer' : '';
    layoutHand();
  }
  // Палец можно вести по вееру: играет та карта, на которой его отпустили.
  let pressed = null;
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button) return;
    const card = cardAt(event);
    pressed = card ? event.pointerId : null;
    hover(card);
  });
  canvas.addEventListener('pointermove', event => event.isPrimary && hover(cardAt(event)));
  canvas.addEventListener('pointerup', event => {
    if (!event.isPrimary || event.button || pressed !== event.pointerId) return;
    pressed = null;
    const card = cardAt(event);
    if (event.pointerType !== 'mouse') hover(null);
    if (card) onCard(card);
  });
  for (const type of ['pointerleave', 'pointercancel']) canvas.addEventListener(type, () => {
    pressed = null;
    hover(null);
  });

  // ---------- Анимация ----------
  function animateWag() {
    const t = now - wagStart;
    const duration = 1.1;
    wagPaw.visible = t < duration;
    const raised = wagPaw.visible ? THREE.MathUtils.smoothstep(t, 0, 0.22) * (1 - THREE.MathUtils.smoothstep(t, duration - 0.3, duration)) : 0;
    const size = wagPaw.scale.x;
    const top = Math.min(-view.height / 2 + size * 1.65, 0);
    wagPaw.position.set(Math.min(view.width * 0.29, 1.6), THREE.MathUtils.lerp(-view.height / 2 - size * 1.2, top, raised), 1.2);
    // Качаем от запястья: сначала поднять, потом «ай-яй-яй».
    wagPaw.rotation.z = Math.sin(Math.max(t - 0.2, 0) * 10) * (reducedMotion ? 0 : 0.24) * raised;
    rightPaw.position.copy(rightPaw.userData.home).y -= raised * 2;
    leftPaw.position.copy(leftPaw.userData.home);
  }

  const timer = new THREE.Timer();
  renderer.setAnimationLoop(time => {
    timer.update(time);
    const delta = Math.min(timer.getDelta(), 0.1);
    now += delta;
    const k = reducedMotion ? 1 : 1 - Math.exp(-delta * 10);
    for (const mesh of [...hand.values(), ...table.values(), ...leaving]) approach(mesh, k);
    for (const mesh of leaving) {
      if (mesh.scale.x < 0.12) { mesh.removeFromParent(); leaving.delete(mesh); }
    }
    rivals.forEach((animal, seat) => {
      if (!animal.visible) return;
      const finished = animateSquirrel(animal, seat, now, delta, turn === seat, reducedMotion);
      if (finished) {
        if (seat) onReaction(seat, false);
        else self.visible = false;
      }
    });
    animateWag();
    renderer.clear();
    renderer.render(world, camera);
    renderer.clearDepth();
    renderer.render(handScene, handCamera);
    if (self.visible) {
      renderer.clearDepth();
      renderer.render(preview, previewCamera);
    }
  });

  return {
    react(seat, event) {
      const animal = rivals[seat];
      if (!startReaction(animal, event, now)) return;
      if (seat) onReaction(seat, true);
      else self.visible = true;
    },
    setSeats(seats) {
      rivals.forEach((animal, seat) => {
        if (!seat) return;
        const count = seats[seat]?.cards ?? 0;
        if (!seats[seat] && animal.visible) {
          clearReaction(animal);
          onReaction(seat, false);
        }
        animal.visible = !!seats[seat];
        if (animal.userData.count !== count) {
          animal.userData.count = count;
          setFan(animal.userData.fan, count);
        }
      });
    },
    setTurn(seat) { turn = seat; },
    setHand(cards) {
      const old = new Map(hand);
      hand.clear();
      // Порядок в Map задаёт порядок в веере.
      cards.forEach((card, i) => {
        let mesh = old.get(card);
        if (!mesh) {
          mesh = cardMesh(card, 0.5);
          mesh.position.set((i - cards.length / 2) * 0.2, -view.height, 0);
          handScene.add(mesh);
        }
        old.delete(card);
        hand.set(card, mesh);
      });
      old.forEach(mesh => mesh.removeFromParent());
      if (!hand.has(hovered)) hovered = null;
      layoutHand();
    },
    setTable(cards) {
      const wanted = new Set(cards.map(({ card }) => card));
      table.forEach((mesh, card) => {
        if (!wanted.has(card)) { mesh.removeFromParent(); table.delete(card); }
      });
      cards.forEach(({ seat, card }, i) => {
        if (table.has(card)) return;
        const mesh = cardMesh(card, 0.5);
        const from = SEATS[seat];
        mesh.position.copy(from).multiplyScalar(0.72).setY(seat ? 0.35 : 1.2);
        mesh.userData.position.set(Math.sign(from.x) * 1.22, 0.045 + i * 0.012, [1.75, 0.6, -0.45, 0.6][seat]);
        mesh.userData.rotation.set(-Math.PI / 2, 0, [0.05, 0.12, -0.06, -0.1][seat]);
        mesh.userData.scale = 1.1;
        world.add(mesh);
        table.set(card, mesh);
      });
    },
    sweep(seat) {
      table.forEach(mesh => {
        mesh.userData.position.copy(SEATS[seat]).multiplyScalar(0.8).setY(0.3);
        mesh.userData.scale = 0.1;
        leaving.add(mesh);
      });
      table.clear();
    },
    wag() { wagStart = now; }
  };
}
