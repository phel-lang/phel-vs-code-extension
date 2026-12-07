// nREPL integration: commands that connect to a `phel nrepl` server and run
// structured ops against the live runtime.
//
//   phel.nrepl.connect / phel.nrepl.disconnect
//   phel.nrepl.eval            — eval the form under the cursor, show the result
//   phel.nrepl.evalInline      — eval the form under the cursor, show `=> …` inline
//   phel.nrepl.evalSelection   — eval the selection
//   phel.nrepl.evalToComment   — eval the form, write the value under it as `;; => …`
//   phel.nrepl.evalAndReplace  — eval the form, replace it with its value
//   phel.nrepl.showResult      — open the last value in a read-only document
//   phel.nrepl.loadFile        — load the whole file
//   phel.nrepl.reload          — reload changed namespaces
//   phel.nrepl.reloadAll       — reload every project namespace
//   phel.nrepl.runTestsInNs    — run every test in the current file's namespace
//   phel.nrepl.runTestUnderCursor — run the single deftest under the cursor
//
// Unlike the terminal REPL, results come back as structured frames, so we can
// show the value, captured stdout, and errors distinctly. A connection is
// started lazily per workspace folder and reused. When `phel.nrepl.reloadOnSave`
// is enabled, saving a `.phel` file triggers a reload of changed namespaces,
// and while a connection is live hovering a symbol shows its current value
// (see phelNreplHoverProvider.ts). The Test Explorer borrows a live connection
// the same way, through `runTestsViaNrepl` / `reloadViaNrepl`. None of the three
// opens a connection on its own.

import * as vscode from 'vscode';
import { type EvalEdit, commentResultEdit, replaceFormEdit } from './phelEvalEdits';
import type { PhelNreplConnection } from './phelNreplClient';
import { isErrorResult, type OpResult } from './phelNreplResult';
import { parseNsForm } from './phelNsAnalyzer';
import { topLevelFormAt } from './phelRepl';
import { folderForDocument as folderForDoc, pickWorkspaceFolder } from './phelWorkspace';
import { PhelInlineEval } from './phelInlineEval';
import { formatInlineResult } from './phelInlineFormat';
import { resolvePhelExecutable } from './phelExecutable';
import { PhelNreplHoverProvider } from './phelNreplHoverProvider';
import {
    parseRunTestsSummary,
    parseTestReport,
    type PhelTestFailure,
    type PhelTestSummary,
} from './phelNreplTestReport';
import { phelRuntimeState } from './phelRuntimeState';
import type { PhelNreplInspector } from './phelNreplInspector';

let inlineEval: PhelInlineEval | undefined;
let lastResult: LastResultDocument | undefined;
let inspector: PhelNreplInspector | undefined;

