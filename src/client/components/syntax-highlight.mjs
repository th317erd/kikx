'use strict';

// Minimal, dependency-free bash highlighter for tool output details. P2-B moved
// tokenization to the pure `bash-tokenizer.mjs` module (shared with the
// content-prep worker); this file only builds DOM nodes from token descriptors
// (never innerHTML) so arbitrary tool output cannot inject markup.

import { tokenizeBash } from '../lib/bash-tokenizer.mjs';

export function highlightBashNodes(text, ownerDocument = globalThis.document) {
  return bashDescriptorsToNodes(tokenizeBash(text), ownerDocument);
}

export function bashDescriptorsToNodes(descriptors, ownerDocument = globalThis.document) {
  let nodes = [];
  for (let descriptor of descriptors || []) {
    let text = typeof descriptor?.text === 'string' ? descriptor.text : String(descriptor?.text ?? '');
    if (!text)
      continue;
    let className = typeof descriptor?.className === 'string' ? descriptor.className : '';
    nodes.push(className ? spanNode(ownerDocument, text, className) : ownerDocument.createTextNode(text));
  }
  return nodes;
}

// Replace `element`'s children with highlighted nodes.
export function highlightBashInto(element, text) {
  return highlightBashDescriptorsInto(element, tokenizeBash(text));
}

export function highlightBashDescriptorsInto(element, descriptors) {
  let doc = element.ownerDocument || globalThis.document;
  element.textContent = '';
  for (let node of bashDescriptorsToNodes(descriptors, doc))
    element.appendChild(node);
  return element;
}

function spanNode(ownerDocument, text, className) {
  let node = ownerDocument.createElement('span');
  if (className)
    node.className = className;
  node.textContent = text;
  return node;
}
