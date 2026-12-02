// Turns a real API reply into its shape: keys, nesting and value *formats* stay, every
// value goes. People fixtures are saved only in this form, so they hold no personal data.

const FORMATS: Array<[RegExp, string]> = [
  [/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i, "<email>"],
  [/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "<datetime YYYY-MM-DD HH:MM:SS>"],
  [/^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/, "<datetime ISO>"],
  [/^\d{4}-\d{2}-\d{2}$/, "<date YYYY-MM-DD>"],
  [/^\d{1,2}\/\d{1,2}\/\d{4}$/, "<date M/D/YYYY>"],
  [/^(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}$/, "<phone>"],
];

export function shapeOf(v: unknown): unknown {
  if (Array.isArray(v)) return v.slice(0, 3).map(shapeOf);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = shapeOf(x);
    return out;
  }
  if (typeof v === "number") return "<number>";
  if (typeof v !== "string" || v === "") return v;
  for (const [re, tag] of FORMATS) if (re.test(v)) return tag;
  if (/^\d+$/.test(v)) return `<digits:${v.length}>`;
  return `<text:${v.length}>`;
}
