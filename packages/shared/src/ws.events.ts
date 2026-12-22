import type { Balance, BotState, OrderResult, StrategyStatus, Ticker } from './domain.js';

export type WsEventType =
  | 'STATE_CHANGE'
  | 'TICKER_UPDATE'
  | 'BALANCE_UPDATE'
  | 'ORDER_EVENT'
  | 'RISK_REJECTED'
  | 'STRATEGY_STATE'
  | 'LOG';

export interface StateChangeEvent {
  type: 'STATE_CHANGE';
  payload: BotState;
  ts: string;
}

export interface TickerUpdateEvent {
  type: 'TICKER_UPDATE';
  payload: Ticker;
  ts: string;
}

export interface BalanceUpdateEvent {
  type: 'BALANCE_UPDATE';
  payload: Balance[];
  ts: string;
}

export interface OrderEvent {
  type: 'ORDER_EVENT';
  payload: OrderResult;
  ts: string;
}

export interface RiskRejectedEvent {
  type: 'RISK_REJECTED';
  payload: {
    reasons: string[];
    clientOrderId?: string;
    pair?: string;
    side?: string;
  };
  ts: string;
}

/** Sent every tick, separate from STATE_CHANGE so config forms are not reset by it. */
export interface StrategyStateEvent {
  type: 'STRATEGY_STATE';
  payload: StrategyStatus;
  ts: string;
}

export interface LogEvent {
  type: 'LOG';
  payload: {
    level: 'debug' | 'info' | 'warn' | 'error';
    message: string;
    context?: Record<string, string | number | boolean | null>;
  };
  ts: string;
}

export type SpotDeckWsEvent =
  | StateChangeEvent
  | TickerUpdateEvent
  | BalanceUpdateEvent
  | OrderEvent
  | RiskRejectedEvent
  | StrategyStateEvent
  | LogEvent;
