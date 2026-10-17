// Test-only stub for @deepseek-ai/dsh-typert-protocol.
//
// lib/index.js 在真实宿主里由运行时解析这个包；测试环境没有安装依赖，
// host-service.test.mjs 用 module.registerHooks 把该裸 specifier 指到这里，
// 以隔离 Typert 传输层、只验证本插件的服务逻辑（summary / setPrices / 宿主状态）。

export class TypertRemoteService {
  constructor(ctx, name) {
    this.ctx = ctx
    this.name = name
    if (ctx && Array.isArray(ctx.__services)) ctx.__services.push(this)
  }
}

/** 手动 decorator-context 只要求调用 addInitializer；stub 接受即可。 */
export function Remote() {
  return function marker(_value, context) {
    if (context && typeof context.addInitializer === 'function') {
      context.addInitializer(function noop() {})
    }
  }
}
