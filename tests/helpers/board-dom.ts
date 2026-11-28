// The iframe tests exercise the compiled asset with no browser installation.
// Keep actual parent/child identity, input state, and per-element listeners.
type Listener = (event: any) => void;
export class BoardElement {
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  private nodes: Array<BoardElement | string> = [];
  private listeners = new Map<string, Listener[]>();
  parent?: BoardElement;
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  scrollTop = 0;
  scrollHeight = 360;
  clientHeight = 440;
  clientWidth = 620;
  constructor(readonly tag: string, private doc: BoardDom) {}
  get id() { return this.getAttribute('id'); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value: string) { this.setAttribute('class', value); }
  get open() { return this.attrs.has('open'); }
  set open(value: boolean) { if (value) this.attrs.set('open', ''); else this.attrs.delete('open'); }
  get children() {
    const elements = this.nodes.filter(n => typeof n !== 'string');
    return { item: (i: number) => elements[i] ?? null };
  }
  get content() { return { cloneNode: () => this.innerHTML }; }
  set textContent(text: string) { this.nodes = [text]; }
  get textContent(): string { return this.nodes.map(n => typeof n === 'string' ? n : n.textContent).join(''); }
  get innerHTML(): string { return this.nodes.map(n => typeof n === 'string' ? n : n.outerHTML()).join(''); }
  private outerHTML() {
    const attrs = [...this.attrs].map(([k, v]) => ' ' + k + (v ? '="' + v + '"' : '')).join('');
    const start = '<' + this.tag + attrs + '>';
    return ['br', 'hr', 'input', 'meta'].includes(this.tag) ? start : start + this.innerHTML + '</' + this.tag + '>';
  }
  set innerHTML(html: string) {
    this.nodes = [];
    const stack: BoardElement[] = [this];
    for (const token of html.match(/<(?:"[^"]*"|[^">])*>|[^<]+/g) ?? []) {
      const parent = stack.at(-1)!;
      if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
      const match = /^<([\w-]+)/.exec(token);
      if (!match) { parent.nodes.push(token); continue; }
      const el = new BoardElement(match[1], this.doc);
      for (const attr of token.matchAll(/\s+([\w:-]+)(?:="([^"]*)")?/g)) el.setAttribute(attr[1], attr[2] ?? '');
      parent.appendChild(el);
      if (!token.endsWith('/>') && !['br', 'hr', 'input', 'meta'].includes(el.tag)) stack.push(el);
    }
  }
  setAttribute(key: string, value: string) {
    this.attrs.set(key, value);
    if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-(\w)/g, (_, c: string) => c.toUpperCase())] = value;
  }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  get classList() {
    return { toggle: (name: string, active: boolean) => {
      const classes = new Set(this.className.split(/\s+/).filter(Boolean));
      if (active) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(' ');
    } };
  }
  insertBefore(el: BoardElement, before: BoardElement | null) {
    el.remove();
    this.nodes.splice(before ? this.nodes.indexOf(before) : this.nodes.length, 0, el);
    el.parent = this;
    return el;
  }
  appendChild(el: BoardElement) { return this.insertBefore(el, null); }
  remove() {
    if (this.parent) this.parent.nodes.splice(this.parent.nodes.indexOf(this), 1);
    this.parent = undefined;
  }
  replaceChildren(html: string) { this.innerHTML = html; this.doc.mounts++; }
  querySelectorAll(selector: string) {
    const found: BoardElement[] = [];
    for (const el of this.nodes) {
      if (typeof el !== 'string') {
        if (selector.split(/,\s*/).some(s => s.startsWith('#') ? el.id === s.slice(1) : el.attrs.has(s.slice(1, -1)))) found.push(el);
        found.push(...el.querySelectorAll(selector));
      }
    }
    return found;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(type: string, fn: Listener) { this.listeners.set(type, [...this.listeners.get(type) ?? [], fn]); }
  emit(type: string, props: object = {}) { for (const fn of this.listeners.get(type) ?? []) fn({ target: this, preventDefault() {}, ...props }); }
  focus() { this.doc.activeElement = this; }
  closest() { return null; }
  setPointerCapture() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
}

export class BoardDom {
  readonly root = new BoardElement('div', this);
  activeElement: BoardElement | null = null;
  mounts = 0;
  constructor(private html: string) {}
  getElementById = (id: string) => {
    if (id === 'root') return this.root;
    if (id.endsWith('-template')) {
      const content = this.html.split('<template id="' + id + '">')[1]?.split('</template>')[0];
      if (!content) return null;
      const template = new BoardElement('template', this);
      template.innerHTML = content;
      return template;
    }
    return this.root.querySelector('#' + id);
  };
  api() {
    return {
      getElementById: this.getElementById,
      querySelector: (selector: string) => this.root.querySelector(selector),
      querySelectorAll: (selector: string) => this.root.querySelectorAll(selector),
      createElement: (tag: string) => new BoardElement(tag, this),
      createElementNS: (_ns: string, tag: string) => new BoardElement(tag, this),
    };
  }
}
