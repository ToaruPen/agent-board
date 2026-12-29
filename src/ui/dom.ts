export type Child = Node | string | null | undefined | false;
type Props = Record<string, string | number | boolean | null | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props | null,
  ...kids: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = String(v);
      else if (k === "text") el.textContent = String(v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}

export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

export function setText(el: Element, v: string): void {
  if (el.textContent !== v) el.textContent = v;
}
export function setClass(el: Element, v: string): void {
  if (el.className !== v) el.className = v;
}
export function setAttr(el: Element, k: string, v: string): void {
  if (el.getAttribute(k) !== v) el.setAttribute(k, v);
}

function keyOf(node: Node): string | null {
  return node instanceof Element ? node.getAttribute("data-key") : null;
}

function sameKind(a: Node, b: Node): boolean {
  return a.nodeType === b.nodeType && a.nodeName === b.nodeName && keyOf(a) === keyOf(b);
}

function morph(from: Node, to: Node): void {
  if (!(from instanceof Element) || !(to instanceof Element)) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  for (const { name } of [...from.attributes])
    if (!to.hasAttribute(name)) from.removeAttribute(name);
  for (const { name, value } of [...to.attributes]) setAttr(from, name, value);
  morphChildren(from, [...to.childNodes]);
}

// Updates the existing nodes in place, so focus, hover, text selection and scroll survive live
// updates. Nodes with a data-key are matched by key and may move; the rest match by position.
export function morphChildren(parent: Element, next: Node[]): void {
  const keyed = new Map<string, Node>();
  for (const child of parent.childNodes) {
    const key = keyOf(child);
    if (key !== null) keyed.set(key, child);
  }
  let at: ChildNode | null = parent.firstChild;
  for (const want of next) {
    const key = keyOf(want);
    const match = key === null ? at : (keyed.get(key) ?? null);
    if (match && sameKind(match, want)) {
      if (match === at) at = at.nextSibling;
      else parent.insertBefore(match, at);
      morph(match, want);
    } else {
      parent.insertBefore(want, at);
    }
  }
  while (at) {
    const rest: ChildNode | null = at.nextSibling;
    at.remove();
    at = rest;
  }
}

export function fill(el: HTMLElement, kids: Child[]): void {
  morphChildren(
    el,
    kids
      .filter((k): k is Node | string => k !== null && k !== undefined && k !== false)
      .map((k) => (typeof k === "string" ? document.createTextNode(k) : k)),
  );
}
