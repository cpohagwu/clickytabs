/**
 * A small TeX subset -> MathML, for formulas on notes (Chrome renders MathML natively; no font or library to load).
 *
 *   \frac{a}{b}  \sqrt{x}  \sqrt[n]{x}  x^2  x_i  x_i^2  {groups}  \sum \int \prod \lim (with limits)
 *   Greek letters, \cdot \times \div \pm \le \ge \ne \approx \to \infty \partial \nabla ...  \text{words}
 *   \left( and \right) keep just the delimiter; an unknown command shows as its name.
 *
 * Built only with document.createElementNS (never innerHTML), so it works on pages with Trusted Types.
 */
const MATHML = 'http://www.w3.org/1998/Math/MathML';
const MAX_DEPTH = 24;

const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
  vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
};

const OPERATORS: Record<string, string> = {
  cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', sim: '∼', equiv: '≡', propto: '∝', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒',
  Leftrightarrow: '⇔', infty: '∞', partial: '∂', nabla: '∇', in: '∈', notin: '∉', subset: '⊂', cup: '∪', cap: '∩',
  forall: '∀', exists: '∃', ldots: '…', cdots: '⋯', circ: '∘', degree: '°', prime: '′', langle: '⟨', rangle: '⟩',
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', '!': '', ' ': ' ',
};

const BIG: Record<string, string> = { sum: '∑', int: '∫', iint: '∬', oint: '∮', prod: '∏' };
const FUNCTIONS = new Set(['sin', 'cos', 'tan', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'det', 'sec', 'csc', 'cot']);

type Node = Element;

class Parser {
  private i = 0;
  constructor(private readonly src: string, private readonly doc: Document) {}

  private el(name: string, ...children: (Node | string)[]): Element {
    const element = this.doc.createElementNS(MATHML, name);
    for (const child of children) element.append(child);
    return element;
  }

  private peek(): string {
    return this.src[this.i] ?? '';
  }

  private skipSpace(): void {
    while (this.peek() === ' ' || this.peek() === '\t' || this.peek() === '\n') this.i += 1;
  }

  /** A sequence of atoms until "}" (inside a group) or the end. */
  sequence(depth: number): Element {
    const row = this.el('mrow');
    for (;;) {
      this.skipSpace();
      const ch = this.peek();
      if (!ch || ch === '}') break;
      if (ch === '&' || ch === '\\' && this.src.startsWith('\\\\', this.i)) {   // alignment and line breaks: a gap
        this.i += ch === '&' ? 1 : 2;
        row.append(this.el('mspace'));
        continue;
      }
      const atom = this.scripts(this.atom(depth), depth);
      if (atom) row.append(atom);
    }
    return row;
  }

  /** One argument: a {group} or a single token. */
  private argument(depth: number): Element {
    this.skipSpace();
    if (this.peek() === '{') {
      this.i += 1;
      const group = depth > MAX_DEPTH ? this.el('mrow') : this.sequence(depth + 1);
      if (this.peek() === '}') this.i += 1;
      return group;
    }
    return this.atom(depth) ?? this.el('mrow');
  }

  private scripts(base: Element | null, depth: number): Element | null {
    if (!base) return null;
    let sub: Element | null = null;
    let sup: Element | null = null;
    for (;;) {
      this.skipSpace();
      const ch = this.peek();
      if (ch === '^' && !sup) {
        this.i += 1;
        sup = this.argument(depth);
      } else if (ch === '_' && !sub) {
        this.i += 1;
        sub = this.argument(depth);
      } else if (ch === "'") {
        this.i += 1;
        sup = this.el('mo', '′');
      } else break;
    }
    const big = base.getAttribute('data-big') === 'true';
    if (sub && sup) return this.el(big ? 'munderover' : 'msubsup', base, sub, sup);
    if (sub) return this.el(big ? 'munder' : 'msub', base, sub);
    if (sup) return this.el(big ? 'mover' : 'msup', base, sup);
    return base;
  }

