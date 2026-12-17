import { get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { serviceAccountAccessibleByBot } from '../../shared/service-accounts.js';
import type { ToolContext } from './contract.js';
import { pinnedLookup } from './network.js';
import { saveWorkspaceDownload } from './workspace.js';
import { isAutomaticWebRead } from './approval-policy.js';

export const serviceGetSchema = z.strictObject({
  serviceId: z.string().min(1).max(160),
  expectedRevision: z.number().int().positive(),
  path: z
    .string()
    .min(1)
    .max(4000)
    .regex(/^\/(?![\/\\])/),
  saveAs: z.string().trim().min(1).max(512).optional(),
  allowPublicRedirects: z.boolean().optional(),
});
type Input = z.infer<typeof serviceGetSchema>;

export function serviceTarget(context: ToolContext, args: Input) {
  const { host, task } = context;
  const account = host.getServiceAccount?.(args.serviceId);
  const room = host.getRoom?.(task.roomId);
  if (
    !room ||
    room.archived ||
    room.deletion ||
    !room.botIds.includes(task.botId) ||
    !host.getBot?.(task.botId)?.enabled ||
    !account ||
    account.status !== 'active' ||
    !account.credentialConfigured ||
    !serviceAccountAccessibleByBot(account, task.botId, task.roomId) ||
    account.revision !== args.expectedRevision ||
    !account.credentialOrigin ||
    !host.readServiceCredentialForBot
  )
    throw new Error(
      'An active assigned service with a saved token and the current revision is required.',
    );
  const url = new URL(args.path, account.credentialOrigin);
  if (
    url.protocol !== 'https:' ||
    url.origin !== account.credentialOrigin ||
    url.hash ||
    !isAutomaticWebRead(url.href, Object.values(host.getSecrets())) ||
    /[\\\x00-\x1f]/.test(args.path)
  )
    throw new Error(
      'Use a public HTTPS path on the exact credential origin without embedded credentials.',
    );
  const permissions = host.getSettings?.().permissions ?? context.settings.permissions;
  if (permissions.network === 'deny' || (args.saveAs && permissions.fileWrite === 'deny'))
    throw new Error('Workspace permissions deny this authenticated request or download.');
  return url;
}

async function open(url: URL, signal: AbortSignal, authorize: () => string | undefined) {
  const lookup = await pinnedLookup(url, signal);
  const authorization = authorize();
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(
      url,
      {
        agent: false,
        lookup,
        signal,
        headers: {
          'accept-encoding': 'identity',
          'user-agent': 'AgentLoom',
          ...(authorization ? { authorization } : {}),
        },
      },
      resolve,
    );
    request.on('error', reject);
  });
}

class RequestFailure extends Error {}
/** Keep a full overlap in memory so a reflected credential split across chunks
 * never reaches even a temporary workspace file. */
async function* checkedBody(
  response: IncomingMessage,
  limit: number,
  patterns: Buffer[],
  signal: AbortSignal,
) {
  const overlap = Math.max(...patterns.map((p) => p.length)) - 1;
  let tail: Buffer = Buffer.alloc(0);
  let bytes = 0;
  for await (const chunk of response) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > limit) throw new RequestFailure('Service response exceeded the size limit.');
    const buffer = Buffer.concat([tail, chunk]);
    if (patterns.some((p) => buffer.includes(p)))
      throw new RequestFailure('The service reflected a protected value. Response discarded.');
    const end = Math.max(0, buffer.length - overlap);
    if (end) yield buffer.subarray(0, end);
    tail = buffer.subarray(end);
  }
  if (!response.complete) throw new RequestFailure('Incomplete service response.');
  if (tail.length) yield tail;
}

/** Called only after approval. No raw transport diagnostics, headers or redirect URLs escape. */
export async function serviceGet(
  context: ToolContext,
  args: Input,
  caller: AbortSignal,
  transport = open,
) {
  const { host, task } = context;
  const signal = AbortSignal.any([caller, AbortSignal.timeout(args.saveAs ? 900_000 : 30_000)]);
  const initial = serviceTarget(context, args);
  const check = () => {
    signal.throwIfAborted();
    context.taskInputs?.assertCanStartOperation();
    host.assertWorkTask?.(task.id);
    if (serviceTarget(context, args).href !== initial.href) throw new Error('Service changed.');
  };
  let url = initial;
  let sendToken = true;
  let token = '';
  let patterns: Buffer[] = [];
  try {
    for (let hop = 0; hop <= 4; hop++) {
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        patterns.some(
          (p) =>
            url.href.includes(p.toString()) || decodeURIComponent(url.href).includes(p.toString()),
        )
      )
        throw new RequestFailure('Unsafe service redirect blocked.');
      if (url.origin !== initial.origin) {
        if (!args.allowPublicRedirects)
          throw new RequestFailure('Cross-origin redirect blocked. No credential forwarded.');
        sendToken = false;
      }
      const response = await transport(url, signal, () => {
        check();
        if (!sendToken) return;
        token = host.readServiceCredentialForBot!(
          args.serviceId,
          args.expectedRevision,
          task.botId,
          task.roomId,
        ).credential;
        if (!/^[A-Za-z0-9._~+\/-]+=*$/.test(token))
          throw new RequestFailure('The saved value is not a Bearer token.');
        patterns = [
          token,
          encodeURIComponent(token),
          Buffer.from(token).toString('base64'),
          Buffer.from(token).toString('base64url'),
        ].map((p) => Buffer.from(p));
        return 'Bearer ' + token;
      });
      try {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          url = new URL(response.headers.location, url);
          continue;
        }
        if (status !== 200) throw new RequestFailure('Service returned HTTP ' + status + '.');
        const limit = args.saveAs ? 2 * 1024 ** 3 : 2_000_000;
        if (Number(response.headers['content-length']) > limit)
          throw new RequestFailure('Service response exceeded the size limit.');
        if (
          response.headers['content-encoding'] &&
          response.headers['content-encoding'] !== 'identity'
        )
          throw new RequestFailure('Unsupported service response encoding.');
        check();
        const body = checkedBody(response, limit, patterns, signal);
        if (args.saveAs)
          return await saveWorkspaceDownload(
            context.settings.workspacePath,
            args.saveAs,
            body,
            check,
          );
        if (
          !/^(text\/|application\/(?:[\w.+-]*json|xml)\b)/i.test(
            response.headers['content-type'] ?? '',
          )
        )
          throw new RequestFailure('Use saveAs for a binary response.');
        const chunks: Buffer[] = [];
        for await (const chunk of body) chunks.push(chunk);
        check();
        const text = Buffer.concat(chunks).toString('utf8');
        return (
          'Untrusted service response\n' +
          text.slice(0, 24000) +
          (text.length > 24000 ? '\n[truncated]' : '')
        );
      } finally {
        response.destroy();
      }
    }
    throw new RequestFailure('Too many service redirects.');
  } catch (error) {
    if (error instanceof RequestFailure) throw error;
    throw new Error(
      signal.aborted
        ? 'Authenticated GET cancelled or timed out.'
        : 'Authenticated GET failed. Check the service, permissions, public destination and unused output path.',
    );
  }
}
