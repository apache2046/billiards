'use strict';

// Runs the real js/app in Node: a stub page, a clock that only moves when a
// test moves it, and the real renderer class without its GPU.  Everything a
// player can do except look at the picture can be played out here.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
let clock = 1000, pendingFrame = null, timers = [], serial = 1;
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });
globalThis.setTimeout = (run, ms = 0) => { timers.push({ id: serial, at: clock + ms, run }); return serial++; };
globalThis.clearTimeout = (id) => { timers = timers.filter((timer) => timer.id !== id); };
globalThis.requestAnimationFrame = (run) => { pendingFrame = run; return 1; };
const stored = new Map();
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (name) => stored.get(name) ?? null, setItem: (name, text) => stored.set(name, String(text)) }, configurable: true });

// ---- The page
const pageListeners = {};
class Element {
  constructor(name) {
    const classes = new Set();
    Object.assign(this, { name, tag: '', listeners: {}, attributes: {}, dataset: {}, hidden: false, disabled: false, textContent: '', value: '', checked: false, open: false,
      clientWidth: 1200, clientHeight: 750, width: 1, height: 1, selectedIndex: 0, options: [{ text: '' }], selectedOptions: [{ text: '' }], children: [], parts: {}, style: { setProperty() {} },
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on = !classes.has(c)) => { if (on) classes.add(c); else classes.delete(c); return on; } } });
  }
  addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }
  fire(type, event = {}) { (this.listeners[type] || []).forEach((run) => run(event)); }
  // detail 1: a real mouse click, which also takes the focus; 0: a key press.
  click(detail = 1) { if (detail) { fire('pointerdown'); document.activeElement = this; } this.fire('click', { target: this, detail }); }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  removeAttribute(name) { delete this.attributes[name]; }
  querySelector(selector) { return (this.parts[selector] ||= new Element(`${this.name} ${selector}`)); }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  setPointerCapture() {}
  focus() { document.activeElement = this; }
  blur() { document.activeElement = document.body; }
  matches(list) { return list.split(',').some((tag) => tag.trim() === this.tag); }
  closest() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight }; }
  getContext() { return context2d; }
}
// Accepts any drawing call; `missing` names methods an older browser lacks.
const missing = new Set();
const context2d = new Proxy({}, {
  get: (state, key) => (key in state ? state[key] : key === 'measureText' ? () => ({ width: 50 }) : missing.has(key) ? undefined : () => {}),
  set: (state, key, value) => { state[key] = value; return true; },
});
const elements = new Map();
const $ = (selector) => {
  if (!elements.has(selector)) { const element = new Element(selector); if (/Button$|Toggle$/.test(selector)) element.tag = 'button'; elements.set(selector, element); }
  return elements.get(selector);
};
globalThis.window = globalThis;
globalThis.document = { querySelector: $, querySelectorAll: () => [], createElement: (tag) => Object.assign(new Element(`<${tag}>`), { tag }), body: new Element('body'), activeElement: null, hidden: false,
  addEventListener: (type, run) => { (pageListeners[type] ||= []).push(run); } };
document.activeElement = document.body;
Object.assign(globalThis, { HTMLElement: Element, CSS: { escape: (text) => text }, matchMedia: () => ({ matches: false }), devicePixelRatio: 2, location: { search: '' },
  addEventListener: (type, run) => { (pageListeners[type] ||= []).push(run); } });
const fire = (type, event = {}) => (pageListeners[type] || []).forEach((run) => run(event));

require('./load.js');

// ---- The renderer without its GPU: camera, projection and state are real.
const Render = globalThis.BilliardsRenderer, Real = Render.BilliardsRenderer;
Render.BilliardsRenderer = function RendererWithoutGpu(canvas) {
  return Object.assign(Object.create(Real.prototype), { canvas, softwareRenderer: false, resolutionScale: 1, table: null, tableTheme: 'club', ballStyle: 'tv',
    cameraMode: 'perspective', zoom: 1, orbit: null, address: null, pose: null, shown: null, turn: null, viewProjection: BilliardsMath.Mat4.identity(),
    pace: null, quality: { trial: null, settled: false, calm: 0, patience: 20 },
    cameraPosition: { x: 0, y: 2.2, z: 2.1 }, cssWidth: 1, cssHeight: 1, devicePixelRatio: 1,
    setTable(table) { this.table = table; this.zoom = 1; this.updateCamera(); },
    render(world, options) { this.resize(); if (this.table !== world.table) this.setTable(world.table); this.advanceTurn(); this.shownWith = options; } });
};

