import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(root, '.antigravity-plugin', 'plugin.json'), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(version)) {
  throw new Error('Invalid plugin version for the board');
}
const { RUNTIME_VERSION } = await import('../dist/runtime-version.js');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (version !== RUNTIME_VERSION || version !== pkg.version) throw new Error('Server, board and package versions must match.');
const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.ui.json'), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(String(diagnostic.messageText)); },
});
const program = ts.createProgram(config.fileNames, config.options);
let modules = '';
const emit = program.emit(undefined, (_file, source) => { modules = source; });
const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program), ...emit.diagnostics];
if (diagnostics.length) {
  throw new Error(ts.formatDiagnostics(diagnostics, {
    getCurrentDirectory: () => root, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }));
}

// tsc's named AMD modules are emitted in dependency order. All modules and
// their exports live inside this closure, including the shared wire types.
const script = `(() => {
  "use strict";
  const exportsByName = new Map();
  function define(name, dependencies, factory) {
    const exports = {};
    const args = dependencies.map(id => {
      if (id === 'exports') return exports;
      if (id === 'require') return undefined;
      if (!exportsByName.has(id)) throw new Error('Unknown board module: ' + id);
      return exportsByName.get(id);
    });
    factory(...args);
    exportsByName.set(name, exports);
  }
  ${modules}
})();`;
const read = file => fs.readFileSync(path.join(root, 'ui', file), 'utf8');
const html = read('board.html')
  .replace('/* BOARD_CSS */', () => read('board.css'))
  .replace('/* BOARD_JS */', () => script.replace(/<\/script/gi, '<\\/script'))
  .replaceAll('__PASSBOX_VERSION__', version);
fs.writeFileSync(path.join(root, 'assets/board.html'), html);
