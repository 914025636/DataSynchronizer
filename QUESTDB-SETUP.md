# QuestDB 集成指南

## 概述

此项目已集成 **QuestDB** 时序数据库，用于存储：
- **逐笔成交数据**（每个交易所-交易对一张 `*_trades` 表）
- **订单簿增量数据**（每个交易所-交易对一张 `*_orderbook_delta` 表）
- **市场表路由**（统一的 `market_data_catalog` 表）

## 快速开始（5 分钟）

### 1️⃣ 启动 QuestDB

**Windows 默认启动**

配置好 `.env` 后双击 [start.bat](./start.bat)。它调用 [start-all.ps1](./start-all.ps1) 准备本机 MySQL、Redis 和 QuestDB，编译一次 TypeScript，并统一守护 `producer`（采集）、`trades`（成交写入）、`orderbook`（订单簿写入）、`monitor`（监控告警）以及 MySQL、Redis、QuestDB 三个服务。默认安装目录为 `D:\DataSynchronizer\services`，可用 `DATASYNCHRONIZER_HOME` 指定包含 `services` 的目录。

启动时应看到四个 `role started` 和 `[supervisor] ready`。要停止时，在窗口中按 Ctrl+C 或双击 [stop.bat](./stop.bat)，三个数据库会继续运行。不要再同时运行 [start-stream-workers.bat](./start-stream-workers.bat)。如已有采集或写入进程，启动器会在编译前退出，避免重复采集。确认写入时还应检查两条 Redis 流的消费组和 QuestDB 表的最新时间；有积压时，写入进程会先处理旧消息。

**服务守护规则**

- 守护循环持续检查 `.env` 中 MySQL、Redis、QuestDB 的端口。端口不再监听时，5 秒后用原来的启动命令（或原来的 Windows 服务）拉起同一个实例；仍未恢复则按 10、20、40、60 秒的间隔一直重试，不会因此停掉采集。
- QuestDB 可能卡住：端口还开着，却不再回应任何请求。守护循环每 15 秒向它发一个小查询，连续 12 次（约 3 分钟）没有回应就重启它。重启后仍没有回应时，等待时间逐次加倍，最长 1 小时，避免反复打断较慢的启动。MySQL 和 Redis 卡住时不会被重启。
- QuestDB 停止或卡住时采集照常进行，数据留在 Redis 中，恢复后补写。如果启动时 QuestDB 已经卡住，`start.bat` 也会先开始采集，再由守护循环重启它。
- 四个 Node 进程中的任何一个退出，5 秒后重启；连续 10 次启动后很快又退出，改为每 5 分钟重试一次。其他进程不受影响。
- 服务宕机期间退出的 Node 进程不计入这 10 次。`producer` 等 MySQL 恢复后再重启，两个写入进程等 Redis 恢复后再重启。
- 以 Windows 服务运行的实例（例如 `MySQL84` 或 `QuestDB`），当前账号有权启动和停止它时才能重启，否则只告警并等待它恢复。授权方法见下面的“允许重启数据库服务”。
- 无法确定启动命令的实例同样只告警并等待，包括 Docker 容器（由 Docker 的 `restart: unless-stopped` 负责），以及启动时没有用绝对路径指定 `-d` 数据目录的 QuestDB。
- 停止采集程序不会停止这三个服务。维护数据库前要先停止采集程序，否则停掉的服务会被重新拉起。
- 过程记录在 `logs\guardian-日期.log`，标记为 `[DOWN]`、`[HUNG]`（卡住）、`[START]`、`[WAIT]`、`[FAIL]`、`[UP]`。

在项目目录运行以下命令可只编译并启动、检查依赖服务。

```cmd
cmd /d /c "set PRECHECK_ONLY=1&& call start.bat"
```

**允许重启数据库服务**

