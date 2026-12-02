# 标记热图工作台

阅卷模型给出每个像素的标记 logit 后，工作台按版式提取选项核心和背景环，判断空白、有效标记或待人工复核。它提供稀疏扫描、整页积分表、低内存条带积分表三条 CPU 路径，同时返回覆盖率计算所需的原始计数、背景均值和分数。版式登记、带真值的候选校验、版本发布和在线批次使用同一套算子契约。

项目自带合成版式和本地验证程序，可以在无网络环境中构建和运行。运行时只使用 Node.js 内置模块。开发和验证使用 Node.js 22 与锁定的 TypeScript 5.9.3。

## 运行

在依赖已准备的工作区执行以下命令。构建输出位于 `dist/`。

```sh
npm test
npm run build
npm run accept
npm run curve-accept
npm start
```

`npm run accept` 使用测试阶段编译的本地驱动，启动构建产物，经过真实 HTTP 入口完成校验、发布、批量判读和人工确认，再重启服务核对历史证据。驱动使用自动分配的回环端口与临时目录。

`npm run curve-accept` 同样启动构建产物，使用 `fixtures/curve-layout.json` 这张合成坐标纸，在同一批中核对网格线干扰、连续遮挡（允许与越限）、粗笔同分不同读法、二进制批次、两条不同分值读法的锚点消歧、锚点登记、重启恢复与复算。运行前需先执行 `npm test`（编译测试与场景助手）和 `npm run build`。

服务默认在 `127.0.0.1:4310` 监听，仅用于受信的本地调用。可设置 `MARK_PORT`、`MARK_LEDGER`、`MARK_SCRATCH_BYTES`、`MARK_WORK_UNITS`。默认账本目录是当前目录下的 `mark-ledger/`，默认算子临时表预算 4 MiB，单批次工作量上限 400 万单位。账本应放在支持硬链接和目录同步的本地 Linux 文件系统。

## 版式和数值契约

- 版式由标识与正整数修订唯一确定。参考画布最多 262,144 像素。题目和选项保持声明顺序，每题给出允许标记数量。选项核心是半开矩形，扩展后的背景环必须留在参考画布内，且不能包含其他选项的核心。相邻背景环可交叠。
- 页面输入包含宽、高、`dx`、`dy` 和按行展开的 `logits`。坐标在参考位置上加偏移后裁剪到输入页面。超出页面和显式 `null` 都缺少证据。覆盖率的分母是参考窗面积，分别计算核心与背景环，裁剪不会缩小分母。
- 有限 logit 范围为 `[-32, 32]`。先归一到 IEEE 754 单精度，再将 sigmoid 概率舍入到十亿分之一的整数单位。最大页的累加和可由 IEEE 754 双精度精确表示。各路径得到相同的计数和整数和。
- 每个选项的分数取核心均值减去背景环均值，负值置零并四舍五入到小数点后六位。分数等于清空阈值可作为空白候选，等于标记阈值可作为标记候选。核心或环覆盖不足、阈值之间的不确定分数、超限多标记或单选分差太小时，整题进入人工复核。
- 每批最多 32 页，输入累计最多 1,048,576 像素。稀疏路径按窗口访问；整页路径构建整页前缀计数和整数和；条带路径重用较小积分表，只处理有窗口的条带。自动规划按单页工作量和临时表内存选择，按整批累计工作量接纳。工作单位计算像素访问和积分表角点查询，服务进程内存及响应耗时取决于实际请求规模。

## 曲线题（坐标纸作图）契约

同一版式的 `questions` 可以混合两类题目：涂格题（缺省或 `"kind":"marks"`，沿用 `maxMarks` 与 `choices`）和曲线题（`"kind":"curve"`，带 `curve` 声明）。两类题在同一批、同一页张量上判读，曲线题结果放在 `QuestionResult.curve`，涂格题仍放在 `choices`；既有 `blank/marked/review` 三态与复核队列、账本、复算契约不变。

曲线声明字段（单位均为参考画布像素或数学坐标值）：

| 字段 | 含义 |
| --- | --- |
| `plot` | 作图区半开矩形，候选纵坐标状态取其中的像素行。 |
| `xTicks` / `yTicks` | 离散横/纵坐标刻度 `{value, at}`，`at` 是网格线像素列/行；支持分段线性映射，y 轴允许坐标值随屏幕行反向排列。 |
| `background` | 供估计网格/纸面背景概率质量的纸面范围；其有效像素概率均值作为背景基准。 |
| `passX` | 有效答案必须经过的横轴区间 `{from,to}`（坐标值），映射为曲线 DP 的全部跟踪列，必须落在 `plot` 的 x 范围内。 |
| `maxStep` | 相邻像素列之间允许的最大行位移；`0` 表示只允许水平线。 |
| `maxGap` | 最多可跨过的连续未知列数。显式 `null`/出界导致整列无观测记为未知列；超长未知段产生 `curve_occlusion` 待核。 |
| `coreRadius` | 轨迹局部核心半径（像素），核心概率质量与背景均值之差为该列该状态的证据权重。 |
| `anchorRadius` | 人工锚点匹配轨迹时允许的行偏差。 |
| `evidenceMargin` | 候选累积证据与最佳可行曲线的允许差距（同一累积权重单位）。 |
| `gradeTolerance` | 读数范围与方向判定的容差（坐标单位）。 |
| `items` | 判分项目，1 至 24 项，各有正整数 `points`；`reading` 项声明 `at,yMin,yMax`，`trend` 项声明 `from,to,direction`（`up/down/flat/nondecreasing/nonincreasing`，并接受 `increasing`、`horizontal` 等别名）。满足项目分值相加为整题得分。 |

