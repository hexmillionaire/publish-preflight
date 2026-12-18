// Everything read from a repository (file names, package fields, workflow
// values) and from the network is untrusted. Before it is printed or put in
// JSON, control, bidirectional and invisible characters are replaced with a
// visible \u{...} escape so they cannot rewrite a terminal line or hide text.
//
// Keep this file ASCII: the classes are written as escapes on purpose.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\u115F\u1160\u3164\uFFA0\u2800\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

const MAX_LENGTH = 400;

export function escapeText(value, maxLength = MAX_LENGTH) {
  let text = typeof value === 'string' ? value : String(value);
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}...`;
  return text.replace(UNSAFE, (character) => `\\u{${character.codePointAt(0).toString(16).toUpperCase()}}`);
}
