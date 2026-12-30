import { expect } from 'chai';
import fs from 'fs';
import { describe, it } from 'mocha';
import path from 'path';
import ts from 'typescript';
import { fileURLToPath } from 'url';

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const c8Config: { exclude: string[] } = JSON.parse(fs.readFileSync(path.join(apiRoot, '.c8rc.json'), 'utf8'));

// The `.interface.ts` files c8 measures despite the `*.interface.ts` exclude, because they hold runtime code.
const reIncludedFiles = c8Config.exclude
  .filter((pattern) => pattern.startsWith('!'))
  .map((pattern) => pattern.slice(1));

// The files c8 leaves out by name, not by a glob.
const excludedFiles = c8Config.exclude.filter((pattern) => !pattern.startsWith('!') && !/[*?{}@()[\]]/.test(pattern));

/**
 * Whether a TypeScript file compiles to no JavaScript, so it holds types only.
 *
 * @param {string} relativePath - The file's path from the api folder.
 * @return {boolean} True when the compiled file is empty.
 */
const isTypeOnly = (relativePath: string): boolean => {
  const source = fs.readFileSync(path.join(apiRoot, relativePath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true }
  });

  return outputText.replace('export {};', '').trim() === '';
};

describe('c8 config', () => {
  it('leaves out of coverage only the .interface.ts files that hold types alone', () => {
    // Verifies: c8 reports every line of a file the tests never load as missed, so type-only files are excluded,
    // and a .interface.ts file with runtime code must be re-included by name to keep its code measured
    // c8 never measures the mocks and integration folders, so their files need no re-include.
    const interfaceFiles = fs.globSync('src/**/*.interface.ts', {
      cwd: apiRoot,
      exclude: ['src/__mocks__/**', 'src/__integration__/**']
    });

    const runtimeFilesLeftOut = interfaceFiles.filter((file) => !reIncludedFiles.includes(file) && !isTypeOnly(file));

    expect(runtimeFilesLeftOut, 'add these to .c8rc.json as "!<path>" excludes').to.be.empty;
  });

  it('re-includes only .interface.ts files that exist and hold runtime code', () => {
    const staleFiles = reIncludedFiles.filter((file) => !fs.existsSync(path.join(apiRoot, file)) || isTypeOnly(file));

    expect(staleFiles, 'remove these "!<path>" excludes from .c8rc.json').to.be.empty;
  });

  it('leaves out by name only files that exist and hold types alone', () => {
    const wrongFiles = excludedFiles.filter((file) => !fs.existsSync(path.join(apiRoot, file)) || !isTypeOnly(file));

    expect(wrongFiles, 'these files hold runtime code or no longer exist').to.be.empty;
  });
});
