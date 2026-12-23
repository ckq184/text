# ISSUE-37 脚本输出的多字节字符被分块切断

| 字段     | 值                                    |
| -------- | ------------------------------------- |
| 状态     | 已完成                                |
| 优先级   | P3                                    |
| 类型     | 缺陷                                  |
| 涉及文件 | `src/script-runner.ts`                |
| 来源     | 2026-12-23 全仓审计（基线 `c63a6a0`） |

## 现象

逐块解码导致乱码。

## 触发条件

多字节字符跨数据块边界。

## 修法

stdout、stderr 各调用 `setEncoding('utf8')`。

## 验收条件

跨块字符还原正确。

## 非目标

不改截断上限。

## 处理结果

`runScript` 对 stdout、stderr 调用 `setEncoding('utf8')`；`tests/script-runner-abort.test.ts` 补跨块用例。
