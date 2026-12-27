import { readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const repo = new URL('../../../../', import.meta.url);
const checkout = '/temporary source/项目';
const home = '/test user';
const support = posix.join(home, 'Library/Application Support');
const app = posix.join(support, 'CodexInlineTranslator');
const registration = posix.join(support, 'Google/Chrome/NativeMessagingHosts/local.codex.inline_translator.json');

// Read declarations only. Importing the installer would modify the machine running CI.
function installation() {
  const source = readFileSync(new URL('scripts/install.mjs', repo), 'utf8');
  const script = ts.createSourceFile('install.mjs', source, ts.ScriptTarget.Latest, true);
  const paths = new Map<string, string>();
  const calls: ts.CallExpression[] = [];

  function value(node?: ts.Expression): string | undefined {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isIdentifier(node)) return paths.get(node.text);
    if (ts.isPropertyAccessExpression(node) && node.getText() === 'process.execPath') return '/test node/bin/node';
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = value(node.left), right = value(node.right);
      if (left !== undefined && right !== undefined) return left + right;
    }
    if (!ts.isCallExpression(node)) return;
    const op = node.expression.getText();
    if (op === 'homedir') return home;
    if (op === 'fileURLToPath' && node.arguments[0]?.getText() === 'import.meta.url') {
      return posix.join(checkout, 'scripts/install.mjs');
    }
    const args = node.arguments.map(value);
    if (!args.every(arg => arg !== undefined)) return;
    if (op === 'join') return posix.join(...args);
    if (op === 'dirname') return posix.dirname(args[0]);
    // Mark quoted arguments, without evaluating any JavaScript or shell commands.
    if (op === 'shellQuote') return '<' + args[0] + '>';
  }

  for (const stmt of script.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const path = value(decl.initializer);
        if (path !== undefined) paths.set(decl.name.getText(), path);
      }
    }
    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) calls.push(stmt.expression);
  }
  function call(op: string, path: string) {
    const matches = calls.filter(c => c.expression.getText() === op && value(c.arguments[0]) === path);
    expect(matches, op + ' ' + path).toHaveLength(1);
    return matches[0].arguments;
  }
  return { call, value };
}

function property(node: ts.Expression, name: string) {
  if (ts.isObjectLiteralExpression(node)) {
    for (const p of node.properties) {
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        && p.name.text === name) return p.initializer;
    }
  }
  throw new Error('Missing installation property: ' + name);
}

it('registers a self-contained native helper even if Chrome cannot read the source checkout', () => {
  const { call, value } = installation();
  const payload = call('writeFileSync', registration)[1];
  if (!ts.isCallExpression(payload) || payload.expression.getText() !== 'JSON.stringify') {
    throw new Error('Missing native manifest');
  }
  const launcher = value(property(payload.arguments[0], 'path'));
  expect(launcher).toBe(posix.join(app, 'native-host'));
  const mode = call('chmodSync', launcher!)[1];
  expect(ts.isNumericLiteral(mode) && (Number(mode.text) & 0o100) !== 0).toBe(true);
  const body = value(call('writeFileSync', launcher!)[1]);
  expect(body).toContain('exec </test node/bin/node> <' + posix.join(app, 'bridge/native-host.mjs') + '>');
  expect(body).not.toContain(checkout);

  for (const dir of ['bridge', 'node_modules/ws']) {
    const copy = call('cpSync', posix.join(checkout, dir));
    expect(value(copy[1])).toBe(posix.join(app, dir));
    expect(property(copy[2], 'recursive').kind).toBe(ts.SyntaxKind.TrueKeyword);
  }
  for (const file of ['bridge/native-host.mjs', 'bridge/server.mjs']) {
    expect(statSync(new URL(file, repo)).isFile()).toBe(true);
  }
});
