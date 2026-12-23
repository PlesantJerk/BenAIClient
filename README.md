you can modify the config.json with your email address and default root_dir

```config.json
{
    "email":"You account email",
    "root_dir":"Starting location of where you want the AI to operate on your local machine",
    "conversation_location":"Storage location for private conversations"
}
```

alter the email to your email, root_dir and conversation_location to places on your drive

then to run just

> node aiqa.js


note: you can change the dir once you run the aiqa using the `cd [path]` command

Use `name` to display the current client routing name, `name FooBar` to save and use `foobar`, or `name DEFAULT` to reset to `default`. Names are trimmed/lowercased and stored as `client_name` in `config.json`, not `ai-config.mts`. A rename applies to subsequent polls without restarting; an already pending poll keeps its old name.

## Prompt project autocomplete

The Blazor Home prompt can request project metadata and name searches through the existing client connection. These commands are UI helpers, not new LLM tools.

- Type `@bs Hom` to search source files and directories in project `bs`.
- Type `$ch req` to search documentation files in project `ch`.
- A space separates the alias from the search. Searches start at three characters.
- Matching uses case-insensitive basenames: prefix matches first, then contains matches, with deterministic name/path ordering.
- Selection inserts a backticked `virtual folder:\relative\path` reference. It does not attach or read the file.
- Arrow keys and Enter select; Escape, close, or outside click cancel without deleting typed text. Ctrl+Enter retains the existing send shortcut.

Edit the exported `GlobalConfig` in `ai-config.mts`, then restart the client manually. The current runtime loads `.mts` directly (validated on Node 24.16.0); no new compilation step is required for the client.

Configuration options (defined in `configsetup.mts`):

- `projects`: aliases with `name`, `path`, and optional `comment`. Names must be unique ignoring case and contain no spaces. Paths must resolve within the current virtual root.
- `exclude_directories`: directory-basename wildcard patterns, applied at every depth, case-insensitive. `*` matches any sequence and `?` one character; `.*` excludes dot-prefixed directories.
- `max_match_count`: positive integer, default 10.
- `at_file_extensions`: overrides the source extension list; defaults to `cs, ts, js, razor, vue`. Ben's configuration additionally includes `mts, cjs`.
- `dollar_file_extensions`: overrides the documentation extension list; default `md`.

Extensions may include a leading dot. Directory symlinks/junctions are not traversed. Searches use a short-lived, 15-second metadata index; new/deleted names may take that long to appear/disappear. Large or slow scans return an error rather than silently presenting partial rankings.

The transport remains sequential. A picker request can wait behind another client command. The UI debounces/coalesces searches and ignores obsolete responses; it does not change command concurrency. Do not start a second polling client with the same identity for testing.

Generated/dependency directories are not implicitly excluded: add `dist`, `bin`, `obj`, `env`, or `venv` to your exclusion list if you do not want those names in results.


## Server destination

`config.json` can specify `server_url`, an HTTPS origin such as `https://chat.example.com`. Leave this property out to use `https://benai.org`. HTTP is also supported on loopback only. Use an origin, not a path, credentials or query string. Restart the desktop client after changing the setting. The hook, replies, CDP replies and diagnostics use the same origin. No redirects or fallback to another deployment.

## Docker client

ChatAblaze starts `container.cjs` inside the Linux web container for an explicitly configured login. Do not start `aiqa.js` there. The container client reads its route and ephemeral poll credential from the parent's private stdin, not from a desktop config or the command line. It polls `http://127.0.0.1:8080` as `default`; it does not automatically talk to a Windows client or public server. Node 24 loads the headless subset without npm, a graphical desktop or `ai-config.mts`.

The virtual root is `/` in the container. The terminal starts in `/app`; choose a specific directory for recursive searches, e.g. `./app`. Treat this as full shell access as the application user, including sensitive mounts. Never mount the Docker socket or a host drive for this feature. GUI, CDP, PowerShell and Windows file tracking are not headless commands. Changes outside persistent volumes are temporary. The web image includes an explicit copy of the headless sources; after changing them, update the Docker template too.

Run `node tests/server-endpoint.mjs` in addition to `node tests/read-binary-file.mjs` and `node tests/command-run.mjs` for offline transport and dispatch checks.