提取与判读语义：

- 曲线是横跨 `passX` 的**一条全局链**：按列枚举 `plot` 行状态，前向 Viterbi 加反向 DP 计算累积证据，相邻列转移受 `maxStep` 约束；连续性与累计笔迹支持始终按同一条链计算。不按条带各找一线再拼接，也不为每条候选保存完整坐标历史：只有最佳证据候选在 `best.trace` 保存逐列轨迹，其余候选只保留判分位置的稀疏 `representative`。
- 未知列（整列无有效观测）权重为 0，可在 `maxGap` 内由连续性跨过；扫描完整但响应低的列是普通观测列（`columnEvidence[].unknown=false` 且带 `maxWeight/chosenWeight`），不能借遮挡规则跳过。
- 在前向/反向得分构成的余量走廊内，在判分列与趋势采样列上强制替代状态重建有限条候选路径（每列最多 8 个状态、总计最多 96 条），按判分项目的满足向量归并为不同读法签名。只有**分值不同**的余量内读法才令整题进入 `review`（原因 `curve_ambiguous`）；签名不同但分值相同（容差内的多种画法）直接按该分值定分，不为追求唯一曲线而拒卷。
- 枚举触及资源上限而无法证明全部候选时，结果带 `curve_resource` 并保持待核，与确实存在多种读法的 `curve_ambiguous` 区分；遮挡越限为 `curve_occlusion`，背景无观测或判分位置落在未知列导致项目不可证明为 `curve_evidence`。曲线工作量（积分表填充、节点角点查询、DP 转移与候选重建）和临时表字节计入 `planPages` 的整批预算；超出当前预算按 `operator_budget` 拒绝，与涂格路径同一接纳机制。
- `CurveResult` 返回 `grade`（每项 `satisfied/supported/observed/expectation` 与总分）、`best`、`candidates`（签名、分值、证据差、稀疏代表点）、`unknownRuns/gapViolation`、`columnEvidence`、`suggestions`（确实可见且能把候选收敛到单一分值的辨识位置）与 `reasons`。

人工锚点消歧：

- `POST /v1/anchor-checks` 提交 `{run,page,question,evidence,anchor:{x,y},tensor}`。`tensor` 是调用方保留的该页原始张量（与审计复算同理）；服务端先核对 `evidence` 与批次固定的原始判读摘要，并用该张量按批次锁定的版式修订重算曲线，摘要必须与入账的 `CurveResult` 一致——锚点不能来自另一页或已改变的判读规则。
- 锚点核对返回 `verdict`：`unsupported`（该位置没有被当前证据中的可行曲线解释）、`insufficient`（仍有多个分值读法通过，附 `betterSuggestions` 指向更有辨识力且可见的区域）、`sufficient`（收敛到唯一判分，返回 `grade`）。
- `POST /v1/reviews` 的曲线标注体在涂格确认字段之外携带 `anchor` 与同一 `tensor`；服务端复算后把结论快照（`curve.verdict/signature/score/compatibleSignatures`）写入账本，充分时题目按 `blank/marked` 合并计数，不足时标注保留但题目仍在待核队列。不支持的锚点返回 422 `curve_anchor_unsupported`。
- `GET /v1/reviews/:run/:page/:question` 返回 `{original, resolution}`：`original` 是批次不可变的原始算子判读（含为何不能定分的原因与候选），`resolution` 是已登记标注；服务重启后依旧可查询。普通涂格题的旧证据与人工确认走同一入口，行为不变。

校验集的曲线真值标签为 `{question,kind,marks:[],curve:{score?,satisfied?,status?,reasons?,anchor?}}`；准入比较同时核对分值、满足项目、状态、复核原因与锚点可被当前曲线证据解释，三条算子路径的整题摘要仍必须一致。`tests/curve-scenarios.ts` 提供同一张合成坐标纸生成器与三组必核卷，`tests/operator/curve.test.ts` 用独立逐像素/小网格参考核对算法语义，`tests/workflow/curve-accept.ts` 是上述真实 HTTP 核对驱动。

## HTTP 工作流

创建请求接受 UTF-8 JSON。普通标识符使用 1 至 64 位英数字、下划线、点或连字符，首位为英数字。创建成功返回 HTTP 201，等价重试返回 HTTP 200，响应含 `data` 和 `replay`。参数不合格返回 422，状态冲突返回 409。请求体上限为 16 MiB。

