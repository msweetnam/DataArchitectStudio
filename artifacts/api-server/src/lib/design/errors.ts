export class DesignError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
