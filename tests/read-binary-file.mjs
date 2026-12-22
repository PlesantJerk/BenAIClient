import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PollClient } from './file-tracking/poll-client.mjs';

// Exercise the actual command dispatcher and JSON reply, without a live desktop connection.
class BinaryReadCheck {
    #fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'benai-binary-'));
    #root = path.join(this.#fixture, 'virtual');
    #client;

    async run() {
        try {
            fs.mkdirSync(path.join(this.#root, 'test images'), { recursive: true });
            PollClient.install(path.resolve(import.meta.dirname, '..'));
            this.#client = new PollClient(this.#root, 'read-binary');
            await this.#roundTrip();
            await this.#invalidPaths();
            await this.#textRegression();
            assert.equal(PollClient.unexpected, 0);
        } finally {
            fs.rmSync(this.#fixture, { recursive: true, force: true });
        }
    }

    async #roundTrip() {
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
        const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
        for (const [name, data] of [['test images/été.png', png], ['all.bin', bytes], ['empty.bin', Buffer.alloc(0)]]) {
            fs.writeFileSync(path.join(this.#root, name), data);
            const file_name = '.\\' + name.replaceAll('/', '\\');
            const reply = await this.#client.command('read_binary_file', { file_name });
            assert.deepEqual(reply, { success: true, msg: data.toString('base64') });
            assert.deepEqual(Buffer.from(reply.msg, 'base64'), data);
        }
        assert.ok(!JSON.stringify(PollClient.muted).includes(png.toString('base64')), 'binary output leaked to log');
    }

    async #invalidPaths() {
        const outside = path.join(this.#fixture, 'outside');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'test'), 'not part of the project');
        fs.symlinkSync(outside, path.join(this.#root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
        for (const file_name of ['missing.png', '', 'test images', '../outside/test', 'link/test', path.join(this.#root, 'all.bin')]) {
            const reply = await this.#client.command('read_binary_file', { file_name });
            assert.equal(reply.success, false, file_name);
            assert.ok(reply.msg);
        }
        assert.equal(fs.existsSync(path.join(this.#root, 'missing.png')), false);
    }

    async #textRegression() {
        const file_name = './test images/note.txt';
        for (const content of ['Hi', ' Ben']) {
            assert.equal((await this.#client.command('append_file', { file_name, content })).success, true);
        }
        assert.equal((await this.#client.command('read_file', { file_name })).msg, 'Hi Ben');
        assert.equal((await this.#client.command('read_binary_file', { file_name })).msg, Buffer.from('Hi Ben').toString('base64'));
    }
}

try {
    await new BinaryReadCheck().run();
    PollClient.log('PASS binary reads: PNG, all byte values, empty file, log privacy, path checks, text regression; no network');
    process.exit(0); // The synthetic poll loop is intentionally persistent.
} catch (error) {
    PollClient.log(error.stack ?? error);
    process.exit(1);
}
