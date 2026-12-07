import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';
import { PhelNreplConnection } from '../../../phelNreplClient';
import { PhelNreplInspector } from '../../../phelNreplInspector';
import { activateExtension, projectFolder, projectPath, waitFor } from './support';

describe('the nREPL inspector against a real Phel', function () {
    it('expands a mixed value, fetches another page, and clears the old session', async function () {
        await activateExtension();
        const silentOutput = { append: () => undefined, appendLine: () => undefined };
        const conn = await PhelNreplConnection.connect(
            projectFolder(),
            silentOutput,
            projectPath('bin', 'phel')
        );
        const tree = new PhelNreplInspector();
        try {
            const source = '[{:inner (new DateTimeImmutable)} (vec (range 40))]';
            assert.equal(await tree.inspect(conn, source, undefined, silentOutput), true);
            const [root] = await tree.getChildren();
            assert.equal(root.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
            const [map, numbers] = await tree.getChildren(root);
            const [object] = await tree.getChildren(map);
            assert.match(String(object.description), /DateTimeImmutable/);

            const page = await tree.getChildren(numbers);
            assert.equal(page.length, 17);
            assert.equal(page[16].label, 'Load more');
            const more = page[16].command;
            assert.ok(more);
            await vscode.commands.executeCommand(more.command, ...(more.arguments ?? []));
            const extended = await tree.getChildren(numbers);
            assert.equal(extended.length, 33);
            assert.match(String(extended[16].description), /integer 16/);

            const { session } = await conn.requestFields({ op: 'describe' });
            assert.equal(typeof session, 'string');
            const second = await PhelNreplConnection.connect(
                projectFolder(),
                silentOutput,
                projectPath('bin', 'phel')
            );
            try {
                await second.requestFields({ op: 'close', session });
                const lastPage = extended[32].command;
                assert.ok(lastPage);
                await vscode.commands.executeCommand(
                    lastPage.command,
                    ...(lastPage.arguments ?? [])
                );
            } finally {
                second.dispose();
            }
            assert.equal(conn.connected, true);
            assert.notEqual((await conn.requestFields({ op: 'describe' }))['session'], session);
            assert.deepEqual(await tree.getChildren(), []);
            assert.deepEqual(await tree.getChildren(root), []);
        } finally {
            tree.dispose();
            conn.dispose();
            await waitFor('the inspector server to stop', async () => {
                try {
                    await fs.access(projectPath('.nrepl-port'));
                    return undefined;
                } catch {
                    return true;
                }
            });
        }
    });
});
