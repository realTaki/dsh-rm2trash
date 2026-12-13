import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRmCommand } from '../src/rm-command.js';

function expected(paths, flags = {}) {
  return { paths, force: false, recursive: false, directory: false, permanent: false, ...flags };
}

function rejectAll(commands) {
  for (const raw of commands) assert.throws(() => parseRmCommand(raw), SyntaxError, JSON.stringify(raw));
}

// These are parser inputs only: none are passed to a shell or to the filesystem.
test('recognizes exact direct commands and multiple paths in source order', () => {
  for (const command of ['rm', '/bin/rm', '/usr/bin/rm', 'command\trm']) {
    assert.deepEqual(parseRmCommand(`\n\t ${command}\ta.txt ./b.txt b.txt /tmp/草稿📄.docx \n\n`),
      expected(['a.txt', './b.txt', 'b.txt', '/tmp/草稿📄.docx']));
  }
});

test('supports individual or grouped short flags and literal hyphen operands after --', () => {
  assert.deepEqual(parseRmCommand('rm -f receipt'), expected(['receipt'], { force: true }));
  assert.deepEqual(parseRmCommand('rm -R archive'), expected(['archive'], { recursive: true }));
  assert.deepEqual(parseRmCommand('rm -d empty'), expected(['empty'], { directory: true }));
  assert.deepEqual(parseRmCommand('rm -fRd -r -d -- -memo -- -f ordinary'),
    expected(['-memo', '--', '-f', 'ordinary'], { force: true, recursive: true, directory: true }));
  assert.deepEqual(parseRmCommand('rm - file ./-flag'), expected(['-', 'file', './-flag']));
  assert.deepEqual(parseRmCommand('rm "-d" "--" "-folder"'), expected(['-folder'], { directory: true }));
});

test('permanent mode requires an exact bare flag and delimiter before literal operands', () => {
  for (const command of ['rm', '/bin/rm', '/usr/bin/rm', 'command rm']) {
    assert.deepEqual(parseRmCommand(`${command} --permanent -- "draft one.txt" -r`),
      expected(['draft one.txt', '-r'], { permanent: true }));
  }
  assert.deepEqual(parseRmCommand('rm -- --permanent'), expected(['--permanent']));
  rejectAll([
    'rm --permanent a', 'rm "--permanent" -- a', 'rm --perm -- a', 'rm --permanent=true -- a',
    'rm --permanent\\ -- a', 'rm --permanent "--" a', 'rm --permanent -f -- a', 'rm -rf --permanent -- a',
    'rm --permanent --permanent -- a', 'rm file --permanent -- a', 'rm --permanent --', 'rm --permanent -- ""',
    'rm --permanent -- *.txt', 'rm --permanent -- a;b',
  ]);
});

test('preserves literal whitespace and joins adjacent quoted and unquoted fragments', () => {
  assert.deepEqual(parseRmCommand(String.raw`rm 'draft copy'.docx final\ memo "legal notes" a" b"' c'  tail\ `),
    expected(['draft copy.docx', 'final memo', 'legal notes', 'a b c', 'tail ']));
  assert.deepEqual(parseRmCommand('rm " leading" "trailing " " " a\u00a0b ""memo'),
    expected([' leading', 'trailing ', ' ', 'a\u00a0b', 'memo']));
  assert.deepEqual(parseRmCommand("rm 'O'\\''Brien' 'back\\slash'"), expected(["O'Brien", 'back\\slash']));
  assert.deepEqual(parseRmCommand(String.raw`rm "quote: \"; slash: \\; retain: \q"`),
    expected(['quote: "; slash: \\; retain: \\q']));
});

test('accepts quoted or escaped metacharacters only as literal filename data', () => {
  assert.deepEqual(parseRmCommand("rm -- '*(i)[?]' '#notes' ';|&<>' '$HOME `echo` $(id) ${VAR}' '~{a,b}!'"),
    expected(['*(i)[?]', '#notes', ';|&<>', '$HOME `echo` $(id) ${VAR}', '~{a,b}!']));
  assert.deepEqual(parseRmCommand(String.raw`rm "*.txt" doc\[1\]\?\*.txt x\;y \~memo`),
    expected(['*.txt', 'doc[1]?*.txt', 'x;y', '~memo']));
  assert.deepEqual(parseRmCommand('rm "\\$budget \\`memo\\`" \\#tag'), expected(['$budget `memo`', '#tag']));
});

test('rejects other executable spellings, wrappers, assignments, and command prefixes', () => {
  rejectAll([
    'rmdir x', 'RM x', './rm x', '/usr/local/bin/rm x', '/bin//rm x', 'rm.exe x',
    'r"m" x', '"rm" x', '\\rm x', 'command "rm" x', '"command" rm x',
    'command -p rm x', 'command -- rm x', 'command /bin/rm x', 'command command rm x',
    'env rm x', 'sudo rm x', 'exec rm x', 'time rm x', 'VAR=value rm x', 'builtin rm x',
    'bash -c "rm x"', '# comment\nrm x',
  ]);
});

test('rejects unquoted patterns, expansion, and active syntax in double quotes', () => {
  rejectAll([
    'rm *', 'rm a?.txt', 'rm file[12]', 'rm a{1,2}', 'rm ~/notes', 'rm file#fragment', 'rm x # comment',
    'rm $(id)', 'rm `id`', 'rm $PATH', 'rm ${HOME}/file', 'rm $((1+2))', "rm $'a\\n'", 'rm $"x"',
    'rm "$(id)"', 'rm "`id`"', 'rm "$HOME"', 'rm "!$"', 'rm !reference',
    'rm a"x"*', 'rm -- x*', 'rm <(echo x)', 'rm >(echo x)', 'rm @(x|y)',
  ]);
});

test('rejects redirects, operators, and any content on a second command line', () => {
  rejectAll([
    'rm a;rm b', 'rm a;', 'rm a && rm b', 'rm a||rm b', 'rm a|rm b', 'rm a&',
    'rm a>file', 'rm a 2>&1', 'rm a>>file', 'rm a <file', 'rm a <<EOF', '(rm a)', '{ rm a; }',
    'rm a\nrm b', 'rm a\n  b', 'rm\n a', 'rm a\n # comment', 'rm a\\\n b',
  ]);
});

test('rejects invalid, unsupported or ambiguously placed options and missing paths', () => {
  rejectAll([
    'rm -i a', 'rm -frI a', 'rm -v a', 'rm --force a', 'rm --recursive a', 'rm --- a', 'rm --=x a',
    'rm file -r', 'rm file -- -x', 'rm - -r', 'rm file "-leading"',
    '', ' \n\t ', 'rm', 'rm -f', 'rm --', 'command rm', 'rm ""', "rm file ''", 'rm -- ""',
  ]);
});

test('rejects malformed input and control characters without interpreting them', () => {
  rejectAll([
    'rm "file', "rm 'file", 'rm file\\', 'rm "file\\', 'rm "one\ntwo"', "rm 'one\ttwo'",
    'rm one\\\ttwo', 'rm one\r\ntwo', 'rm one\u000btwo', 'rm one\u000ctwo', 'rm x\u0000y',
    'rm x\u0085y', 'rm x\u202ey', 'rm x\u2028y', 'rm x\ud800y',
  ]);
  for (const invalid of [undefined, null, 1, ['rm', 'file'], { command: 'rm file' }]) {
    assert.throws(() => parseRmCommand(invalid), TypeError);
  }
});
