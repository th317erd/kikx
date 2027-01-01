'use strict';

// P2-B: pure bash tokenizer shared by main-thread highlighting and the
// content-prep worker. Returns [{ text, className }] descriptors; main creates
// text/span nodes from them and never injects HTML.

const KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'function', 'return', 'export', 'local', 'readonly', 'source',
  'set', 'unset', 'shift', 'trap', 'exit', 'break', 'continue',
]);

const TOKEN_PATTERN = /(#.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|(\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?$!-])|(\s-{1,2}[A-Za-z0-9][A-Za-z0-9_-]*)|([A-Za-z_][A-Za-z0-9_]*)|(\d+(?:\.\d+)?)/g;

function pushPlain(descriptors, text) {
  if (text)
    descriptors.push({ text, className: '' });
}

function pushToken(descriptors, text, className) {
  descriptors.push({ text, className: className || '' });
}

export function tokenizeBash(text) {
  let descriptors = [];

  for (let line of String(text ?? '').split('\n')) {
    let index = 0;
    let atCommandStart = true;
    let match;
    TOKEN_PATTERN.lastIndex = 0;

    while ((match = TOKEN_PATTERN.exec(line))) {
      if (match.index > index)
        pushPlain(descriptors, line.slice(index, match.index));
      index = match.index + match[0].length;

      let [ token, comment, string, variable, flag, word, number ] = match;
      if (comment) {
        pushToken(descriptors, token, 'bash-comment');
      } else if (string) {
        pushToken(descriptors, token, 'bash-string');
      } else if (variable) {
        pushToken(descriptors, token, 'bash-var');
      } else if (flag) {
        pushToken(descriptors, token, 'bash-flag');
      } else if (word) {
        let className = '';
        if (KEYWORDS.has(word.toLowerCase()))
          className = 'bash-keyword';
        else if (atCommandStart)
          className = 'bash-command';

        pushToken(descriptors, token, className);
        atCommandStart = false;
      } else if (number) {
        pushToken(descriptors, token, 'bash-number');
      } else {
        pushPlain(descriptors, token);
      }
    }

    if (index < line.length)
      pushPlain(descriptors, line.slice(index));
    descriptors.push({ text: '\n', className: '' });
  }

  // Drop the newline added after the final line.
  if (descriptors.length > 0)
    descriptors.pop();

  return descriptors;
}
