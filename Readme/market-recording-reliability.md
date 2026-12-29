# Market recording reliability

## Native deployment only

Run [start.bat](../start.bat) to prepare the native services with
[start-local-services.ps1](../start-local-services.ps1), build once and supervise
the producer, trades writer, orderbook writer and recording monitor together with
MySQL, Redis and QuestDB. No Docker installation is required. Do not start additional workers
alongside the supervisor. A working producer alone can update MySQL snapshots and
queue Redis messages without advancing QuestDB. Verify both stream groups and the
event times in QuestDB.

When a database port stops listening, the supervisor relaunches the same instance
with its original command or Windows service and keeps retrying without stopping
the collectors. It also restarts a QuestDB that has left every request unanswered for
three minutes although its port is still open. Restarting a Windows service needs a
right that scripts\setup-recorder-host.ps1 grants once. A Node process that ends is
restarted after five seconds, and every five minutes once it has failed ten times in a
row; the others keep running. The full rules are in
[QUESTDB-SETUP.md](../QUESTDB-SETUP.md), together with unattended startup, clock
synchronization, alerts and log files.

When QuestDB is not running, start.bat opens the data directory that was served last
(run\questdb-data.txt in the directory of the native services), unless
QUESTDB_DATA_DIR names another one. If that directory is missing, it stops with an
error instead of starting an empty database.

Redis appends every message to a file and flushes that file to disk once a second,
so messages survive a crash or restart of Redis. start.bat also switches this on for
a running instance that it started with an older configuration. The file stays small,
because messages are trimmed once they are written to QuestDB.

A power failure can still cost the last seconds: messages Redis had not flushed, and
rows QuestDB had accepted, because QuestDB leaves flushing to Windows by default
(cairo.commit.mode=nosync). Afterwards compare the trades of those minutes with the
exchange as described in [QUESTDB-SETUP.md](../QUESTDB-SETUP.md).

start-questdb.ps1 runs QuestDB in console mode in a minimized window, so it needs
neither a Windows service nor Administrator rights. It does nothing when the HTTP
endpoint already answers, and -Restart stops the console instance for the data
directory first. Use that script only when preparing QuestDB separately.

Use QuestDB with WAL and deduplication support (the native script targets 9.4.3).
Set QUESTDB_PROTOCOL=http and QUESTDB_PORT=9000. The writer requires HTTP write
acknowledgement and access to /exec for schema preparation. TCP ingestion is
rejected. Existing non-WAL tables require an operator-managed migration before
ingestion; schema errors leave Redis messages pending. This implementation
expects the local HTTP endpoint without authentication.

## Delivery and replay

Producer messages are group-committed to .market-outbox: messages arriving within
MARKET_OUTBOX_BATCH_MS (default 20) or up to MARKET_OUTBOX_BATCH_SIZE (default
1000) share one fsynced batch file, and a message is acknowledged only after its
batch is durable. Binance checkpoints advance once per accepted trade batch.
Redis delivery pipelines each batch file and retries from this directory,
including after process restart. Incomplete .tmp files are renamed to .corrupt. Keep this directory on persistent local storage,
do not delete it while messages are pending, and run only one producer against it.
A disk write failure prevents advancing the affected checkpoint.

Redis stream insertion no longer uses MAXLEN, because trimming may delete
unconsumed messages. Instead, each stream worker periodically runs
XTRIM MINID ~ below the oldest unacknowledged entry of every consumer group
(requires Redis 6.2+; older servers log a warning and are not trimmed). Monitor
Redis memory, disk and the outbox. The existing MAX_LENGTH option still bounds
dead-letter streams.

Only events that are broken in themselves are rejected: invalid values, a malformed
book or a crossed snapshot. Checks that depend on earlier events, such as timestamp
order and repeated trade IDs, only warn, because a batch that QuestDB did not accept
is validated again when it is retried. Rejected events stay in
`<stream>:dead-letter`. `node build/replay_dead_letters.js` counts those that are
valid by the current rules, and `--apply` returns them to the stream.

The quality monitor accumulates check counts, not the full history of individual
results. It tracks the last 100,000 distinct trade keys and 100,000 distinct
orderbook sequence keys separately per worker, including exchange and symbol in
each key. Older duplicates rely on QuestDB's persistent deduplication keys.

QuestDB flushes every write batch before resolving its tasks. The consumer ACKs
only after the complete batch succeeds. WAL deduplication uses existing columns:
trades on (ts, exchange, symbol, trade_id) and orderbook rows on
(ts, exchange, symbol, update_type, side, price). New tables are created with these
keys. Startup alters an existing table only if its keys differ, such as the legacy
(ts, record_key); the record_key column is no longer written and may be dropped
manually. Existing duplicates are not cleaned.

