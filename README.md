# mantoupos

首店收银系统。当前可运行代码在 `pos-next`：TypeScript、Fastify、PostgreSQL、Vue 3。

本机开发只连项目内的测试库，不迁移生产数据。测试密码、数据库文件和 Chrome 用户数据放在已忽略的 `pos-next/.local/`。

## 启动

```sh
cd pos-next
pnpm install
pnpm db:setup
pnpm dev:api
pnpm dev
```

API 监听 `127.0.0.1:3001`，页面监听 `127.0.0.1:5173`。详细步骤见 `pos-next/本机开发环境.md`。

## 当前范围

- 首店现金闭环：开班、扫码、锁库、现金收款、小票、部分退款、交班
- 挂单与取回
- 会员钱包查询，首版不扣钱包
- 主管后台：分类商品、盘点调整、员工角色、营业对账、差异审阅
- 餐饮桌台只保留历史模型，首版不开放开台

微信/支付宝、硬件验收、钱包消费和生产迁移仍按后续批次处理。
