const fsp = require('fs').promises;
const fsys = require('fs')
const psys = require('path')
const { exec: exe_launcher } = require('child_process');
const util = require('util');
const startProcessAsync = util.promisify(exe_launcher);
const { ServerEndpoint } = require('./server-endpoint.mts');
const { FindInFile } = require('./find-in-files.js');
const { ConsoleShell } = require('./console-shell.js')
const { setTimeout: delay } = require('node:timers/promises');
const { stringify } = require('node:querystring');
const { CommandRunOperations } = require('./command-run.mts');


class Server
{    
    #commands
    #sEmail
    #CShell
    conversation_location = '.';
    #rootDirectory = '.';
    #fileTrackers;
    #commandRuns = new CommandRunOperations();
    #session_id;
    #client_name;
    #cdpBridge;
    #cdpProducer;
    #cdpPublication;

    #endpoint;
    #localToken;
    #desktop;

    constructor(config, localToken)
    {
        this.#endpoint = new ServerEndpoint(config.server_url);
        if (localToken !== undefined) {
            if (this.#endpoint.origin !== 'http://127.0.0.1:8080' || !localToken || !config.email || config.client_name !== 'default')
                throw new Error('A container client requires a local server and its assigned route.');
            this.#localToken = localToken;
        }
        this.#session_id = Date.now();
        this.SetClientName(config.client_name);
        this.#sEmail = config.email;
        this.#CShell = new ConsoleShell();
        this.root_dir = config.root_dir;
        this.conversation_location = config.conversation_location;
        this.#commands = new Map();
        if (!this.#localToken) this.#registerDesktop();
        this.#commands.set(CommandRunOperations.infoCommand, this.#CommandRunInfo.bind(this));
        this.#commands.set(CommandRunOperations.startCommand, this.#CommandRunStart.bind(this));
        this.#commands.set(CommandRunOperations.statusCommand, this.#commandRuns.status.bind(this.#commandRuns));
        this.#commands.set("get_directories", this.#GetDirectories.bind(this));
        this.#commands.set("get_files", this.#GetFiles.bind(this));
        this.#commands.set("read_file", this.#ReadFile.bind(this));
        this.#commands.set("read_binary_file", this.#ReadBinaryFile.bind(this));
        this.#commands.set("write_file", this.#WriteFile.bind(this));
        this.#commands.set("append_file", this.#AppendFile.bind(this));
        this.#commands.set("create_directory", this.#CreateDirectory.bind(this));
        this.#commands.set("get_virtual_directory_location", (sJson, jRet) => {
            jRet.virtual_directory = this.root_dir;
            jRet.supports_append_text_file = true;
            if (this.#localToken) this.#describeContainer(jRet);
        });
        this.#commands.set("find_in_files", this.#SearchFiles.bind(this));
        this.#commands.set("create_shell_session", (sJson, jRet)=>{ jRet.session_id=this.#CShell.CreateShell().session_id; });
        this.#commands.set("send_command_to_console_shell", this.#SendCommandToConsoleShell.bind(this));
        this.#commands.set("read_screen_from_console_shell", this.#ReadScreenFromConsoleShell.bind(this));
        this.#commands.set("terminate_shell_session", (sJson, jRet)=>{ this.#CShell.GetSession(Number.parseInt(sJson.session_id)).Terminate(); });
    }

    #describeContainer(reply)
    {
        const os = require('node:os');
        reply.platform = process.platform;
        reply.hostname = os.hostname();
        reply.shell = '/bin/sh';
        reply.working_directory = process.cwd();
        reply.scratch_directory = '/tmp/AIWork';
        reply.addresses = [];
        for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
            for (const entry of addresses ?? []) {
                if (!entry.internal) reply.addresses.push({ name, address:entry.address, family:entry.family });
            }
        }
    }

