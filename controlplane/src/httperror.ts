/** A refusal with its HTTP status, thrown where the request is at fault and not the server. */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
