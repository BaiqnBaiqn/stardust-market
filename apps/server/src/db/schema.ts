/**
 * Database schema. Amounts are NUMERIC and read back as strings; convert with BigInt().
 * Addresses are stored lowercase. Statements are idempotent so this runs on every start.
 */
export const SCHEMA_SQL = `
create table if not exists users (
  address text primary key,
  auto_withdraw boolean not null default true,
  eligible boolean not null default false,
  label text,
  eligibility_checked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists stardust_accounts (
  address text primary key,
  free_msd numeric(40,0) not null default 0 check (free_msd >= 0),
  reserved_msd numeric(40,0) not null default 0 check (reserved_msd >= 0),
  pending_msd numeric(40,0) not null default 0 check (pending_msd >= 0),
  sending_msd numeric(40,0) not null default 0 check (sending_msd >= 0)
);

create table if not exists system_balances (
  key text primary key,
  msd numeric(40,0) not null default 0 check (msd >= 0)
);
insert into system_balances (key, msd) values ('fee', 0), ('quarantine', 0) on conflict do nothing;

create table if not exists deposit_intents (
  id text primary key,
  address text not null,
  requested_msd numeric(40,0) not null,
  tag_msd numeric(40,0) not null,
  expires_at timestamptz not null,
  status text not null default 'open' check (status in ('open', 'credited', 'expired')),
  entry_id text,
  created_at timestamptz not null default now()
);
create unique index if not exists deposit_intents_open_tag on deposit_intents (tag_msd) where status = 'open';

create table if not exists hub_entries (
  entry_id text primary key,
  kind text not null,
  normal_delta numeric(40,0) not null,
  at timestamptz not null,
  disposition text not null check (disposition in ('credited', 'quarantined', 'own-send', 'ignored'))
);

create table if not exists quarantine (
  entry_id text primary key,
  msd numeric(40,0) not null,
  at timestamptz not null,
  resolved_to text,
  resolved_at timestamptz
);

create table if not exists orders (
  id text primary key,
  address text not null,
  side text not null check (side in ('bid', 'ask')),
  price_micro numeric(40,0) not null,
  msd numeric(40,0) not null,
  filled_msd numeric(40,0) not null default 0,
  status text not null default 'open' check (status in ('open', 'filled', 'cancelled')),
  ioc boolean not null default false,
  bid_json jsonb,
  bid_sig text,
  bid_digest text unique,
  hold_micro numeric(40,0) not null default 0,
  seq bigserial,
  created_at timestamptz not null default now()
);
create index if not exists orders_open on orders (status) where status = 'open';
create index if not exists orders_address on orders (address);

create table if not exists fills (
  id text primary key,
  trade_id text not null unique,
  bid_order_id text not null references orders (id),
  ask_order_id text not null references orders (id),
  buyer text not null,
  seller text not null,
  msd numeric(40,0) not null,
  price_micro numeric(40,0) not null,
  cost_micro numeric(40,0) not null,
  deadline timestamptz not null,
  status text not null default 'matched' check (status in ('matched', 'settled', 'reversed')),
  tx_hash text,
  settle_error text,
  created_at timestamptz not null default now()
);
create index if not exists fills_matched on fills (status) where status = 'matched';

create table if not exists sends (
  id text primary key,
  address text not null,
  msd numeric(40,0) not null,
  kind text not null check (kind in ('withdraw', 'fee', 'return')),
  status text not null default 'queued' check (status in ('queued', 'sent', 'refused', 'stuck')),
  attempts integer not null default 0,
  last_attempt_at timestamptz,
  uncertain boolean not null default false,
  sent_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  seq bigserial,
  -- The newest hub history entry seen before the first attempt ('' when history was empty).
  -- Whatever this send produced lies after it, so no clock is needed to find it.
  after_entry_id text,
  -- The history entry that is this send, once known. One entry can only ever be one send.
  history_entry_id text unique,
  first_attempt_at timestamptz,
  -- True once any attempt ended without a clear answer. It stays true: from then on a refusal
  -- of a retry cannot prove that nothing was sent.
  had_unknown_outcome boolean not null default false,
  -- How many attempts ended without a clear answer and were then judged, from history, not to
  -- have gone through. Rate limits are not counted.
  unknown_outcomes integer not null default 0
);
alter table sends add column if not exists after_entry_id text;
alter table sends add column if not exists first_attempt_at timestamptz;
alter table sends add column if not exists had_unknown_outcome boolean not null default false;
alter table sends add column if not exists history_entry_id text unique;
alter table sends add column if not exists unknown_outcomes integer not null default 0;
create index if not exists sends_queued on sends (seq) where status = 'queued';

create table if not exists usdc_accounts (
  address text primary key,
  vault_micro numeric(40,0) not null default 0 check (vault_micro >= 0),
  hold_micro numeric(40,0) not null default 0 check (hold_micro >= 0),
  withdraw_pending boolean not null default false,
  frozen boolean not null default false
);

create table if not exists usdc_withdrawals (
  id text primary key,
  address text not null,
  amount_micro numeric(40,0) not null,
  nonce numeric(40,0) not null,
  deadline timestamptz not null,
  status text not null default 'issued' check (status in ('issued', 'done', 'expired')),
  created_at timestamptz not null default now()
);

create table if not exists kv (
  key text primary key,
  value jsonb not null
);

-- Sign-in nonces that have been used, kept until they would have expired anyway.
create table if not exists used_nonces (
  nonce text primary key,
  expires_at timestamptz not null
);
`;
