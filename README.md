# 跨境货运预约与交接台账

计划员发布班次与运力，承运方预约货物。起运场站保存进场称重、复核和暂存仓位，装车后生成交接清单。目的场站凭清单核收并独立裁决差异，财务按实际处置计费。所有演示组织、时刻、运单、费率和凭证均为合成数据。

## 运行

需要 Node.js 22.16 或更高的 22.x 版本。首次准备开发环境运行 `npm ci`，之后可离线测试、构建和验收。

```sh
npm test
npm run build
npm run acceptance
PORT=3040 npm start -- ./freight.sqlite
```

容器可用 `docker build -t terminal-freight .` 构建，运行 `docker run --rm --network none terminal-freight` 执行 HTTP 验收。验收使用自己的合成时间和内存数据库。实际服务只监听回环地址，使用指定路径的 SQLite 台账。使用 `node dist/src/cli.js verify ./freight.sqlite` 检查写入记录、凭证引用和业务数量。

## 接口

`POST /commands` 接收 JSON，字段为 `command`、`data`、`key` 和可选的全局版本 `expected`。同一身份以相同请求号重发相同请求会获得原回执。失败请求不消耗请求号，也不变更全局版本。JSON 读取接口为 `POST /queries`，只收 `command`、`data`。时间以毫秒时间戳传递，重量为整数公斤，金额为整数分，区间左闭右开。

调用来自受信任的本地客户端。接入其他系统时，先经可信代理认证身份，再由代理设置 `X-Freight-User`、`X-Freight-Role` 和 `X-Freight-Scope`，覆盖外部同名字段。计划员和财务有全局操作权限。场站角色用场站号作权限范围，承运及其交付代理使用组织号。健康接口为 `GET /health`，`GET /audit` 仅向计划员和财务开放。

除单班次直运外，台账支持**起运站→换装站→终到站的连续两段联运**：两段各开一个班次（前一段 `destination` 必须等于后一段 `origin`），登记一张行程并在同一事务内核定两段运力；每一段仍使用各自的磅单、核准、仓位、清单与回执，详见下文「全程两段联运」。

### 预约和进场

- `tariff.publish` 登记 `id,start,end,rates,denialFee,noShowFee`。常温与冷藏各自定义基础费、每件费和每百公斤费，重量按整百公斤向上取整。
- `slot.open` 接收 `id,origin,destination,opens,cutoff,departs,capacityKg,capacityUnits,accepts,priceBook`。计划员可在装车前按当前占用调整双容量，或冻结新预约，已预约货仍可进站。
- 用 `booking.estimate` 读取当前可行性和报价摘要，再用 `booking.reserve` 提交 `id,consignment,slot,kind,load,termsHash`。报价预估不预留容量，真正预约时会重新核对。改班需同线路、有可用运力，并保留原报价。取消与改班都要引用票的当前版本。
- `gate.measure` 记录现场时点、封签、重量、件数和凭证摘要。修订磅单前须释放原仓位，并引用当前磅单摘要。实际数量替换该票的容量占用。
- `gate.inspect` 独立批准或留置当前磅单。明确退运才释放该票占用。冷藏货只可放入有冷藏能力的仓位。仓位暂存和移除由 `yard.place`、`yard.remove` 办理。

### 装车和到站

- `manifest.preview` 显示待查磅单、仓位或跨货件封签重复。发车时起运场站可用 `manifest.issue` 把已核准且入库的货生成一份清单，并可附预览摘要防止使用过时方案。存在未处置到场货时清单整份保留待办。
- `receipt.record` 指明清单号及摘要，每行写运单、接收时间、封签和复磅值。每票接收一次。一行不合法会撤回整次请求。差异要写原因，提交后保留原值。
- `receipt.resolve` 由目的场站不同人员按独立凭证核定采用起运或接收数值。已离站但缺回执或待裁决的货可在 `handover.board` 看到。
- 清单、回执批次、对账按指定受众进入投递箱。受众代理用 `delivery.claim` 获取租约，通过 `delivery.artifact` 查取工件，提交 `delivery.ack` 时须给当前租约和正确摘要。未完成的租约到期后可再领，失败可调用 `delivery.retry` 安排退避。

### 全程两段联运（换装中转）

先由计划员用 `slot.open` 开两个相邻班次：第一段 `kunming → mohan`（起运站到换装站），第二段 `mohan → vientiane`（换装站到终到站），两段都要受理该货类并有各自双容量与价格簿。换装站需要自己的冷藏/常温仓位，以及 scope 为换装站号的 `gate`、`clerk`、`receiver` 身份。

