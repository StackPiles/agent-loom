# Security policy

## Intended deployment

Agent Loom 0.2 is a self-hosted, single-owner application. Its process can reach the configured model server, connected services, and files available to its operating-system account. Bot profiles are collaboration roles, not security isolation between mutually untrusted users.

Use the latest commit on `main` until versioned releases are established. The project does not currently offer a paid response SLA, formal security certification, or a multi-tenant hosting guarantee.

## Access and secrets

The local default is loopback (`127.0.0.1:3210`). Set a long, random `LOOM_API_TOKEN` before binding the application to another interface; the supplied Docker Compose configuration requires one and publishes the port only on host loopback. An application token is separate from the inference server's API key.

Keep the application behind a trusted network boundary. A remote deployment needs HTTPS and appropriate reverse-proxy access controls. A token alone does not make a public installation production hardened.

Treat the complete data directory as sensitive. It contains conversations, remembered facts, task history, and integration credentials or authentication material. Stored integration secrets use AES-256-GCM with a local `secret.key` file in the same directory. This protects a database copy without its key; it does not protect a machine or backup where an attacker can read both. General records are not encrypted by Loom. Use operating-system file permissions and encrypted storage/backups appropriate to the machine.

## Tool execution and external input

Approvals help the owner review a proposed action. They do not provide an operating-system sandbox. A permitted shell command can access everything its process user can access, including files outside the selected workspace. Run the app under a dedicated account or in a container when that separation is needed; mount only the directories you intend to make available.

**Auto-approve all actions** grants every new bot approval request across all rooms, including unattended tasks. It is off by default. Turning it on lets bots run arbitrary shell commands, replace files, interact with signed-in websites, send messages, use saved Bearer tokens and change automation rules without review, even under Ask. Explicit Deny settings and tool restrictions still apply. A permitted shell command can reach resources independently of other tools' restrictions. Check the operating-system account and assigned services before enabling this option.

With the workspace switch off, Smart auto-approve is an optional deterministic policy over exact operations. It permits a limited set of reads and new document writes; operations outside those rules request review. It is not a model-based safety verdict. Auto-approved web/search requests still contact services, and new documents can contain untrusted instructions. Existing-file overwrites and arbitrary shell commands require review in Auto mode. The broader Allow mode continues to permit its selected category within the tool's enforced limits. See the [precise automatic rules](docs/ARCHITECTURE.md#approval-and-io-boundaries).

Pages, email, tool results, webhook payloads, learned skills, and other bots' messages are untrusted inputs. Their contents can contain misleading instructions. Review consequential operations and skill candidates before granting access or activating reusable instructions. A strong local model may still make mistakes.

The Docker image runs as a non-root user, but this does not isolate it from intentionally mounted files or reachable services. Do not mount the Docker socket or broad host directories for routine use.

## Dedicated Chrome

Loom starts a separate desktop Chrome process for each dedicated profile and attaches MCP through a randomly selected, explicit nonzero loopback DevTools port. It validates the child's reported endpoint and browser PID before page tools run, and closes only its owned child. Existing-Chrome mode retains Chrome's user consent flow and detaches without closing that browser. Dedicated startup preserves Chrome's sandbox and does not expose arbitrary debugging endpoints or JavaScript execution as model tool arguments.

DevTools access can control all sites signed into that profile. A loopback endpoint is a local trust boundary, not authentication against other software on the same machine. Do not expose or forward its port. Persistent profiles contain authentication material and need the same protection as the rest of Loom's data directory. Browser separation and approval checks do not isolate mutually untrusted operating-system users.

## Email and service accounts

Mail connections and service records belong to the owner; bot assignments limit the built-in account tools, not the operating-system account or arbitrary allowed shell commands. Removing a bot only removes assignments. Disconnecting a mail connection removes Loom's saved transport credentials and pauses its watchers; it does not close the external mailbox or cancel associated subscriptions. Local drafts and send receipts remain for inspection.

Sending defaults to exact approval of the saved sender, all recipients, subject and body. Enabling an account's Allow policy permits assigned bots to send within the existing network permission. Review this deliberately: receiving an email never grants additional permissions. Provider acceptance is not proof of delivery. Unknown results are terminal locally and are not automatically retried; check the provider before making another deliberate attempt.

Email bodies are displayed as text without loading remote content. Attachments are listed as metadata only. Mail/password/API credentials and optional service credentials are encrypted separately and never returned to a model. Service URLs, login names, notes, message bodies, drafts and receipts are ordinary local records; do not put passwords into those fields. Service credentials can be shown or copied through explicit service-editor actions and a revision-checked, no-store POST endpoint protected by the existing API authentication and same-origin rules. Anyone authorized to use that Loom instance can request these values; this is not a separate owner-role permission system. Normal metadata, snapshots, events and bot tools omit the values. The UI hides revealed values after one minute and when the editor context changes, but cannot erase operating-system clipboard history. Browser fills apply the stored credential at its bound origin under the browser policy. A service assignment does not create or select a browser profile; browser configuration remains separate.

The `service_get` tool requires approval for the exact HTTPS GET even when ordinary network access is allowed. **Auto-approve all actions** grants this approval automatically. Verify that the assigned active service stores an API token, that the destination path is trusted and that sending the token is appropriate. The server checks the account revision and room assignment again before dispatch. Network denial blocks the request. File-write denial also blocks downloads. Public DNS checks and address pinning apply at every hop. An optional public CDN redirect permanently drops authorization for the rest of that request.

Text responses are untrusted model input and may enter saved history. The server discards direct token reflections and hides transport errors. It cannot make an untrusted service safe or detect arbitrary transformations of a secret. The download option streams up to 2 GiB to a new workspace file. Treat downloaded files as untrusted.

## Reporting a vulnerability

Use the repository's **Security → Report a vulnerability** workflow when that option is available. If private reporting is not enabled, open a minimal issue asking the maintainers for a private reporting channel; omit exploit steps, tokens, private URLs, and personal data until a confidential channel is established. No private contact address is promised by this repository.

Useful reports include the affected commit, deployment mode, prerequisites, a minimal reproduction using synthetic data, and the security impact. Do not test against other people's installations without their permission.

The maintainers will assess reports as capacity allows. Ordinary UI bugs and feature requests belong in GitHub Issues.
