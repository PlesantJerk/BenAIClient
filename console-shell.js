const { spawn } = require('child_process');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {TempCache} = require('./temp-cache.js')

class ConsoleShell
{
    #session_id_generator = 1;
    #session_cache;

    constructor()
    {
        console.log('new instance of ConsoleShell');
        this.#session_cache = new TempCache();
    }

    CreateShell()
    {
        var ret = new ConsoleShellSession(this.#session_id_generator);
        this.#session_id_generator++;
        this.#session_cache.set(ret.session_id, ret);
        console.log('stored session id: ', ret.session_id);
        var p = this.#session_cache.get(ret.session_id);
        console.log('stored item is: ', p);
        return ret;
    }

    GetSession(iSessionId)
    {
        return this.#session_cache.get(iSessionId);
    }
}

// The streams deliver chunks, not lines. Keep the session's scrollback in an
// unlinked temporary file so a larger follow-up read need not rerun a command.
class ConsoleHistory
{
    #fd;
    #length = 0;
    #failure;

    constructor()
    {
        const file = join(tmpdir(), `BenAIConsole-${randomUUID()}`);
        this.#fd = fs.openSync(file, 'wx+', 0o600);
        try { fs.unlinkSync(file); }
        catch (error) { this.close(); throw error; }
    }

    append(text)
    {
        if (this.#fd === undefined || this.#failure) return;
        const bytes = Buffer.from(text, 'utf8');
        try {
            for (let at = 0; at < bytes.length;) {
                const count = fs.writeSync(this.#fd, bytes, at, bytes.length - at, this.#length);
                if (!count) throw new Error('No progress writing console history.');
                at += count;
                this.#length += count;
            }
        }
        catch (error) {
            // Report storage failures to the reader, never throw out of a stream event.
            this.#failure = error;
        }
    }

    tail(lines)
    {
        if (this.#failure) throw this.#failure;
        if (!this.#length || this.#fd === undefined) return '';
        const start = lines > 0 ? this.#findStart(lines) : 0;
        const result = Buffer.allocUnsafe(this.#length - start);
        this.#read(result, start, result.length);
        return result.toString('utf8');
    }

    #findStart(lines)
    {
        // Read backwards in blocks, never split a CRLF or count a final EOL as an extra blank line.
        const block = Buffer.allocUnsafe(Math.min(64 * 1024, this.#length));
        let next;
        for (let end = this.#length; end > 0;) {
            const size = Math.min(block.length, end);
            end -= size;
            this.#read(block, end, size);
            for (let i = size - 1; i >= 0; --i) {
                const byte = block[i];
                const boundary = byte === 10 || (byte === 13 && next !== 10);
                if (boundary && next !== undefined && --lines === 0) return end + i + 1;
                next = byte;
            }
        }
        return 0;
    }

    #read(buffer, start, length)
    {
        for (let at = 0; at < length;) {
            const count = fs.readSync(this.#fd, buffer, at, length - at, start + at);
            if (!count) throw new Error('Unexpected end of console history.');
            at += count;
        }
    }

    close()
    {
        if (this.#fd === undefined) return;
        const fd = this.#fd;
        this.#fd = undefined;
        fs.closeSync(fd);
    }
}

class ConsoleShellSession
{
    #session_id;
    #process = null;
    #error = null;
    #history = new ConsoleHistory();

    constructor(session_id)
    {
        this.#session_id = session_id;
        var shellcmd = "cmd.exe";
        if (process.platform !== "win32")
        {
            shellcmd = process.env.SHELL;
        }
        try { this.#process = spawn(shellcmd, [], { shell: false }); }
        catch (error) { this.#history.close(); throw error; }
        // Each pipe needs its own UTF-8 decoder. Record text in event arrival order.
        const append = this.#history.append.bind(this.#history);
        this.#process.stdout.setEncoding('utf8').on('data', append);
        this.#process.stderr.setEncoding('utf8').on('data', append);
        this.#process.on('close', this.#on_close.bind(this));
        this.#process.on('error', this.#on_error.bind(this));
    }

    remove()
    {
        this.Terminate();
    }

    #on_close(code)
    {
        console.log('session id ', this.#session_id, ' closed with code ', code);
        this.#process = null;    
    }

    #on_error(err)
    {
        this.#error = err;
        this.#process = null;
    }

    GetStdOut(limitLines = 0)
    {
        return this.#history.tail(limitLines);
    }

    SendCommand(sCmd)
    {
        if (this.#process)
        {
            console.log('CMD BYTES:', Array.from(Buffer.from(sCmd)));
            if(process.platform !== "win32")
            {
                if (sCmd.endsWith("\n"))
                    sCmd = sCmd.slice(0, -1);
                if (sCmd.endsWith("\r"))
                    sCmd = sCmd.slice(0, -1);
            }
            this.#process.stdin.write(sCmd + "\n");
        }
        else
            throw new Error("Process is not running");
    }

    Terminate()
    {
        try { this.#process?.kill(); }
        finally { this.#history.close(); }
    }

    get is_running()
    {
        return this.#process !== null;
    }

    get session_id()
    {
        return this.#session_id;
    }

    get error()
    {
        return this.#error;
    }
}

module.exports = {ConsoleShell, ConsoleShellSession};