- `journey.estimate`（承运方，只读）入参 `kind, first:{slot,load}, second:{slot,load}, transfer:{from,to}`。它核对两段预约窗口、货类受理、路由连续（第一段终到即第二段起运）与两段容量，并分别按各段价格簿锁定报价，返回合并 `termsHash`。预估不占位；任一段不可行都会给出 `mass-capacity`、`cargo-not-accepted` 或 `route-gap`。
- `journey.reserve` 提交 `id,consignment,kind,first,second,transfer,termsHash`。真正预约时重新完整核对，两段占位在同一事务内成立：任一段没位置整票不登记、不留运单，不能告知客户已订好。成功后生成行程 `id` 与两个运单 `<id>-leg1`、`<id>-leg2`（各带 `journey:{id,leg}` 链接），`transfer` 为确认的中转窗口。
- 第一段完全沿用单段流程：`gate.measure`（起运站 gate，按已验磅单并占用第一段有效运力）→ `gate.inspect` → `yard.place` → `manifest.issue`（第一段清单）。换装站 `receiver`（scope=换装站）凭第一段清单用 `receipt.record` 按**实际收到的件数、重量、铅封**确认交接；不符即 `disputed` 并须由换装站另一 `clerk` 用 `receipt.resolve` 办差异。
- 第二段发车有行程闸门：对第二段班次调用 `manifest.issue` 时，若第一段换装回执缺失或差异未裁决，返回 `transfer-receipt-missing` / `transfer-dispute-open`，争议货不会自动放上第二段。结清后，换装站 gate 对 `<id>-leg2` 做补正复磅（`gate.measure` 用补正实货量再次核定第二段容量）、核准、入换装仓位，再发第二段清单；终到站照常 `receipt.record`。
- 因重量变化、错过衔接或后段临时不能接收而改下一段时，用 `journey.rebook` 提交 `{id,to,revision,reason,load?}`：只把第二段改到**同一起终路由**的后续班次，`revision` 为第二段运单当前版本；给 `load` 时以补正实货量核定新班占位，否则用最新核准量/预约量。容量不足返回 `mass-capacity` 且原安排不变。第一段已完成的运单、清单、回执和仓位记录在任何改班中都不被修改或撤销；每次改班追加 `changes` 留痕，原班次运力随即释放。
- 若无法保留既有衔接，换装站 `clerk/gate`（或全局计划员/财务）调用 `journey.hold` 登记中止保管：`{id,revision,reason,custodian,conditions,bay?,evidence}`。`custodian` 是货物保管方，`conditions` 写明可继续运输的条件；给 `bay` 时校验仓位属于换装站且冷藏货只能入冷藏仓。行程置 `suspended`，并向换装站和承运人两个受众各投一条 `journey` 通知（工件为保管记录摘要），对应 `relay` 身份可经 `delivery.claim`/`delivery.artifact` 领取。后续 `journey.rebook` 续运时会在变更记录中关联所解除的保管记录；保管记录本身只追加、可审计。
- `journey.trace`（`{id}`）供承运人及各相关场站查询这一单走到哪里：返回派生 `phase`（`registered`、`first-leg-dispatched`、`at-transfer`、`suspended-at-transfer`、`second-leg-dispatched`、`delivered-final`、`completed-authorized`），以及每段的运单状态、磅单、核准、仓位、清单、回执、裁决和 `handedTo`（本段清单交给的到达站与回执批次）、当前保管与最终账单。承运人按组织号隔离；场站角色 scope 须是四个相关站之一。`booking.trace` 的返回也附带 `journey` 摘要。
- 只有第二段在终到站收货结清（匹配或差异已裁决），或经授权 `journey.complete`（计划员/财务，持独立凭证，写明 `disposition`）明确办结，财务才能对行程开最终账单：`bill.issue` 的 `booking` 传**行程 id** 并带行程当前 `revision`。账单为一票全程账单，`segments` 按各段核准实货量与该段锁定费率分段计价、`lines` 带 `segment` 标记，总额为已履约段之和。直接对 `<id>-leg1/leg2` 出账返回 `journey-bill-only`，防止第一段到站就当整票送达。部分中止后授权办结的，账单只含实际已装车并交接结清的段，未走段不计费，其依据保留在行程、清单与回执中。
- `statement.preview/issue` 按发车清单时间归集时，联运两段清单映射到同一张行程账单，窗口内只要行程未出账就列入 `unbilled`，不能对未履约段提前对账；`handover.board` 新增 `journeyHold` 待办计数，联运段运单不再进入单段 `needBill`。`GET /audit` 与 `cli verify` 额外校验行程封印、两段路由衔接与运单反链、改班/保管/办结记录、行程账单分段金额和 `journey` 投递工件。

### 出账

- `bill.issue` 对核收已完成、退运或爽约的货建账单，按预约时锁定的费率与最新核准的量出件。取消不收费。
- `bill.credit` 由另一财务人员持独立凭证冲抵，累计冲抵不能超过原账单。`bill.balance` 可按时点检查有效余额。
- `statement.preview` 按发车清单出件时间选择运单，若仍有未出账的运单，对账不得发布。核完后用 `statement.issue` 携带预览摘要办理；同一承运人已对账区间不得重叠。`statement.get` 返回当时的冻结结果、CSV 和校验值，之后发生的贷项可从现时账单查询。