const OUTPUT_CHANNEL_NAME = 'Phel nREPL';
const DEFTEST_HEAD_RE = /^\(deftest\s+(?:\^\S+\s+)*([^\s()[\]{}]+)/;

/** Scheme of the read-only document `phel.nrepl.showResult` opens. */
const RESULT_SCHEME = 'phel-result';
/** `.phel` so the host gives the document the Phel language, and its highlighting. */
const RESULT_URI = vscode.Uri.parse(`${RESULT_SCHEME}:last.phel`);

let output: vscode.OutputChannel | undefined;
const connections = new Map<string, PhelNreplConnection>();
const connecting = new Map<string, Promise<PhelNreplConnection>>();
const cancelled = new Set<string>();
const restarting = new Set<string>();

function channel(): vscode.OutputChannel {
    output ??= vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
    return output;
}

/**
 * The live connection for `folder`, or undefined when there is none. Never
 * starts a server: the passive features (hover evaluation) may only use a
 * connection the user already asked for.
 */
export function peekConnection(folder: vscode.WorkspaceFolder): PhelNreplConnection | undefined {
    const existing = connections.get(folder.uri.toString());
    return existing?.connected ? existing : undefined;
}

async function getConnection(
    folder: vscode.WorkspaceFolder,
    { create }: { create: boolean } = { create: true }
): Promise<PhelNreplConnection | undefined> {
    const key = folder.uri.toString();
    const existing = connections.get(key);
    if (existing && existing.connected) {
        publishState(key, existing);
        return existing;
    }
    if (existing) {
        // A stale (closed) connection lingered; drop it before reconnecting.
        existing.dispose();
        connections.delete(key);
        phelRuntimeState.set('nrepl', key, 'disconnected');
    }
    if (!create) {
        return undefined;
    }
    const inflight = connecting.get(key);
    if (inflight) {
        if (cancelled.has(key)) {
            await inflight.catch(() => undefined);
            return getConnection(folder);
        }
        return inflight;
    }
    return openConnection(folder);
}

function openConnection(
    folder: vscode.WorkspaceFolder,
    previous?: PhelNreplConnection,
    namespace?: string
): Promise<PhelNreplConnection> {
    const key = folder.uri.toString();
    phelRuntimeState.set('nrepl', key, 'connecting');
    let opened: PhelNreplConnection | undefined;
    const checkCurrent = (): void => {
        if (cancelled.has(key)) {
            throw new Error('The project nREPL connection was cancelled.');
        }
    };
    const promise = Promise.resolve()
        .then(async () => {
            checkCurrent();
            await previous?.stopForRestart();
            checkCurrent();
            const { PhelNreplConnection } = await import('./phelNreplClient.js');
            checkCurrent();
            opened = await PhelNreplConnection.connect(
                folder,
                channel(),
                resolvePhelExecutable('repl.command', folder),
                () => {
                    if (opened !== undefined && connections.get(key) === opened) {
                        invalidateResults(opened, false);
                        if (!opened.connected) {
                            phelRuntimeState.set('nrepl', key, 'disconnected');
                        }
                    }
                }
            );
            checkCurrent();
            if (namespace && !opened.attached) {
                const result = await opened.eval('nil', namespace);
                if (isErrorResult(result)) {
                    throw new Error(result.err || 'Could not restore the current namespace.');
                }
            }
            checkCurrent();
            connections.set(key, opened);
            connecting.delete(key);
            publishState(key, opened);
            return opened;
        })
        .catch(async (err) => {
            if (opened?.connected && !opened.attached) {
                await opened.stopForRestart().catch((error) => {
                    channel().appendLine(`Could not stop the unopened nREPL server: ${error}`);
                });
            } else {
                opened?.dispose();
            }
            if (connecting.get(key) === promise) {
                connecting.delete(key);
                cancelled.delete(key);
                phelRuntimeState.set('nrepl', key, 'disconnected');
            }
            throw err;
        });
    connecting.set(key, promise);
    return promise;
}

/** A live connection is `attached` when it joined a server the user started. */
function publishState(key: string, conn: PhelNreplConnection): void {
    phelRuntimeState.set('nrepl', key, conn.attached ? 'attached' : 'connected');
}

async function withConnection(
    doc: vscode.TextDocument | undefined,
    action: (conn: PhelNreplConnection) => Promise<void>
): Promise<void> {
    const folder = folderForDoc(doc);
    if (!folder) {
        vscode.window.showWarningMessage('Open a file inside a Phel project first.');
        return;
    }
    let conn: PhelNreplConnection | undefined;
    try {
        conn = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: 'Phel nREPL' },
            () => getConnection(folder)
        );
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        channel().appendLine(`Failed to connect: ${message}`);
        channel().show(true);
        vscode.window.showErrorMessage(`Phel nREPL: ${message}`);
        return;
    }
    if (!conn) {
        return;
    }
    try {
        await action(conn);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        channel().appendLine(`Error: ${message}`);
        channel().show(true);
        vscode.window.showErrorMessage(`Phel nREPL: ${message}`);
    }
}

function reportResult(label: string, result: OpResult): void {
    const ch = channel();
    ch.appendLine(`;; ${label}`);
    if (result.out.trim()) {
        ch.append(result.out.endsWith('\n') ? result.out : result.out + '\n');
    }
    for (const value of result.values) {
        ch.appendLine(`=> ${value}`);
    }
    const hasError = isErrorResult(result);
    if (result.err.trim()) {
        ch.appendLine(result.err.trim());
    }
    if (hasError) {
        ch.show(true);
    }
}

