import { Prisma } from '../generated/prisma/client.js';

/** A Prisma unique-constraint violation, as thrown by a real client. */
export function uniqueViolation(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}
