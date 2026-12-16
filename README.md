# Dubias Pi 模型指纹检测

用三条独立的 Pi 请求取得官方数字挑战的回答，再用 Dubias 离线评分。不需要 Bun 或把 API Key 传给评分器；Pi 使用已有的模型配置和登录。

## 运行

需要 Node.js ≥22.19、npm，以及已安装且能调用目标模型的 Pi。不用克隆仓库，可直接运行：

```sh
npx --yes github:arnoliudaxia/dubias-pi --provider "YOUR_PROVIDER" --model "YOUR_MODEL_ID" --thinking off
```

首次执行会从 GitHub 获取代码并安装依赖。想固定可复现版本，在仓库名后加 `#<commit>`。已克隆仓库的开发者也可在源码目录运行：

```sh
npm ci
node dubias-pi.mjs --provider "YOUR_PROVIDER" --model "YOUR_MODEL_ID" --thinking off
```

将示例中的占位符替换为你的 Pi 配置。可用 `pi --list-models` 查看本机配置的渠道和模型。

```sh
node dubias-pi.mjs --help
```

`--provider` 和 `--model` 必填，`--thinking` 默认 `off`。每次运行会真实请求所选渠道三次，可能消耗额度；Pi 的 `--offline` 仅关闭启动阶段的联网检查，不会阻止请求模型。三个进程并行启动，禁用历史、工具、扩展和本地上下文文件，只将官方题面作为用户消息传入。默认每题进程截止时间 180 秒，可用 `--timeout-ms 180000` 调整。默认不重试：`--retries N` 给单个失败请求追加最多 N 次尝试，每次尝试都会消耗额度。

Windows 上请在 `cmd` 里给参数加**双引号**（`cmd` 不识别单引号，会把 `'provider'` 连同引号原样传给 Pi，导致 `Unknown provider "'…'"`）。

`--out NEW_DIRECTORY` 可以指定一个尚不存在的输出目录，父目录须已存在。不指定则在当前目录创建 `dubias-run-*`。Windows 自动查找 PATH 里的 `pi.exe` 或 Pi 官方 shim 同目录的 `pi-launcher.js`；其他安装方式可用 `--pi-entry FILE` 指定 Node 入口文件。

## 输出

标准输出是 JSON 摘要，包含 `prediction`、`probability`、`top3` 和 `out`；标准错误同时给出可读的进度与报告，`--quiet` 可关闭。报告包含：

- 每题状态与耗时（失败时附 Pi 自己的 stderr 首行，例如 `Unknown provider` 或超时提示）。
- 结论与排名条形图；有效答卷不足三条时明确标注概率不可用。
- 你指定的 `--model` 在参考库中的名次，以及是否有下一步建议（放宽超时、补答卷）。

运行目录保留：

- `challenges.json`：三道原题。
- `answers.json`：Pi 正常完成的答卷原文，不包含工具事件或推理块。
- `run.json`：指定的渠道、型号、思考等级、超时与重试设置、各题取样状态（含耗时和尝试次数）及 Dubias 版本，不保存 API Key。
- `score.json`：`fpd` 的完整离线评分报告。

个别取样失败时，用剩余答卷尝试评分；有效答卷少于三条时仅有部分排名，不给校准概率。全部请求失败或没有可用排名时返回非零退出码。结果是参考库内的候选排名，不能证明模型身份；Pi 的系统提示和渠道包装也可能影响回答。

## 版本和测试

`vendor/challenge-browser.js` 原样取自 [Dubias `06e0758`](https://github.com/Ikaleio/dubias/blob/06e0758ee15309c7581ef76c3698e4b24609f548/shared/challenge-browser.js)，MIT 许可见 `vendor/LICENSE`。评分依赖 `lmfpd@0.0.1797250112898` 出自同一提交，使用其随包参考数据。程序不会自动追踪 `main`。

`npm test` 使用模拟子进程验证参数传递、采集、重试及评分编排，不会请求模型。
