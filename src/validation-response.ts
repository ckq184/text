import type { Context } from 'hono';
import type { ZodError } from 'zod';

/**
 * zod 400 校验失败响应。四种形状都是既有接口契约，不做归一：
 * - 'request-format'：'Invalid request' + error.format()；
 * - 'body-format'：'Invalid request body' + error.format()；
 * - 'request-issues'：'Invalid request' + error.issues；
 * - 'body-plain'：'Invalid request body'，无 details。
 * groups.ts 的群创建有自己的形状（code + field_errors，供前端字段级提示），
 * 不用本 helper。
 */
export type ZodBadRequestStyle =
  | 'request-format'
  | 'body-format'
  | 'request-issues'
  | 'body-plain';

export function zodBadRequest(
  c: Context,
  failure: ZodError,
  style: ZodBadRequestStyle,
): Response {
  switch (style) {
    case 'request-format':
      return c.json(
        { error: 'Invalid request', details: failure.format() },
        400,
      );
    case 'body-format':
      return c.json(
        { error: 'Invalid request body', details: failure.format() },
        400,
      );
    case 'request-issues':
      return c.json({ error: 'Invalid request', details: failure.issues }, 400);
    case 'body-plain':
      return c.json({ error: 'Invalid request body' }, 400);
  }
}