/**
 * The value a result carries, as text: the printed values, the error when the
 * server reported one, `nil` when an op returned nothing.
 *
 * This is the captured value, not a re-read of `*1`. Phel's nREPL keeps a
 * per-session `*1`/`*2`/`*3` ring, but it surfaces them as fields on the eval
 * response — they are not bound in the environment the code compiles in, so
 * `(phel.pprint/pprint-str *1)` would come back an unresolved symbol.
 */
function resultText(result: OpResult): string {
    if (isErrorResult(result)) {
        return result.err.trim() || 'error';
    }
    return result.values.join('\n') || 'nil';
}

/**
 * Backs `phel-result:last.phel`. A content provider rather than a webview: the
 * result of a Phel eval is Phel data, so the editor already knows how to
 * highlight it, the document is read-only by construction, and it can be
 * pinned and diffed like any other. Costs nothing in the bundle.
 */
class LastResultDocument implements vscode.TextDocumentContentProvider {
    private text = '';
    private connection?: PhelNreplConnection;
    private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this.emitter.event;

    provideTextDocumentContent(): string {
        return this.text;
    }

    /** Record the newest value; the open document (if any) redraws with it. */
    set(text: string, connection?: PhelNreplConnection): void {
        this.connection = connection;
        this.text = text;
        this.emitter.fire(RESULT_URI);
    }

    clear(connection: PhelNreplConnection): void {
        if (connection === this.connection) {
            this.set(';; No result from the current nREPL session.');
        }
    }

    dispose(): void {
        this.emitter.dispose();
    }
}

/** Every eval command feeds the last-result document, open or not. */
function rememberResult(conn: PhelNreplConnection, result: OpResult): void {
    if (conn.connected) {
        lastResult?.set(resultText(result), conn);
    }
}

function invalidateResults(conn: PhelNreplConnection, releaseInspection = true): void {
    inspector?.clearConnection(conn, releaseInspection);
    lastResult?.clear(conn);
    inlineEval?.clearFolder(conn.folder);
}

/**
 * Evaluate `code` over a connection that already exists for `folder`, reporting
 * into the nREPL output channel. Answers false when nothing is connected: like
 * hover evaluation, this may only use a connection the user asked for (the REPL
 * history picker offers it as an extra, and must not start a server behind one).
 */
export async function evalOverLiveConnection(
    folder: vscode.WorkspaceFolder,
    code: string
): Promise<boolean> {
    const conn = peekConnection(folder);
    if (!conn) {
        return false;
    }
    const result = await conn.eval(code);
    reportResult('eval (history)', result);
    rememberResult(conn, result);
    return true;
}

/** What one `run-tests` op said, parsed. */
export interface NreplTestRun {
    /** The `{:pass :fail :error}` map the op returned, null when it errored. */
    summary: PhelTestSummary | null;
    /** Every failing assertion the reporter printed. */
    failures: PhelTestFailure[];
    /** Everything the reporter printed, verbatim, for the run's output pane. */
    out: string;
    /** What the server reported as an error, if anything. */
    err: string;
}

/** True when `folder` has a connection the Test Explorer may borrow. */
export function hasLiveNreplConnection(folder: vscode.WorkspaceFolder): boolean {
    return peekConnection(folder) !== undefined;
}

/**
 * Reload changed namespaces over a connection that already exists. Answers
 * false when there is none.
 *
 * The Explorer runs this once per run: `run-tests` loads a namespace it does
 * not have yet, but it never re-reads one it does, so without a reload a REPL
 * run would keep testing the code as it was when the session first saw it.
 */
export async function reloadViaNrepl(folder: vscode.WorkspaceFolder): Promise<boolean> {
    const conn = peekConnection(folder);
    if (!conn) {
        return false;
    }
    await conn.reload(false);
    return true;
}

