import { botBrowserMode } from '../shared/browser.js';
import { serviceAccountAccessibleByBot, type ServiceAccount } from '../shared/service-accounts.js';
import type { Bot, Room } from '../shared/types.js';
import type { Store } from './store.js';
import { publicServiceAccount, readServiceCredentialForBot } from './service-accounts.js';
import { validNativePasswordIdentity } from './browser-native-password-store.js';
import type { NativePasswordAuthority } from './browser-native-password-journal.js';

/** Bound to one trusted room/bot; neither a page nor a model selects a profile. */
export function createNativePasswordAuthority(store: Store, scope: { botId: string; roomId: string }) {
  const { botId, roomId } = scope;
  const authorize = (serviceId: string): NativePasswordAuthority | undefined => {
    const bot = store.get<Bot>('bots', botId);
    const room = store.get<Room>('rooms', roomId);
    const record = store.get<ServiceAccount>('serviceAccounts', serviceId);
    if (
      !bot?.enabled ||
      botBrowserMode(bot) !== 'dedicated' ||
      !room ||
      room.archived ||
      room.deletion ||
      !room.botIds.includes(botId) ||
      !record ||
      record.status !== 'active' ||
      !serviceAccountAccessibleByBot(record, botId, roomId)
    )
      return;
    const account = publicServiceAccount(store, record);
    if (!account.credentialConfigured || !account.credentialOrigin) return;
    const revision = account.revision;
    const identity = { origin: account.credentialOrigin, username: account.login };
    if (!validNativePasswordIdentity(identity) || !Number.isSafeInteger(revision) || revision < 1)
      return;
    return {
      revision,
      identity,
      resolve() {
        const current = authorize(serviceId);
        if (
          !current ||
          current.revision !== revision ||
          current.identity.origin !== identity.origin ||
          current.identity.username !== identity.username
        )
          throw new Error('Native password authorization changed.');
        // The existing service resolver rechecks room, bot, assignment and
        // revision before decrypting. This value never enters a journal row.
        return readServiceCredentialForBot(store, serviceId, revision, botId, roomId).credential;
      },
    };
  };
  return authorize;
}