// ---- Web Audio, counting what is playing.
const audio = { playing: new Set(), gains: [] };
const audioNode = (extra = {}) => ({ connect() {}, ...extra });
const parameter = () => ({ value: 0, setTargetAtTime(value) { this.value = value; } });
globalThis.AudioContext = class {
  constructor() { Object.assign(this, { sampleRate: 48000, currentTime: 0, state: 'running', destination: {} }); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  createGain() { const node = audioNode({ gain: parameter() }); audio.gains.push(node); return node; }
  createDynamicsCompressor() { return audioNode({ threshold: parameter(), knee: parameter(), ratio: parameter(), attack: parameter(), release: parameter() }); }
  createConvolver() { return audioNode(); }
  createWaveShaper() { return audioNode(); }
  createStereoPanner() { return audioNode({ pan: parameter() }); }
  createBuffer(channels, length, rate) { return { length, duration: length / rate, copyToChannel() {} }; }
  createBufferSource() {
    const node = audioNode({ start() { audio.playing.add(node); }, stop() { audio.playing.delete(node); node.onended?.(); } });
    return node;
  }
};

const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
[...page.matchAll(/<script src="(js\/app\/[^"]+)"><\/script>/g)].forEach((match) => require(path.join(root, match[1])));

// ---- What a test does
const toasts = [];
function start() {
  fire('DOMContentLoaded');
  const app = globalThis.cueLab, toast = app.toast.bind(app);
  app.toast = (message) => { toasts.push(message); toast(message); };
  app.sound.enabled = false;
  frame();
  return app;
}
function frame(ms = 1000 / 60) {
  clock += ms;
  const due = timers.filter((timer) => timer.at <= clock);
  timers = timers.filter((timer) => timer.at > clock);
  due.forEach((timer) => timer.run());
  const run = pendingFrame;
  if (!run) throw new Error('the frame loop has stopped');
  pendingFrame = null;
  run(clock);
}
function settle(app, most = 8000) {
  let frames = 0;
  do { frame(); frames += 1; } while ((app.swing || app.world.inShot || app.world.isMoving()) && frames < most);
  if (frames >= most) throw new Error('the shot never settled');
}
// Play a full stroke from where the cue ball lies at a point on the table.
function playAt(app, target, power, tipY = 0) {
  const cue = app.world.getCueBall().pos, length = Math.hypot(target.x - cue.x, target.z - cue.z);
  Object.assign(app, { aimDirection: { x: (target.x - cue.x) / length, z: (target.z - cue.z) / length }, power, elevation: 3 });
  app.setSpin(0, tipY); app.updateAllUI();
  toasts.length = 0;
  app.stroke(); settle(app);
}
// Take every ball but these off the table, and put these where they belong.
function only(app, places) {
  app.world.balls.forEach((ball) => {
    if (places[ball.id]) Object.assign(ball, { pocketed: false, pocketId: null, offTable: false, sinkTarget: null, sinkDepth: 0, posY: 0, velY: 0, pos: { ...places[ball.id] }, vel: { x: 0, z: 0 }, omega: { x: 0, y: 0, z: 0 }, state: 'stationary' });
    else Object.assign(ball, { pocketed: true, pocketId: null, sinkTarget: null, sinkDepth: 1 });
  });
}
const key = (value) => {
  const event = { key: value, code: value === ' ' ? 'Space' : `Key${value.toUpperCase()}`, repeat: false, prevented: false, preventDefault() { this.prevented = true; } };
  fire('keydown', event);
  return event;
};
const pointer = (x, y, extra = {}) => ({ pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, movementX: 0, clientX: x, clientY: y, ...extra });

module.exports = { $, start, frame, settle, playAt, only, key, pointer, fire, toasts, missing, audio, now: () => clock, advance: (ms) => { clock += ms; } };
