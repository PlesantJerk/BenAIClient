import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { PollClient } from './file-tracking/poll-client.mjs';

// Deliver known bytes at arbitrary OS pipe boundaries. Restore spawn before using a real shell.
class PipeChecks {
    #child;
    #Session;

    run() {
        const require = createRequire(import.meta.url);
        const processes = require('node:child_process');
        const spawn = processes.spawn;
        const file = require.resolve('../console-shell.js');
        try {
            processes.spawn = () => this.#newChild();
            this.#Session = require(file).ConsoleShellSession;
            this.#packets();
            this.#mixed();
            this.#large();
        } finally {
            processes.spawn = spawn;
            delete require.cache[file];
        }
    }

    #newChild() {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        this.#child = child;
        return child;
    }

    #packets() {
        const rows = Array.from({length:200}, (_,i) => `row:${i+1}\r\n`);
        for (const width of [200, 10, 5, 1]) {
            const session = new this.#Session(1);
            try {
                assert.equal(session.GetStdOut(3), '');
                for (let i=0; i<rows.length; i+=width) this.#child.stdout.write(rows.slice(i,i+width).join(''));
                for (const n of [25,100,3,30,80,200,500,1,100,0])
                    assert.equal(session.GetStdOut(n),rows.slice(-n).join(''),`width ${width} last ${n}`);
                assert.equal(session.GetStdOut(),rows.join(''));
            } finally { session.Terminate(); }
        }
    }

    #mixed() {
        const session = new this.#Session(2);
        try {
            const {stdout, stderr} = this.#child;
            stdout.write('one\r');
            assert.equal(session.GetStdOut(1),'one\r');
            stdout.write('\n\r\n');
            assert.equal(session.GetStdOut(1),'\r\n');
            stderr.write('two');
            stdout.write(' on the same line\n');
            assert.equal(session.GetStdOut(2),'\r\ntwo on the same line\n');
            for (const byte of Buffer.from('café 雪 🐑\n')) stdout.write(Buffer.from([byte]));
            for (const byte of Buffer.from('π\rprogress\rready> ')) stderr.write(Buffer.from([byte]));
            assert.equal(session.GetStdOut(1),'ready> ');
            assert.equal(session.GetStdOut(4),'café 雪 🐑\nπ\rprogress\rready> ');
            assert.equal(session.GetStdOut(-1),'one\r\n\r\ntwo on the same line\ncafé 雪 🐑\nπ\rprogress\rready> ');
            for (let i=0; i<120; i++) stderr.write(`warn ${i}\n`);
            stdout.write('done\n');
            assert.equal(session.GetStdOut(3),'warn 118\nwarn 119\ndone\n');
            assert.ok(session.GetStdOut(200).startsWith('one\r\n'));
        } finally { session.Terminate(); }
    }

    #large() {
        const session = new this.#Session(3);
        try {
            // Put CR/LF on opposite sides of the reverse scan block boundary.
            const suffix = 'x'.repeat(65535);
            const huge = 'y'.repeat(2*1024*1024);
            this.#child.stdout.write('earlier\n'+huge+'\r\n'+suffix);
            assert.equal(session.GetStdOut(1),suffix);
            assert.equal(session.GetStdOut(2),huge+'\r\n'+suffix);
            this.#child.stdout.write('\nlast\n');
            assert.equal(session.GetStdOut(1),'last\n');
        } finally { session.remove(); }
    }
}

class LiveShellChecks {
    async run() {
        PollClient.install(path.resolve(import.meta.dirname,'..'));
        const client = new PollClient(process.cwd(), 'line-history');
        const session_id = await client.openShell();
        try {
            const program = "process.stdout.write(Array.from({length:200},(_,i)=>'row:'+(i+1)+'\\n').join(''))";
            const exit = process.platform === 'win32' ? ' & exit' : '; exit';
            const command_line = `"${process.execPath}" -e "${program}"${exit}`;
            const first = await client.command('send_command_to_console_shell',{session_id,command_line,wait_time_in_ms:800});
            assert.equal(first.success,true);
            const lines = Array.from({length:200},(_,i)=>'row:'+(i+1)+'\n');
            if (first.console_output.endsWith('row:200\n')) assert.equal(first.console_output,lines.slice(-25).join(''));
            for (const n of [100,30,80,1,200,25,100]) {
                const reply = await client.command('read_screen_from_console_shell',{session_id,number_of_lines:n,wait_time_in_ms:100});
                assert.equal(reply.success,true);
                assert.equal(reply.console_output,lines.slice(-n).join(''),`native read ${n}`);
            }
            assert.equal(PollClient.unexpected,0);
        } finally { await client.command('terminate_shell_session',{session_id}); }
    }
}

try {
    new PipeChecks().run();
    await new LiveShellChecks().run();
    PollClient.log('PASS 200 rows across arbitrary chunks; mixed pipes, UTF-8, line boundaries, huge output, native tail and repeated reads');
    process.exit(0);
} catch (error) {
    PollClient.log(error.message.slice(0,1000),error.stack?.split('\n').slice(-4));
    process.exit(1);
}
