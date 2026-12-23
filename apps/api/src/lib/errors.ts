import { redactSecrets } from '@queueos/config';
import { ERROR_CODES, type ErrorCode } from '@queueos/contracts';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorEnvelope(
  code: string,
  message: string,
  requestId: string,
  details: Record<string, unknown> = {},
) {
  return {
    error: {
      code,
      message,
      details,
      requestId,
    },
  };
}

/**
 * Maps Zod validation failures, domain AppErrors, and Fastify framework errors
 * into the canonical QueueOS error envelope.
 */
export function registerErrorHandler(
  error: FastifyError | AppError | ZodError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const requestId = request.id;

  if (error instanceof AppError) {
    return reply
      .status(error.statusCode)
      .send(formatErrorEnvelope(error.code, error.message, requestId, error.details));
  }

  if (error instanceof ZodError) {
    return reply.status(400).send(
      formatErrorEnvelope(ERROR_CODES.VALIDATION_ERROR, 'Request validation failed', requestId, {
        issues: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
          code: issue.code,
        })),
      }),
    );
  }

  const fastifyErr = error as FastifyError;
  if (fastifyErr.statusCode === 429) {
    return reply
      .status(429)
      .send(formatErrorEnvelope(ERROR_CODES.RATE_LIMITED, fastifyErr.message, requestId));
  }

  if (fastifyErr.validation) {
    return reply.status(400).send(
      formatErrorEnvelope(ERROR_CODES.VALIDATION_ERROR, fastifyErr.message, requestId, {
        validation: fastifyErr.validation,
      }),
    );
  }

  const statusCode =
    typeof fastifyErr.statusCode === 'number' && fastifyErr.statusCode >= 400
      ? fastifyErr.statusCode
      : 500;

  if (statusCode >= 500) {
    request.log.error({ err: redactSecrets(error), requestId }, 'Unhandled API error');
  }

  const message = statusCode >= 500 ? 'Internal server error' : error.message;
  const code = statusCode >= 500 ? ERROR_CODES.SERVICE_UNAVAILABLE : ERROR_CODES.VALIDATION_ERROR;

  return reply.status(statusCode).send(formatErrorEnvelope(code, message, requestId));
}
