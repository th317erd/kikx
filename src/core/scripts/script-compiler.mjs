'use strict';

// P6 slice (a) (plan section 7 P6, section 12.2(5)): DETERMINISTIC compile of
// AGIS-flavored script source into IR. The model never compiles its own
// script — this parser does, and validateScriptIR gates the output, closing
// the fidelity hole.
//
// Grammar (coordinator_v6 authoring syntax):
//   SCRIPT <name>
//   events { <event> -> <chain> }
//   phase <id> { >>>prose<<< | branch { "<when>" -> <chain | { chain }> } | events { ... } }
//   chain := item ("->" item)*   item := "say" | goto <label> | continue | ask ["…"] | end
// A chain WITHOUT braces after a branch condition is exactly one directive;
// WITH braces it chains until the closing brace.

const EVENT_NAME_RE = /^[A-Za-z0-9_]+/;
const KEYWORDS = new Set([ 'SCRIPT', 'events', 'phase', 'branch', 'goto', 'continue', 'ask', 'end' ]);

class Parser {
  constructor(source) {
    if (typeof source !== 'string' || source.trim() === '')
      throw new SyntaxError('script source must start with SCRIPT <name> (empty source)');
    this.src = source;
    this.pos = 0;
    this.line = 1;
  }

  fail(message) {
    throw new SyntaxError(`Syntax error at line ${this.line}: ${message}`);
  }

  advance(n = 1) {
    for (let i = 0; i < n && this.pos < this.src.length; i++) {
      if (this.src[this.pos] === '\n')
        this.line++;
      this.pos++;
    }
  }