/**
 * Run `ns` (or the single `testName` in it) over a connection that already
 * exists, and answer with the summary and the failures the reporter printed.
 * Undefined when nothing is connected: like hover evaluation, the Explorer may
 * only borrow a connection the user asked for, never start a server behind one.
 *
 * Nothing is written to the output channel — an Explorer run has a pane of its
 * own, and one line per test there would bury what the eval commands report.
 */
export async function runTestsViaNrepl(
    folder: vscode.WorkspaceFolder,
    ns: string,
    testName?: string
): Promise<NreplTestRun | undefined> {
    const conn = peekConnection(folder);
    if (!conn) {
        return undefined;
    }
    const result = await conn.runTests(ns, testName);
    return {
        summary: parseRunTestsSummary(result.values.join('\n')),
        failures: parseTestReport(result.out),
        out: result.out,
        err: result.err,
    };
}

function nsFor(doc: vscode.TextDocument): string | undefined {
    return parseNsForm(doc.getText())?.name ?? undefined;
}

/** Apply an offset-based edit from `phelEvalEdits` to the editor's buffer. */
async function applyEvalEdit(editor: vscode.TextEditor, edit: EvalEdit): Promise<void> {
    const doc = editor.document;
    const range = new vscode.Range(doc.positionAt(edit.start), doc.positionAt(edit.end));
    await editor.edit((builder) => builder.replace(range, edit.text));
}

async function evalForm(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const offset = doc.offsetAt(editor.selection.active);
    const form = topLevelFormAt(doc.getText(), offset);
    if (!form) {
        vscode.window.showWarningMessage('No Phel form under cursor.');
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.eval(form.text, nsFor(doc));
        reportResult('eval', result);
        rememberResult(conn, result);
    });
}

async function inspectForm(context: vscode.ExtensionContext): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const form = topLevelFormAt(doc.getText(), doc.offsetAt(editor.selection.active));
    if (!form) {
        void vscode.window.showWarningMessage('No Phel form under cursor.');
        return;
    }
    await withConnection(doc, async (conn) => {
        if (!inspector) {
            const { PhelNreplInspector } = await import('./phelNreplInspector.js');
            if (!inspector) {
                inspector = new PhelNreplInspector();
                context.subscriptions.push(inspector);
            }
        }
        if (!(await inspector.inspect(conn, form.text, nsFor(doc), channel()))) {
            const result = await conn.eval(form.text, nsFor(doc));
            reportResult('eval', result);
            rememberResult(conn, result);
            void vscode.window.showInformationMessage(
                'This nREPL server does not support inspection. Showing the printed result.'
            );
            await showResult();
        }
    });
}

/** Eval the top-level form under the cursor and show the value inline (`=> …`). */
async function evalFormInline(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const offset = doc.offsetAt(editor.selection.active);
    const form = topLevelFormAt(doc.getText(), offset);
    if (!form) {
        vscode.window.showWarningMessage('No Phel form under cursor.');
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.eval(form.text, nsFor(doc));
        reportResult('eval', result);
        rememberResult(conn, result);
        const isError = isErrorResult(result);
        if (!conn.connected) {
            return;
        }
        inlineEval?.show(editor, form.end, {
            text: formatInlineResult(result.values, result.err, isError),
            isError,
        });
    });
}

/**
 * Eval the top-level form under the cursor and write the value under it as a
 * `;; => …` comment, replacing the one a previous eval of the same form left.
 */
async function evalToComment(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const offset = doc.offsetAt(editor.selection.active);
    const form = topLevelFormAt(doc.getText(), offset);
    if (!form) {
        vscode.window.showWarningMessage('No Phel form under cursor.');
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.eval(form.text, nsFor(doc));
        reportResult('eval to comment', result);
        rememberResult(conn, result);
        await applyEvalEdit(editor, commentResultEdit(doc.getText(), form.end, resultText(result)));
    });
}

/**
 * Replace the top-level form under the cursor with what it evaluated to. An
 * error result is reported and nothing is written: the form is the only copy of
 * itself, and a stack trace in its place would lose it.
 */
