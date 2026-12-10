export class HttpError extends Error {
  constructor(status, detail) {
    super(typeof detail === 'string' ? detail : JSON.stringify(detail));
    this.status = status;
    this.detail = detail;
  }
}

export const badRequest = (d) => new HttpError(400, d);
export const unauthorized = (d = 'Unauthorized') => new HttpError(401, d);
export const forbidden = (d = 'Forbidden') => new HttpError(403, d);
export const notFound = (d = 'Not found') => new HttpError(404, d);
export const conflict = (d) => new HttpError(409, d);
export const unprocessable = (d) => new HttpError(422, d);
