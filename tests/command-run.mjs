import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PollClient } from './file-tracking/poll-client.mjs';

class RunPollClient extends PollClient {
    static dropped = new Set();

    request(command, payload = {}, { drop = false, ordinary = false } = {}) {
        const token = randomUUID().replaceAll('-', '');
        const id = ordinary ? `ordinary-${token}` : `commandrun-${token}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                PollClient.pending.delete(id);
                reject(new Error(`The offline test did not receive a native reply for ${command}.`));
            }, 10_000);
            PollClient.pending.set(id, value => {
                clearTimeout(timer);
                resolve(value);
            });
            if (drop) RunPollClient.dropped.add(id);
            this.requests.push({ command, id, ...payload });
            this.awake?.();
        });
    }
}

class Acceptance {
    #clientPath = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/, '');
    #fixture = fs.mkdtempSync(path.join(this.#clientPath, '.command-run-fixture-'));
    #root = path.join(this.#fixture, 'virtual');
    #cwd = path.join(this.#root, 'sub directory');
    #tmp = path.join(this.#fixture, 'temp');
    #client;
    #info;
    #win = process.platform === 'win32';
    #groups = 0;

    async run() {
        try {
            this.#prepare();
            await this.#streamedRun();
            await this.#largeOutput();
            await this.#validation();
            if (this.#win) await this.#spawnFailure();
            await this.#disconnectAndRoutes();
            await this.#expiration();
            assert.deepEqual(fs.readdirSync(this.#tmp), [], 'temporary output has no directory entry');
            assert.equal(PollClient.unexpected, 0, 'no outside traffic');
            const logs = JSON.stringify(PollClient.muted);
            for (const secret of ['PRIVATE_COMMAND_CANARY', 'PRIVATE_OUTPUT_CANARY', 'outputBase64', 'ordinary-']) {
                assert.ok(!logs.includes(secret), `private content appeared in desktop logs: ${secret}`);
            }
            PollClient.log(`PASS ${this.#groups} command-run groups; actual native polling and OS commands; no network`);
        } catch (error) {
            PollClient.log(error.stack ?? error);
            throw error;
        } finally {
            if (fs.existsSync(this.#cwd)) fs.writeFileSync(path.join(this.#cwd, 'release'), '');
            fs.rmSync(this.#fixture, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
        }
    }

    #prepare() {
        fs.mkdirSync(this.#cwd, { recursive: true });
        fs.mkdirSync(this.#tmp);
        process.env.TMPDIR = process.env.TEMP = process.env.TMP = this.#tmp;
        const outside = fs.mkdirSync(path.join(this.#fixture, 'out'), { recursive: true });
        fs.symlinkSync(outside ?? path.join(this.#fixture, 'out'), path.join(this.#root, 'escape'), this.#win ? 'junction' : 'dir');
        this.#writeHelper('gate helper.mjs', [
            "import fs from 'node:fs';",
            "import assert from 'node:assert/strict';",
            "import { setTimeout as delay } from 'node:timers/promises';",
            "assert.equal(fs.readFileSync(0).length,0,'one-shot stdin is closed');",
            "fs.appendFileSync('executions.txt','once\\n');",
            "process.stdout.write('PRIVATE_OUTPUT_CANARY:' + String.fromCodePoint(0x6771,0x4eac,0x1f415) + '\\n');",
            "const limit = Date.now() + 30000;",
            "while (!fs.existsSync('release')) { assert.ok(Date.now() < limit); await delay(15); }",
            "process.stderr.write('error:' + String.fromCodePoint(0x03bb) + '\\n');",
            "process.exitCode = 37;",
        ]);
        this.#writeHelper('large.mjs', ["process.stdout.write(Buffer.alloc(2*1024*1024, 0x61));", "process.exitCode = 0;"]);
        this.#writeHelper('once.mjs', ["import fs from 'node:fs';", "fs.appendFileSync('actual-once','one\\n');", "console.log('offline receipt');"]);
        fs.writeFileSync(path.join(this.#root, 'ordinary-file.txt'), 'not a directory');
        PollClient.install(this.#clientPath);
        const fetch = globalThis.fetch;
        globalThis.fetch = async (address, init) => {
            const url = new URL(address);
            const id = url.searchParams.get('id');
            if (url.pathname === '/debugger_reply' && RunPollClient.dropped.delete(id)) {
                const resolve = PollClient.pending.get(id);
                PollClient.pending.delete(id);
                resolve(null);
                throw new Error(init.body); // Exercise log suppression on a payload-containing transport exception.
            }
            return fetch(address, init);
        };
        this.#client = new RunPollClient(this.#root, 'command-run');
    }

    #writeHelper(name, lines) {
        fs.writeFileSync(path.join(this.#cwd, name), lines.join('\n'));
    }

    #node(script, args = '') {
        return `"${process.execPath}" "${script}"${args}`;
    }

    async #streamedRun() {
        this.#info = await this.#client.request('QA_CommandRunInfo');
        assert.equal(this.#info.success, true);
        assert.equal(this.#info.virtualRoot, fs.realpathSync.native(this.#root));
        assert.equal(this.#info.shell, this.#win ? 'cmd' : 'sh');
        const payload = this.#startPayload(this.#node('gate helper.mjs', ' PRIVATE_COMMAND_CANARY'));
        const started = await this.#client.request('QA_CommandRunStart', payload);
        assert.equal(started.state, 'running');
        assert.equal(started.workingDirectory, fs.realpathSync.native(this.#cwd));
        assert.equal(started.nextOffset, '0');
        await this.#until(async () => {
            const page = await this.#status(payload.runId, '0', 3);
            assert.equal(page.state, 'running');
            return page.hasMore;
        });
        const tinyPage = await this.#status(payload.runId, '0', 3);
        assert.equal(tinyPage.state, 'running');
        assert.equal(tinyPage.nextOffset, '3');
        assert.equal(tinyPage.hasMore, true);
        assert.equal((await this.#client.command('get_virtual_directory_location')).virtual_directory, this.#root);
        assert.equal((await this.#client.request('QA_CommandRunStart', { ...payload, commandText: this.#node('once.mjs') })).state, 'running');
        fs.writeFileSync(path.join(this.#cwd, 'release'), '');
        const finished = await this.#collect(payload.runId, 3);
        assert.equal(finished.exitCode, 37);
        assert.equal(finished.error, null);
        assert.deepEqual(finished.output, Buffer.from('PRIVATE_OUTPUT_CANARY:東京🐕\nerror:λ\n'));
        assert.equal(fs.readFileSync(path.join(this.#cwd, 'executions.txt'), 'utf8'), 'once\n');
        assert.equal((await this.#client.request('QA_CommandRunStart', { ...payload, commandText: this.#node('once.mjs') })).state, 'completed');
        assert.equal(fs.existsSync(path.join(this.#cwd, 'actual-once')), false);
        this.#pass('running, cwd with spaces, closed stdin, mixed exact Unicode bytes and actual nonzero exit; duplicate START did not run');
    }

    async #largeOutput() {
        const payload = this.#startPayload(this.#node('large.mjs'));
        assert.equal((await this.#client.request('QA_CommandRunStart', payload)).state, 'running');
        const finished = await this.#collect(payload.runId, 512 * 1024);
        assert.equal(finished.exitCode, 0);
        assert.equal(finished.error, null);
        assert.deepEqual(finished.output, Buffer.alloc(2 * 1024 * 1024, 0x61));
        assert.ok(finished.nonemptyPages >= 32, '64KiB read pages without an output ceiling');
        const rootRun = this.#startPayload(this.#win ? 'echo ROOT_CWD>root-marker' : 'printf ROOT_CWD >root-marker');
        delete rootRun.workingDirectory;
        const rootStart = await this.#client.request('QA_CommandRunStart', rootRun);
        assert.equal(rootStart.workingDirectory, this.#info.virtualRoot);
        assert.equal((await this.#collect(rootRun.runId)).exitCode, 0);
        assert.ok(fs.readFileSync(path.join(this.#root, 'root-marker'), 'utf8').startsWith('ROOT_CWD'));
        this.#pass('2MiB exact output with bounded reads; omitted cwd uses virtual root');
    }

    async #validation() {
        const command = this.#node('once.mjs');
        const invalid = [
            { workingDirectory: '..' }, { workingDirectory: this.#cwd }, { workingDirectory: 'C:sub' },
            { workingDirectory: 'not present' }, { workingDirectory: 'ordinary-file.txt' }, { workingDirectory: 'escape' },
            { expectedVirtualRoot: this.#cwd }, { expectedSessionId: randomUUID() }, { commandText: 'bad\x00text' },
        ];
        if (this.#win) invalid.push({ workingDirectory: '\\\\not-a-host\\share' }, { commandText: `${command}\r\necho NEVER` }, { commandText: 'x'.repeat(8192) });
        for (const override of invalid) {
            const reply = await this.#client.request('QA_CommandRunStart', { ...this.#startPayload(command), ...override });
            assert.equal(reply.state, 'completed');
            assert.equal(reply.exitCode, null);
            assert.ok(reply.error);
            assert.equal(reply.outputBase64, '');
        }
        assert.equal(fs.existsSync(path.join(this.#cwd, 'actual-once')), false);
        const pending = this.#client.request('QA_CommandRunStart', this.#startPayload(command), { ordinary: true });
        void pending.catch(() => {});
        await this.#client.command('get_virtual_directory_location'); // Prove the rejected request was already handled.
        assert.equal(fs.existsSync(path.join(this.#cwd, 'actual-once')), false);
        assert.equal((await this.#client.request('QA_CommandRunStart', { ...this.#startPayload(command), runId: 'not-a-uuid' })).success, false);
        assert.equal((await this.#status(randomUUID(), '00')).success, false);
        assert.equal((await this.#status(randomUUID(), '0', 0)).success, false);
        this.#pass('bad UUID, nonprivate correlation, wrong session/root, and unsupported paths/shell options refuse without effects');
    }

    async #spawnFailure() {
        const original = process.env.SystemRoot;
        const payload = this.#startPayload(this.#node('once.mjs'));
        try {
            process.env.SystemRoot = this.#fixture; // Valid path shape, no System32/cmd.exe in this synthetic root.
            await this.#client.request('QA_CommandRunStart', payload);
            const failure = await this.#collect(payload.runId);
            assert.equal(failure.exitCode, null, 'an OS spawn failure has no shell exit code');
            assert.match(failure.error, /could not (start|launch)/);
            assert.equal(failure.output.length, 0);
        } finally {
            process.env.SystemRoot = original;
        }
        assert.equal(fs.existsSync(path.join(this.#cwd, 'actual-once')), false);
        this.#pass('actual unavailable shell launch has a terminal error and no invented exit code');
    }

    async #disconnectAndRoutes() {
        const payload = this.#startPayload(this.#node('once.mjs'));
        assert.equal(await this.#client.request('QA_CommandRunStart', payload, { drop: true }), null);
        const other = new RunPollClient(this.#root, 'other-desktop');
        assert.equal((await other.request('QA_CommandRunStatus', { runId: payload.runId, offset: '0' })).state, 'notFound');
        assert.ok((await other.request('QA_CommandRunStart', payload)).error);
        const finished = await this.#collect(payload.runId);
        assert.equal(finished.exitCode, 0);
        assert.match(finished.output.toString(), /^offline receipt\r?\n$/);
        assert.equal(fs.readFileSync(path.join(this.#cwd, 'actual-once'), 'utf8'), 'one\n');
        this.#client.server.root_dir = this.#cwd;
        this.#client.server.root_dir = this.#root;
        assert.notEqual((await this.#client.request('QA_CommandRunInfo')).sessionId, this.#info.sessionId);
        assert.equal((await this.#status(payload.runId)).state, 'notFound');
        const newInfo = await this.#client.request('QA_CommandRunInfo');
        assert.ok((await this.#client.request('QA_CommandRunStart', payload)).error);
        assert.equal((await this.#client.request('QA_CommandRunStart', { ...payload, expectedSessionId: newInfo.sessionId })).state, 'notFound');
        assert.equal(fs.readFileSync(path.join(this.#cwd, 'actual-once'), 'utf8'), 'one\n');
        this.#info = newInfo;
        this.#pass('lost START reply recovered by STATUS, no replay or cross-desktop disclosure; A→B→A route fencing');
    }

    async #expiration() {
        const payload = this.#startPayload(this.#node('once.mjs'));
        await this.#client.request('QA_CommandRunStart', payload);
        assert.equal((await this.#collect(payload.runId)).exitCode, 0);
        const real = globalThis.performance;
        try {
            globalThis.performance = { now: () => real.now() + 20 * 60 * 1000 + 1000 };
            assert.equal((await this.#status(payload.runId)).state, 'notFound');
            assert.equal((await this.#client.request('QA_CommandRunStart', payload)).state, 'notFound');
            assert.equal(fs.readFileSync(path.join(this.#cwd, 'actual-once'), 'utf8'), 'one\none\n');
        } finally { globalThis.performance = real; }
        this.#pass('simulated terminal expiry discards output but does not permit duplicate START');
    }

    #startPayload(command) {
        return { runId: randomUUID(), expectedSessionId: this.#info.sessionId, expectedVirtualRoot: this.#info.virtualRoot,
            commandText: command, workingDirectory: 'sub directory' };
    }

    #status(runId, offset = '0', maxBytes) {
        return this.#client.request('QA_CommandRunStatus', { runId, offset, maxBytes });
    }

    async #collect(runId, pageSize) {
        let offset = '0';
        const chunks = [];
        const final = await this.#until(async () => {
            const page = await this.#status(runId, offset, pageSize);
            assert.equal(page.success, true, page.msg);
            assert.equal(page.offset, offset);
            assert.notEqual(page.state, 'notFound');
            const bytes = Buffer.from(page.outputBase64, 'base64');
            assert.ok(bytes.length <= 64 * 1024);
            assert.equal(BigInt(page.nextOffset), BigInt(offset) + BigInt(bytes.length));
            offset = page.nextOffset;
            if (bytes.length) chunks.push(bytes);
            return page.state === 'completed' && !page.hasMore ? page : null;
        });
        return { ...final, output: Buffer.concat(chunks), nonemptyPages: chunks.length };
    }

    async #until(check) {
        for (const deadline = performance.now() + 10_000; performance.now() < deadline;) {
            const result = await check();
            if (result) return result;
            await delay(10);
        }
        assert.fail('Offline command-run test deadline exceeded.');
    }

    #pass(label) {
        this.#groups++;
        PollClient.log(`PASS ${label}`);
    }
}

try {
    await new Acceptance().run();
    process.exit(0); // Offline fixture deliberately owns endless fake poll loops.
} catch (error) {
    PollClient.log(error.stack ?? error);
    PollClient.log(PollClient.unexpected, PollClient.muted.slice(0, 2));
    process.exit(1);
}
