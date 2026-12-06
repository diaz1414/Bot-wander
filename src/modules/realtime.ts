import { EventEmitter } from 'node:events';

export type RealtimeTopic =
  | 'overview'
  | 'settings'
  | 'tickets'
  | 'ticket_message'
  | 'moderation'
  | 'community'
  | 'events'
  | 'music'
  | 'access';

export interface RealtimeEventPayload {
  topic: RealtimeTopic;
  guildId?: string;
  action?: string;
  targetId?: string;
  timestamp: number;
}

class RealtimeHub extends EventEmitter {
  emitUpdate(topic: RealtimeTopic, guildId?: string, action?: string, targetId?: string): void {
    const payload: RealtimeEventPayload = {
      topic,
      guildId,
      action,
      targetId,
      timestamp: Date.now()
    };
    this.emit('update', payload);
  }
}

export const realtimeHub = new RealtimeHub();
realtimeHub.setMaxListeners(200);

export function emitRealtime(
  topic: RealtimeTopic,
  guildId?: string,
  action?: string,
  targetId?: string
): void {
  realtimeHub.emitUpdate(topic, guildId, action, targetId);
}
