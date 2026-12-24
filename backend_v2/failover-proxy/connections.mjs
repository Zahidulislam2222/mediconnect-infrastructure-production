import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

const TICKET_PREFIX = 'ticket#';

/** The gateway's own id of a connection. Sign-in tickets live in the same table and must never be reachable from here. */
function connectionKey(event) {
  const id = event?.requestContext?.connectionId;
  if (typeof id !== 'string' || !id || id.startsWith(TICKET_PREFIX)) throw new Error('INVALID_CONNECTION');
  return id;
}

/** Who opened the connection: only what the ticket check (ws-authorizer) established, never anything the caller sent. */
export async function storeConnection(event, client, config, now = Date.now()) {
  const connectionId = connectionKey(event);
  const { sub, role } = event.requestContext.authorizer ?? {};
  if (typeof sub !== 'string' || !sub || !['patient', 'doctor'].includes(role)) throw new Error('INVALID_CONNECTION_IDENTITY');
  const connectedAt = Math.floor(now / 1000);
  await client.send(new PutCommand({ TableName: config.table,
    // ticketExpiresAt is the attribute the table's automatic clean-up reads (one per table, shared with the tickets).
    Item: { connectionId, userId: sub, role, kind: 'CONNECTION', connectedAt, ticketExpiresAt: connectedAt + config.lifetimeSeconds },
  }));
}

export async function removeConnection(event, client, config) {
  await client.send(new DeleteCommand({ TableName: config.table, Key: { connectionId: connectionKey(event) } }));
}
