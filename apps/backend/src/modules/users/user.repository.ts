import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { normalizeEmail } from './email';

export class UserRepository {
  constructor(private readonly client: PrismaClient) {}

  findByEmail(email: string) {
    return this.client.user.findUnique({ where: { email: normalizeEmail(email) } });
  }

  create(input: { email: string; name?: string }) {
    const data: Prisma.UserCreateInput = { email: normalizeEmail(input.email) };
    if (input.name !== undefined) data.name = input.name;
    return this.client.user.create({ data });
  }
}
