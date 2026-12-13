const executables = new Set(['rm', '/bin/rm', '/usr/bin/rm']);
const bareSyntax = '#$&()*;<>?[]`{|}~!';
const doubleQuoteEscapes = '"\\$`';
// Allow space and tab as word separators, and LF only outside the command.
// Do not reinterpret CR or other control characters as Bash whitespace.
const unsafeCharacter = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}\u2028\u2029]/u;

function wordsFrom(raw) {
  if (typeof raw !== 'string') throw new TypeError('Expected an rm command string.');
  if (unsafeCharacter.test(raw)) throw new SyntaxError('Invalid character in rm command.');

  const words = [];
  let word;
  let quote;
  let ended = false;
  const finishWord = () => {
    if (word) words.push(word);
    word = undefined;
  };

  for (let i = 0; i < raw.length; ++i) {
    const c = raw[i];
    if (c === '\n' && !quote) {
      finishWord();
      ended = words.length > 0;
      continue;
    }
    if ((c === ' ' || c === '\t') && !quote) {
      finishWord();
      continue;
    }
    if (ended || c === '\n' || c === '\t') throw new SyntaxError('Expected one direct rm command.');

    word ??= { text: '', bare: true };
    if (c === '\\' && quote !== "'") {
      const next = raw[i + 1];
      if (next === undefined || next === '\n' || next === '\t') {
        throw new SyntaxError('Invalid backslash escape in rm command.');
      }
      word.bare = false;
      // In double quotes, a backslash before an ordinary character stays literal.
      if (!quote || doubleQuoteEscapes.includes(next)) {
        word.text += next;
        ++i;
      } else {
        word.text += c;
      }
    } else if (quote) {
      if (c === quote) quote = undefined;
      else if (quote === '"' && '$`!'.includes(c)) throw new SyntaxError('Expansion is not supported in rm commands.');
      else word.text += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word.bare = false;
    } else if (bareSyntax.includes(c)) {
      throw new SyntaxError('Unsupported shell syntax in rm command. Quote or escape literal filename characters.');
    } else {
      word.text += c;
    }
  }

  if (quote) throw new SyntaxError('Unclosed quote in rm command.');
  finishWord();
  return words;
}

// Recognize only a literal direct invocation. Short options f/r/R/d (including
// bundles) and -- must precede the operands; accepting later options could mean
// different things on GNU and BSD rm. A lone - is an operand, not an option.
// Every call must name at least one path. This only parses syntax: it neither
// validates targets nor grants permission. Never pass the input to a shell.
export function parseRmCommand(raw) {
  const words = wordsFrom(raw);
  const prefixed = words[0]?.bare && words[0].text === 'command';
  const exe = words[prefixed ? 1 : 0];
  if (!exe?.bare || !executables.has(exe.text) || (prefixed && exe.text !== 'rm')) {
    throw new SyntaxError('Expected rm, /bin/rm, /usr/bin/rm, or command rm.');
  }

  const start = prefixed ? 2 : 1;
  const result = { paths: [], force: false, recursive: false, directory: false, permanent: false };
  if (words[start]?.bare && words[start].text === '--permanent') {
    if (!words[start + 1]?.bare || words[start + 1].text !== '--') {
      throw new SyntaxError('Permanent deletion requires exactly rm --permanent -- <literal paths>, with no other options.');
    }
    const paths = words.slice(start + 2).map(word => word.text);
    if (!paths.length || paths.some(path => !path)) throw new SyntaxError('Name at least one nonempty file path.');
    return { ...result, paths, permanent: true };
  }

  let literalOperands = false;
  for (let i = start; i < words.length; ++i) {
    const { text } = words[i];
    if (!text) throw new SyntaxError('Empty path in rm command.');
    if (literalOperands || text === '-' || !text.startsWith('-')) {
      result.paths.push(text);
    } else if (result.paths.length) {
      throw new SyntaxError('Options must precede paths in an rm command. Use -- before hyphen-leading paths.');
    } else if (text === '--') {
      literalOperands = true;
    } else {
      if (!/^-[frRd]+$/.test(text)) throw new SyntaxError('Unsupported rm option. Use -f, -r, -R, -d for recoverable removal, or exactly rm --permanent -- <literal paths>.');
      if (text.includes('f')) result.force = true;
      if (text.includes('r') || text.includes('R')) result.recursive = true;
      if (text.includes('d')) result.directory = true;
    }
  }
  if (!result.paths.length) throw new SyntaxError('The rm command must name at least one path.');
  return result;
}