After a power failure, avoid ALTER TABLE on the market tables. QuestDB can lose count
of the structure changes in its log and then suspends the table at the next one, even
if it changes nothing. New rows stay in the WAL and are missing from queries. While
errorMessage in wal_tables() says "unexpected new WAL structure version", run
`ALTER TABLE <table> RESUME WAL FROM TXN <writerTxn + 2>`. It skips the refused change
but no rows.

## Binance raw trade recovery

The three configured Binance markets retain raw trade IDs. When IDs are missing, the
range is written to .market-outbox/gaps/binance_pending.json before the checkpoint
moves past it, and live trades continue at once. A background task fills the queue
with one page per second: recent raw trades, then paginated historical raw trades.
Aggregate trades are never substituted. The queue advances
after each accepted page, so long gaps neither hold all trades in memory nor restart
from scratch after a failure. Last persisted IDs are stored in the outbox
checkpoints directory and survive restarts; an unreadable checkpoint is set aside
and collection starts live. Initial startup without a checkpoint starts live, not at
the beginning of exchange history.

Since March 2026 Binance serves contract trades for one month only, so the order of
the queue decides what can still be filled. Gaps recorded within the last day go first,
then contract gaps that expire within ten days, the oldest first, and then the others,
the newest first. Contract gaps that are older than a month are tried once at the end.
When Binance does not serve their trades, they stay in the queue with the reason and
"expired": true, and are not requested again. A gap never counts as filled without its
trades.

Spot IDs must be contiguous before recovery is accepted. USD-M futures streams
also publish non-market fills ("X": "NA", zero price and quantity) that REST never
returns: they advance the ID sequence but are not stored, and recovery accepts
IDs missing inside a page that covers them. Binance trade counts in klines match
this filtering. The longest run of such IDs found in December 2026 was 43, so when more
than 1000 are missing in a row, the trades are not served and that part stays queued.

Spot historical trades are requested unsigned when BINANCE_API_KEY is absent,
because Binance serves them without a key. Futures historical trades require
BINANCE_API_KEY; configure it locally with minimum read-only permissions and never
commit it. Transient errors (network, REST lagging the stream) are retried with
growing delays of up to ten minutes. The part of a gap that the last 1000 trades still
cover is stored first.
After an error that retrying cannot fix (missing credentials, unsupported endpoints,
rejected parameters) the rest of the range stays queued and gets a new chance after a
restart. Gaps that earlier versions only noted in trade_gaps.jsonl are imported once.
The monitor reports gaps that are older than six hours once a day, and expired gaps
only when their number changes. This recovery implementation is Binance-specific;
other exchanges retain their existing live-only behavior.

Binance limits the requests of an address per clock minute, and programs behind the
same address share that limit. Once half of it is used, the backfill pauses until the
next minute and leaves the rest for downloading order books. After a 429 answer it
continues when the limit ends. The log names each pause and the used share; pauses in
most minutes mean that another program uses the limit, because the backfill alone stays
below half.

When the main hosts fail at startup, or later three times in a row, spot streams and
requests switch to data-stream.binance.vision and data-api.binance.vision. Those
serve only the last 1000 raw trades, so the beginning of a longer gap waits until
api.binance.com is reachable again. Contracts have no such alternative.

The producer starts the live feed before market data, price tickers, sentiment and
Warden. Slow websites or missing credentials of those modules do not delay or stop
recording.

Checkpoint and outbox renames retry briefly on EPERM, EACCES and EBUSY, which
Windows raises while antivirus or indexing services hold a fresh file.

## Orderbook semantics

Orderbooks remain sampled net changes (one second by default) plus full snapshots
every minute, not raw exchange messages. Baselines advance only after the local
outbox accepts the event. Replay must replace state on snapshot and delete levels
whose quantity is zero. Exchange downtime cannot be reconstructed from live depth
alone. HTTP/database integration must be verified with the native services before
claiming production completeness.

Each stream has its own connection. One that stays silent for 30 seconds (books) or
two minutes (trades) reconnects without interrupting the others. A book also reconnects
when it misses an update, and has to be downloaded before it is recorded again. If the
request limit is used up, that waits for the next full minute, or for the end of a ban
but no longer than ten minutes at a time, because the address may have changed.

Binance streams only changes, so levels outside the downloaded book are unknown. The
producer subscribes to 5000 levels for spot and 1000 for contracts and stores the best
CCXT_ORDERBOOK_DEPTH of them. Before the stored levels reach the unknown range, it
downloads a new book over a second connection and switches to it once the changes of
that stream connect to it. If they do not, the old connection stays in use and the
producer tries again later.

While the price moves fast, Binance can return a book that is seconds older than the
stream, so that changes in between are missing. The producer then downloads it again on
the same connection, for up to 15 seconds. The log tells how many downloads it took
("orderbook connected to its stream after ... downloads").

Rows carry the exchange time of the last merged update in milliseconds. Nothing is
written while a book receives no updates. Rows written before late December 2026
differ: their time is the local clock cut to whole seconds, usually one to two seconds
early, and frames with source_update_count = 0 repeat the last book of an interrupted
stream.
