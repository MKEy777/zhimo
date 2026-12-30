export class AgentProblem extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export class MissingDesktopThread extends AgentProblem {
  constructor() {
    super(409, '本机找不到原桌面会话。已保留历史和草稿，继续发送会新开本机会话。')
  }
}
