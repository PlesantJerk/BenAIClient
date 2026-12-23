'use strict';
const { Server } = require('./server.js');

class ContainerClient {
    async run() {
        let input = '';
        process.stdin.setEncoding('utf8');
        for await (const part of process.stdin) input += part;
        const { email, token } = JSON.parse(input);
        if (typeof email !== 'string' || !email.trim() || typeof token !== 'string' || !token.trim())
            throw new Error('No container client binding.');
        const client = new Server({
            email: email.trim(), client_name: 'default', server_url: 'http://127.0.0.1:8080',
            root_dir: '/'
        }, token);
        console.log('Starting Docker default client on loopback.');
        await client.StartPolling();
    }
}

new ContainerClient().run().catch(() => {
    console.error('Unable to start the Docker default client.');
    process.exit(1);
});
