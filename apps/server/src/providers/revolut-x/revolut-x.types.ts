export interface RevolutXAuthConfig {
  apiKey: string;
  privateKeyPem: string;
  baseUrl: string;
}

export interface RevolutXBalanceRaw {
  currency: string;
  available: string;
  total: string;
  reserved?: string;
  staked?: string;
}

export interface RevolutXOrderBookLevel {
  price?: string;
  /** Revolut X 1.0 public book sometimes uses short keys */
  p?: string;
  size?: string;
  quantity?: string;
  q?: string;
  amount?: string;
  side?: string;
  s?: string;
}

export interface RevolutXTickerRaw {
  symbol: string;
  bid: string | number;
  ask: string | number;
  mid?: string | number;
  last_price?: string | number;
  last?: string | number;
}

export interface RevolutXOrderBookRaw {
  asks?: RevolutXOrderBookLevel[];
  bids?: RevolutXOrderBookLevel[];
  data?: {
    asks?: RevolutXOrderBookLevel[];
    bids?: RevolutXOrderBookLevel[];
  };
}

/** Reply to the public candles endpoint. Rows stay `unknown` until they are validated. */
export interface RevolutXCandlesRaw {
  data?: unknown;
}

type RevolutXOrderSize = { quote_size: string } | { base_size: string };

export interface RevolutXOrderBody {
  client_order_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  order_configuration:
    | { market: RevolutXOrderSize }
    | {
        limit: RevolutXOrderSize & {
          price: string;
          execution_instructions: ['post_only'] | ['allow_taker'];
        };
      };
}

export type RevolutXOrderState =
  | 'pending_new'
  | 'new'
  | 'partially_filled'
  | 'filled'
  | 'cancelled'
  | 'rejected'
  | 'replaced';

/** Reply to `POST /orders`. It carries no fill data. */
export interface RevolutXPlacementRaw {
  venue_order_id: string;
  client_order_id: string;
  state: RevolutXOrderState;
}

export interface RevolutXOrderRaw {
  id: string;
  client_order_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: string;
  quantity?: string;
  /** Base executed so far, before fees. */
  filled_quantity?: string;
  amount?: string;
  price?: string;
  average_fill_price?: string;
  status: RevolutXOrderState;
  reject_reason?: string;
  execution_instructions?: string[];
  total_fee?: string;
  fee_currency?: string;
  created_date?: number;
  updated_date?: number;
}

export interface RevolutXOrderPage {
  data?: RevolutXOrderRaw[];
  metadata?: { next_cursor?: string };
}

export interface RevolutXPairRaw {
  base_step?: string;
  quote_step?: string;
  min_order_size?: string;
  max_order_size?: string;
  min_order_size_quote?: string;
}