数据库以 Windows 服务运行时，不是以管理员身份打开的 `start.bat` 默认不能重启它。用平时运行 `start.bat` 的账号，以管理员身份打开 PowerShell，进入项目目录运行一次（数据库要正在运行）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-recorder-host.ps1 -ServiceRightsOnly
```

它只允许这个账号启动和停止这几个数据库服务，不能修改服务，也不改动其他设置。之后照常双击 `start.bat`。重新安装服务后要再运行一次。

**开机自启和自动对时**

在采集电脑上以管理员身份打开 PowerShell，进入项目目录运行一次：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-recorder-host.ps1
```

它会完成上面的授权，打开 Windows 自动对时，并创建开机任务 `DataSynchronizer`：电脑启动后不用登录就开始采集，没有窗口，用 [stop.bat](./stop.bat) 停止。加 `-WhatIf` 只显示会改什么，加 `-Remove` 删除开机任务。

QuestDB 没有运行时，`start.bat` 打开它上次使用的数据目录，避免重启后把数据写到另一个库里。目录记录在 `D:\DataSynchronizer\run\questdb-data.txt`，每次启动时更新。要换目录，在 `.env` 中设置 `QUESTDB_DATA_DIR`。

**告警**

`monitor` 每分钟检查一次。以下问题持续 3 分钟会推送到手机，恢复后再推送一次：

- 某个交易对的成交或盘口没有新数据。
- QuestDB 或 Redis 连不上，或者 QuestDB 暂停了写入。
- 有数据被拒收，或者成交缺口超过 6 小时还没补上。太旧、币安已不再提供的缺口只提醒一次。
- 磁盘剩余不足 20 GB，或者电脑时钟与交易所相差超过 2 秒。

开机任务连续 3 次没能启动采集程序时也会推送，并附上原因。

在 `.env` 中把 `ALERT_WEBHOOK_URL` 设为群机器人的 Webhook 地址（企业微信、钉钉、飞书、Server酱、Bark 都可以），再发一条测试消息：

```powershell
node build/monitor.js --test
```

钉钉和飞书机器人如果要求关键词，填“行情采集”。没有设置地址时，问题只写入 `logs\monitor.log`。电脑关机或断网时发不出告警。

**日志**

`logs` 目录中有 `producer.log`、`worker-trades.log`、`worker-orderbook.log` 和 `monitor.log`。每个文件写满 10 MB 后改名为 `.1.log`、`.2.log`……，各保留最近 5 个。

**写回被拒收的数据**

写入进程会把格式有误的数据移到 Redis 的死信队列。2026 年 12 月下旬之前的版本还会误拒正常数据：QuestDB 中断后，重试的数据被当成重复。启动新版后，用下面的命令查看其中有多少条现在可以写入：

```powershell
node build/replay_dead_letters.js
```

加 `--apply` 把这些数据放回队列，由写入进程写入 QuestDB；加 `--discard-invalid` 删除确实有误的数据。

**核对和补齐成交**

采集程序会自动补齐 Binance 的成交缺口。币安只提供最近一个月的合约成交，所以快过期的缺口先补。要手动核对最近几分钟，运行：

```powershell
python scripts/check_and_backfill_questdb_trades.py --minutes 10 --exchange binance --symbol BTC/USDT --dry-run
```

去掉 `--dry-run` 会写入缺少的成交。Binance 合约需要在 `.env` 中设置 `BINANCE_API_KEY`。备用线路 `data-api.binance.vision` 只提供最近 1000 笔原始成交，所以补更早的成交要求能连上 `api.binance.com`（现货）或 `fapi.binance.com`（合约）。

电脑突然断电后，最后几秒的数据可能还没落盘，程序不会发现这种缺口。恢复后用上面的命令核对一次，`--minutes` 要覆盖到断电的时刻。盘口数据无法补回。

**可选 Docker 模式**

在启动批处理前设置环境变量 `USE_DOCKER_QUESTDB=1`，或单独运行以下脚本准备 Docker 服务。

```powershell
powershell -ExecutionPolicy Bypass -File .\start-questdb-docker.ps1
```

