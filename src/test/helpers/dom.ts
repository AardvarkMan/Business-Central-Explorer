export class Element {
  children: Element[] = [];
  parent?: Element;
  dataset: Record<string, string> = {};
  listeners = new Map<string, Array<() => void>>();
  attributes = new Map<string, string>();
  value = "";
  open = false;
  disabled = false;
  type = "";
  placeholder = "";
  scrollTop = 0;
  textContent: string;
  constructor(readonly tag: string, public className = "", text = "") { this.textContent = text; }
  get text(): string { return this.textContent; }
  classList = {
    toggle: (name: string, enabled: boolean): void => {
      const classes = new Set(this.className.split(" ").filter(Boolean));
      if (enabled) classes.add(name); else classes.delete(name);
      this.className = [...classes].join(" ");
    },
  };
  append(...elements: Element[]): void {
    for (const element of elements) { element.remove(); element.parent = this; this.children.push(element); }
  }
  replaceChildren(...elements: Element[]): void {
    for (const child of this.children) child.parent = undefined;
    this.children = [];
    this.append(...elements);
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  contains(element: Element): boolean {
    return this === element || this.children.some((child) => child.contains(element));
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class") this.className = value;
  }
  querySelectorAll(selector: string): Element[] {
    return this.all().filter((element) => element.className.split(" ").includes(selector.slice(1)));
  }
  addEventListener(event: string, listener: () => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  dispatch(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
  all(): Element[] { return [this, ...this.children.flatMap((child) => child.all())]; }
}
