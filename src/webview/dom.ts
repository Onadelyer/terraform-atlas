/** Text is always added as text: names from someone else's code can never become markup. */
type Child = Node | string | false | undefined | null;
type Props = { class?: string; title?: string; on?: Partial<Record<string, (e: never) => void>>; [attr: string]: unknown };

function fill(el: Element, props: Props, children: Child[]): void {
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    // For aria-* the value "false" is meaningful, while for ordinary attributes false means "absent".
    if (k.startsWith("aria-")) { el.setAttribute(k, String(v)); continue; }
    if (v === false) continue;
    if (k === "on") for (const [type, fn] of Object.entries(v as object)) el.addEventListener(type, fn as EventListener);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  el.append(...children.filter((c): c is Node | string => c !== undefined && c !== null && c !== false));
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  fill(el, props, children);
  return el;
}

export function s<K extends keyof SVGElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  fill(el, props, children);
  return el;
}