async function evalAndReplace(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const offset = doc.offsetAt(editor.selection.active);
    const form = topLevelFormAt(doc.getText(), offset);
    if (!form) {
        vscode.window.showWarningMessage('No Phel form under cursor.');
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.eval(form.text, nsFor(doc));
        reportResult('eval and replace', result);
        rememberResult(conn, result);
        if (isErrorResult(result)) {
            vscode.window.showWarningMessage(
                'Phel nREPL: the form errored; it was left as it is (see the Phel nREPL output).'
            );
            return;
        }
        await applyEvalEdit(editor, replaceFormEdit(form, resultText(result)));
    });
}

/** Open (or focus) the read-only document holding the value of the last eval. */
async function showResult(): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(RESULT_URI);
    await vscode.window.showTextDocument(doc, {
        preview: false,
        viewColumn: vscode.ViewColumn.Beside,
    });
}

async function evalSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const sel = editor.selection;
    const text = sel.isEmpty ? doc.lineAt(sel.active.line).text : doc.getText(sel);
    if (!text.trim()) {
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.eval(text, nsFor(doc));
        reportResult('eval selection', result);
        rememberResult(conn, result);
    });
}

async function loadFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    await withConnection(doc, async (conn) => {
        const result = await conn.loadFile(doc.getText(), doc.uri.fsPath);
        reportResult(`load-file ${doc.uri.fsPath}`, result);
    });
}

async function reload(all: boolean): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    await withConnection(doc, async (conn) => {
        const result = await conn.reload(all);
        reportResult(all ? 'reload-all' : 'reload', result);
    });
}

/** Find the name of the `deftest` whose top-level form encloses the cursor. */
function deftestUnderCursor(doc: vscode.TextDocument, offset: number): string | undefined {
    const form = topLevelFormAt(doc.getText(), offset);
    if (!form) {
        return undefined;
    }
    const match = DEFTEST_HEAD_RE.exec(form.text.trimStart());
    return match ? match[1] : undefined;
}

async function runTestsInNs(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const ns = nsFor(doc);
    if (!ns) {
        vscode.window.showWarningMessage('No (ns ...) form in this file.');
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.runTests(ns);
        reportResult(`run-tests ${ns}`, result);
    });
}

async function runTestUnderCursor(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'phel') {
        return;
    }
    const doc = editor.document;
    const ns = nsFor(doc);
    if (!ns) {
        vscode.window.showWarningMessage('No (ns ...) form in this file.');
        return;
    }
    const offset = doc.offsetAt(editor.selection.active);
    const testName = deftestUnderCursor(doc, offset);
    if (!testName) {
        vscode.window.showWarningMessage('Place the cursor inside a (deftest ...) form.');
        return;
    }
    await withConnection(doc, async (conn) => {
        const result = await conn.runTests(ns, testName);
        reportResult(`run-test ${ns}/${testName}`, result);
    });
}

async function connect(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    const folder = folderForDoc(doc);
    if (!folder) {
        vscode.window.showWarningMessage('Open a file inside a Phel project first.');
        return;
    }
    await withConnection(doc, async (conn) => {
        channel().show(true);
        vscode.window.showInformationMessage(
            conn.attached
                ? 'Attached to the running Phel nREPL server (.nrepl-port).'
                : 'Connected to the Phel nREPL server.'
        );
    });
}

async function restart(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    const folder = await pickWorkspaceFolder();
    if (!folder) {
        return;
    }
    const key = folder.uri.toString();
    if (restarting.has(key)) {
        return;
    }
    restarting.add(key);
    try {
        const inflight = connecting.get(key);
        const conn = inflight ? await inflight : peekConnection(folder);
        if (!conn) {
            void vscode.window.showInformationMessage('Connect to the project nREPL server first.');
            return;
        }
        if (connections.get(key) !== conn) {
            return;
        }
        if (conn.attached) {
            void vscode.window.showInformationMessage(
                'Have the owner restart the nREPL server, then reconnect from VS Code.'
            );
            return;
        }
        connections.delete(key);
        invalidateResults(conn);
        const namespace =
            doc?.languageId === 'phel' && folderForDoc(doc) === folder ? nsFor(doc) : undefined;
        const replacement = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: 'Restarting Phel nREPL' },
            () => openConnection(folder, conn, namespace)
        );
        void vscode.window.showInformationMessage(
            replacement.attached
                ? 'Attached to the running Phel nREPL server.'
                : 'Restarted the project Phel nREPL server.'
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        channel().appendLine(`nREPL restart failed: ${message}`);
        void vscode.window.showErrorMessage(`Phel nREPL restart failed: ${message}`);
    } finally {
        restarting.delete(key);
    }
}

