export class ServerEndpoint {
    readonly origin: string;

    constructor(value: string = 'https://benai.org') {
        if (typeof value !== 'string' || !value.trim()) throw new Error('Expected a server_url origin.');
        const uri = new URL(value);
        const local = ['127.0.0.1', '[::1]', 'localhost'].includes(uri.hostname);
        if (uri.protocol !== 'https:' && !(local && uri.protocol === 'http:'))
            throw new Error('Server requires HTTPS except on loopback.');
        if (uri.username || uri.password || uri.pathname !== '/' || uri.search || uri.hash)
            throw new Error('Use an origin only for server_url.');
        this.origin = uri.origin;
    }

    poll(email: string, session: number, client: string, diagnostics: string): string {
        return `${this.origin}/debugger_hook?id=${encodeURIComponent(email)}&session_id=${session}&client_name=${encodeURIComponent(client)}${diagnostics}`;
    }

    reply(id: string): string {
        return this.origin + '/debugger_reply?id=' + encodeURIComponent(id);
    }

    get diagnostics(): string { return this.origin + '/cdp_diagnostic'; }
}
