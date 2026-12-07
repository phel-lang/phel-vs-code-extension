import * as vscode from 'vscode';
import type { NreplOutput, PhelNreplConnection } from './phelNreplClient';
import { type Inspection, InspectionUnavailable, startInspection } from './phelNreplInspection';

type Node = Inspection['root'];

class ValueItem extends vscode.TreeItem {
    children?: vscode.TreeItem[];
    loading?: Promise<vscode.TreeItem[]>;
    nextOffset = 0;

    constructor(
        readonly node: Node,
        readonly inspection: Inspection
    ) {
        super(
            node.label || node.kind,
            node.expandable
                ? vscode.TreeItemCollapsibleState.Collapsed
                : vscode.TreeItemCollapsibleState.None
        );
        this.description = [
            node.label ? node.kind : '',
            node.preview,
            node.truncated ? '(truncated)' : '',
        ]
            .filter(Boolean)
            .join(' ');
        this.tooltip = this.description;
        this.accessibilityInformation = { label: [this.label, this.description].join(' ') };
    }
}

const VIEW = 'phel.nreplInspector';

export class PhelNreplInspector
    implements vscode.Disposable, vscode.TreeDataProvider<vscode.TreeItem>
{
    private readonly changes = new vscode.EventEmitter<vscode.TreeItem | undefined>();
    readonly onDidChangeTreeData = this.changes.event;
    private readonly view = vscode.window.createTreeView(VIEW, { treeDataProvider: this });
    private readonly more = vscode.commands.registerCommand(
        'phel.nreplInspector.more',
        async (item: ValueItem, offset: number) => {
            if (
                !(item instanceof ValueItem) ||
                this.root?.inspection !== item.inspection ||
                item.loading ||
                offset !== item.nextOffset
            ) {
                return;
            }
            await this.load(item, offset);
            this.changes.fire(item);
        }
    );
    private conn?: PhelNreplConnection;
    private root?: ValueItem;
    private opening = false;

    constructor() {
        this.view.message = 'Evaluate a form to inspect its value.';
    }

    async inspect(
        conn: PhelNreplConnection,
        source: string,
        namespace: string | undefined,
        output: NreplOutput
    ): Promise<boolean> {
        if (this.opening) {
            void vscode.window.showInformationMessage('Phel is already opening an inspection.');
            return true;
        }
        this.opening = true;
        try {
            const previous = this.clear();
            await previous?.release().catch(() => undefined);
            this.conn = conn;
            const inspection = await startInspection(conn, source, namespace);
            if (!inspection) {
                this.view.message = 'This nREPL server does not support value inspection.';
                return false;
            }
            if (this.conn !== conn || !conn.connected) {
                await inspection.release().catch(() => undefined);
                return true;
            }
            if (inspection.output) {
                output.appendLine(inspection.output);
            }
            if (inspection.outputTruncated) {
                output.appendLine('nREPL inspection output was truncated by the server.');
            }
            this.root = new ValueItem(inspection.root, inspection);
            this.view.message = undefined;
            this.changes.fire(undefined);
            await vscode.commands.executeCommand('setContext', VIEW, true);
            await vscode.commands.executeCommand(`${VIEW}.focus`);
            return true;
        } finally {
            this.opening = false;
        }
    }

    clearConnection(conn: PhelNreplConnection, release = true): void {
        if (this.conn === conn) {
            const inspection = this.clear();
            if (release && conn.connected) {
                void inspection?.release().catch(() => undefined);
            }
        }
    }

    private clear(): Inspection | undefined {
        const previous = this.root?.inspection;
        this.conn = undefined;
        this.root = undefined;
        this.view.message = 'No value to inspect. Evaluate a form in the current nREPL session.';
        this.changes.fire(undefined);
        return previous;
    }

    getTreeItem(item: vscode.TreeItem): vscode.TreeItem {
        return item;
    }

    getChildren(item?: vscode.TreeItem): vscode.TreeItem[] | Promise<vscode.TreeItem[]> {
        if (!item) {
            return this.root ? [this.root] : [];
        }
        if (
            !(item instanceof ValueItem) ||
            this.root?.inspection !== item.inspection ||
            !item.node.expandable
        ) {
            return [];
        }
        return item.loading ?? item.children ?? this.load(item, 0);
    }

    private load(item: ValueItem, offset: number): Promise<vscode.TreeItem[]> {
        const nextPage = (next: number, label: string): vscode.TreeItem => {
            const more = new vscode.TreeItem(label);
            more.command = {
                command: 'phel.nreplInspector.more',
                title: label,
                arguments: [item, next],
            };
            return more;
        };
        const prior = offset === 0 ? [] : (item.children ?? []).slice(0, -1);
        item.loading = item.inspection
            .page(item.node.handle, offset)
            .then(
                (page) => {
                    item.nextOffset = page.nextOffset;
                    const children: vscode.TreeItem[] = [
                        ...prior,
                        ...page.children.map((node) => new ValueItem(node, item.inspection)),
                    ];
                    if (page.nextOffset !== -1) {
                        children.push(nextPage(page.nextOffset, 'Load more'));
                    } else if (page.truncated) {
                        children.push(
                            new vscode.TreeItem('Remaining children are unavailable or truncated')
                        );
                    }
                    return children;
                },
                (error) => {
                    if (
                        error instanceof InspectionUnavailable &&
                        this.root?.inspection === item.inspection
                    ) {
                        this.clear();
                        this.view.message =
                            'This inspection expired. Evaluate a form to start another inspection.';
                        return [];
                    }
                    return [...prior, nextPage(offset, 'Could not load children. Retry')];
                }
            )
            .then((children) => {
                item.children = children;
                return this.root?.inspection === item.inspection ? children : [];
            })
            .finally(() => {
                item.loading = undefined;
            });
        return item.loading;
    }

    dispose(): void {
        void this.clear()
            ?.release()
            .catch(() => undefined);
        this.more.dispose();
        this.view.dispose();
        this.changes.dispose();
    }
}
