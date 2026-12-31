/*
 * importNames.ts
 *
 * The names an import statement can look up on disk. The check ledger uses them to decide which modules a
 * created, deleted or renamed file can affect without resolving every import again.
 */

import { ModuleImport } from '../parser/parser';
import { ImportResult } from './importResult';

// Every file in a package can satisfy `from package import *` through `__all__`.
export function wildcardName(directory: string) {
    return '*:' + directory;
}

export function collectImportNames(moduleImports: ModuleImport[], results: ImportResult[]): string[] {
    // Pyright resolves these for every file, including shadowing by a local module.
    const names = new Set<string>(['builtins', '__builtins__', '_typeshed', 'typing', 'typing_extensions']);
    // Implicit builtins results precede exactly one result per import statement.
    const offset = results.length - moduleImports.length;
    moduleImports.forEach((moduleImport, index) => {
        moduleImport.nameParts.forEach((name) => names.add(name));
        moduleImport.importedSymbols?.forEach((name) => names.add(name));
        // An empty set is a wildcard import (or a syntax error).
        if (moduleImport.importedSymbols?.size === 0) {
            results[offset + index].resolvedUris.forEach((uri) => {
                if (!uri.isEmpty()) {
                    names.add(wildcardName(uri.getDirectory().getFilePath()));
                }
            });
        }
    });
    return Array.from(names);
}
