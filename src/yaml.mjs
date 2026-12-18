// A small YAML reader for GitHub workflow files. It covers what workflows
// use: block mappings and sequences, single- and multi-line flow collections,
// quoted and plain scalars, block scalars (| and >) and comments. Scalars stay
// strings (`true` is 'true'); an empty value is null. Anchors, aliases, tags
// and multiple documents are not supported: parseYaml throws, and the caller
// reports the file as unreadable instead of guessing.
const MAX_DEPTH = 64;

function indentOf(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

function quoteEnd(text, start) {
  const quote = text[start];
  for (let index = start + 1; index < text.length; index += 1) {
    if (quote === '"' && text[index] === '\\') { index += 1; continue; }
    if (text[index] === quote) {
      if (quote === "'" && text[index + 1] === "'") { index += 1; continue; }
      return index;
    }
  }
  return -1;
}

const OPENS_QUOTE = /[\s:,[{]/;

export function stripComment(text) {
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if ((character === '"' || character === "'") && (index === 0 || OPENS_QUOTE.test(text[index - 1]))) {
      const end = quoteEnd(text, index);
      if (end === -1) return text;
      index = end;
    } else if (character === '#' && (index === 0 || /\s/.test(text[index - 1]))) {
      return text.slice(0, index);
    }
  }
  return text;
}

function unquote(text) {
  if (text.length >= 2 && text[0] === '"' && text.at(-1) === '"') {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.length >= 2 && text[0] === "'" && text.at(-1) === "'") return text.slice(1, -1).replaceAll("''", "'");
  return text;
}

function scalar(raw) {
  const text = raw.trim();
  if (text === '' || text === '~' || text === 'null') return null;
  if (text[0] === '&' || text[0] === '*' || text[0] === '!') throw new Error('anchors, aliases and tags are not supported');
  return unquote(text);
}

// "key: rest" -> { key, rest }, or null when the text is not a mapping entry.
function splitKey(content) {
  if (content[0] === '"' || content[0] === "'") {
    const end = quoteEnd(content, 0);
    if (end === -1) return null;
    const match = /^\s*:(\s|$)/.exec(content.slice(end + 1));
    if (!match) return null;
    return { key: unquote(content.slice(0, end + 1)), rest: content.slice(end + 1 + match[0].length) };
  }
  if (/^[[{|>#]/.test(content)) return null;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (character === '#' && index > 0 && /\s/.test(content[index - 1])) return null;
    if (character === ':' && (index + 1 === content.length || /\s/.test(content[index + 1]))) {
      const key = content.slice(0, index).trim();
      return key === '' ? null : { key, rest: content.slice(index + 1) };
    }
  }
  return null;
}

function parseFlow(text) {
  let index = 0;
  const skip = () => { while (index < text.length && /\s/.test(text[index])) index += 1; };
  const plain = (stops) => {
    const start = index;
    while (index < text.length) {
      if (text.startsWith('${{', index)) {
        const close = text.indexOf('}}', index);
        index = close === -1 ? text.length : close + 2;
        continue;
      }
      if (stops.includes(text[index])) break;
      if (text[index] === ':' && stops.includes(':space') && (index + 1 >= text.length || /[\s,\]}]/.test(text[index + 1]))) break;
      index += 1;
    }
    return scalar(text.slice(start, index));
  };
  const value = (depth, inMapKey) => {
    if (depth > MAX_DEPTH) throw new Error('nesting too deep');
    skip();
    const character = text[index];
    if (character === '[') {
      index += 1;
      const list = [];
      for (;;) {
        skip();
        if (index >= text.length) throw new Error('unterminated flow sequence');
        if (text[index] === ']') { index += 1; return list; }
        list.push(value(depth + 1, false));
        skip();
        if (text[index] === ',') index += 1;
        else if (text[index] !== ']') throw new Error('bad flow sequence');
      }
    }
    if (character === '{') {
      index += 1;
      const map = Object.create(null);
      for (;;) {
        skip();
        if (index >= text.length) throw new Error('unterminated flow mapping');
        if (text[index] === '}') { index += 1; return map; }
        const key = value(depth + 1, true);
        skip();
        let entry = null;
        if (text[index] === ':') { index += 1; entry = value(depth + 1, false); }
        map[String(key)] = entry;
        skip();
        if (text[index] === ',') index += 1;
        else if (text[index] !== '}') throw new Error('bad flow mapping');
      }
    }
    if (character === '"' || character === "'") {
      const end = quoteEnd(text, index);
      if (end === -1) throw new Error('unterminated quote');
      const result = unquote(text.slice(index, end + 1));
      index = end + 1;
      return result;
    }
    return plain(inMapKey ? [',', '}', ']', ':space'] : [',', '}', ']']);
  };
  const result = value(0, false);
  skip();
  if (index < text.length) throw new Error('unexpected text after flow collection');
  return result;
}

function flowBalanced(text) {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if ((character === '"' || character === "'") && (index === 0 || OPENS_QUOTE.test(text[index - 1]))) {
      const end = quoteEnd(text, index);
      if (end === -1) return false;
      index = end;
    } else if (character === '[' || character === '{') depth += 1;
    else if (character === ']' || character === '}') depth -= 1;
  }
  return depth <= 0;
}

export function parseYaml(source) {
  const lines = String(source).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  let position = 0;

  const ignorable = (line) => {
    const trimmed = line.trim();
    return trimmed === '' || trimmed[0] === '#' || (trimmed === '---' && indentOf(line) === 0);
  };
  const peek = () => {
    while (position < lines.length && ignorable(lines[position])) position += 1;
    if (position >= lines.length) return null;
    if (/^ *\t/.test(lines[position])) throw new Error(`line ${position + 1}: tab used for indentation`);
    return lines[position];
  };
  const isItem = (content) => content === '-' || content.startsWith('- ');

  const blockScalar = (parentIndent) => {
    const collected = [];
    while (position < lines.length) {
      const line = lines[position];
      if (line.trim() !== '' && indentOf(line) <= parentIndent) break;
      collected.push(line);
      position += 1;
    }
    while (collected.length > 0 && collected.at(-1).trim() === '') collected.pop();
    const margin = Math.min(...collected.filter((line) => line.trim() !== '').map(indentOf));
    return collected.map((line) => line.slice(Number.isFinite(margin) ? margin : 0)).join('\n');
  };

  const flow = (first) => {
    let text = stripComment(first);
    let extra = 0;
    while (!flowBalanced(text)) {
      if (position >= lines.length || extra > 500) throw new Error('unterminated flow collection');
      text += ` ${stripComment(lines[position]).trim()}`;
      position += 1;
      extra += 1;
    }
    return parseFlow(text.trim());
  };

  // Value that starts on the same line as its key or its "- ".
  const inlineValue = (rest, parentIndent) => {
    const text = stripComment(rest).trim();
    if (/^[|>][+\-0-9]{0,2}$/.test(text)) return blockScalar(parentIndent);
    if (text[0] === '[' || text[0] === '{') return flow(rest.trim());
    let value = scalar(text);
    if (typeof value === 'string' && text[0] !== '"' && text[0] !== "'") {
      // A plain scalar may continue on more-indented lines.
      while (position < lines.length && lines[position].trim() !== '' && indentOf(lines[position]) > parentIndent && lines[position].trim()[0] !== '#') {
        value += ` ${stripComment(lines[position]).trim()}`;
        position += 1;
      }
    }
    return value;
  };

  const node = (minIndent, depth) => {
    if (depth > MAX_DEPTH) throw new Error('nesting too deep');
    const line = peek();
    if (line === null || indentOf(line) < minIndent) return null;
    const indent = indentOf(line);
    const content = line.slice(indent);
    if (isItem(content)) return sequence(indent, depth);
    if (splitKey(content)) return mapping(indent, depth);
    position += 1;
    return inlineValue(content, indent - 1);
  };

  const mapping = (indent, depth) => {
    const map = Object.create(null);
    for (;;) {
      const line = peek();
      if (line === null || indentOf(line) !== indent) break;
      const content = line.slice(indent);
      if (isItem(content)) break;
      const entry = splitKey(content);
      if (!entry) throw new Error(`line ${position + 1}: expected "key: value"`);
      position += 1;
      if (stripComment(entry.rest).trim() === '') {
        const next = peek();
        if (next !== null && indentOf(next) > indent) map[entry.key] = node(indent + 1, depth + 1);
        else if (next !== null && indentOf(next) === indent && isItem(next.slice(indent))) map[entry.key] = sequence(indent, depth + 1);
        else map[entry.key] = null;
      } else {
        map[entry.key] = inlineValue(entry.rest, indent);
      }
    }
    return map;
  };

  const sequence = (indent, depth) => {
    if (depth > MAX_DEPTH) throw new Error('nesting too deep');
    const list = [];
    for (;;) {
      const line = peek();
      if (line === null || indentOf(line) !== indent) break;
      const content = line.slice(indent);
      if (!isItem(content)) break;
      const after = content.slice(1);
      const rest = after.trimStart();
      const column = indent + 1 + (after.length - rest.length);
      if (stripComment(rest).trim() === '') {
        position += 1;
        const next = peek();
        list.push(next !== null && indentOf(next) > indent ? node(indent + 1, depth + 1) : null);
      } else if (isItem(rest)) {
        lines[position] = ' '.repeat(column) + rest;
        list.push(sequence(column, depth + 1));
      } else if (splitKey(rest)) {
        // "- key: value" starts a mapping whose keys align with `key`.
        lines[position] = ' '.repeat(column) + rest;
        list.push(mapping(column, depth + 1));
      } else {
        position += 1;
        list.push(inlineValue(rest, indent));
      }
    }
    return list;
  };

  const result = node(0, 0);
  if (peek() !== null) throw new Error(`line ${position + 1}: unexpected indentation or content`);
  return result;
}
