# 离线铁路展馆换版台

两处展台持有各自的演示时刻册。换版时展签车号可重新分配，跨午夜的演示行程仍按其始发日采用旧册。工作人员可以比较两个生效日，查询可上车的时段，核对领用展签的原始字节。项目只使用虚构线路和展台，时刻表示展馆演示。

预装 Node.js 22 和锁定的开发依赖后，运行 `npm test` 查看编解码、日期边界、展签查询、双向方向与交接验证。运行 `npm run acceptance` 执行包含损坏、跨夜、换版与双向流程的示例；`npm run directional` 单独运行双向演示。

构建后使用 `npm start -- --help` 查看操作。展册 JSON 包含发布单位、版次、有效日及行程列表。每条行程有固定 ID、所在版次的显示号码、起止营业日、星期位图、到离时刻表，以及可选的 `direction`（`out` 去程 / `back` 返程，省略时按去程处理）和 `route`（两方向共享的固定路线号）。星期位图从最低位到最高位按周一至周日排列。日期可用日历日期或自 2026 年 1 月 1 日开始的日数。站点分钟从原始始发日零时计，可超出 1440。首站无到达、末站无出发。下车站为上车后同名且允许下车的首次停站。

同一示范线路可以两头发车：去程与返程是两份各自显式编写的停站表，返程的站序、重复经过的站点、只上不下（`boards:true, alights:false`）的位置和到离时刻都独立保存，**不会**由去程到离时刻反转生成。两个方向即使共享同一个 `route` 固定路线号，也按 `(版次, 行程 ID, direction)` 区分，查询、比较和领取不会互相替换。跨午夜时每个方向仍按自己选择的 `origin` 始发日选择展册与营业日核对。

查询 JSON（`find`）可带 `direction`（也接受 `dir` 或中文“方向”，值兼容 `out/去程/forward/上行/0` 与 `back/返程/return/reverse/下行/1` 等写法）和 `route`。返回的每条记录带 `direction`、`directionName`（去程/返程）与 `route`。换版比较 JSON（`compare`）同样可带 `direction` 只看一个方向；不带时报告中的 `directionReports` 分别给出每个方向的 `rows` 与 `reusedLabels`，明确哪个方向变了。

用 `pack` 发布前，所有记录均须完整。损坏时可使用 `inspect` 或 `survey` 检查来件。若目录完整，`extract` 可按固定行程 ID 提取其他完整帧，并给出来源偏移与帧摘要。输出文件在写完后才替换同名目标。

来件和交接件分别以 XTIM 和 XCVR 标识，整数使用小端序。来件目录和帧分别核验 SHA-256。目录损坏、整份截断或尾部多余时拒绝解析。交接件保留整份来源册，核验时从冻结的行程、站次和始发日重放展签；展签票据内也记录 `direction` 与 `route`，方向不符的选择无法通过重放。摘要用于核对一致性，来源由可信的本地业务交接确认。只领一个方向时，应使用该方向自己的 XTIM 出具交接件；XCVR 内嵌的来源足以离线校验，不依赖另一方向的现场记录。

## 双向同时交接（XDIR）

两方向同时交接时使用 `pack-pair <双向 JSON> <XDIR 文件>` 生成 `XDIR` 紧凑来件。双向 JSON 支持 `{ issuer, number, starts, ends, out: { services }, back: { services } }`、`directions: [{ direction, services }, ...]` 或 `directions: { out: {...}, back: {...} }`；每张方向表也可以是带展册头的完整展册对象。XDIR 把两方向共用的站点简称、展台名称和路线号放入受目录摘要保护的字典，站次只保存字典下标与时刻，因此长线路双向件小于两份完整 XTIM 之和（`tests/directional.test.ts` 中有 60 站对照断言）。

- `inspect-pair <XDIR>`：逐方向核验并回放服务记录。
- `survey-pair <XDIR>`：汇总可读/损坏方向；损坏方向给出 `stopRanges`，例如 `{ service: 'LOOP-BACK', fromStop: 0, toStop: 9 }`，即返程未验证的站次范围（从零开始、含端点），同时给出来源字节区间。
- `extract-direction <XDIR> <out|back> <输出 XTIM>`：把已核验的一个方向重建为标准 XTIM；该方向损坏时以 `incomplete` 拒绝并在错误信息中列出未验证站次范围。
- `pair-receipt <请求 JSON> <XDIR> <交接件>`：只为请求涉及且已核验的方向重建来源并出具 XCVR；返程段损坏时去程领取件仍可生成并用 `verify-receipt` 离线校验。

`find` 也可以直接读取完整的 XDIR 文件（自动展开其中已核验的方向）。命令别名包括 `pack-dir`、`survey-dir`、`inspect-dir`、`extract-dir`、`pair-receipt`（亦作 `dir-receipt`）。

`examples/synthetic.ts` 包含可直接作为展册 JSON 输入的合成示例对象。换版比较输入的字段为 `issuer`、`previous`、`next`、`beforeDay`、`afterDay`（可加 `direction`）。交接请求包含 `edition`、`destination`、`selections`，展签选择里的 `service` 是固定行程 ID，`origin` 是始发日，`boardAt` 与 `leaveAt` 是从零开始的站次，可加 `direction`、`route`。`examples/directional.ts` 提供 DEMO/LOOP 双向线路（含重复站、只上不下的返程位置、跨午夜各自时刻）以及损坏返程后去程仍可领取的完整演练。
