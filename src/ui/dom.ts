/** Tiny DOM helpers shared by the progress panel views. */

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

export function section(title: string, ...kids: (Node | string)[]) {
  return h("section", {}, h("h2", {}, title), ...kids);
}

export function download(name: string, text: string, type = "application/json") {
  const a = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function check(label: string, value: boolean, onChange: (v: boolean) => void) {
  const c = h("input", { type: "checkbox" }) as HTMLInputElement;
  c.checked = value;
  c.onchange = () => onChange(c.checked);
  return h("label", { class: "check" }, c, ` ${label}`);
}

export function select<T extends string>(options: [T, string][], value: T, onChange: (v: T) => void) {
  const s = h("select", {}, ...options.map(([v, label]) => h("option", { value: v }, label))) as HTMLSelectElement;
  s.value = value;
  s.onchange = () => onChange(s.value as T);
  return s;
}

export function button(label: string, fn: () => unknown, cls = "") {
  const b = h("button", cls ? { class: cls } : {}, label);
  b.onclick = () => void fn();
  return b;
}

export const pct = (x: number, digits = 0) => `${(x * 100).toFixed(digits)}%`;
