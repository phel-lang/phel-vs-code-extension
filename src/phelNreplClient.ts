// nREPL client.
//
// phel-lang ships an nREPL server (`phel nrepl`, bencode-over-TCP). Connecting
// to it gives us structured eval results and errors, completion from the live
// runtime, and the editor-targeted ops `reload` (reload changed namespaces)
// and `run-tests` / `run-test` (run a namespace's tests, or a single test).
//
// A server the user already started is attached to rather than duplicated:
// since Phel 0.50 `phel nrepl` writes its bound port to `.nrepl-port` in the
// working directory (the Clojure-standard discovery file) and removes it on
// exit, so a readable file that answers is a live server for this project.
// Otherwise we start one server per workspace folder on a random free port
// (`--port=0`) and parse the bound port from its banner. Either way we open a
// TCP socket and `clone` a session. Ops are bencoded dicts correlated by an
// `id` we generate; the server streams one or more response frames per op,
// terminated by a `status` containing `done`.
//
// `vscode` is imported for types only and the CLI path is passed in, so the
// whole client can be driven from a plain mocha test against a fake bencode
// server (see `src/test/phelNreplClient.test.ts`).

import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { asString, asStringList, type BencodeValue, decode, encode } from './bencode';
import { type PhelInvocation, toInvocation } from './phelInvocation';
import { NREPL_PORT_FILE, parseNreplPortFile } from './phelNreplPort';
import { sourceInNamespace, type OpResult } from './phelNreplResult';
export { isErrorResult, type OpResult } from './phelNreplResult';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const BANNER_RE = /nREPL server started on (\d{1,3}(?:\.\d{1,3}){3}):(\d+)/;
const STARTUP_TIMEOUT_MS = 15000;
const OP_TIMEOUT_MS = 60000;
/** `interrupt` only acknowledges, so it answers at once or not at all. */
const INTERRUPT_TIMEOUT_MS = 2000;
/** How long a `.nrepl-port` server gets to accept before the file is treated as stale. */
const PROBE_TIMEOUT_MS = 2000;

/** The port a `.nrepl-port` file in `cwd` advertises, if there is one. */
async function readNreplPortFile(cwd: string): Promise<number | undefined> {
    try {
        return parseNreplPortFile(await fs.readFile(path.join(cwd, NREPL_PORT_FILE), 'utf8'));
    } catch {
        return undefined; // no file: nothing is advertising
    }
}

/**
 * True when something accepts a TCP connection on `port`. A throwaway socket,
 * so a refused probe never reaches the connection's own close handling.
 */
function portAccepts(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        let settled = false;
        const finish = (ok: boolean): void => {
            if (!settled) {
                settled = true;
                socket.destroy();
                resolve(ok);
            }
        };
        socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
        socket.on('connect', () => finish(true));
        // Stays attached after settling, so a late error on the destroyed
        // socket is swallowed rather than raised as an unhandled event.
        socket.on('error', () => finish(false));
    });
}

/** The slice of `vscode.OutputChannel` this client writes to. */
export interface NreplOutput {
    append(text: string): void;
    appendLine(line: string): void;
}

class NreplTimeoutError extends Error {}

interface PendingOp {
    resolve: (result: OpResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    acc: OpResult;
    onFrame?: (frame: { [key: string]: BencodeValue }) => void;
}

/**
 * A live connection to a `phel nrepl` server for one workspace folder.
 */
export class PhelNreplConnection {
    private proc?: ChildProcessWithoutNullStreams;
    private serverPort?: number;
    private usesShell = false;
    private socket?: net.Socket;
    private sessionId = '';
    private recovering?: Promise<void>;
    private buffer = Buffer.alloc(0);
    private nextId = 1;
    private readonly pending = new Map<string, PendingOp>();
    private disposed = false;

    private constructor(
        readonly folder: vscode.WorkspaceFolder,
        private readonly output: NreplOutput,
        private readonly command: string,
        private readonly onSessionReset?: () => void
    ) {}

    /**
     * `command` is the resolved Phel CLI, passed in rather than read from the
     * configuration here, so this module needs `vscode` for types only.
     * `onSessionReset` fires when the session is replaced or the socket closes unexpectedly.
     */
    static async connect(
        folder: vscode.WorkspaceFolder,
        output: NreplOutput,
        command: string,
        onSessionReset?: () => void
    ): Promise<PhelNreplConnection> {
        const conn = new PhelNreplConnection(folder, output, command, onSessionReset);
        try {
            await conn.startServerAndConnect();
            return conn;
        } catch (error) {
            conn.dispose();
            throw error;
        }
    }