    #registerDesktop()
    {
        const { takeScreenShot, mouseClick, moveMouse, keyboardSendKey, keyboardSendText,
            mouseScroll, screenshotToClipboard, DesktopActions } = require('./commands.mts');
        /** @type {typeof import('./desktop-tools.mts')} */
        const { DesktopCommands } = require('./desktop-tools.mts');
        /** @type {typeof import('./project-picker.mts')} */
        const { ProjectPicker } = require('./project-picker.mts');
        /** @type {typeof import('./mcp-authorization-url.mts')} */
        const { McpAuthorizationCommands } = require('./mcp-authorization-url.mts');
        const { GlobalConfig } = require('./ai-config.mts');
        const { CdpClientBridge } = require('./cdp-bridge.mts');
        const { CdpProducer, CdpDiagnosticTransport } = require('./cdp-provenance.mts');
        const { CdpCommandPublication } = require('./cdp-publication.mts');
        const { CdpLocalDiagnosticSink } = require('./cdp-local-diagnostics.mts');
        const { FileTrackerOperations } = require('./file-tracker-operations.mts');
        const { FileTrackerReview } = require('./file-tracker-review.mts');
        this.#desktop = { CdpClientBridge, FileTrackerOperations, FileTrackerReview };
        const localDiagnostics = CdpLocalDiagnosticSink.shared;
        this.#cdpBridge = new CdpClientBridge({ route: () => ({clientName:this.#client_name,email:this.#sEmail,rootDirectory:this.root_dir}), handleSignals:true, diagnostic:record=>localDiagnostics.record(record) });
        this.#cdpProducer = new CdpProducer(() => this.#client_name);
        const diagnostics = new CdpDiagnosticTransport({endpoint:this.#endpoint,producer:this.#cdpProducer,localDropped:()=>Math.min(2147483647,localDiagnostics.droppedRecords+this.#cdpBridge.diagnosticFailures)});
        this.#cdpPublication = new CdpCommandPublication({diagnostics,endpoint:this.#endpoint});
        const fileTrackers = this.#fileTrackers = new FileTrackerOperations(() => ({ rootDirectory: this.root_dir, clientName: this.#client_name, account: this.#sEmail }));
        this.#commands.set(FileTrackerOperations.openCommand, fileTrackers.open.bind(fileTrackers));
        this.#commands.set(FileTrackerOperations.scopedOpenCommand, fileTrackers.openScoped.bind(fileTrackers));
        this.#commands.set(FileTrackerOperations.commitCommand, fileTrackers.commit.bind(fileTrackers));
        this.#commands.set(FileTrackerOperations.startCommand, fileTrackers.start.bind(fileTrackers));
        this.#commands.set(FileTrackerOperations.statusCommand, fileTrackers.status.bind(fileTrackers));
        const checkpointReview = fileTrackers.createReview();
        this.#commands.set(FileTrackerReview.manifestCommand, checkpointReview.manifest.bind(checkpointReview));
        this.#commands.set(FileTrackerReview.fileCommand, checkpointReview.file.bind(checkpointReview));
        const mcpAuthorization = new McpAuthorizationCommands();
        this.#commands.set('mcp_open_authorization_url', mcpAuthorization.openAuthorizationUrl.bind(mcpAuthorization));
        const projectPicker = new ProjectPicker(GlobalConfig, () => this.root_dir);
        this.#commands.set('project_picker_config', projectPicker.configuration.bind(projectPicker));
        this.#commands.set('project_picker_search', projectPicker.search.bind(projectPicker));
        this.#commands.set("select_new_directory", this.#selectNewDirectory.bind(this));
        this.#commands.set("record_message", this.#RecordMessage.bind(this));
        this.#commands.set("load_messages", this.#LoadMessages.bind(this));
        this.#commands.set("execute_powershell", this.#RunPowerShellScript.bind(this));
        this.#commands.set("get_local_file", this.#GetLocalFile.bind(this));
        this.#commands.set("screen_shot", takeScreenShot);
        this.#commands.set('mouse_move', moveMouse);
        this.#commands.set('mouse_click', mouseClick);
        this.#commands.set('send_text', keyboardSendText);
        this.#commands.set('send_key', keyboardSendKey);
        this.#commands.set('mouse_scroll', DesktopActions.scroll);
        this.#commands.set('mouse_drag', DesktopActions.drag);
        this.#commands.set('screen_shot_clipboard', DesktopActions.screenshotToClipboard);
        this.#commands.set('window_list', DesktopCommands.windowList);
        this.#commands.set('window_activate', DesktopCommands.windowActivate);
        this.#commands.set('window_set_bounds', DesktopCommands.windowSetBounds);
        this.#commands.set('mouse_double_click', DesktopCommands.mouseDoubleClick);
        this.#commands.set('clipboard_get_text', DesktopCommands.clipboardGetText);
        this.#commands.set('clipboard_set_text', DesktopCommands.clipboardSetText);
    }

    static NormalizeClientName(client_name)
    {
        return (client_name ?? '').trim().toLowerCase() || 'default';
    }

    get root_dir() { return this.#rootDirectory; }
    set root_dir(root)
    {
        if (root !== this.#rootDirectory) {
            this.#fileTrackers?.routeChanged();
            this.#commandRuns.routeChanged();
        }
        this.#rootDirectory = root;
    }

    get client_name() { return this.#client_name; }

    SetClientName(client_name)
    {
        const normalized = Server.NormalizeClientName(client_name);
        if (normalized !== this.#client_name) {
            this.#fileTrackers?.routeChanged();
            this.#commandRuns.routeChanged();
        }
        this.#client_name = normalized;
    }

    async StartPolling()
    {        
        var cnt = 0;
        while(true)
        {
            try
            {                                                
                await this.#Poll();
                cnt = 0;
            }
            catch(err)
            {
                if (this.#localToken) {
                    if (cnt++ === 0) console.error('Local client waiting for the web service.');
                    await delay(1000);
                    continue;
                }
                console.error('unhandled error while polling for command: ', String(err.stack || err));
                cnt++;
                if ((cnt%5) === 0)
                {
                    console.log('pausing 5 seconds before re-trying');
                    await delay(5000);
                }                
            }
        }
    }

    async #SearchFiles(sJson, jRet)
    {
        var ff = new FindInFile(sJson);
        var sPath = this.#MapPath(sJson.path);
        // At / a recursive search would enter Linux device and process files, not just project files.
        if (this.#localToken && (sPath === '/' || /^\/(proc|dev|sys)(\/|$)/.test(sPath))) {
            jRet.success = false;
            jRet.msg = 'Choose a filesystem directory such as ./app or ./data/projects, not a recursive search of / or kernel files.';
            return;
        }
        jRet.found_files = await ff.Search(sPath);
    }

    async #Poll()
    {        
        const address = this.#endpoint.poll(this.#sEmail, this.#session_id, this.#client_name, this.#cdpProducer?.pollQuery() ?? '');
        const resp = await this.#request(address, { method:'get' });
        var req = await resp.json();        
        for(var cmd of req)
        {
            if (this.#localToken) {
                await this.#dispatchLocal(cmd);
                continue;
            }
            const { CdpClientBridge, FileTrackerOperations, FileTrackerReview } = this.#desktop;
            if (CdpClientBridge.isCdpCandidate(cmd))
            {
                try { await this.#cdpPublication.execute(cmd, this.#cdpBridge); }
                catch { this.#cdpPublication.unexpectedFailure(cmd); }
                continue;
            }
            const trackerCommand = FileTrackerOperations.handles(cmd.command) || FileTrackerReview.handles(cmd.command);
            const commandRun = CommandRunOperations.handles(cmd.command);
            if (commandRun && !CommandRunOperations.acceptsCorrelation(cmd.id)) continue;
            if (!trackerCommand && !commandRun) {
                console.log('------------------', new Date().toLocaleString(), '------------------');
                console.log('incomming command: ', cmd);
            }
            if (FileTrackerOperations.isCaptureHandle(cmd.command) && (typeof cmd.id !== 'string' || !/^[0-9A-Za-z-]+$/.test(cmd.id))) continue;
            const callback = this.#commands.get(cmd.command);
            if (!callback) continue;
            if (commandRun) {
                await this.#DispatchPollCommand(cmd, callback, 'The offered command request could not be processed.')
                    .catch(() => { console.error('The private command-run reply could not be returned.'); });
                continue;
            }
            const reply = this.#DispatchPollCommand(cmd, callback,
                trackerCommand ? 'The file tracker command failed unexpectedly.' : undefined);
            if (this.#fileTrackers.capturePending && FileTrackerOperations.isLegacyWrite(cmd.command)) {
                // A legacy open/commit queued behind a handle must not hold up status or unrelated polling.
                void reply.catch(() => { console.error('The queued private file tracker command could not be returned.'); });
            }
            else await reply;
        }
    }

    async #request(url, options)
    {
        if (this.#localToken) options.headers = { 'X-ChatAblaze-Local': this.#localToken };
        const response = await fetch(url, { ...options, redirect:'error' });
        if (response.ok === false) {
            await response.body?.cancel();
            throw new Error('Server returned HTTP ' + response.status);
        }
        return response;
    }

    async #dispatchLocal(cmd)
    {
        if (typeof cmd?.id !== 'string' || !cmd.id) return;
        const callback = this.#commands.get(cmd.command);
        if (!callback) {
            await this.Reply(cmd.id, { success:false, msg:'This operation is unavailable on the headless Docker client.' });
            return;
        }
        const run = CommandRunOperations.handles(cmd.command);
        if (run && !CommandRunOperations.acceptsCorrelation(cmd.id)) return;
        await this.#DispatchPollCommand(cmd, callback, run ? 'The offered command request could not be processed.' : undefined);
    }

    #CommandRunInfo(_request, reply)
    {
        this.#commandRuns.info(this.root_dir, reply);
    }

    #CommandRunStart(request, reply)
    {
        this.#commandRuns.start(this.root_dir, request, reply);
    }

    async #DispatchPollCommand(cmd, callback, privateError)
    {
        const jret = { success: true, msg: "" };
        try { await callback(cmd, jret); }
        catch (err) {
            jret.success = false;
            if (privateError) jret.msg = privateError;
            else {
                if (!this.#localToken) console.error('failed to invoke function: ', err.stack || err);
                jret.msg = JSON.stringify(err);
            }
        }
        if (!this.#localToken && !privateError && cmd.command !== 'read_binary_file') {
            console.log('result: ');
            console.log(JSON.stringify(jret));
            console.log('------------------');
        }
        await this.Reply(cmd.id, jret);
    }

    #MapPath(sPath)
    {
        sPath = sPath.replaceAll("\\", psys.sep);        
        return psys.join(this.root_dir, sPath);
    }

    #fileExists(sFileName)
    {
        try
        {
            fsys.accessSync(sFileName, fsys.constants.F_OK);            
            return true;
        }
        catch { return false; }
    }

    #directoryExists(sPath)
    {
        try
        {
            var stat = fsys.statSync(sPath);
            return stat.isDirectory();
        }
        catch { return false; }
    }    

    async #SendCommandToConsoleShell(sJson, jRet)
    {
        var ms = sJson.wait_time_in_ms ?? 10000;
        if (ms > 10000) ms = 10000;
        var session_id = Number.parseInt(sJson.session_id);
        var p = this.#CShell.GetSession(session_id);
        if (p)
        {
            p.SendCommand(sJson.command_line + '\r');
            await delay(ms);
            jRet.console_output = p.GetStdOut(25);
        }
        else
        {
            jRet.success = false;
            jRet.msg = `Error: ${session_id} is not valid.  Its possible this shell was closed due to inactivity.  Shell's are held at least 20 minute(s) after last use.`;
        }
    }

    async #ReadScreenFromConsoleShell(sJson, jRet)
    {
        var ms = sJson.wait_time_in_ms ?? 10000;
        if (ms > 20000) ms = 20000;
        var session_id = Number.parseInt(sJson.session_id);
        var lineCount = sJson.number_of_lines ?? 25;
        var p = this.#CShell.GetSession(session_id);
        if (p)
        {
            await delay(ms);
            jRet.console_output = p.GetStdOut(lineCount);
        }
        else
        {
            jRet.success = false;
            jRet.msg = `Error: ${session_id} is not valid.  Its possible this shell was closed due to inactivity.  Shell's are held at least 20 minute(s) after last use.`;
        }
    }

    async #RunPowerShellScript(sJson, jRet)
    {
        if (sJson.ps1_file == null)
        {
            jRet.success = false;
            jRet.msg = "Filename (ps1_file) must be supplied"
        }
        else
        {
            try
            {
                var sFileName = this.#MapPath(sJson.ps1_file);
                var timeout = sJson.time_out ?? 60000;
                var args = sJson.args ?? "";
                const { stdout, stderr } = await startProcessAsync('powershell.exe ' + sFileName + " " + args,
                    { timeout: timeout, killSignal: 'SIGTERM'});
                jRet.stdout = stdout;
                jRet.stderr = stderr;
            }
            catch(err)
            {
                jRet.success = false;
                if (err.killed === true)
                {
                    jRet.msg = "script timed out prior to completion";
                }
                else
                {
                    jRet.msg = err.message;
                }
                jRet.stdout = err.stdout;
                jRet.stderr = err.stderr;
            }
        }
    }

    async #RecordMessage(sJson, jRet)
    {
        var payload = JSON.parse(sJson.payload)
        if (payload.conversation_id > 0)
        {
            var p = psys.join(this.conversation_location, payload.conversation_id.toString());
            var fname = BigInt(Date.now());
            var fileName = psys.join(p, fname + '.json');
            if (!this.#directoryExists(p))
                fsys.mkdirSync(p);
            await fsp.writeFile(fileName, JSON.stringify(payload), 'utf-8');
        }
    }

    async #LoadMessages(sJson, jRet)
    {
        var conversation_id = sJson.conversation_id;
        if (conversation_id < 0)
        {
            jRet.success = false;
            jRet.msg = "Invalid conversation id";
        }
        else
        {
            var p = psys.join(this.conversation_location, conversation_id.toString());
            if (!this.#directoryExists(p))
            {
                jRet.success =false;
                jRet.msg = "conversation id not found."
            }
            else
            {
                var files = this.#GetFilesFromPath(p, true);
                files.sort();
                var json_payload = [];
                for(var name of files)
                {                    
                    var content = await fsp.readFile(psys.join(name), 'utf-8');
                    json_payload.push(JSON.parse(content));
                }
                jRet.messages = json_payload;
            }
        }
    }

    async #WriteFile(sJson, jRet)
    {
        try
        {
            var localFile = this.#MapPath(sJson.file_name);   
            await fsp.writeFile(localFile, sJson.content, 'utf-8');
        }
        catch(err)
        {
            if (!this.#localToken) console.log('file write error: ', String(err));
            jRet.success = false;
            jRet.msg = String(err);
        }                    
    }

    async #AppendFile(sJson, jRet)
    {
        let writing = false;
        try
        {
            const content = sJson.content;
            if (typeof content !== 'string' || !content.isWellFormed())
                throw new Error('Append content must be a well-formed Unicode string.');
            const filename = await this.#ResolveProjectFilePath(sJson.file_name);
            const { O_APPEND, O_CREAT, O_RDWR, O_NOFOLLOW } = fsys.constants;
            const handle = await fsp.open(filename, O_APPEND | O_CREAT | O_RDWR | (O_NOFOLLOW ?? 0));
            try
            {
                if (!(await handle.stat()).isFile()) throw new Error('The append target must be a regular file.');
                const prefix = await this.#ReadAppendPrefix(handle);
                const bytes = this.#EncodeAppendText(content, prefix);
                writing = true;
                await handle.writeFile(bytes);
            }
            finally { await handle.close(); }
        }
        catch (error)
        {
            jRet.success = false;
            jRet.msg = writing ? `Append failed after writing began; check for appended data before retrying: ${error.message}` : error.message;
        }
    }

    async #ResolveProjectFilePath(relativeName)
    {
        if (typeof relativeName !== 'string' || relativeName.trim() === '')
            throw new Error('Supply a relative project path with a filename.');
        const name = relativeName.replaceAll('\\', psys.sep);
        if (psys.isAbsolute(name) || (process.platform === 'win32' && name.includes(':')))
            throw new Error('Supply a relative project path with a filename.');
        const root = psys.resolve(this.root_dir);
        const filename = psys.resolve(this.#MapPath(name));
        const relative = psys.relative(root, filename);
        if (!relative || relative === '..' || relative.startsWith(`..${psys.sep}`) || psys.isAbsolute(relative))
            throw new Error('The file path must stay inside the selected project.');

        await this.#CheckProjectFilePath(root, relative.split(psys.sep));
        return filename;
    }

    async #CheckProjectFilePath(root, parts)
    {
        let path = root;
        for (const [index, part] of parts.entries())
        {
            path = psys.join(path, part);
            const leaf = index === parts.length - 1;
            const info = await fsp.lstat(path).catch(error => {
                if (leaf && error.code === 'ENOENT') return null;
                throw error;
            });
            if (info?.isSymbolicLink()) throw new Error('The file path must not follow symbolic links or junctions inside the project root.');
            if (info && !(leaf ? info.isFile() : info.isDirectory()))
                throw new Error('The file path must name a regular file in an existing directory.');
        }
    }

    async #ReadAppendPrefix(handle)
    {
        const prefix = Buffer.alloc(4);
        let read = 0;
        while (read < prefix.length)
        {
            const { bytesRead } = await handle.read(prefix, read, prefix.length - read, read);
            if (bytesRead === 0) break;
            read += bytesRead;
        }
        return prefix.subarray(0, read);
    }

    #EncodeAppendText(content, prefix)
    {
        if (prefix.length === 4 && prefix.readUInt32BE() === 0xFFFE0000) return this.#EncodeUtf32(content, false);
        if (prefix.length === 4 && prefix.readUInt32BE() === 0x0000FEFF) return this.#EncodeUtf32(content, true);
        if (prefix[0] === 0xFF && prefix[1] === 0xFE) return Buffer.from(content, 'utf16le');
        if (prefix[0] === 0xFE && prefix[1] === 0xFF) return Buffer.from(content, 'utf16le').swap16();
        return Buffer.from(content, 'utf8');
    }

    #EncodeUtf32(content, bigEndian)
    {
        const bytes = Buffer.allocUnsafe(content.length * 4);
        let offset = 0;
        for (const character of content)
        {
            const value = character.codePointAt(0);
            if (bigEndian) bytes.writeUInt32BE(value, offset);
            else bytes.writeUInt32LE(value, offset);
            offset += 4;
        }
        return bytes.subarray(0, offset);
    }

    #CreateDirectory(sJson, jRet)
    {
        var localDir = this.#MapPath(sJson.dir_name);    
        fsys.mkdirSync(localDir, {recursive: true});
    }

    async #ReadBinaryFile(sJson, jRet)
    {
        try
        {
            const filename = await this.#ResolveProjectFilePath(sJson.file_name);
            const { O_RDONLY, O_NOFOLLOW } = fsys.constants;
            jRet.msg = await fsp.readFile(filename, { encoding: 'base64', flag: O_RDONLY | (O_NOFOLLOW ?? 0) });
        }
        catch (error)
        {
            jRet.success = false;
            jRet.msg = error.code === 'ENOENT' ? `file ${sJson.file_name} not found.` : error.message;
        }
    }

    async #ReadFile(sJson, jRet)
    {
        var localFile = this.#MapPath(sJson.file_name);
        if (!this.#fileExists(localFile))
        {
            jRet.success = false;
            jRet.msg = `file ${sJson.file_name} not found.`;
        }
        else
        {                        
            jRet.msg = await fsp.readFile(localFile, 'utf-8');
        }
    }

    async #selectNewDirectory(sJson, jRet)
    {
        console.log(`You got select_new_dir for ${sJson.id}`);        
    }

    async #GetDirectories(sJson, jRet)
    {
        var sPath = this.#MapPath(sJson.path);        
        jRet.directories = this.#GetDirectoriesFromPath(sPath);
    }

    #GetDirectoriesFromPath(sPath)
    {        
        var fd = fsys.readdirSync(sPath, { withFileTypes: true });
        var ret = [];
        for(var entry of fd)
        {
            if (entry.isDirectory())
            {
                ret.push(entry.name);
            }
        }
        return ret;
    }

    async #GetFiles(sJson, jRet)
    {
        var sPath = this.#MapPath(sJson.path);    
        if (this.#directoryExists(sPath))    
            jRet.files = this.#GetFilesFromPath(sPath);        
        else {
            jRet.success = false;
            jRet.msg = "Invalid directory: " + sJson.path;
        }
    }

    async #GetLocalFile(sJson, jRet)
    {
        if (sJson.file_name)
        {
            if (!this.#fileExists(sJson.file_name))
            {
                jRet.success= false;
                jRet.msg = `file ${sJson.file_name} not found.`;
            }
            else
            {
                jRet.file_base_64 = await fsp.readFile(sJson.file_name, 'base64');                 
            }
        }
        else
        {
            jRet.success = false;
            jRet.msg = "You must supply a file_name";
        }
    }

    #GetFilesFromPath(sPath, bUseFullPath=false)
    {
        var fd = fsys.readdirSync(sPath, { withFileTypes: true });
        var ret = [];
        for(var entry of fd)
        {
            if (entry.isFile())
            {
                if (bUseFullPath)
                    ret.push(psys.join(entry.path, entry.name));
                else
                    ret.push(entry.name);
            }
        }
        return ret;
    }
    
    async Reply(sId, payload = {})
    {
        if (payload == null) payload = {};
        const resp = await this.#request(this.#endpoint.reply(sId), { method: 'post', body: JSON.stringify(payload) });
        var text = await resp.text();
    }

    CD(sPath)
    {
        var localDir = this.#MapPath(sPath);    
        fsys.mkdirSync(localDir, { recursive: true });
    }
}

class ServerConfig
{
    client_name = 'default';
    email = 'blicht10069@gmail.com';
    root_dir = 'D:\\code\\git\\Phone\\ChatAblaze\\LLMAccess';
    conversation_location = 'd:\\temp\\conversations'
}

module.exports = { Server, ServerConfig }






