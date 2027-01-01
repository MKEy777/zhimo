import { codexAccountChanged } from '../../shared/agent-provider.js'

export class AgentProblem extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message)
  }
}

export class CodexAccountChanged extends AgentProblem {
  constructor(message = 'Codex 账号已变化。切回原账号可继续此会话。') {
    super(409, message, codexAccountChanged)
  }
}

export class MissingDesktopThread extends AgentProblem {
  constructor() {
    super(409, '本机找不到原桌面会话。已保留历史和草稿，继续发送会新开本机会话。')
  }
}