该脚本会自动启动 Docker Desktop 和 Compose `questdb` 服务，并验证容器挂载、ILP `9009`、宿主机 SQL `18812` 和 Web Console `9000`。容器内 PostgreSQL wire 仍使用标准端口 `8812`。Docker 实际数据位于 `D:\DockerData`；`C:\Users\Bin\AppData\Local\Docker` 只是指向该目录的 junction。

启动完整服务：

```powershell
docker compose up -d
```

Redis 容器会把数据写入磁盘（AOF）。如果容器是用 2026 年 12 月下旬之前的配置创建的，先运行下面的命令，等几秒再运行上面的命令。否则容器重建时，内存中还没写入 QuestDB 的数据会丢失。

```powershell
docker compose exec redis redis-cli CONFIG SET appendonly yes
```

不要同时启动独立 QuestDB 和 Docker QuestDB，否则会争用 `9000`、`9009` 端口并产生两套数据。Docker SQL 对外端口使用 `18812`，以避开本机 Windows 保留的 `8812` 端口范围。

### 2️⃣ 配置环境变量

复制 `.env.example` 为 `.env`：
```bash
cp .env.example .env
```

编辑 `.env` 中的 QuestDB 地址（如果不是本地）：
```env
QUESTDB_HOST=localhost
QUESTDB_PROTOCOL=http
QUESTDB_PORT=9000
```

如果交易所网络需要本地代理，可配置 CCXT 的 HTTP/WSS 代理：

```env
CCXT_HTTPS_PROXY=http://127.0.0.1:10808
CCXT_WSS_PROXY=http://127.0.0.1:10808
```

Windows 本地安装可使用项目脚本启动 QuestDB，无需安装 Windows 服务：

```powershell
powershell -ExecutionPolicy Bypass -File .\start-questdb.ps1
```

### 3️⃣ 手动分进程运行（仅限未使用上述启动器时）

依赖服务已就绪后，编译一次，在独立终端分别运行采集、两个写入进程和监控。只运行 `npm start` 不会把 Redis 消息写入 QuestDB。

```cmd
npm run build
npm start
npm run start:trade-worker
npm run start:orderbook-worker
npm run start:monitor
```

### 4️⃣ 验证数据

打开浏览器访问 QuestDB Web 控制台：
```
http://localhost:9000
```

在 Console 中运行以下 SQL 查看实时数据：

**查看最新成交**
```sql
SELECT * FROM "binance_btc_usdt_spot_trades"
ORDER BY ts DESC
LIMIT 100;
```

**查看最新订单簿（每个价格档位最后状态）**
```sql
SELECT *
FROM (
    SELECT * FROM "binance_btc_usdt_spot_orderbook_delta"
    LATEST ON ts PARTITION BY exchange, symbol, side, price
)
WHERE qty > 0
LIMIT 20;
```

**查看原始订单簿增量记录**
```sql
SELECT * FROM "binance_btc_usdt_spot_orderbook_delta"
WHERE update_type = 'delta'
ORDER BY ts DESC
LIMIT 100;
```

**成交聚合成 K 线（1 分钟）**
```sql
SELECT ts, first(price) open, max(price) high,
       min(price) low, last(price) close, sum(quantity) volume
FROM "binance_btc_usdt_spot_trades"
SAMPLE BY 1m;
```

**发现市场对应表**
```sql
SELECT exchange, symbol, trades_table, orderbook_delta_table
FROM market_data_catalog
LATEST ON timestamp PARTITION BY exchange, symbol;
```

## 数据表结构

### `{market}_trades` 表
```sql
CREATE TABLE binance_btc_usdt_spot_trades (
    ts TIMESTAMP,             -- 交易所成交时间
    exchange SYMBOL,          -- 交易所 (e.g. 'binance')
    symbol SYMBOL,            -- 交易对 (e.g. 'BTC/USDT')
    side SYMBOL,              -- 买卖方向 ('buy' | 'sell')
    price DOUBLE,             -- 成交价格
    quantity DOUBLE,          -- 成交数量
    trade_id STRING           -- 交易ID
) TIMESTAMP(ts) PARTITION BY DAY WAL
DEDUP UPSERT KEYS(ts, exchange, symbol, trade_id);
```

