// Shows $...$ formulas as formulas. The browser draws them itself (MathML);
// this only turns the LaTeX the app understands into it.
// The app does the same in lib/core/widgets/math_text.dart.

const FORMULA = /(?<!\\)\$\$(.+?)\$\$|(?<!\\)\$(.+?)(?<!\\)\$/gs; // \$ is money

const LETTERS = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ",
  iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "ϕ",
  varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω", infty: "∞", partial: "∂", nabla: "∇", hbar: "ℏ", ell: "ℓ",
  emptyset: "∅", angle: "∠", triangle: "△", degree: "°", circ: "∘", ldots: "…", dots: "…", cdots: "⋯",
};
const SIGNS = {
  times: "×", div: "÷", cdot: "·", pm: "±", mp: "∓", leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠",
  approx: "≈", equiv: "≡", sim: "∼", cong: "≅", propto: "∝", to: "→", rightarrow: "→", leftarrow: "←",
  leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", implies: "⟹", iff: "⟺",
  longrightarrow: "⟶", rightleftharpoons: "⇌", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃",
  supseteq: "⊇", cup: "∪", cap: "∩", forall: "∀", exists: "∃", perp: "⊥", parallel: "∥", mid: "∣", therefore: "∴",
  because: "∵", oplus: "⊕", otimes: "⊗", odot: "⊙", land: "∧", wedge: "∧", lor: "∨", vee: "∨", neg: "¬", lnot: "¬",
  setminus: "∖", ast: "∗", star: "⋆", bullet: "•", lt: "<", gt: ">", uparrow: "↑", downarrow: "↓",
};
const FENCES = { langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉", vert: "|", Vert: "‖", "|": "‖", "{": "{", "}": "}" };
const LARGE = { sum: "∑", prod: "∏", int: "∫", iint: "∬", iiint: "∭", oint: "∮", bigcup: "⋃", bigcap: "⋂" };
const NAMES = new Set(("sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp det dim ker deg gcd "
  + "max min lim sup inf arg").split(" "));
const BELOW = new Set(["max", "min", "lim", "sup", "inf"]); // what goes under stands under the word
const ACCENTS = { vec: "→", overrightarrow: "→", hat: "^", widehat: "^", bar: "¯", overline: "¯", dot: "˙", ddot: "¨", tilde: "~" };
const WORDS = { text: "", textrm: "", mathrm: "", operatorname: "", textbf: "bold", mathbf: "bold", boldsymbol: "bold" };
const SPACES = { ",": ".17em", ":": ".22em", ";": ".28em", " ": ".25em", quad: "1em", qquad: "2em", "!": "0em" };
const TABLES = { matrix: ["", ""], pmatrix: ["(", ")"], bmatrix: ["[", "]"], vmatrix: ["|", "|"], cases: ["{", ""] };

const el = (name, attributes = {}, ...children) => {
  const node = document.createElementNS("http://www.w3.org/1998/Math/MathML", name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.append(...children);
  return node;
};
const row = (nodes) => (nodes.length === 1 ? nodes[0] : el("mrow", {}, ...nodes));
const fence = (sign) => el("mo", { stretchy: "true", fence: "true" }, sign);

/** The MathML of [tex], in parts where a long one may go to the next line. Throws on what is not known here. */
export function formula(tex, display = false) {
  const tokens = tex.match(/\\(?:[a-zA-Z]+|[\s\S])|[0-9০-৯]+(?:[.,][0-9০-৯]+)*|\s+|[\s\S]/gu) ?? [];
  let at = 0;
  const blank = () => {
    while (/^\s/.test(tokens[at] ?? "")) at++;
  };
  const peek = () => (blank(), tokens[at]);
  const next = () => {
    if (peek() === undefined) throw new Error("unfinished formula");
    return tokens[at++];
  };
  const expect = (token) => {
    if (next() !== token) throw new Error(`no ${token}`);
  };
  /** The letters between braces as they are, for \text and names. */
  const words = () => {
    expect("{");
    let [text, depth] = ["", 1];
    for (; ; at++) {
      const token = tokens[at];
      if (token === undefined) throw new Error("no }");
      if (token === "{") depth++;
      if (token === "}" && --depth === 0) break;
      text += token.length === 2 && token[0] === "\\" ? token[1] : token;
    }
    at++;
    return text;
  };
  const until = (...ends) => {
    const nodes = [];
    while (!ends.includes(peek())) nodes.push(scripted());
    return nodes;
  };
  const argument = () => {
    if (peek() !== "{") return atom();
    at++;
    const inside = row(until("}"));
    at++;
    return inside;
  };
  const fenceSign = () => {
    const token = next();
    if (token === ".") return "";
    const sign = token[0] === "\\" ? FENCES[token.slice(1)] : /[()[\]|/<>]/.test(token) && token;
    if (!sign) throw new Error(`bad fence ${token}`);
    return sign;
  };

  function table(kind) {
    if (!TABLES[kind]) throw new Error(`unknown table ${kind}`);
    const [open, close] = TABLES[kind];
    const rows = [[]];
    for (; ;) {
      rows.at(-1).push(el("mtd", {}, ...until("&", "\\\\", "\\end")));
      const token = next();
      if (token === "\\end") break;
      if (token === "\\\\") rows.push([]);
    }
    if (words() !== kind) throw new Error("wrong end");
    const cells = el("mtable", kind === "cases" ? { class: "left" } : {}, ...rows.map((r) => el("mtr", {}, ...r)));
    return el("mrow", {}, open && fence(open), cells, close && fence(close));
  }

  function command(name) {
    if (name in LETTERS) return el("mi", { mathvariant: "normal" }, LETTERS[name]);
    if (name in SIGNS) return el("mo", {}, SIGNS[name]);
    if (name in LARGE) return el("mo", { largeop: "true" }, LARGE[name]);
    if (name in FENCES) return el("mo", { stretchy: "false" }, FENCES[name]);
    if (name in SPACES) return el("mspace", { width: SPACES[name] });
    if (name in WORDS) return el("mtext", WORDS[name] && { class: WORDS[name] }, words().replaceAll(" ", "\u00a0"));
    if (name in ACCENTS) {
      return el("mover", { accent: "true" }, argument(), el("mo", { stretchy: String(name.length > 5) }, ACCENTS[name]));
    }
    if (NAMES.has(name)) return el("mi", {}, name);
    if ("%$#&_".includes(name)) return el("mo", {}, name);
    switch (name) {
      case "frac":
      case "tfrac":
      case "dfrac":
        return el("mfrac", name === "dfrac" ? { displaystyle: "true" } : {}, argument(), argument());
      case "binom":
        return el("mrow", {}, fence("("), el("mfrac", { linethickness: "0" }, argument(), argument()), fence(")"));
      case "sqrt": {
        if (peek() !== "[") return el("msqrt", {}, argument());
        at++;
        const root = row(until("]"));
        at++;
        return el("mroot", {}, argument(), root);
      }
      case "underline":
        return el("munder", {}, argument(), el("mo", { stretchy: "true" }, "_"));
      case "left": {
        const open = fenceSign();
        const inside = until("\\right");
        at++;
        const close = fenceSign();
        return el("mrow", {}, open && fence(open), ...inside, close && fence(close));
      }
      case "begin":
        return table(words());
      case "displaystyle":
      case "limits":
        return el("mrow");
    }
    throw new Error(`unknown \\${name}`);
  }

  function atom() {
    const token = next();
    if (token === "{") {
      at--;
      return argument();
    }
    if (token[0] === "\\") return command(token.slice(1));
    if (/^[0-9০-৯]/.test(token)) return el("mn", {}, token);
    if (/^\p{L}/u.test(token)) return el("mi", {}, token);
    if ("}&^_$".includes(token)) throw new Error(`stray ${token}`);
    // Brackets keep their size unless \left and \right ask for more.
    if ("()[]|".includes(token)) return el("mo", { stretchy: "false" }, token);
    return el("mo", {}, token === "-" ? "−" : token === "*" ? "∗" : token);
  }

  /** A small gap after a name such as sin, unless a sign or a bracket follows. */
  function scripted() {
    blank();
    const name = tokens[at]?.slice(1);
    const node = withScripts(name);
    const after = peek();
    const word = after?.[0] === "\\" ? !(after.slice(1) in SIGNS) && !/^\\(right|end|[^a-zA-Z])/.test(after) : /^[\p{L}\p{N}]/u.test(after ?? "");
    return NAMES.has(name) && word ? el("mrow", {}, node, el("mspace", { width: ".17em" })) : node;
  }

  function withScripts(name) {
    const first = "^_".includes(peek()) ? el("mrow") : null; // as in {}^{14}C
    const base = first ?? atom();
    let [sub, sup] = [null, null];
    for (let token = peek(); token === "^" || token === "_" || token === "'"; token = peek()) {
      if (token === "'") {
        let marks = "";
        while (peek() === "'") marks += (at++, "′");
        if (sup) throw new Error("two exponents");
        sup = el("mo", {}, marks);
        continue;
      }
      if (token === "^" ? sup : sub) throw new Error("two of the same");
      at++;
      if (token === "^") sup = argument();
      else sub = argument();
    }
    if (!sub && !sup) return base;
    const stacked = !first && (BELOW.has(name) || (display && ["sum", "prod", "bigcup", "bigcap"].includes(name)));
    const kind = stacked ? ["munder", "mover", "munderover"] : ["msub", "msup", "msubsup"];
    return el(kind[sub && sup ? 2 : sup ? 1 : 0], {}, base, ...[sub, sup].filter(Boolean));
  }

  const nodes = [];
  while (peek() !== undefined) nodes.push(scripted());
  const math = (part) => el("math", display ? { display: "block" } : {}, el("mrow", {}, ...part));
  if (display || tex.length <= 28) return [math(nodes)];
  const parts = [[]];
  for (const node of nodes) {
    if (node.localName === "mo" && "=+⇒→⟹".includes(node.textContent) && parts.at(-1).length) {
      node.setAttribute("form", "infix"); // spaced as between two things, though it comes first
      parts.push([]);
    }
    parts.at(-1).push(node);
  }
  return parts.map(math);
}

const money = (text) => text.replaceAll("\\$", "$");

/** [text] for h(): words as they are, formulas drawn. */
export function rich(text) {
  const out = [];
  let from = 0;
  for (const match of text.matchAll(FORMULA)) {
    out.push(money(text.slice(from, match.index)));
    from = match.index + match[0].length;
    const tex = (match[1] ?? match[2]).trim();
    try {
      out.push(...formula(tex, match[1] !== undefined));
    } catch {
      const raw = document.createElement("code"); // so that the mistake is seen
      raw.textContent = match[0];
      out.push(raw);
    }
  }
  out.push(money(text.slice(from)));
  return out.filter((part) => part !== "");
}
