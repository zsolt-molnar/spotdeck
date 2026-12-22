import { EventEmitter } from 'node:events';
import type { SpotDeckWsEvent } from '@spotdeck/shared';

type Handler = (event: SpotDeckWsEvent) => void;

export class EventBus {
  private readonly ee = new EventEmitter();

  constructor() {
    this.ee.setMaxListeners(50);
  }

  emit(event: SpotDeckWsEvent): void {
    this.ee.emit('event', event);
  }

  onEvent(handler: Handler): () => void {
    this.ee.on('event', handler);
    return () => this.ee.off('event', handler);
  }

  log(
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    context?: Record<string, string | number | boolean | null>,
  ): void {
    this.emit({
      type: 'LOG',
      payload: { level, message, context },
      ts: new Date().toISOString(),
    });
  }
}