### `{market}_orderbook_delta` 表
```sql
CREATE TABLE binance_btc_usdt_spot_orderbook_delta (
    ts TIMESTAMP,             -- 该帧盘口的交易所时间
    exchange SYMBOL,          -- 交易所
    symbol SYMBOL,            -- 交易对
    side SYMBOL,              -- 买卖方向 ('ask' | 'bid')
    update_type SYMBOL,       -- 完整盘口为 'snapshot'，变化为 'delta'
    price DOUBLE,             -- 价格档位
    qty DOUBLE,               -- 数量（0 表示删除该档位）
    sequence DOUBLE,          -- 交易所/CCXT 订单簿序列号（无则为 0）
    source_update_count DOUBLE -- 该帧合并了多少次上游更新
) TIMESTAMP(ts) PARTITION BY DAY WAL
DEDUP UPSERT KEYS(ts, exchange, symbol, update_type, side, price);
```

订单簿每秒写入一帧（`ORDERBOOK_PERSIST_INTERVAL_MS`），同一帧的所有档位共享一个 `ts`。启动后的第一帧以及此后每分钟一帧是完整盘口 `snapshot`，其余是相对上一帧的变化 `delta`：数量变化和新增档位写入最新数量，删除的档位写入 `qty = 0`。行情断开期间不写入。

2026 年 12 月下旬之前的版本写入的数据有两点不同：

- `ts` 是采集电脑的整秒时间，比交易所时间早 1～2 秒。旧数据的毫秒部分都是 0，可以据此区分。需要按整秒对齐时，取该秒及之前的最后一帧。
- 行情断开期间仍会重复写入断开前的盘口。用 `source_update_count = 0` 可以找出这些帧。

表名显式包含市场类型：现货使用 `_spot`，CCXT `BASE/QUOTE:SETTLE` 格式的永续/掉期使用 `_swap`。例如 `binance_btc_usdt_spot_trades` 和 `gate_btc_usdt_swap_orderbook_delta`。表名不使用哈希，只包含小写字母、数字和下划线，最长 127 字符。

`market_data_catalog` 保存 `exchange`、`symbol`、`trades_table` 和 `orderbook_delta_table`。查询工具应先读取 catalog，再使用其中经过校验的表名。Grafana 一次选择一个市场，不执行跨动态表的隐式聚合。

旧的统一 `trades` 和 `orderbook_delta` 表不迁移、不回填、不双写，并保留只读。新版本启动后只向市场分表写入，不应删除旧表。

## 码源代码位置

- **QuestDB 写入模块**: [src/questdb/index.ts](src/questdb/index.ts)
- **成交数据集成**: [src/emitter/events/trades_emitter.ts](src/emitter/events/trades_emitter.ts)
- **订单簿数据集成**: [src/emitter/events/orderbook_emitter.ts](src/emitter/events/orderbook_emitter.ts)

## 常见问题

### Q: 如何使用远程 QuestDB？
A: 编辑 `.env` 中的 `QUESTDB_HOST` 和 `QUESTDB_PORT`

### Q: 如何导出数据用于回测？
A: 在 QuestDB Console 中运行 SQL，导出为 CSV 或使用 HTTP API

### Q: 数据延迟有多长？
A: 成交通常不到 1 秒，盘口每秒一帧。QuestDB 或 Redis 中断期间的数据保存在本机，恢复后自动补写

### Q: 能否同时保存到 MySQL？
A: 可以，现有代码同时支持 MySQL 和 QuestDB 写入

## 参考资源

- QuestDB 官网: https://questdb.io
- QuestDB SQL 文档: https://questdb.io/docs/reference/sql/
- ILP 协议: https://questdb.io/docs/reference/api/ilp/
- 时序查询示例: https://questdb.io/docs/concept/designated-timestamp/
