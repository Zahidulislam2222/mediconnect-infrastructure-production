// Chat connections (API Gateway WebSocket API mediconnect-ws-chat, one function per region).
// The deployed function keeps its first name, mediconnect-failover-proxy; until 2026-12-24 it forwarded every event to a
// backend address. It now records who is connected, so the communication service can push a stored message to that person.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { connectionSettings } from './settings.mjs';
import { removeConnection, storeConnection } from './connections.mjs';

let client;

export function createHandler(getClient, environment = process.env) {
  return async event => {
    const route = event?.requestContext?.routeKey;
    try {
      const config = connectionSettings(environment);
      if (route === '$connect') await storeConnection(event, getClient(config), config);
      else if (route === '$disconnect') await removeConnection(event, getClient(config), config);
      // Messages are sent through the communication service, which checks the care relationship and stores them.
      else return { statusCode: 400, body: JSON.stringify({ error: 'Send messages through the chat service' }) };
      return { statusCode: 200, body: '' };
    } catch (error) {
      // A connection that is not recorded would never receive anything: any answer but 200 makes the gateway refuse it.
      console.error(JSON.stringify({ message: 'Chat connection event failed', route, reason: error?.name === 'Error' ? error.message : error?.name }));
      return { statusCode: 500, body: '' };
    }
  };
}

export const handler = createHandler(config => client ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region })));