| 入口 | 请求与结果 |
| --- | --- |
| `POST /v1/layouts` | 直接登记版式对象。可从 `fixtures/layout.json` 查看本地合成格式。 |
| `GET /v1/layouts/:id/:revision` | 查询不可变的指定修订。 |
| `POST /v1/suites` | 登记 `{id, layout:{id,revision}, samples:[{group,page,labels}]}`，每页每题给出 `{question,kind,marks}`。 |
| `GET /v1/suites/:id` | 查询校验集指纹、分组计数和真值计数。 |
| `POST /v1/qualifications` | 提交 `{suite,kernel}`；服务重算参考核、候选核和分组结果，返回证明。 |
| `GET /v1/qualifications/:certificate` | 查看已保存的校验结果与失败原因。 |
| `POST /v1/releases` | 提交 `{layout,generation,certificate}`，其中 `generation` 是当前发布代，首次为 0。 |
| `GET /v1/releases/:id?limit=20&before=2` | 按发布代逆序翻页，`before` 为排他的上界。 |
| `POST /v1/profiles` | 提交 `{layout:{id,revision},pages}` 比较各路径的工作量、临时表内存和判读证据。稀疏参考超预算时，差异字段为 `null`。 |
| `POST /v1/runs` | 提交 `{id,mode,layout,pages}`。`preview` 用指定修订和可选 `kernel`，`live` 用版式标识和可选预期 `generation`。 |
| `GET /v1/runs/:id` | 查询批次固定的修订、发布代、原始判读计数和运行成本。 |
| `GET /v1/runs/:id/pages/:page` | 查询原始算子判读、覆盖计数和复核原因。 |
| `GET /v1/runs/:id/reviews?state=pending&offset=0&limit=20` | 查看在线批次的人工复核队列及合并确认后的判读计数。默认 `state=all`。 |
| `POST /v1/reviews` | 提交 `{run,page,question,reviewer,kind,marks,evidence}` 涂格确认；曲线题改提交 `{...,anchor:{x,y},tensor}`，服务端按当前证据复算锚点结论后入账。`evidence` 来自复核队列，标记选项依批次固定的版式确认。 |
| `POST /v1/anchor-checks` | 曲线锚点干跑 `{run,page,question,evidence,anchor,tensor}`，返回 `sufficient/insufficient/unsupported`、仍通过的候选分值与更有辨识力的可见建议点，不写账本。 |
| `POST /v1/replays` | 重送原请求，使用原版式、算子路径和预算重算，对照已保存结果。实际复算仍受当前服务预算约束。 |
| `GET /v1/reviews/:run/:page/:question` | 查询某题的原始算子判读 `original` 与已登记人工标注 `resolution`（含曲线锚点结论），重启后可用。 |

校验集类别为 `clean`、`offset`、`masked`。只有覆盖三组及空白、标记、人工复核三种真值类别，逐题标签及算子证据都一致，证明才可发布。自动路径的证明需要在同一批校验样本上额外验证整页与条带路径。常用 `kernel` 值为 `auto`、`sparse`、`integral` 和 `striped`。

在线提交在写入账本时锁定发布代。重送相同批次标识及等价输入会读回原结果。标识重用但张量或条件变化时返回冲突。人工确认独立写入账本，保留当次算子原始判读；改版后仍依当次题目和选项确认。工作台记录校验张量、业务结果以及在线输入摘要，在线原始张量由调用方保留。审计复算须重新提供原始输入。

### 紧凑批次报文

`/v1/runs` 和 `/v1/replays` 也接受 `application/vnd.mark-heatmap.batch`。报文依次是 ASCII 魔数 `MHP1`、四字节小端无符号 JSON 头长度、UTF-8 JSON 头、逐页连续的四字节小端 IEEE 754 单精度像素。头与 JSON 批次请求字段保持一致，各页描述只带 `id`、`width`、`height`、`dx`、`dy`。头上限 32 KiB。约定比特模式 `0x7fc00000` 表示缺测，其他非有限值和尾部多余字节均会拒收。两种编码的等价热图共享批次输入摘要。

## 实现位置

- `src/operator/` 处理版式坐标、掩码证据、CPU 路径和业务判读；`curve.ts` 实现曲线题的概率质量证据列、全局约束 DP、余量候选/判分分歧、锚点复算与曲线预算。
- `src/release/` 管理真值样本、跨路径核验及版本准入（曲线真值标签与锚点样页同样参与准入）。
- `src/workbench/` 管理批次锁定、证据复算、人工确认（含曲线锚点标注）与账本恢复。
- `src/transport/` 提供本地服务和二进制协议解码。
- `tests/operator/` 用独立逐像素参考校验计数和数值语义，`curve.test.ts` 核对网格干扰、遮挡、同分读法与锚点三态。`tests/workflow/` 覆盖版本并发、拒绝路径、重启、两种客户端格式、实际服务入口，以及 `curve-workbench.test.ts` 账本锚点流程和 `curve-accept.ts` 合成坐标纸上线核对驱动。
