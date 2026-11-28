import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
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
  .replace('/* BOARD_JS */', () => script.replace(/<\/script/gi, '<\\/script'));
fs.writeFileSync(path.join(root, 'assets/board.html'), html);