function disconnectFolder(key: string): void {
    const conn = connections.get(key);
    if (conn) {
        invalidateResults(conn);
        conn.dispose();
    }
    connections.delete(key);
    if (connecting.has(key)) {
        cancelled.add(key);
    }
    phelRuntimeState.set('nrepl', key, 'disconnected');
}

function disconnect(): void {
    const doc = vscode.window.activeTextEditor?.document;
    const folder = folderForDoc(doc);
    if (folder) {
        disconnectFolder(folder.uri.toString());
    } else {
        disposeAll();
    }
}

function disposeAll(): void {
    for (const key of new Set([...connections.keys(), ...connecting.keys()])) {
        disconnectFolder(key);
    }
}

export function registerNreplCommands(context: vscode.ExtensionContext): void {
    inlineEval = new PhelInlineEval();
    lastResult = new LastResultDocument();
    context.subscriptions.push(
        inlineEval,
        lastResult,
        channel(),
        vscode.workspace.registerTextDocumentContentProvider(RESULT_SCHEME, lastResult),
        // Hover evaluation only ever uses a connection that already exists, so
        // it is registered up front and stays inert until one does.
        vscode.languages.registerHoverProvider('phel', new PhelNreplHoverProvider(peekConnection)),
        vscode.commands.registerCommand('phel.nrepl.connect', connect),
        vscode.commands.registerCommand('phel.nrepl.disconnect', disconnect),
        vscode.commands.registerCommand('phel.nrepl.restart', restart),
        vscode.commands.registerCommand('phel.nrepl.eval', evalForm),
        vscode.commands.registerCommand('phel.nrepl.evalInline', evalFormInline),
        vscode.commands.registerCommand('phel.nrepl.evalSelection', evalSelection),
        vscode.commands.registerCommand('phel.nrepl.evalToComment', evalToComment),
        vscode.commands.registerCommand('phel.nrepl.evalAndReplace', evalAndReplace),
        vscode.commands.registerCommand('phel.nrepl.showResult', showResult),
        vscode.commands.registerCommand('phel.nrepl.inspectForm', () => inspectForm(context)),
        vscode.commands.registerCommand('phel.nrepl.loadFile', loadFile),
        vscode.commands.registerCommand('phel.nrepl.reload', () => reload(false)),
        vscode.commands.registerCommand('phel.nrepl.reloadAll', () => reload(true)),
        vscode.commands.registerCommand('phel.nrepl.runTestsInNs', runTestsInNs),
        vscode.commands.registerCommand('phel.nrepl.runTestUnderCursor', runTestUnderCursor),
        vscode.workspace.onDidSaveTextDocument(async (doc) => {
            if (doc.languageId !== 'phel') {
                return;
            }
            const folder = folderForDoc(doc);
            if (!folder) {
                return;
            }
            const reloadOnSave = vscode.workspace
                .getConfiguration('phel', folder)
                .get<boolean>('nrepl.reloadOnSave', false);
            if (!reloadOnSave) {
                return;
            }
            // Only reload if a connection already exists; don't spin one up on save.
            const conn = await getConnection(folder, { create: false });
            if (!conn) {
                return;
            }
            try {
                const result = await conn.reload(false);
                reportResult('reload (on save)', result);
            } catch (err) {
                channel().appendLine(
                    `reload on save failed: ${err instanceof Error ? err.message : String(err)}`
                );
            }
        }),
        new vscode.Disposable(disposeAll)
    );
}
