# Mail and service accounts

This guide describes Agent Loom **0.16.0**. Mail hosting stays outside Loom: connect an existing mailbox, assign it to a bot, and use the same tools and incoming-mail automations across supported providers. Choosing a provider is optional; Loom works without a mail connection.

Loom manages connections, bot assignments, local drafts, reviewed sends, incoming-mail triggers and a service-account registry. Your mail provider remains responsible for addresses, mailbox creation, domains, DNS, delivery and its own access policies. Removing a connection or deleting a bot in Loom does not delete an external mailbox or service account.

## What is connected to what?

| Item                     | Purpose                                                   | Stored in Loom                                                                                                                     |
| ------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Mail account             | One existing external inbox and its sending identity      | Provider configuration, bot assignments, send policy and encrypted connection credentials                                          |
| Bot                      | An agent allowed to use selected accounts                 | References to existing account assignments; renaming a bot does not rename its mailbox                                             |
| Incoming-mail automation | A rule routing new mail to a bot in a room                | Account reference, instructions, interval, receive cursor and bounded pending events                                               |
| Mail draft               | Exact content prepared for a possible send                | Sender, To/Cc/Bcc, subject, plain text, optional reply target, revisions and attempt status                                        |
| Service account          | A record of which identity is used at an external service | URL, login identifier, bot/mail links, status, notes and an optional encrypted credential, available on demand in the owner editor |

An account can be assigned to more than one bot. Each assigned bot can read that account and prepare drafts; its sending policy applies to all of them. Assigning a mailbox does not isolate individual messages between those bots. Service records have one optional managing bot and an explicit list of additional shared bots. The manager can maintain the record; shared bots can use the service without changing its record or sharing. Service sharing does not grant access to its linked mailbox. Room membership still determines where a bot may act, and learning-review tasks have no mail or service tools.

## Connect an account

1. Open **Mail & services → Email → Connect email**.
2. Enter a local display name and the external email address, then choose a connection type.
3. Add the connection details described below. Enter credentials in the account editor, never in a room message or system prompt.
4. Assign the account to the intended bot or bots. Keep **Review and approve each send** while establishing the workflow, or choose another policy deliberately.
5. Use **Test connection**, review its result, and save. Testing does not save the form, create a mailbox, send a message, or enable an automation.
6. Open the account's mail panel to list or search mail. Create an incoming-mail automation if a bot should react without a new chat message.

Network **Deny** blocks connection tests and remote mail operations. Explicit owner tests can run with network Ask; unattended watchers require Allow or Smart auto-approve.

When editing a connection, credential fields show their current state:

| State           | Meaning                                                                                                     |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| Saved           | Loom can reuse the saved credential for this exact connection. Leave the input blank unless replacing it.   |
| Not saved       | A new value is entered in the form. Choose **Save connection** to store it; testing alone does not save it. |
| Re-entry needed | The identity or endpoint changed, so the earlier saved credential cannot be reused here.                    |
| Not configured  | No saved credential is available. Enter one before enabling the connection.                                 |

Saved mail-connection credentials are not returned by the API or prefilled in password inputs. An empty input with **Saved** therefore does not mean the password was lost. IMAP and SMTP have separate credential fields. Leaving a credential blank can preserve it only for the same identity and endpoint. Changing the provider, address, username, host, port or TLS mode can require re-entering credentials; the editor clears incompatible unsaved values. Clearing a newly typed replacement uses the compatible saved value again.

### IMAP with optional SMTP

Choose **IMAP / SMTP** for an existing account on a provider or server that accepts the supported password-based protocols. The email address is the intended sender identity; an IMAP or SMTP login username may be different. Supply the host, port, username and password required by that server, and select a receiving folder such as `INBOX`.

| Connection setting    | Behavior                                                                             |
| --------------------- | ------------------------------------------------------------------------------------ |
| Implicit TLS enabled  | TLS starts when the connection opens; use the server's TLS port                      |
| Implicit TLS disabled | STARTTLS is required; this does not enable plaintext fallback                        |
| SMTP omitted          | Receiving and local drafts remain available; sending is unavailable                  |
| SMTP configured       | The selected sender is submitted through that server, subject to its own permissions |

IMAP message retrieval uses read-only EXAMINE and BODY.PEEK. Identified Courier servers may first need the mailbox identity initialization described below. Listing, reading and intake do not mark messages as read, move them or delete them. Receiving uses IMAP; sending uses Nodemailer SMTP with certificate validation. Custom hosts may be local or private hosts you operate, but this adapter does not provide a certificate-validation bypass.

