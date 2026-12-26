// Reads the cells of an .xlsx file: a zip of XML files.

export class BadFile extends Error {}

async function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new BadFile("not a zip");
  const files = new Map();
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new BadFile("broken zip");
    const [method, size] = [view.getUint16(at + 10, true), view.getUint32(at + 20, true)];
    const [name, extra, note] = [28, 30, 32].map((o) => view.getUint16(at + o, true));
    const start = view.getUint32(at + 42, true);
    const path = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + name));
    files.set(path.replace(/^\//, ""), { method, size, start });
    at += 46 + name + extra + note;
  }
  return async (path) => {
    const file = files.get(path);
    if (!file) return null;
    const { method, size, start } = file;
    const from = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true);
    const packed = bytes.subarray(from, from + size);
    if (method !== 0 && method !== 8) throw new BadFile("unknown packing");
    const raw = new Blob([packed]).stream();
    const text = await new Response(method ? raw.pipeThrough(new DecompressionStream("deflate-raw")) : raw).text();
    return text.replace(/\r\n?/g, "\n"); // as XML has it
  };
}

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const plain = (s) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : (ENTITIES[name] ?? all),
  );

/** Attributes of an opening tag, without their prefixes. */
function attributes(text) {
  const out = {};
  for (const [, name, a, b] of text.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[name.replace(/^.*:/, "")] = plain(a ?? b);
  }
  return out;
}

/** Every <name> element as [attributes, inside]. None may hold another of its name. */
function* elements(xml, name) {
  const tag = new RegExp(`<(?:\\w+:)?${name}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</(?:\\w+:)?${name}>)`, "g");
  for (const [, attrs, inside] of xml.matchAll(tag)) yield [attributes(attrs ?? ""), inside ?? ""];
}

const RAISED = { superscript: ["0123456789+-−=()n", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ⁿ", "^"], subscript: ["0123456789+-−=()n", "₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎ₙ", "_"] };

/** x² written with Excel's superscript button must not become x2. */
function raise(text, where) {
  const [from, to, mark] = RAISED[where] ?? [];
  if (!mark || !text.trim()) return text;
  const west = text.replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
  return [...west].every((c) => from.includes(c)) ? [...west].map((c) => to[from.indexOf(c)]).join("") : mark + text;
}

/** The text of a cell, whose words may be in several styles. */
function richText(xml) {
  const seen = xml.replace(/<(?:\w+:)?rPh[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
  const words = (part) => [...elements(part, "t")].map(([, t]) => plain(t).replace(/_x000D_/g, "")).join("");
  const runs = [...elements(seen, "r")];
  if (!runs.length) return words(seen);
  return runs.map(([, run]) => raise(words(run), [...elements(run, "vertAlign")][0]?.[0].val)).join("");
}

const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47,
  50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** What each cell style makes of a number: "date", "percent" or nothing. */
function numberStyles(xml) {
  const custom = new Map([...elements(xml, "numFmt")].map(([a]) => [+a.numFmtId, a.formatCode ?? ""]));
  const cells = /<(?:\w+:)?cellXfs[\s\S]*?<\/(?:\w+:)?cellXfs>/.exec(xml)?.[0] ?? "";
  return [...cells.matchAll(/<(?:\w+:)?xf\b([^>]*)>/g)].map(([, text]) => {
    const id = +(attributes(text).numFmtId ?? 0);
    const code = custom.get(id);
    if (code === undefined) return DATE_IDS.has(id) ? "date" : id === 9 || id === 10 ? "percent" : "";
    const bare = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
    return /[dmhysDMHYS]/.test(bare) ? "date" : bare.includes("%") ? "percent" : "";
  });
}

const columnOf = (ref) => [...ref.replace(/[^A-Z]/gi, "").toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

/** A cell is null or { kind: "text" | "number" | "percent" | "bool" | "error" | "date", value }. */
function readCell(attrs, inside, strings, styles, epoch) {
  const raw = [...elements(inside, "v")][0]?.[1];
  if (attrs.t === "inlineStr") return { kind: "text", value: richText(inside) };
  if (raw === undefined) return null;
  const text = plain(raw);
  switch (attrs.t) {
    case "s":
      return { kind: "text", value: strings[+text] ?? "" };
    case "str":
      return { kind: "text", value: text };
    case "b":
      return { kind: "bool", value: text === "1" };
    case "e":
      return { kind: "error", value: text };
    case "d":
      return { kind: "date", value: text.slice(0, 10) };
  }
  const number = Number(text);
  const style = styles[+(attrs.s ?? 0)] ?? "";
  if (style !== "date") return { kind: style || "number", value: number };
  const day = new Date(epoch + Math.floor(number) * 86400000);
  return { kind: "date", value: isNaN(day) ? "" : day.toISOString().slice(0, 10) };
}

/** The sheets of a workbook as [{ name, rows }]; rows[0] is row 1. */
export async function readWorkbook(bytes) {
  try {
    const file = await unzip(bytes);
    const book = await file("xl/workbook.xml");
    const links = await file("xl/_rels/workbook.xml.rels");
    if (!book || !links) throw new BadFile("not a workbook");
    const targets = new Map([...elements(links, "Relationship")].map(([a]) => [a.Id, a.Target]));
    const strings = [...elements((await file("xl/sharedStrings.xml")) ?? "", "si")].map(([, si]) => richText(si));
    const styles = numberStyles((await file("xl/styles.xml")) ?? "");
    const from1904 = /<(?:\w+:)?workbookPr[^>]*date1904="(?:1|true)"/.test(book);
    const epoch = from1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    const sheets = [];
    for (const [sheet] of elements(book, "sheet")) {
      const target = targets.get(sheet.id) ?? "";
      const xml = await file(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
      if (xml === null) continue;
      const rows = [];
      for (const [row, inside] of elements(xml, "row")) {
        const number = row.r ? +row.r - 1 : rows.length;
        while (rows.length < number) rows.push([]);
        const cells = [];
        for (const [cell, value] of elements(inside, "c")) {
          const column = cell.r ? columnOf(cell.r) : cells.length;
          while (cells.length < column) cells.push(null);
          cells[column] = readCell(cell, value, strings, styles, epoch);
        }
        rows[number] = cells;
      }
      sheets.push({ name: sheet.name, rows });
    }
    return sheets;
  } catch (e) {
    throw e instanceof BadFile ? e : new BadFile(String(e));
  }
}

/** Rows of a .csv file as text cells. */
export function readCsv(text) {
  const rows = [[]];
  let [value, quoted, any] = ["", false, false];
  const cell = () => {
    rows.at(-1).push({ kind: "text", value });
    [value, any] = ["", false];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') value += text[++i];
      else quoted = false;
    } else if (c === '"' && value === "") quoted = any = true;
    else if (c === ",") cell(), (any = true);
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      if (value || any || rows.at(-1).length) cell();
      rows.push([]);
    } else value += c;
  }
  if (value || any) cell();
  if (rows.at(-1).length === 0) rows.pop();
  return rows;
}
