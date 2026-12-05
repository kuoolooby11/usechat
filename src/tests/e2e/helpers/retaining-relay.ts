// @ts-nocheck -- ws is supplied by the browser test harness without local typings.
import {once} from 'node:events';
import {WebSocketServer, type WebSocket} from 'ws';
import {matchFilters, verifyEvent, type Event, type Filter} from 'nostr-tools';

export async function startRetainingRelay() {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  const address = server.address();
  if(typeof address === 'string' || !address) throw new Error('Relay has no TCP address');
  const events = new Map<string, Event>();
  const subscriptions = new Map<WebSocket, Map<string, Filter[]>>();
  const send = (socket: WebSocket, frame: unknown[]) => {
    if(socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
  };
  server.on('connection', socket => {
    const filters = new Map<string, Filter[]>();
    subscriptions.set(socket, filters);
    socket.on('close', () => subscriptions.delete(socket));
    socket.on('message', raw => {
      const [type, value, ...query] = JSON.parse(String(raw));
      if(type === 'EVENT') {
        if(!verifyEvent(value)) {
          send(socket, ['OK', value.id, false, 'invalid']);
          return;
        }
        if(!events.has(value.id)) {
          events.set(value.id, value);
          for(const [client, subs] of subscriptions) {
            for(const [id, rules] of subs) {
              if(matchFilters(rules, value)) send(client, ['EVENT', id, value]);
            }
          }
        }
        send(socket, ['OK', value.id, true, '']);
      } else if(type === 'REQ') {
        filters.set(value, query);
        for(const event of events.values()) {
          if(matchFilters(query, event)) send(socket, ['EVENT', value, event]);
        }
        send(socket, ['EOSE', value]);
      } else if(type === 'CLOSE') filters.delete(value);
    });
  });
  const reconnect = () => { for(const client of server.clients) client.terminate(); };
  return {
    url: `ws://127.0.0.1:${address.port}`,
    reconnect,
    close: () => new Promise<void>(resolve => {
      reconnect();
      server.close(() => resolve());
    })
  };
}
