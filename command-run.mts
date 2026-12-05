import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readSync, realpathSync, rmdirSync, statSync, unlinkSync, write } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';

type Shell = 'cmd' | 'sh';
type Request = Record<string, unknown>;
type RunPage = {
    runId: string;
    state: 'running' | 'completed' | 'notFound';
    workingDirectory: string | null;
    shell: Shell;
    exitCode: number | null;
    error: string | null;
    offset: string;
    nextOffset: string;
    outputBase64: string;
    hasMore: boolean;
};

class RunRefusal extends Error {}

export class CommandRunOperations {
    static readonly infoCommand = 'QA_CommandRunInfo';
    static readonly startCommand = 'QA_CommandRunStart';
    static readonly statusCommand = 'QA_CommandRunStatus';
    static readonly #pageBytes = 64 * 1024;
    static readonly #uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    static readonly #shell: Shell = process.platform === 'win32' ? 'cmd' : 'sh';

    #sessionId = randomUUID();
    readonly #claimed = new Set<string>();
    readonly #runs = new Map<string, CommandRun>();

    static handles(command: unknown): boolean {
        return command === this.infoCommand || command === this.startCommand || command === this.statusCommand;
    }

    static acceptsCorrelation(id: unknown): boolean {
        return typeof id === 'string' && /^commandrun-[0-9a-f]{32}$/.test(id);
    }

    routeChanged(): void {
        this.#sessionId = randomUUID();
    }