  private atom(depth: number): Element | null {
    const ch = this.peek();
    if (ch === '{') {
      this.i += 1;
      const group = depth > MAX_DEPTH ? this.el('mrow') : this.sequence(depth + 1);
      if (this.peek() === '}') this.i += 1;
      return group;
    }
    if (ch === '\\') return this.command(depth);
    if (/[0-9.]/.test(ch)) {
      const match = /^[0-9]*\.?[0-9]+|^[0-9]+\.?/.exec(this.src.slice(this.i))!;
      this.i += match[0].length;
      return this.el('mn', match[0]);
    }
    this.i += 1;
    if (/[A-Za-z]/.test(ch)) return this.el('mi', ch);
    if (ch === '^' || ch === '_') return null;            // a script with no base: drop it
    return this.el('mo', ch === '-' ? '−' : ch === '*' ? '∗' : ch);
  }

  private command(depth: number): Element | null {
    this.i += 1;                                           // the backslash
    const match = /^[A-Za-z]+|^./.exec(this.src.slice(this.i));
    const name = match ? match[0] : '';
    this.i += name.length;
    if (!name) return null;
    switch (name) {
      case 'frac':
      case 'dfrac':
      case 'tfrac':
        return this.el('mfrac', this.argument(depth), this.argument(depth));
      case 'sqrt': {
        this.skipSpace();
        if (this.peek() === '[') {
          const end = this.src.indexOf(']', this.i);
          const index = end > this.i ? new Parser(this.src.slice(this.i + 1, end), this.doc).sequence(depth + 1) : null;
          this.i = end > this.i ? end + 1 : this.i + 1;
          const radicand = this.argument(depth);
          return index ? this.el('mroot', radicand, index) : this.el('msqrt', radicand);
        }
        return this.el('msqrt', this.argument(depth));
      }
      case 'text':
      case 'mathrm':
      case 'textbf':
      case 'operatorname': {
        this.skipSpace();
        if (this.peek() !== '{') return this.el('mtext', '');
        const end = this.src.indexOf('}', this.i);
        const text = this.src.slice(this.i + 1, end === -1 ? undefined : end);
        this.i = end === -1 ? this.src.length : end + 1;
        return this.el(name === 'operatorname' ? 'mi' : 'mtext', text);
      }
      case 'left':
      case 'right':
      case 'big':
      case 'Big':
      case 'bigl':
      case 'bigr': {
        this.skipSpace();
        if (this.peek() === '\\') return this.command(depth);
        const delimiter = this.peek();
        this.i += 1;
        return delimiter === '.' ? null : this.el('mo', delimiter);
      }
      case 'vec':
      case 'hat':
      case 'bar':
      case 'overline':
      case 'dot': {
        const accent = { vec: '→', hat: '^', bar: '¯', overline: '¯', dot: '˙' }[name]!;
        const over = this.el('mover', this.argument(depth), this.el('mo', accent));
        over.setAttribute('accent', 'true');
        return over;
      }
      default:
        break;
    }
    if (GREEK[name]) return this.el('mi', GREEK[name]!);
    if (BIG[name]) {
      const op = this.el('mo', BIG[name]!);
      op.setAttribute('data-big', 'true');
      op.setAttribute('largeop', 'true');
      return op;
    }
    if (FUNCTIONS.has(name)) {
      const fn = this.el('mi', name);
      if (name === 'lim') fn.setAttribute('data-big', 'true');
      return fn;
    }
    if (name in OPERATORS) return OPERATORS[name] ? this.el('mo', OPERATORS[name]!) : null;
    return this.el('mi', name);                           // unknown: show its name
  }
}

/** A <math> element for `tex` (display style). */
export function texToMathML(tex: string, doc: Document = document): Element {
  const math = doc.createElementNS(MATHML, 'math');
  math.setAttribute('display', 'block');
  math.append(new Parser(tex.slice(0, 300), doc).sequence(0));
  return math;
}