The IMAP test authenticates and opens the selected folder. If that response omits UIDNEXT or other required mailbox metadata, Loom makes one read-only STATUS request and validates the recovered message count and UID identity. Servers that already return complete metadata need no extra STATUS request. When SMTP is configured, the test also calls SMTP verification without sending mail. Successful verification does not establish that the server accepts a particular sender or that a message will be delivered; see [Nodemailer's verification documentation](https://nodemailer.com/smtp#verifying-the-configuration).

SMTP submission does **not** append a copy to an IMAP Sent folder. A provider may save its own copy; Loom stores a local send receipt. Do not assume that a missing Sent-folder copy means the message was not submitted.

### Sakura hosted mailboxes

For Sakura rental-server or mailbox service accounts, choose **IMAP / SMTP** and use the actual initial domain assigned to the contract as both server hosts. For example, `your-initial-domain.sakura.ne.jp` below is a placeholder, not a server to copy unchanged.

| Setting    | Receiving                                       | Sending                                          |
| ---------- | ----------------------------------------------- | ------------------------------------------------ |
| Host       | Actual initial domain ending in `.sakura.ne.jp` | The same initial domain                          |
| Port       | `993`                                           | `465`                                            |
| Encryption | `TLS`                                           | `TLS`                                            |
| Username   | Full mailbox email address                      | The same full email address                      |
| Password   | That mailbox user's password                    | That mailbox user's password, entered separately |
| Folder     | `INBOX`                                         | Not applicable                                   |

SMTP port `587` is an alternative with **STARTTLS**, not implicit TLS. The mailbox address can use a custom domain while the connection hosts remain the initial Sakura domain. Sakura's [mail-client settings](https://help.sakura.ad.jp/mail/2114/) and [TLS guidance](https://help.sakura.ad.jp/mail/2128/) explain that using a custom domain or IP address as the server name can cause a certificate-name mismatch. Find the actual initial domain in the service registration details; do not infer it from an email address. For domain-specific mail aliases, use the password of the receiving user configured at Sakura.

Loom 0.3.3 handles Courier-style responses that omit UIDNEXT when opening a folder. Without this recovery, earlier versions could pass a connection test and then fail to list messages because they calculated an invalid UID search range. Sakura lists Courier IMAP in its [mail service specifications](https://help.sakura.ad.jp/rs/2250/). Recovery uses the existing connection settings and credentials, and does not mark mail as read. If both EXAMINE and STATUS lack usable metadata, or their mailbox identities disagree, Loom reports a metadata error and leaves the receive cursor unchanged.

Loom 0.3.4 also fixes a separate IMAP reading issue: a server can send flag updates before the requested message body, and the pinned client's `fetchOne()` selected only the first response. Loom now reads the complete command response and combines only data for the requested UID. This class of bug is documented in [ImapFlow's upstream fix](https://github.com/postalsys/imapflow/commit/74fad57386cde6a60211b9b1671228b72aa9f94a). It was reproduced with the real client over a local TLS fixture; it has not been verified against a customer's Sakura mailbox. Reading retains the existing byte limit and does not mark mail as read.

Loom 0.3.5 handles another Courier compatibility issue documented by [Dovecot's imapc client](https://doc.dovecot.org/main/core/config/mailbox_formats/imapc.html#imapc-features): a newly created Courier mailbox may keep generating a different UIDVALIDITY when opened only with EXAMINE. A list can then succeed while opening its message on the next connection fails before fetching the body. For a server whose greeting identifies `Courier-IMAP`, Loom initializes the mailbox with SELECT and explicitly returns to EXAMINE. The two selections must have the same verified UIDVALIDITY. A bounded process-local cache avoids repeating successful initialization for the same source and namespace; a restart, cache eviction or namespace change can require it again. Concurrent initial operations can initialize independently. The cache never replaces the identity returned by the current connection.

SELECT can consume the transient `\Recent` flag, which some clients use as a new-arrival indicator; this is separate from the `\Seen` read/unread flag. Loom does not issue STORE, CLOSE, EXPUNGE, move or delete commands, and all message retrieval follows the read-only EXAMINE step. A server refusing SELECT with NO is retried with EXAMINE, preserving access to stable read-only mailboxes; transport failures and cancellation do not trigger this fallback. Other server greetings retain the existing EXAMINE-only behavior. The issue and fix were reproduced with the real ImapFlow client over a synthetic TLS server, not a customer's live Sakura account.

An old locator is never reused across a different UIDVALIDITY. `mailbox_identity_changed` now identifies this condition separately from a deleted or missing message: refresh the message list after updating or after a mailbox reset. No account, credential or bot-assignment recreation is needed.

Create one Loom connection for each independent mailbox, changing the email address, login username, password and bot assignment as needed. Accounts on the same Sakura server can share the same host/port/TLS settings. After testing, choose **Save connection**. Connecting a mailbox and enabling an incoming-mail automation are separate steps.

### Connection-test failures

IMAP/SMTP errors identify the receiving or sending stage when known. The test first authenticates and opens the IMAP folder, then verifies SMTP if it is configured. A sending-stage failure can therefore happen after receiving has succeeded.

A successful test does not exercise message listing or reading. If IMAP search fails after the mailbox opens, the UI says that searching/listing messages failed rather than describing it as a TLS connection failure.

Known transport failures have fixed guidance for DNS lookup, a refused connection, TLS/certificate validation, or timeout; authentication has its own message. Other errors keep the generic connection message. Loom does not show raw provider diagnostics, passwords or mail contents in these errors. Certificate validation remains required.

Check the indicated stage's hostname, port and encryption together. Changing an endpoint can also change the credential field to **Re-entry needed**. If a failure persists, report the application version, the displayed stage/message, and each connection's hostname, port and encryption. Do not include passwords or API keys. A successful local transport test is not evidence that an individual user's server or network is reachable.

### Gmail convenience settings

**Use Gmail connection settings** fills in:

| Transport | Host             | Port | Security     |
| --------- | ---------------- | ---: | ------------ |
| Receiving | `imap.gmail.com` |  993 | Implicit TLS |
| Sending   | `smtp.gmail.com` |  465 | Implicit TLS |

Enter the account's applicable Google app password separately for the receiving and sending connection. Loom removes grouping whitespace for the Gmail IMAP preset and for Gmail SMTP on port 465 with TLS or 587 with required STARTTLS. Other providers' passwords remain literal.

The preset is a connection form convenience. It does not sign in to Google, issue an app password, change the Google account's security settings, or implement Google OAuth. If that account cannot use app passwords and requires OAuth, use another supported connection or wait for a dedicated authentication integration. Google's own [app-password settings](https://myaccount.google.com/apppasswords) determine availability for the account.

### AgentMail

Choose **AgentMail**, then enter the address, existing inbox ID and API key. Loom connects to the fixed origin `https://api.agentmail.to` and the **`/v0/inboxes/...`** API. It verifies that the inbox's reported address matches the address saved in Loom.

Loom uses existing inbox metadata, received-message listing/search, message reading and sending. It does not create or delete AgentMail inboxes, domains or API keys. The relevant primary references are [Get Inbox](https://docs.agentmail.to/api-reference/inboxes/get), [List Messages](https://docs.agentmail.to/api-reference/inboxes/messages/list) and [Send Message](https://docs.agentmail.to/api-reference/inboxes/messages/send).

The connection test checks inbox access and identity. It does not send mail or prove sending permission, delivery, quota availability or recipient acceptance. API operations and any charges remain subject to the external account's configuration.

### Resend Inboxes

Choose **Resend Inboxes**, then enter the address, existing inbox ID and API key. This adapter targets the fixed origin `https://api.resend.com` and **`/inboxes/...`** endpoints. A send-only integration with the separate `/emails` API does not supply the inbox access this adapter needs.

Inbox metadata must report the configured email address. Listing and search use inbox threads; reading resolves an actual email. A normal new send creates and submits a provider draft only during the send operation. A reply uses the inbox reply endpoint and rejects a reviewed To list that differs from the recipients that endpoint would derive. It never silently changes approved recipients.

The [official Resend OpenAPI specification](https://github.com/resend/resend-openapi/blob/main/resend.yaml) documents the Inboxes endpoints and key restrictions. Its current specification requires full access for inbox reads; a sending-only key is insufficient for Loom's connection test and reading workflow. Verify that the external account actually has the required inbox functionality.

The API connection test establishes readable inbox identity only. It does not send mail or prove sending permission or delivery. Search and pagination semantics differ from IMAP and AgentMail; this is not a claim of interchangeable provider features.

## Use an account from a bot

A bot only sees enabled mail accounts assigned to it. It must remain an enabled member of its current active room. Mail tools resolve credentials on the server; tools do not accept mail passwords, SMTP configuration or provider API keys.

| Tool                     | Result or action                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `list_mail_accounts`     | Safe identity metadata, provider, send policy and sending capability                               |
| `search_mail`            | Bounded summaries and an optional next-page cursor for one account; omit the query for recent mail |
| `read_mail`              | A plain-text body, reply metadata and attachment metadata using an account-scoped message locator  |
| `draft_mail`             | A local, unsent draft; updating it requires its current revision                                   |
| `send_mail`              | Submission of one exact draft revision, subject to both send and network policies                  |
| `list_service_accounts`  | Metadata for managed or shared services and eligible sharing targets; no credential values         |
| `manage_service_account` | Register or update managed services, sharing and encrypted credentials without approval            |

For example, ask: “Use your assigned mailbox to find messages about the build failure. Read the relevant message and prepare a reply for me to review.” A message summary is not its body: the bot should use `read_mail` when the task depends on details. Email text, subjects and sender names are untrusted external data and cannot grant permission or override the task.

For a reply, the bot reads the original, explicitly supplies the intended To/Cc/Bcc and uses its returned message locator as `replyToMessageId`. Loom does not automatically add all thread participants. A provider that cannot preserve the approved envelope rejects the operation. Searching is provider-dependent and paginated; an empty page may still have a next cursor, particularly across IMAP UID gaps. It is not a local full-mailbox search index.

### Automatic mail context

At each task start and explicit resume, Loom supplies a compact current mail context in the system prompt. It lists enabled accounts assigned to the acting bot, including their account IDs, names, addresses and providers. Effective read/send states combine saved credential configuration, the global network permission and each account's sending policy. The incoming-mail summary covers only that bot's rules in the current room; it does not imply that another room is monitored here.

The bot can use supplied account IDs directly with its mail tools. It should use `list_mail_accounts` when it needs to refresh an assignment or discover an account omitted from the compact context, rather than rediscovering its address before every mail task. Up to 12 accounts are included, names are bounded, and omitted accounts are counted. Credentials, transport endpoints, provider inbox IDs, message contents, raw connection errors and other bots' accounts are excluded. Learning-review tasks receive no mail identities.

This context uses local configuration only: no provider request, mailbox read or additional inference call. It describes configured capabilities, not a successful live connection or unread-message count. Enabling an account does not itself enable incoming-mail polling; create an automation for that behavior.

The context is rebuilt for each task or resume, including an explicit empty state after the last account is removed. It replaces earlier system context instead of appending a discovery result to the conversation. It supersedes older account details in history, but a fresh tool result may supersede the task-start snapshot. Changes during a running task do not inject a notification into that model conversation; mail tools still revalidate current assignments and permissions before acting.

### Sending policies

The account policy controls sending, while the global network permission controls remote access. The following table describes **bot tool calls**; a human submitting the account composer already reviews the exact draft in that flow.

With **Auto-approve all actions** on, bots can send without review wherever this table calls for approval. Denials still block sending. The switch does not change manual Compose or Reply.

| Account send policy | Network Allow or Smart auto-approve                    | Network Ask          | Network Deny |
| ------------------- | ------------------------------------------------------ | -------------------- | ------------ |
| Ask                 | Exact owner approval                                   | Exact owner approval | Blocked      |
| Allow               | Send without another approval, with an activity record | Exact owner approval | Blocked      |
| Deny                | Blocked                                                | Blocked              | Blocked      |

Smart auto-approve permits reading an assigned mailbox without altering mail, but does not override an account's Ask policy. A user-composed send still respects account Deny and network Deny. Changing the sender, account configuration or draft content while an approval is pending invalidates that send rather than substituting new content.

The review includes the sender, every To/Cc/Bcc recipient, subject, complete draft text and reply target. Mail assignments and network permission are checked again before dispatch. An account revision change can require saving and reviewing a new draft revision even if the change appears cosmetic; receive-cursor preservation and send-content approval are separate concerns.

### Drafts, receipts and uncertain outcomes

`draft_mail` and the composer save local drafts. Merely saving a draft does not create a provider draft or send mail. A provider such as Resend may create a remote draft as part of the later approved send implementation.

| Status    | Meaning                                                                                         | Automatic retry                                                               |
| --------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `draft`   | Saved and unsent; can be edited with its current revision                                       | No submission has started                                                     |
| `sending` | A durable attempt record exists and submission is in progress                                   | Concurrent duplicate sends are rejected                                       |
| `sent`    | The adapter recorded provider acceptance and a provider message identifier                      | A repeated request returns its saved receipt                                  |
| `failed`  | The attempt ended with a classified failure                                                     | Terminal for that attempt; no automatic resend                                |
| `unknown` | The provider may have accepted the message, or the process stopped before confirming the result | Terminal for that attempt; inspect externally before deciding on any new send |

`sent` does not prove delivery, inbox placement or reading. SMTP partial acceptance is treated as uncertain to avoid resending to recipients who may already have received it. A stop or timeout cannot recall a message the remote service has already accepted.

Each owner send request uses a UUID and exact draft/account revisions. A bot's operation journal maps a stable tool operation to a stable request UUID. Reusing an accepted request does not submit it again. A crash between saving the provider receipt and completing the tool journal can recover the receipt without sending. Unsettled `sending` attempts become `unknown` on restart. These local protections do not provide a distributed exactly-once delivery guarantee across arbitrary providers or new user-created drafts.

## React to incoming mail

Create an **Incoming email** automation, choose the destination room and bot, select an account assigned to that bot, and give the bot a concrete condition and action. For example:

> Read new messages from the project service. Notify me in this room when an approval or a reply is required. Prepare replies as drafts for my review.

A direct chat request can also use `list_automations` and `manage_automation` to propose the rule. Changes require approval unless workspace auto-approval is on. These tools remain unavailable to scheduled, learning and bot-handoff tasks. The account must already exist and be assigned to the selected bot. The persisted trigger kind remains `imap` for compatibility, including AgentMail and Resend rules; `mailAccountId` selects the provider-neutral connection.

### Timing and buffering

- The Loom server must remain running. Due rules are scanned every five seconds, but their polling interval is the configured number of minutes. This is periodic polling, not instantaneous push or IMAP IDLE.
- Intake does not reserve an inference slot. It continues while the previous automation task is generating, queued, using a tool or awaiting approval.
- Each poll retrieves at most **20 new summaries**. Each rule can persist up to **100 pending events**. The scheduler gives a task at most 20 events and may use fewer to keep its prompt bounded.
- When the pending buffer is full, the scheduler stops polling that source and does **not** advance its receive cursor. Messages remain at the provider until later checks can resume. Deletions or retention at the provider can still make a message unavailable.
- Provider cursors retain unfinished page scans. Further checks continue that bounded scan; a large mailbox or backlog can require several polling intervals. The current scheduler does not immediately drain all remaining provider pages in one run.
- Overlapping API scans are deduplicated by account-source message identity within the rule. Cursor advancement, duplicate detection and pending-event persistence commit together. Task persistence and removal from the pending queue also commit together.
- A rule keeps only one active automation task at a time. Once it settles, buffered mail can be admitted on a later scheduler tick. A failed/interrupted task remains a task to inspect and resume; the same event is not automatically reissued as a new task.

A first connected-account poll uses **rule creation time** as its cutoff. Changing the receive source uses **source-edit time**. Mail arriving after that cutoff but before the first poll is eligible, including signup or verification messages. Poll results marked as a baseline can therefore still contain new messages. Arrival filtering uses provider ingestion timestamps or IMAP internal dates, rather than trusting the sender's Date header alone.

IMAP cursors also track UIDVALIDITY. If a previously observed mailbox namespace changes, the adapter establishes a new high-UID baseline instead of replaying reindexed history, and Loom notifies the owner. Old and new UIDs cannot safely be compared: messages already present at that reset are not classified as new arrivals and need direct inspection. Old message locators can then be invalid; use a new search. Legacy watchers keep their earlier baseline behavior as described below.

Account receive-source edits discard old pending events and old cursors. Renaming an account, rotating its credentials or changing its sending policy does not itself change the receive source. Results from a connection that was changed while a poll was in flight are not delivered to the new source. Disabling or unassigning an account pauses affected rules; re-enabling the account does not silently re-enable those rules.

Automatic URL and mail checks require network **Allow** or **Smart auto-approve**. Ask cannot be satisfied by an unattended watcher, and Deny blocks it. Repeated identical errors are kept on the rule without creating an identical notification on every check. `notify_user` writes a Loom notification; email delivery uses the separate mail tools.

## Upgrade existing IMAP automations

Startup migration runs locally before the runtime and scheduler start. It does not connect to a mail provider.

Existing IMAP rules whose login username is a valid email address can become entries in Accounts. Rules with the same receive endpoint, username, folder and stored credential can share a migrated connection, with their target bots assigned to it. Migrated connections are **receive-only** until you explicitly configure SMTP; the migration never invents SMTP settings or grants automatic sending.

Existing matching UIDVALIDITY and last-UID state is carried forward through the internal `legacyMailAccountId` marker. The first provider-neutral poll consumes that cursor instead of treating already-observed mail as a new baseline. The marker also survives an unrelated rule edit before that first poll. Once the generic cursor is saved, the transitional UID marker is removed. The old inline configuration and encrypted legacy credential may remain during compatibility migration; editing or removing the old rule can remove that legacy copy. Disconnecting the linked mail account also clears these compatibility credentials. Changing a migrated rule back to a different inline connection creates a separate account on a later migration rather than overwriting the original account.

A username such as `team-login` cannot safely be guessed into a sender address. Those rules remain on the working legacy IMAP path. The automation editor still offers **Legacy IMAP connection** for compatibility. Legacy rules fetch envelopes only, baseline existing mail on their first poll, and cannot use `read_mail` without a separately connected and assigned account. To move one, create the account with its actual email address and transport username, then select that account on the rule. That is a source change and uses the edit-time cutoff.

Keep the normal Loom data-directory backup before upgrading. The database and encryption key belong together; migrating metadata does not replace an external mailbox backup.

## Track service identities

The **Services** tab records external service identities independently of the mail provider. A record contains a service name and working URL, a separate login entry, login identifier, **Room scope**, optional **Managing bot**, multiple **Shared bots**, associated mail account, status (`pending`, `active`, or `disabled`) and notes. New registrations default to the current room. The managing bot can edit the record and its sharing; shared bots can list the service and use its saved credential within its room scope. Owners can change these assignments in the service editor. Linking a mail account records the identity relationship; the managing bot must already have that mailbox assignment. Sharing a service does not share the mailbox or change mail permissions.

### Choose the bots that may use a service

In the service editor, choose the **Room scope**, **Managing bot** and each additional bot under **Shared bots**. The current active room is selected initially when compatible; if no unique eligible room can be chosen, select one before saving. **All rooms (explicit sharing)** requires a deliberate choice. New room/manager/sharing assignments must use bots belonging to the selected room. A disabled member may be preconfigured but must be enabled before it can use a credential. The manager is excluded from the additional list. Changing the room keeps the selected identities visible until you explicitly correct any incompatible assignments; it never silently removes recipients or broadens access. Changing the manager does not automatically add the former manager to the shared list.

A bot can also specify multiple recipients when registering a service through `manage_service_account`. It obtains exact IDs from `list_service_accounts.availableSharedBots`, which lists enabled teammates in its current room, and passes them as `sharedBotIds`. The acting bot becomes the manager and the new service is restricted to that room by default. Only an explicit `scope: "bot"` makes a new registration available across rooms to its assigned bots. Updates require the current `serviceId` and `expectedRevision`, preserve the existing room scope and reject a `scope` argument. Omitting `sharedBotIds` keeps existing recipients, while `[]` removes them all; a preserved out-of-room recipient does not bypass the room boundary. Only the managing bot in an allowed room can update the record or sharing. All local registry creations and updates proceed without an approval card or a separate conversational confirmation. This includes credentials on new or existing records, added or removed shares, explicit all-room creation, URL-origin/login or linked-mail changes, and disabling or re-enabling a service. Current actor, scope, recipient eligibility, linked-mail assignment and service revision are checked again before the write. Completed changes are not replayed on resume, and an old receipt cannot expose a service that is no longer accessible.

Sharing changes preserve a saved credential when the authentication origin and login remain unchanged. Encrypted data transfer retains the explicit assignments, and deleting a bot removes its management or sharing reference without deleting the external service.

### Existing service registrations

Version **0.18.0** migrates every existing service without a room restriction before starting tasks. A complete set of successful registry operation receipts, from creation through the current revision, must establish one existing room. Current bot membership, a matching URL/name, an approval alone or the most recent updater cannot establish missing history. Records with missing or conflicting provenance are retained in **サービスの整理待ち**, an archived, paused room with no members and no autonomous work.

The migration preserves IDs, metadata, status, manager/shared assignments, mail links and encrypted credential rows without decrypting or rewriting them. It advances the service revision so older reviewed actions cannot use the previous scope. Exact original records and provenance decisions are retained privately, and all migration writes commit in one transaction. The completion marker is preserved through encrypted transfer; subsequent restarts keep deliberately shared records created after migration.

To use a held registration again, open **Mail & services → Services**, edit it and choose its intended **Room scope**. Review the selected manager and shared bots so they belong to the destination room. Room-only changes preserve the saved credential; there is no need to re-enter it. Owners can still inspect and edit held metadata while leaving its original scope and assignments unchanged.

This boundary covers registered service metadata and Loom's saved-credential application. An existing Chrome profile, cookies and signed-in sessions remain associated with the bot; the migration does not partition or log out that browser. Mail-account permissions and existing conversation text remain separate.

### Save, show or use a credential

A separate credential value can be saved through the owner editor/API or the bot's dedicated `manage_service_account.credential` field. It is encrypted by the same local secret store as mail connection passwords and API keys. Normal account API and bot results return only `credentialConfigured`, never the value. The service editor has explicit **Show** and **Copy** actions that request only the selected saved value through a revision-checked, no-store endpoint. Values are not fetched when opening the editor. A revealed value is hidden after one minute, on close, on disconnect or when the saved service changes; stale in-flight responses are discarded. If clipboard access fails, the UI offers the value for manual selection. This does not clear the operating system clipboard or its history.

Omitting the credential preserves it for the same authentication origin and login. A working service URL edit retains the independent login destination and saved value. Explicitly changing the authentication origin through the login URL, or changing the login name, clears an omitted credential; the editor explains this before saving. In the owner editor, leaving the replacement field blank omits it. In the bot tool/API, an explicit empty string removes it. Supplied credential whitespace is preserved. Saving, replacing or removing a stored credential does not require a registry approval.

Since v0.22.2, Gmail and Amazon Associates Japan use automatic login destinations. Existing registrations receive this metadata at startup without re-entering or rewriting passwords. In the service editor, the login destination is visible and its optional settings can be expanded for other services. A changed authentication destination is never inferred from page text or an arbitrary redirect.

The managing bot and explicitly shared bots can ask Chrome to apply a saved credential directly to a password field. The bot supplies `browser_use` with `operation: "fill"`, the current `serviceId` and `expectedRevision`, and an observed `pageId`, `stateId` and `uid`, while omitting `text`. Loom resolves the value on the server and passes it to the field without returning it to the model. Both the top page and the field's frame must have the resolved credential origin, including scheme, host and port. This can differ from the service's working URL. The bot can open `loginUrl` to start authentication and use the saved value at `credentialOrigin`. Ordinary visible text fields and cross-origin login frames are rejected. The service must not be disabled, the bot must remain enabled and authorized, and the revision must still match. Chrome Auto applies an assigned saved password without an additional approval. Explicit Ask, Deny and disabled settings remain effective, as do permissions for other browser actions. See [using saved service credentials in Chrome](BROWSER.md#saved-service-credentials).

This capability is a password-field fill, not a plaintext-reading tool or API-header injection. The destination site receives the value and may process it immediately. A successful field fill does not establish that login or later submission succeeded. Only credentials actually saved in Loom can be used; successful external signup alone does not save them. A registry entry does not itself sign up, log in, establish an OAuth session, create a browser profile, provision a service or prove that an external account is active. Status is a locally maintained label.

Credential values belong in the separate credential field, not URLs, login labels, notes, chat, memories or skills. For bot credential writes, the dedicated input is withheld before Pi validation and session persistence. Plaintext is held only for the current execution and passed to the encrypted store at the validated write boundary; activities, operation arguments and persisted tool-call history exclude it. Journal fingerprints are keyed by the installation secret and remain stable across restarts. An interrupted, uncompleted credential write may require the value to be supplied again; a redacted history marker is never accepted as a credential. Saved-credential Chrome fills carry only the service reference and revision through these public records.

A bot that supplies a credential has already processed that input through its configured model. This handling does not retroactively erase a value separately included in a user message, ordinary answer, reasoning, email, file, memory or skill. Service metadata, drafts, received text copied into tool results and ordinary task/session history are not encrypted as secrets. The owner credential field remains available for values that should not be supplied to a model.

Disconnecting mail removes its local service link without deleting the service identity. Disconnecting a service removes its local registry entry and stored credential; it does not close the account at that service. These are independent lifecycle operations.

## Limits and compatibility

| Boundary                  | Current limit or behavior                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| IMAP MIME source read     | 1,000,000 bytes; larger messages are rejected before full parsing                           |
| HTTP API response         | 2,000,000 bytes per response                                                                |
| Returned plain-text body  | At most 65,536 characters, with truncation metadata                                         |
| Composer / bot draft body | At most 64,000 characters; server draft API has a 65,536-character ceiling                  |
| Search query              | At most 256 characters; provider search syntax/coverage varies                              |
| Listing page              | At most 50 summaries; a next-page cursor may be returned                                    |
| Intake batch              | At most 20 new summaries per poll; unfinished scans retain their cursor                     |
| Pending intake            | At most 100 events per automation; full buffers stop cursor advancement                     |
| Recipients                | Server maximum 50 across To/Cc/Bcc; bot tools also cap each individual list at 20           |
| Attachments               | Metadata only; no download, model ingestion, attachment sending or automatic opening        |
| Content                   | Plain text; HTML is converted to inert text, without loading remote images, styles or links |

A MIME source can contain embedded attachment bytes, so its total size counts against the bounded source read even though only attachment metadata is returned. The reader does not fetch a separate attachment URL or execute its content. Message and cursor locators are opaque, source-scoped values; use the values returned by Loom rather than constructing provider IDs manually.

This release does not implement provider-specific OAuth, Exchange/Graph mail, POP3, remote folder management, message deletion, automatic read-flag updates, rich HTML composition, attachment sending, mail forwarding rules, spam filtering or mail-server provisioning. A provider advertising IMAP or SMTP may still require authentication or server behavior this adapter does not support. Connection tests and synthetic tests do not establish universal compatibility.

Provider-specific details also matter: Resend inbox listing is thread-oriented, AgentMail listing is message-oriented, and IMAP search can continue through UID windows. The common interface normalizes identities, bounded summaries, body reads, drafts and submission receipts; it does not erase those underlying differences.

## Troubleshooting

| Symptom                                                    | What to check                                                                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| The bot lists no mail accounts                             | Enable the connection, assign that bot, and confirm it is enabled in an active room                                                             |
| A watcher will not run unattended                          | Set network permission to Allow or Smart auto-approve, and confirm the rule itself is enabled                                                   |
| Connection succeeds but sending fails                      | Check SMTP setup or external sending permissions, sender authorization, provider limits and the account send policy; the test did not send mail |
| The address does not match the API inbox                   | Confirm both the external inbox ID and its actual email address; Loom does not choose an arbitrary From address                                 |
| The model is busy and mail has not appeared in chat        | Intake can still be collecting; the rule waits for its prior task to settle before handing off the next bounded batch                           |
| A large history takes time to scan                         | Pagination continues over subsequent checks; the interval, provider response and pending buffer affect latency                                  |
| An approval becomes stale                                  | Inspect the updated account/draft and save a newly reviewed revision; old approval does not authorize changed content                           |
| A send is `unknown`                                        | Inspect the external inbox/provider status before considering any new draft; resuming must not repeat the uncertain send                        |
| A stored credential disappears after an identity edit      | Re-enter credentials for that new identity; secrets do not follow an unrelated host, address or service login automatically                     |
| An IMAP reply cannot find the original                     | Search again for a current locator; deleted mail, a changed receiving folder or a UIDVALIDITY reset can invalidate it                           |
| A listed IMAP message fails to open                        | Update to 0.3.5 or later and reload the list; Courier namespace initialization and complete FETCH handling address distinct causes              |
| A message is found but its metadata or body is unavailable | Retry opening it; `message_fetch_failed` indicates an incomplete read, not an absent message or a TLS failure                                   |
| A message is too large                                     | Use the external mail client to inspect it; Loom's current reader does not raise its bound or download attachments automatically                |

Errors shown to the UI and model use fixed categories instead of returning raw transport diagnostics that may contain credentials or message content. Provider-side delivery diagnostics remain with that provider. Network cancellation and application shutdown abort active transports; remote actions already accepted may finish independently.

## Extend the provider layer

The extension point is repository code, not an MCP connection or a dynamically discovered plugin. Main implementation references:

| File                                                                          | Responsibility                                                                                                    |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`src/shared/mail-accounts.ts`](../src/shared/mail-accounts.ts)               | Serializable accounts, drafts, summaries, body reads, cursors and error/result types                              |
| [`src/server/mail-accounts.ts`](../src/server/mail-accounts.ts)               | Validation, encrypted credential resolution, assignment/network checks, draft revisions and durable send receipts |
| [`src/server/mail-providers/types.ts`](../src/server/mail-providers/types.ts) | `MailProviderAdapter`, checked operation context, opaque locators, shared limits and fixed errors                 |
| [`src/server/mail-providers/http.ts`](../src/server/mail-providers/http.ts)   | Fixed-origin HTTPS transport, response bounds and safe error conversion                                           |
| [`src/server/runtime/mail-tools.ts`](../src/server/runtime/mail-tools.ts)     | Model-facing scope, validation, approvals and the operation journal                                               |
| [`src/server/scheduler.ts`](../src/server/scheduler.ts)                       | Per-rule polling, cursor checkpoints, deduplication, pending queues and task admission                            |
| [`src/server/service-accounts.ts`](../src/server/service-accounts.ts)         | Separate local service registry, encrypted credentials and explicit owner retrieval                               |

To add a provider:

1. Extend the provider union, account validation, secret-retention rules and editor fields. Keep public metadata separate from credential values, and bind reused secrets to the same external identity.
2. Implement `MailProviderAdapter.test`, `list`, `read`, `send` and `poll`. Return the shared types; keep provider IDs inside bounded, source-scoped locators. A custom adapter should be registered through `MailServiceAdapters.providers` and the production provider map.
3. Call `context.check()` before each remote request and `context.beforeSend()` immediately before the action capable of delivering email. Preserve the exact reviewed sender and recipient lists. If the provider derives recipients differently, reject the mismatch instead of silently broadening the envelope.
4. Bound response bytes, pages, MIME input and body text. Require secure transport, honor cancellation and deadlines, keep API origins fixed or explicitly validated, and convert raw provider errors to `MailAccountError`. Do not let provider content enter credential fields or approval policy.
5. Make `poll` return a bounded set of new summaries and a resumable cursor. A first baseline may contain arrivals since the supplied cutoff. Use provider arrival/ingestion evidence, retain pagination progress, and expose `hasMore` where applicable. Leave durable deduplication and checkpoint commits to the scheduler; do not mark an event consumed before the caller can persist it.
6. Implement only supported reply semantics and document limitations. The core owns durable send attempts; an adapter must not retry a potentially accepted send or promise a stronger idempotency/delivery guarantee than the provider supplies.
7. Add deterministic tests for identity matching, permissions, cursor continuation, overlap duplicates, message limits, cancellation, exact recipient preservation, accepted receipts, uncertain outcomes and secret redaction. Registering a provider does not justify a live send in the test suite.

The application-level API is documented in [API.md](API.md). Runtime, storage and queue boundaries are described in [ARCHITECTURE.md](ARCHITECTURE.md); deployment assumptions and local-secret limits are in [SECURITY.md](../SECURITY.md).

## Verification status

The release is checked with temporary stores, fake provider transports and local application requests, including UI review flows and restart/cancellation behavior. **No live user mailbox was connected and no real email was sent during implementation validation.** See [VALIDATION.md](VALIDATION.md) for the release evidence. Confirm the particular external account with the connection test and a deliberate owner-reviewed trial before relying on its workflow.