  skipWs() {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]))
      this.advance();
  }

  peek(count = 1) {
    return this.src.slice(this.pos, this.pos + count);
  }

  atEnd() {
    this.skipWs();
    return this.pos >= this.src.length;
  }

  accept(token) {
    this.skipWs();
    if (this.src.startsWith(token, this.pos)) {
      this.advance(token.length);
      return true;
    }
    return false;
  }

  expect(token, what = token) {
    if (!this.accept(token))
      this.fail(`expected ${what}, found ${JSON.stringify(this.peek(24))}`);
  }

  readIdent(what = 'identifier') {
    this.skipWs();
    const match = EVENT_NAME_RE.exec(this.src.slice(this.pos));
    if (!match)
      this.fail(`expected ${what}, found ${JSON.stringify(this.peek(24))}`);
    this.advance(match[0].length);
    return match[0];
  }

  readString(what = 'string') {
    this.skipWs();
    if (this.src[this.pos] !== '"')
      this.fail(`expected ${what} in double quotes, found ${JSON.stringify(this.peek(24))}`);
    this.advance();
    let out = '';
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === '\\' && this.pos + 1 < this.src.length) {
        out += this.src[this.pos + 1];
        this.advance(2);
        continue;
      }
      if (ch === '"') {
        this.advance();
        return out;
      }
      out += ch;
      this.advance();
    }
    this.fail('unterminated string');
  }

  readProse() {
    this.skipWs();
    if (!this.src.startsWith('>>>', this.pos))
      return null;
    this.advance(3);
    const end = this.src.indexOf('<<<', this.pos);
    if (end === -1)
      this.fail('unterminated prose block (missing <<<)');
    const text = this.src.slice(this.pos, end).trim();
    this.advance(end - this.pos + 3);
    return text;
  }

  directiveItem() {
    this.skipWs();
    const ch = this.src[this.pos];
    if (ch === '"')
      return { say: this.readString() };
    const word = this.peek(8);
    if (word.startsWith('goto')) {
      this.advance(4);
      return { goto: this.readIdent('goto target') };
    }
    if (word.startsWith('continue')) {
      this.advance(8);
      return { continue: true };
    }
    if (word.startsWith('ask')) {
      this.advance(3);
      if (this.src[this.pos] === '"')
        return { ask: this.readString() };
      return { ask: true };
    }
    if (word.startsWith('end')) {
      this.advance(3);
      return { end: true };
    }
    this.fail(`expected a directive (string, goto, continue, ask, end), found ${JSON.stringify(this.peek(24))}`);
  }

  // Parse a directive chain: one item, then '->'-separated items while the
  // arrows are present. Chain ends at the first token that is not '->'.
  directiveChain() {
    const items = [ this.directiveItem() ];
    while (this.accept('->'))
      items.push(this.directiveItem());
    return items;
  }

  mergeChain(items) {
    return Object.assign({}, ...items);
  }

  parse() {
    this.skipWs();
    if (this.accept('SCRIPT'))
      this.readIdent('script name');
    else
      this.fail('source must start with SCRIPT <name>');

    const ir = { version: 1, events: {}, phases: [] };
    while (!this.atEnd()) {
      // Legacy trailer convention: top-level prose (the fixed terminator)
      // and a closing END marker are authoring-time structure, not
      // executable nodes — skip them the way the four original templates
      // carry them.
      if (this.accept('END'))
        break;
      if (this.readProse() !== null)
        continue;
      if (this.accept('events')) {
        Object.assign(ir.events, this.parseEventBlock());
        continue;
      }
      if (this.accept('phase'))
        ir.phases.push(this.parsePhase());
      else
        this.fail(`expected phase or events, found ${JSON.stringify(this.peek(24))}`);
    }
    if (ir.phases.length === 0)
      throw new SyntaxError('script must declare at least one phase');
    return ir;
  }

  parseEventBlock() {
    this.expect('{', 'opening brace of events block');
    const handlers = {};
    while (!this.accept('}')) {
      if (this.atEnd())
        this.fail('unterminated events block');
      const name = this.readIdent('event name');
      this.expect('->', "'->' after event name");
      handlers[name] = this.mergeChain(this.directiveChain());
    }
    return handlers;
  }

  parsePhase() {
    const id = this.readIdent('phase id');
    this.expect('{', 'opening brace of phase body');
    const phase = { id, prose: [] };
    let hasBranch = false;
    let hasEvents = false;
    while (!this.accept('}')) {
      if (this.atEnd())
        this.fail(`unterminated phase ${id}`);
      const prose = this.readProse();
      if (prose !== null) {
        phase.prose.push(prose);
        continue;
      }
      if (this.accept('branch')) {
        if (hasBranch)
          this.fail(`phase ${id}: duplicate branch block`);
        hasBranch = true;
        phase.branch = this.parseBranch();
        continue;
      }
      if (this.accept('events')) {
        hasEvents = true;
        phase.events = this.parseEventBlock();
        continue;
      }
      this.fail(`expected prose, branch, or events in phase ${id}, found ${JSON.stringify(this.peek(24))}`);
    }
    return phase;
  }

  parseBranch() {
    this.expect('{', 'opening brace of branch block');
    const arms = [];
    while (!this.accept('}')) {
      if (this.atEnd())
        this.fail('unterminated branch block');
      const when = this.readString('branch condition');
      this.expect('->', "'->' after branch condition");
      let then;
      if (this.accept('{')) {
        then = [];
        while (!this.accept('}')) {
          if (this.atEnd())
            this.fail('unterminated directive block');
          this.accept('->');
          then.push(this.directiveItem());
        }
      } else {
        then = [ this.directiveItem() ];
      }
      arms.push({ when, then });
    }
    if (arms.length === 0)
      throw new SyntaxError('branch block must declare at least one condition');
    return arms;
  }
}

export function compileScriptSource(source) {
  const ir = new Parser(source).parse();
  // Prose is authoring-time context for briefs; it is not part of the
  // execution contract — drop empty containers for a tidy IR.
  for (const phase of ir.phases) {
    if (phase.prose.length === 0)
      delete phase.prose;
  }
  if (Object.keys(ir.events).length === 0)
    delete ir.events;
  return ir;
}
