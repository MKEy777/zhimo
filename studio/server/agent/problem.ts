export class AgentProblem extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}