    get connected(): boolean {
        return (
            !this.disposed &&
            this.socket !== undefined &&
            (this.sessionId !== '' || this.recovering !== undefined)
        );
    }

    /** True when this connection joined a server the user started, rather than its own. */
    get attached(): boolean {
        return this.socket !== undefined && this.proc === undefined;
    }

    private async startServerAndConnect(): Promise<void> {
        const cwd = this.folder.uri.fsPath;
        const port = (await this.discoverRunningServer(cwd)) ?? (await this.startServer(cwd));
        this.serverPort = port;
        await this.openSocket(port);
        this.sessionId = await this.cloneSession();
        this.output.appendLine(
            `nREPL session ready on 127.0.0.1:${port} (session ${this.sessionId}).`
        );
    }

    /**
     * The port of a server already running for this folder, per `.nrepl-port`.
     * A file whose port no longer answers is left where it is — the server
     * that wrote it owns it — and reported, since it usually means a crash.
     */
    private async discoverRunningServer(cwd: string): Promise<number | undefined> {
        const port = await readNreplPortFile(cwd);
        if (port === undefined) {
            return undefined;
        }
        if (await portAccepts(port)) {
            this.output.appendLine(
                `Attaching to the running nREPL server on 127.0.0.1:${port} (from ${NREPL_PORT_FILE}).`
            );
            return port;
        }
        this.output.appendLine(
            `${NREPL_PORT_FILE} names port ${port} but nothing answers there; starting a server instead.`
        );
        return undefined;
    }

    private async startServer(cwd: string): Promise<number> {
        const inv = toInvocation(this.command, ['nrepl', '--port=0']);
        this.usesShell = inv.shell === true;
        this.output.appendLine(
            `Starting nREPL server: ${inv.file} ${inv.args.join(' ')} (cwd ${cwd})`
        );
        return this.spawnAndAwaitPort(inv, cwd);
    }

    private spawnAndAwaitPort(inv: PhelInvocation, cwd: string): Promise<number> {
        return new Promise((resolve, reject) => {
            const proc = spawn(inv.file, inv.args, { cwd, shell: inv.shell });
            this.proc = proc;
            let settled = false;
            let stderr = '';

            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    proc.kill();
                    reject(new Error('Timed out waiting for the nREPL server to start.'));
                }
            }, STARTUP_TIMEOUT_MS);
            timer.unref(); // a pending timeout must not keep the host process alive

            // Decode across chunk boundaries so a multi-byte character split
            // between two reads does not reach the output channel as U+FFFD.
            const outDecoder = new StringDecoder('utf8');
            const errDecoder = new StringDecoder('utf8');

            const onData = (chunk: Buffer): void => {
                const text = outDecoder.write(chunk);
                if (!text) {
                    return;
                }
                this.output.append(text);
                const match = BANNER_RE.exec(text);
                if (match && !settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(Number.parseInt(match[2], 10));
                }
            };

