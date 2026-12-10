# PaceGate

[English](README.md)

PaceGate 是给 Agent 宿主接入的 TypeScript 库。它在同一会话中保持模型稳定，在引擎支持时调整推理强度，并为需要的任务协调规划、隔离执行和验证。

## 快速开始

在本地检出仓库，准备 Node.js 22+ 和 pnpm，然后运行：

```sh
pnpm install
pnpm example
```

[本地示例](examples/minimal-agent/demo.ts) 展示只读澄清、保留方案的插问、确认后交给 worker 执行，以及执行后的验证检查。示例使用模拟对话，无需 API 凭据。运行 `pnpm check` 可执行完整的仓库检查。

## 用自己的 Codex 做对比

安装并登录 Codex CLI 后，填入账号可用的模型，任选一个场景运行：

```sh
pnpm compare small YOUR_MODEL
pnpm compare planning YOUR_MODEL
```

两组从相同文件出发，执行同一条验收命令。本地 HTML 报告展示验收结果、耗时、请求的模型和推理强度、可获得的用量数据，以及文件差异。规划场景使用预设的多轮对话。[示例报告与自定义仓库说明](examples/codex-comparison/README.md)

## 工作方式

Agent 可能在一轮内修改文件或调用工具，换模型整轮重跑可能重复产生副作用。在同一会话中切换模型也可能降低提示缓存的复用率。

- **会话流程**。PaceGate 可以建议进入只读澄清，将确认后的方案交给新 worker，并决定是否需要检查点或独立验收。
- **算力策略**。会话内调整引擎支持的推理强度或变体。在新的会话边界，按宿主提供的模型列表评估是否切换档位。
- **分级验证**。L0 跳过额外检查。L1 检查工作区产物，并可要求针对性返工。L2 加入独立审核和用户验收。
- **决策方式**。常见信号可直接由本地规则判断。宿主也可以接入本地决策器或[可选的 Cloudflare Worker](cloud/)。

## 接入 Agent 宿主

从[宿主工厂](packages/core/host-adapter.ts)和[适配器契约](packages/shared/contracts.ts)开始。宿主负责聊天及管理路由的鉴权、执行沙箱中的只读约束，以及 worker 会话和工作区隔离。宿主应在分派和完成每轮对话时调用相应的生命周期接口。[本地示例](examples/minimal-agent/demo.ts)展示了调用顺序。

## 研究与路线图

[离线评估器](packages/shared/thinking-eval.ts)实现了受 [OptimalThinkingBench](https://arxiv.org/abs/2508.13141) 启发的过度与不足思考指标，以及相对基线收益。仓库目前提供示例评估数据。

[FrugalGPT](https://arxiv.org/abs/2305.05176)、[RouteLLM](https://arxiv.org/abs/2406.18665) 和 [LLMRouterBench](https://aclanthology.org/2026.findings-acl.1881/) 分别为质量门控升级、偏好路由和路由评估提供参考。多供应商基准报告、结合工作区状态的模型升级，以及基于真实验收和返工记录的策略校准仍在路线图上。

## 许可证

[Apache-2.0](LICENSE)
