import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
const source = readFileSync('public/publishing-turnstile.js', 'utf8');
type Handler = (event: any) => void;
class Element {
  listeners: Record<string, Handler[]> = {};
  attrs: Record<string, string> = {};
  vars: Record<string, string> = {};
  classes = new Set<string>();
  clientWidth = 900; offsetWidth = 260; disabled = false; hidden = true; textContent = ''; tagName = 'DIV';
  children: Element[] = [];
  style = { setProperty: (name: string, value: string) => { this.vars[name] = value; }, removeProperty: (name: string) => { delete this.vars[name]; } };
  classList = { toggle: (name: string, enabled: boolean) => { if (enabled) this.classes.add(name); else this.classes.delete(name); } };
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  removeAttribute(name: string) { delete this.attrs[name]; }
  contains(el: Element | null) { return el === this || this.children.includes(el as Element); }
  addEventListener(name: string, fn: Handler) { (this.listeners[name] ||= []).push(fn); }
  emit(name: string, event: any = {}) { this.listeners[name]?.forEach(fn => fn({ target: this, ...event })); }
}
function fixture(matches = false, missing = false) {
  const root = new Element(); const stage = new Element();
  const cards = Array.from({ length: 12 }, () => new Element());
  const toggle = new Element(); const previous = new Element(); const next = new Element();
  root.children = [...cards, toggle, previous, next, stage];
  const preference = Object.assign(new Element(), { matches });
  const document = Object.assign(new Element(), { hidden: false, activeElement: null,
    getElementById: (id: string) => missing ? null : ({ 'publishing-turnstile': root, 'turnstile-toggle': toggle, 'turnstile-prev': previous, 'turnstile-next': next } as Record<string, Element>)[id],
  });
  Object.assign(root, { querySelector: () => stage, querySelectorAll: () => cards });
  let intersection: Handler = () => {}; let resize: Handler = () => {}; let id = 0;
  const frames = new Map<number, Handler>();
  const window = Object.assign(new Element(), {
    matchMedia: () => preference,
    requestAnimationFrame: (fn: Handler) => { frames.set(++id, fn); return id; },
    cancelAnimationFrame: (key: number) => { frames.delete(key); },
    IntersectionObserver: class { constructor(fn: Handler) { intersection = fn; } observe() {} },
    ResizeObserver: class { constructor(fn: Handler) { resize = fn; } observe() {} },
  });
  runInNewContext(source, { document, window });
  return { root, stage, cards, toggle, previous, next, preference, document, window, frames,
    step: (time: number) => { const pending = [...frames.values()]; frames.clear(); pending.forEach(fn => fn(time)); },
    intersect: (visible: boolean) => intersection([{ isIntersecting: visible }]),
    resize: () => resize({}),
    key: (key: string, extra = {}) => { let prevented = false; root.emit('keydown', { key, preventDefault: () => { prevented = true; }, ...extra }); return prevented; },
  };
}
describe('publishing turnstile progressive motion', () => {
  it('does nothing when absent, without network or storage dependencies', () => {
    expect(() => fixture(false, true)).not.toThrow();
    expect(source).not.toMatch(/fetch\(|localStorage|sessionStorage|XMLHttpRequest/);
  });
  it('enhances twelve readable cards and completes a gentle 60-second orbit', () => {
    const f = fixture();
    expect(f.root.classes.has('is-enhanced')).toBe(true);
    for (const control of [f.toggle, f.previous, f.next]) expect(control.hidden).toBe(false);
    expect(f.root.attrs['data-motion-state']).toBe('running');
    expect(f.cards[0].attrs['data-active']).toBe('true');
    expect(f.cards[0].vars['--card-y']).toBe('12.00px');
    for (const card of f.cards) expect(Math.abs(Number.parseFloat(card.vars['--card-y']))).toBeLessThanOrEqual(12);
    f.step(0); for (let time = 16; time <= 15000; time += 16) f.step(time);
    expect(Number.parseFloat(f.cards[0].vars['--card-x'])).toBeCloseTo(302, 0);
    expect(f.cards[0].vars['--card-scale']).toBe('0.910');
    for (const card of f.cards) {
      expect(Number.parseFloat(card.vars['--card-scale'])).toBeGreaterThanOrEqual(0.82);
      expect(Math.abs(Number.parseFloat(card.vars['--card-tilt']))).toBeLessThanOrEqual(5);
    }
    for (let time = 15008; time <= 60000; time += 16) f.step(time);
    expect(Math.abs(Number.parseFloat(f.cards[0].vars['--card-x']))).toBeLessThan(0.1);
    expect(source).not.toContain('rotateY');
    expect(f.frames.size).toBe(1);
  });
  it('caps long timestamp gaps and remeasures for a narrow stage', () => {
    const f = fixture(); f.step(0); f.step(10000);
    expect(Number.parseFloat(f.cards[0].vars['--card-x'])).toBeLessThan(10);
    f.stage.clientWidth = 320; f.resize();
    for (const card of f.cards) expect(Math.abs(Number.parseFloat(card.vars['--card-x']))).toBeLessThanOrEqual(12);
  });
  it('pauses explicitly without restarting on hover or focus changes', () => {
    const f = fixture(); f.toggle.emit('click');
    expect(f.toggle.attrs['aria-pressed']).toBe('true');
    expect(f.toggle.textContent).toBe('Resume motion');
    expect(f.frames.size).toBe(0);
    f.root.emit('mouseenter'); f.root.emit('mouseleave'); f.root.emit('focusin'); f.root.emit('focusout', { relatedTarget: null });
    expect(f.frames.size).toBe(0);
    f.toggle.emit('click'); expect(f.frames.size).toBe(1);
  });
  it('pauses for each temporary reason and resets timing when resumed', () => {
    const f = fixture(); f.step(0); f.step(16);
    const initial = f.cards[0].vars['--card-x'];
    f.root.emit('mouseenter'); expect(f.frames.size).toBe(0);
    f.root.emit('focusin'); f.root.emit('mouseleave'); expect(f.frames.size).toBe(0);
    f.root.emit('focusout', { relatedTarget: f.next }); expect(f.frames.size).toBe(0);
    f.root.emit('focusout', { relatedTarget: null }); expect(f.frames.size).toBe(1);
    f.step(90000); expect(f.cards[0].vars['--card-x']).toBe(initial);
    f.intersect(false); expect(f.frames.size).toBe(0);
    f.document.hidden = true; f.intersect(true); expect(f.frames.size).toBe(0);
    f.document.hidden = false; f.document.emit('visibilitychange'); expect(f.frames.size).toBe(1);
  });
  it('brings a keyboard-focused card to the readable front without forcing permanent pause', () => {
    const f = fixture(); f.root.emit('focusin', { target: f.cards[3] });
    expect(f.cards[3].attrs['data-active']).toBe('true');
    expect(f.cards[3].vars['--card-scale']).toBe('1.000');
    expect(f.frames.size).toBe(0);
    f.root.emit('focusout', { relatedTarget: null }); expect(f.frames.size).toBe(1);
  });
  it('selects the front card with buttons and keyboard, then stays paused', () => {
    const f = fixture(); f.next.emit('click');
    expect(f.cards[1].attrs['data-active']).toBe('true');
    expect(f.cards[1].vars['--card-scale']).toBe('1.000');
    expect(f.root.attrs['data-motion-state']).toBe('paused');
    f.previous.emit('click'); expect(f.cards[0].attrs['data-active']).toBe('true');
    expect(f.key('ArrowLeft')).toBe(true); expect(f.cards[11].attrs['data-active']).toBe('true');
    f.key('Home'); expect(f.cards[0].attrs['data-active']).toBe('true');
    f.key('End'); expect(f.cards[11].attrs['data-active']).toBe('true');
    expect(f.key('ArrowRight', { target: { tagName: 'INPUT' } })).toBe(false);
    expect(f.key('ArrowRight', { ctrlKey: true })).toBe(false);
    expect(f.frames.size).toBe(0);
  });
  it('preserves native static layout for reduced motion including runtime changes', () => {
    const f = fixture(true);
    expect(f.root.classes.has('is-enhanced')).toBe(false);
    expect(f.root.attrs['data-motion-state']).toBe('reduced-motion');
    for (const control of [f.toggle, f.previous, f.next]) {
      expect(control.disabled).toBe(true); expect(control.hidden).toBe(true);
    }
    expect(f.frames.size).toBe(0); expect(f.cards[0].vars).toEqual({});
    expect(f.key('ArrowRight')).toBe(false);
    f.preference.matches = false; f.preference.emit('change');
    expect(f.root.classes.has('is-enhanced')).toBe(true); expect(f.frames.size).toBe(1);
    for (const control of [f.toggle, f.previous, f.next]) expect(control.hidden).toBe(false);
    f.preference.matches = true; f.preference.emit('change');
    expect(f.frames.size).toBe(0); expect(f.cards[0].vars).toEqual({});
    expect(f.cards[0].attrs['data-active']).toBeUndefined();
    for (const control of [f.toggle, f.previous, f.next]) expect(control.hidden).toBe(true);
  });
});
