// Verify the bundle split and load the deferred entry points in a real VS Code host.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { activateExtension } from './helpers';

const DIST = path.resolve(__dirname, '../../../dist');

interface Metafile {
    outputs: Record<string, { bytes: number; inputs: Record<string, unknown> }>;
}

describe('shipped bundles', function () {
    let metafile: Metafile;

    before(async function () {
        await activateExtension();
        const meta = path.join(DIST, 'meta.json');
        assert.equal(fs.existsSync(meta), true, `${meta} is missing; run \`npm run bundle\``);
        metafile = JSON.parse(fs.readFileSync(meta, 'utf-8')) as Metafile;
    });

    it('emits the activation bundle and the deferred siblings', function () {
        const emitted = Object.keys(metafile.outputs).filter((f) => f.endsWith('.js'));
        assert.deepEqual(emitted.sort(), [
            'dist/extension.js',
            'dist/phelDebugAdapter.js',
            'dist/phelLanguageClient.js',
            'dist/phelNreplClient.js',
            'dist/phelNreplInspector.js',
        ]);
    });

    it('keeps the language client and the debug adapter out of the activation bundle', function () {
        const inputs = Object.keys(metafile.outputs['dist/extension.js'].inputs);
        const leaked = inputs.filter((input) =>
            /vscode-languageclient|vscode-jsonrpc|vscode-languageserver|@vscode\/debugadapter|phelDebugAdapter\.ts|phelNrepl(?:Client|Inspector)\.ts/.test(
                input
            )
        );
        assert.deepEqual(
            leaked,
            [],
            'these belong in a deferred bundle, not on the activation path'
        );
    });

    it('loads the deferred bundles from the extension host', async function () {
        const client = await importDist('phelLanguageClient.js');
        assert.equal(typeof client.startLanguageClient, 'function');

        const adapter = await importDist('phelDebugAdapter.js');
        assert.equal(typeof adapter.PhelDebugSession, 'function');

        const nrepl = await importDist('phelNreplClient.js');
        assert.equal(typeof nrepl.PhelNreplConnection, 'function');

        const inspector = await importDist('phelNreplInspector.js');
        assert.equal(typeof inspector.PhelNreplInspector, 'function');
    });
});

/**
 * Load a sibling bundle exactly as `src/extension.ts` does — a dynamic import
 * of the emitted CommonJS file, which is the part with something to prove.
 */
async function importDist(file: string): Promise<Record<string, unknown>> {
    const full = path.join(DIST, file);
    assert.equal(fs.existsSync(full), true, `${full} was not packaged`);
    return (await import(pathToFileURL(full).href)) as Record<string, unknown>;
}