            proc.stdout.on('data', onData);
            proc.stderr.on('data', (chunk: Buffer) => {
                const text = errDecoder.write(chunk);
                if (text) {
                    stderr += text;
                    this.output.append(text);
                }
            });
            proc.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            });
            proc.on('exit', (code) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(
                        new Error(
                            `nREPL server exited (code ${code ?? 'unknown'}) before binding a port.` +
                                (stderr ? `\n${stderr.trim()}` : '')
                        )
                    );
                }
                this.handleClose();
            });
        });
    }

    private openSocket(port: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: '127.0.0.1', port }, () => resolve());
            this.socket = socket;
            socket.on('data', (chunk) => this.onSocketData(chunk));
            socket.on('error', (err) => {
                reject(err);
                this.failAllPending(err);
            });
            socket.on('close', () => this.handleClose());
        });
    }

    private onSocketData(chunk: Buffer): void {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        let values;
        let consumed;
        try {
            ({ values, consumed } = decode(this.buffer));
        } catch (err) {
            // A malformed frame would otherwise throw out of this 'data' handler
            // as an unhandled error and hang every pending op. Recover instead:
            // log, drop the corrupt buffer, and reject in-flight ops.
            const message = err instanceof Error ? err.message : String(err);
            this.output.appendLine(`nREPL: discarding malformed frame (${message}).`);
            this.buffer = Buffer.alloc(0);
            this.failAllPending(new Error(`nREPL protocol error: ${message}`));
            return;
        }
        if (consumed > 0) {
            this.buffer = this.buffer.subarray(consumed);
        }
        for (const value of values) {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                this.handleFrame(value);
            }
        }
    }

    private handleFrame(frame: { [key: string]: BencodeValue }): void {
        const id = asString(frame['id']);
        const op = this.pending.get(id);
        if (!op) {
            return;
        }
        if (frame['value'] !== undefined) {
            op.acc.values.push(asString(frame['value']));
        }
        if (frame['out'] !== undefined) {
            op.acc.out += asString(frame['out']);
        }
        if (frame['err'] !== undefined) {
            op.acc.err += asString(frame['err']);
        }
        if (frame['ex'] !== undefined) {
            op.acc.err += asString(frame['ex']);
        }
        op.onFrame?.(frame);
        const status = asStringList(frame['status']);
        for (const token of status) {
            if (!op.acc.status.includes(token)) {
                op.acc.status.push(token);
            }
        }
        if (status.includes('done')) {
            clearTimeout(op.timer);
            this.pending.delete(id);
            op.resolve(op.acc);
            if (
                this.sessionId &&
                asString(frame['session']) === this.sessionId &&
                (status.includes('session-closed') || status.includes('unknown-session'))
            ) {
                void this.invalidateSession();
            }
        }
    }

    private send(
        op: { [key: string]: BencodeValue },
        timeoutMs = OP_TIMEOUT_MS,
        onFrame?: PendingOp['onFrame']
    ): Promise<OpResult> {
        return this.recovering
            ? this.recovering.then(() => this.sendNow(op, timeoutMs, onFrame))
            : this.sendNow(op, timeoutMs, onFrame);
    }

    private sendNow(
        op: { [key: string]: BencodeValue },
        timeoutMs = OP_TIMEOUT_MS,
        onFrame?: PendingOp['onFrame']
    ): Promise<OpResult> {
        return new Promise<OpResult>((resolve, reject) => {
            if (!this.socket || this.disposed) {
                reject(new Error('nREPL connection is not open.'));
                return;
            }
            const id = String(this.nextId++);
            const frame: { [key: string]: BencodeValue } = { ...op, id };
            if (this.sessionId && frame['session'] === undefined) {
                frame['session'] = this.sessionId;
            }
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new NreplTimeoutError(`nREPL op "${asString(op['op'])}" timed out.`));
            }, timeoutMs);
            timer.unref(); // a pending timeout must not keep the host process alive
            const pending: PendingOp = {
                resolve,
                reject,
                timer,
                acc: { values: [], out: '', err: '', status: [] },
                onFrame,
            };
            this.pending.set(id, pending);
            this.socket.write(encode(frame));
        });
    }

    async requestFields(
        op: { [key: string]: BencodeValue },
        { timeoutMs, closeOnTimeout }: { timeoutMs?: number; closeOnTimeout?: boolean } = {}
    ): Promise<{ [key: string]: BencodeValue }> {
        const response: { [key: string]: BencodeValue } = Object.create(null);
        const result = await this.send(op, timeoutMs, (frame) =>
            Object.assign(response, frame)
        ).catch(async (error) => {
            if (closeOnTimeout && error instanceof NreplTimeoutError) {
                await this.invalidateSession();
            }
            throw error;
        });
        if (result.status.includes('error') || result.status.includes('unknown-op')) {
            throw new Error(
                asString(response['message']) || result.err || `nREPL ${op['op']} failed.`
            );
        }
        return response;
    }

    private async cloneSession(): Promise<string> {
        let session = '';
        await this.sendNow({ op: 'clone' }, undefined, (frame) => {
            session = asString(frame['new-session']) || session;
        });
        if (!session) {
            throw new Error('The nREPL server did not clone a session.');
        }
        return session;
    }

    /**
     * `timeoutMs` bounds this op alone; without it the shared 60 s applies.
     * Callers that run on their own (hover evaluation) want to give up long
     * before that.
     */
    eval(code: string, ns?: string, timeoutMs?: number): Promise<OpResult> {
        return this.send({ op: 'eval', code: sourceInNamespace(code, ns) }, timeoutMs);
    }

    /**
     * Ask the server to abandon what this session is running. Phel's handler
     * (`InterruptOp`) only acknowledges — it evaluates synchronously, so there
     * is nothing to cancel — but sending it keeps the session's frame flow
     * honest and costs one round trip. What actually bounds a runaway op is the
     * caller's `timeoutMs`.
     */
    interrupt(): Promise<OpResult> {
        return this.send({ op: 'interrupt' }, INTERRUPT_TIMEOUT_MS);
    }

    loadFile(content: string, filePath: string): Promise<OpResult> {
        // The server reads the source name from `file-name` (used in compile
        // error locations); `file` carries the contents.
        return this.send({ op: 'load-file', file: content, 'file-name': filePath });
    }

    reload(all = false): Promise<OpResult> {
        return this.send({ op: 'reload', all: all ? '1' : '0' });
    }

    runTests(ns: string, testVar?: string): Promise<OpResult> {
        const op: { [key: string]: BencodeValue } = { op: 'run-tests', ns };
        if (testVar) {
            op['var'] = testVar;
        }
        return this.send(op);
    }

    private failAllPending(err: Error): void {
        for (const [id, op] of this.pending) {
            clearTimeout(op.timer);
            op.reject(err);
            this.pending.delete(id);
        }
    }

    private handleClose(): void {
        if (this.disposed) {
            return;
        }
        this.failAllPending(new Error('nREPL connection closed.'));
        this.sessionId = '';
        this.socket?.destroy();
        this.socket = undefined;
        // Reap the server process if it outlived the socket so it isn't orphaned
        // until the next explicit disconnect.
        if (this.proc && !this.proc.killed) {
            this.proc.kill();
        }
        this.proc = undefined;
        this.onSessionReset?.();
    }

    async invalidateSession(): Promise<void> {
        if (this.recovering || !this.connected) {
            return this.recovering;
        }
        const previous = this.sessionId;
        this.sessionId = '';
        const reason = new Error('The nREPL session expired.');
        this.failAllPending(reason);
        this.recovering = Promise.resolve()
            .then(async () => {
                void this.sendNow({ op: 'close', session: previous }, INTERRUPT_TIMEOUT_MS).catch(
                    () => undefined
                );
                this.sessionId = await this.cloneSession();
            })
            .catch((error) => {
                this.output.appendLine(`Could not replace the stale nREPL session: ${error}`);
                this.handleClose();
            })
            .finally(() => {
                this.recovering = undefined;
            });
        this.onSessionReset?.();
        return this.recovering;
    }

    async stopForRestart(): Promise<void> {
        const proc = this.proc;
        if (!proc) {
            throw new Error(
                'Have the owner restart the nREPL server started outside VS Code, then reconnect.'
            );
        }
        const exited = once(proc, 'exit', { signal: AbortSignal.timeout(5_000) });
        this.proc = undefined;
        this.dispose('The project nREPL server is restarting.');
        if (this.usesShell && proc.pid !== undefined) {
            await Promise.all([
                exited,
                promisify(execFile)('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f']),
            ]);
        } else {
            proc.kill();
            try {
                await exited;
            } catch (error) {
                if (!(error instanceof Error) || error.name !== 'AbortError') {
                    throw error;
                }
                const forcedExit = once(proc, 'exit', { signal: AbortSignal.timeout(5_000) });
                proc.kill('SIGKILL');
                await forcedExit;
            }
        }
        if (this.serverPort !== undefined && (await portAccepts(this.serverPort))) {
            throw new Error('The previous nREPL server is still listening on its port.');
        }
    }

    dispose(message = 'nREPL connection disposed.'): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.failAllPending(new Error(message));
        if (this.attached && this.socket && this.sessionId && !this.socket.destroyed) {
            const socket = this.socket;
            socket.setTimeout(2_000, () => socket.destroy());
            socket.unref();
            socket.end(encode({ op: 'close', id: String(this.nextId++), session: this.sessionId }));
        } else {
            this.socket?.destroy();
        }
        this.socket = undefined;
        if (this.proc && !this.proc.killed) {
            this.proc.kill();
        }
        this.proc = undefined;
        this.sessionId = '';
    }
}