    info(configuredRoot: unknown, reply: Request): void {
        try {
            const virtualRoot = this.#resolveRoot(configuredRoot);
            Object.assign(reply, { sessionId: this.#sessionId, virtualRoot, shell: CommandRunOperations.#shell });
        } catch (error) {
            reply.success = false;
            reply.msg = this.#safeError(error, 'The desktop virtual root could not be verified.');
        }
    }

    start(configuredRoot: unknown, request: Request, reply: Request): void {
        const runId = this.#readRunId(request);
        if (request.expectedSessionId !== this.#sessionId) {
            Object.assign(reply, this.#noRun(runId, '0', 'The desktop session changed before the command could start.'));
            return;
        }

        if (this.#claimed.has(runId)) {
            Object.assign(reply, this.#readPage(runId, 0n, 0));
            return;
        }

        this.#claimed.add(runId);
        const run = new CommandRun(this, runId, this.#sessionId, CommandRunOperations.#shell);
        this.#runs.set(runId, run);
        this.#launch(run, configuredRoot, request);
        Object.assign(reply, run.page(0n, 0));
    }

    status(request: Request, reply: Request): void {
        const runId = this.#readRunId(request);
        const offset = request.offset;
        const maxBytes = request.maxBytes ?? CommandRunOperations.#pageBytes;
        if (typeof offset !== 'string' || !/^(0|[1-9]\d*)$/.test(offset) ||
            typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
            reply.success = false;
            reply.msg = 'The command output page could not be read: invalid offset or page size.';
            return;
        }
        try {
            Object.assign(reply, this.#readPage(runId, BigInt(offset), Math.min(maxBytes, CommandRunOperations.#pageBytes)));
        } catch (error) {
            reply.success = false;
            reply.msg = this.#safeError(error, 'The command output page could not be read.');
        }
    }

    #launch(run: CommandRun, configuredRoot: unknown, request: Request): void {
        try {
            const virtualRoot = this.#resolveRoot(configuredRoot);
            if (request.expectedVirtualRoot !== virtualRoot) {
                throw new RunRefusal('The desktop virtual root changed before the command could start.');
            }
            const cwd = this.#resolveWorkingDirectory(virtualRoot, request.workingDirectory);
            run.launch(cwd, request.commandText);
        } catch (error) {
            run.finish(null, this.#safeError(error, 'The desktop could not start the command.'));
        }
    }

    forget(run: CommandRun): void {
        if (this.#runs.get(run.runId) === run) this.#runs.delete(run.runId);
    }

    #readPage(runId: string, offset: bigint, maxBytes: number): RunPage {
        const run = this.#runs.get(runId);
        if (!run || run.sessionId !== this.#sessionId || run.expireIfDue()) return this.#noRun(runId, offset.toString());
        return run.page(offset, maxBytes);
    }

    #noRun(runId: string, offset: string, error: string | null = null): RunPage {
        return { runId, state: error ? 'completed' : 'notFound', workingDirectory: null,
            shell: CommandRunOperations.#shell, exitCode: null, error, offset, nextOffset: offset,
            outputBase64: '', hasMore: false };
    }

    #readRunId(request: Request): string {
        if (typeof request.runId !== 'string' || !CommandRunOperations.#uuid.test(request.runId)) {
            throw new RunRefusal('The command run identifier was not valid.');
        }
        return request.runId;
    }

    #resolveRoot(configuredRoot: unknown): string {
        if (typeof configuredRoot !== 'string' || configuredRoot.length === 0 || configuredRoot.includes('\0')) {
            throw new RunRefusal('No desktop virtual root is configured.');
        }
        return this.#directory(path.resolve(configuredRoot), 'The configured desktop virtual root is not a supported directory.');
    }

    #resolveWorkingDirectory(root: string, requested: unknown): string {
        if (requested === undefined || requested === '') return root;
        const outside = 'The working directory must be relative to the desktop virtual root.';
        if (typeof requested !== 'string' || requested.includes('\0') || path.posix.isAbsolute(requested) ||
            path.win32.isAbsolute(requested) || /^[a-z]:/i.test(requested)) throw new RunRefusal(outside);
        const windows = CommandRunOperations.#shell === 'cmd';
        const parts = requested.split(windows ? /[\\/]/ : '/');
        if (parts.includes('..') || (windows && parts.some(part => part !== '.' && /:|[ .]$/.test(part)))) {
            throw new RunRefusal(outside);
        }
        const cwd = this.#directory(path.resolve(root, requested), 'The requested working directory is missing or unsupported.');
        const relative = path.relative(root, cwd);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new RunRefusal(outside);
        return cwd;
    }

    #directory(candidate: string, message: string): string {
        try {
            const resolved = realpathSync.native(candidate);
            if (statSync(resolved).isDirectory() && (CommandRunOperations.#shell !== 'cmd' || /^[a-z]:\\/i.test(resolved))) {
                return resolved;
            }
        } catch { /* The caller sees the safe directory-specific refusal. */ }
        throw new RunRefusal(message);
    }

    #safeError(error: unknown, fallback: string): string {
        return error instanceof RunRefusal ? error.message : fallback;
    }
}

class CommandRun {
    static readonly #write = promisify(write);
    static readonly #retentionMs = 20 * 60 * 1000;
    readonly runId: string;
    readonly sessionId: string;
    readonly #shell: Shell;
    #cwd: string | null = null;
    #fd: number | null = null;
    #size = 0n;
    #outputFailed = false;
    #writeTail = Promise.resolve();
    #completed = false;
    #exitCode: number | null = null;
    #error: string | null = null;
    #expiryTimer: NodeJS.Timeout | undefined;
    #expiresAt = Infinity;
    readonly #owner: CommandRunOperations;
    #launchFailed = false;

    constructor(owner: CommandRunOperations, runId: string, sessionId: string, shell: Shell) {
        this.#owner = owner;
        this.runId = runId;
        this.sessionId = sessionId;
        this.#shell = shell;
    }

    expireIfDue(): boolean {
        if (performance.now() < this.#expiresAt) return false;
        this.#expire();
        return true;
    }

    launch(cwd: string, command: unknown): void {
        this.#cwd = cwd;
        if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
            throw new RunRefusal('The offered command is empty or is not valid shell text.');
        }
        const windows = this.#shell === 'cmd';
        const executable = windows ? this.#windowsShell() : '/bin/sh';
        const args = windows ? this.#windowsArguments(command, executable) : ['-c', command];
        this.#fd = this.#openOutput();
        const child = spawn(executable, args, {
            cwd, shell: false, windowsHide: true, windowsVerbatimArguments: windows,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.once('error', this.#processLaunchFailed.bind(this));
        const streams = [this.#consume(child.stdout), this.#consume(child.stderr)];
        child.once('close', this.#processClosed.bind(this, streams));
    }

    page(offset: bigint, maxBytes: number): RunPage {
        if (offset > this.#size) throw new RunRefusal('The command output offset is past the available end.');
        const output = this.#readOutput(offset, maxBytes);
        const nextOffset = offset + BigInt(output.length);
        if (this.#completed) this.#renew();
        return { runId: this.runId, state: this.#completed ? 'completed' : 'running', workingDirectory: this.#cwd,
            shell: this.#shell, exitCode: this.#exitCode, error: this.#error, offset: offset.toString(),
            nextOffset: nextOffset.toString(), outputBase64: output.toString('base64'), hasMore: nextOffset < this.#size };
    }

    finish(code: number | null, error: string | null): void {
        this.#exitCode = code;
        this.#error = error;
        this.#completed = true;
        if (this.#size === 0n) this.#closeOutput();
        this.#renew();
    }

    #windowsShell(): string {
        const systemRoot = process.env.SystemRoot;
        if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot)) {
            throw new RunRefusal('The desktop could not locate the Windows command shell.');
        }
        return path.join(systemRoot, 'System32', 'cmd.exe');
    }

    #windowsArguments(command: string, executable: string): string[] {
        if (/[\r\n]/.test(command)) {
            throw new RunRefusal('Windows cmd Run accepts a single command line. Nothing was started.');
        }
        const args = ['/d', '/s', '/v:off', '/c', `"${command}"`];
        // cmd.exe cannot accept a command line exceeding its documented 8191-character limit.
        if (`${executable} ${args.join(' ')}`.length > 8191) {
            throw new RunRefusal('The command line exceeds the Windows cmd.exe limit. Nothing was started.');
        }
        return args;
    }

    #openOutput(): number {
        const directory = mkdtempSync(path.join(tmpdir(), 'BenAICommandRun-'));
        const file = path.join(directory, 'output');
        let fd: number | undefined;
        try {
            fd = openSync(file, 'wx+', 0o600);
            unlinkSync(file);
            rmdirSync(directory);
            return fd;
        } catch {
            if (fd !== undefined) closeSync(fd);
            try { unlinkSync(file); } catch { /* No output was written. */ }
            try { rmdirSync(directory); } catch { /* No output was written. */ }
            throw new RunRefusal('The desktop could not open private temporary command output. Nothing was started.');
        }
    }

    async #consume(stream: Readable): Promise<void> {
        try {
            for await (const chunk of stream) {
                this.#writeTail = this.#writeTail.then(this.#append.bind(this, chunk)).catch(this.#failOutput.bind(this));
                await this.#writeTail;
            }
        } catch { this.#failOutput(); }
    }

    async #append(chunk: Buffer): Promise<void> {
        if (this.#fd === null || this.#outputFailed) return;
        for (let offset = 0; offset < chunk.length;) {
            const { bytesWritten } = await CommandRun.#write(this.#fd, chunk, offset, chunk.length - offset, null);
            if (bytesWritten < 1) throw new Error('No command output bytes could be recorded.');
            offset += bytesWritten;
            this.#size += BigInt(bytesWritten);
        }
    }

    #failOutput(): void {
        this.#outputFailed = true;
        this.#error = 'The desktop could not retain all command output.';
    }

    #readOutput(offset: bigint, maxBytes: number): Buffer {
        const available = this.#size - offset;
        const length = available > BigInt(maxBytes) ? maxBytes : Number(available);
        if (length === 0) return Buffer.alloc(0);
        if (this.#fd === null) throw new RunRefusal('The retained command output is no longer available.');
        const output = Buffer.alloc(length);
        for (let read = 0; read < length;) {
            const count = readSync(this.#fd, output, read, length - read, offset + BigInt(read));
            if (count === 0) throw new RunRefusal('The desktop could not read all retained command output.');
            read += count;
        }
        return output;
    }

    #processLaunchFailed(): void {
        this.#launchFailed = true;
        this.#error = 'The desktop could not launch the shell process.';
    }

    async #processClosed(streams: Promise<void>[], code: number | null, signal: NodeJS.Signals | null): Promise<void> {
        await Promise.all(streams);
        this.finish(this.#launchFailed ? null : code, this.#error ?? (signal ? `The shell process ended with signal ${signal}.` : null));
    }

    #renew(): void {
        this.#expiresAt = performance.now() + CommandRun.#retentionMs;
        clearTimeout(this.#expiryTimer);
        this.#expiryTimer = setTimeout(this.#expire.bind(this), CommandRun.#retentionMs).unref();
    }

    #closeOutput(): void {
        if (this.#fd === null) return;
        try { closeSync(this.#fd); } catch { /* The spool has no pathname to leave behind. */ }
        this.#fd = null;
    }

    #expire(): void {
        this.#closeOutput();
        clearTimeout(this.#expiryTimer);
        this.#owner.forget(this);
    }
}
