# 05A 取时覆盖补充评测

在仓库根目录使用 Node.js 24 运行，依次传入早期和后续的 `05A-v4` 开发集报告。

```powershell
node backend/eval/clock-coverage-v1.mjs tmp/eval-05a-vgFzm3/results.json tmp/eval-05a-qUlzsx/results.json
```

命令离线运行两项指定的 `web-answer.test.mjs` 检查。每次在新的 `tmp/eval-clock-coverage-*` 目录保存中文 `report.md`、`results.json` 和 `node.log`。历史状态按原样记录，两项当前检查有独立编号，可比检查为 0 项。

退出码 0 表示两项检查通过，1 表示有断言失败，2 表示存在输入错误、执行错误或待验证的检查。
