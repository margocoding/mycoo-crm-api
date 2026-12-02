import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { RedisService } from '../redis/redis.service.js';
import { SupportGateway } from './support.gateway.js';
import type { CreateSupportTicketDto, SupportListDto, SupportMessageDto, SupportStatusDto } from './support.dto.js';

export type SupportActor = { id: string; admin: boolean };
const selectTicket = { id: true, number: true, subject: true, category: true, status: true,
  userUnread: true, adminUnread: true, lastMessageId: true, createdAt: true, updatedAt: true } as const;
const visible = (actor: SupportActor): Prisma.SupportTicketWhereInput => actor.admin ? {} : { userId: actor.id };

@Injectable()
export class SupportService {
  constructor(private readonly prisma: PrismaService, private readonly redis: RedisService, private readonly events: SupportGateway) {}

  private async limit(actor: SupportActor, kind: string, maximum: number, seconds = 60) {
    if (await this.redis.countAttempt(`support:${actor.admin ? 'admin' : 'user'}:${actor.id}:${kind}`, seconds) > maximum)
      throw new HttpException('Слишком много обращений. Повторите немного позже.', 429);
  }
  private async ticket(actor: SupportActor, id: string) {
    const ticket = await this.prisma.supportTicket.findFirst({ where: { id, ...visible(actor) } });
    if (!ticket) throw new NotFoundException('Обращение не найдено.');
    return ticket;
  }
  async list(actor: SupportActor, query: SupportListDto) {
    const where = { ...visible(actor), ...(query.status ? { status: query.status } : {}) };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.supportTicket.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * 20, take: 20,
        select: { ...selectTicket, ...(actor.admin ? { user: { select: { email: true, name: true } } } : {}) } }),
      this.prisma.supportTicket.count({ where }),
    ]);
    return { items, total, page: query.page, pages: Math.max(1, Math.ceil(total / 20)) };
  }
  async detail(actor: SupportActor, id: string, before?: string) {
    await this.ticket(actor, id);
    const cursor = before ? await this.prisma.supportMessage.findFirst({ where: { id: before, ticketId: id } }) : null;
    if (before && !cursor) throw new BadRequestException('Неверная страница переписки.');
    const [ticket, messages] = await this.prisma.$transaction([
      this.prisma.supportTicket.findUniqueOrThrow({ where: { id }, select: { ...selectTicket,
        ...(actor.admin ? { user: { select: { email: true, name: true } } } : {}) } }),
      this.prisma.supportMessage.findMany({ where: { ticketId: id, ...(cursor ? { OR: [
        { createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ] } : {}) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51,
        select: { id: true, body: true, fromSupport: true, createdAt: true,
          ...(actor.admin ? { emailStatus: true } : {}) } }),
    ]);
    const page = messages.slice(0, 50);
    return { ticket, messages: page.reverse(), before: messages.length > 50 ? page[0].id : null };
  }
  async create(actor: SupportActor, dto: CreateSupportTicketDto) {
    if (actor.admin) throw new BadRequestException('Создать обращение можно из личного кабинета.');
    await this.limit(actor, 'create', 10, 900);
    const outcome = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`support-create:${actor.id}:${dto.requestId}`}))`;
      const existing = await tx.supportTicket.findUnique({ where: { userId_requestId: { userId: actor.id, requestId: dto.requestId } },
        include: { messages: { where: { requestId: dto.requestId, authorKey: `user:${actor.id}` }, take: 1 } } });
      if (existing) {
        if (existing.subject !== dto.subject || existing.category !== dto.category || existing.messages[0]?.body !== dto.body)
          throw new ConflictException('Этот запрос уже использован для другого обращения.');
        return { id: existing.id, changed: false };
      }
      if (!await tx.user.findUnique({ where: { id: actor.id }, select: { id: true } })) throw new NotFoundException('Аккаунт недоступен.');
      const now = new Date();
      const ticket = await tx.supportTicket.create({ data: { userId: actor.id, subject: dto.subject, category: dto.category,
        requestId: dto.requestId, createdAt: now, updatedAt: now } });
      const message = await tx.supportMessage.create({ data: { ticketId: ticket.id, authorKey: `user:${actor.id}`,
        fromSupport: false, body: dto.body, requestId: dto.requestId, createdAt: now } });
      await tx.supportTicket.update({ where: { id: ticket.id }, data: { lastMessageId: message.id } });
      return { id: ticket.id, changed: true };
    });
    if (outcome.changed) await this.events.publish(outcome.id, actor.id);
    return this.detail(actor, outcome.id);
  }
  async reply(actor: SupportActor, id: string, dto: SupportMessageDto) {
    const ticket = await this.ticket(actor, id);
    await this.limit(actor, 'reply', 60);
    const changed = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM support_tickets WHERE id = ${id} FOR UPDATE`;
      const authorKey = `${actor.admin ? 'admin' : 'user'}:${actor.id}`;
      const existing = await tx.supportMessage.findUnique({ where: { ticketId_authorKey_requestId: { ticketId: id, authorKey, requestId: dto.requestId } } });
      if (existing) {
        if (existing.body !== dto.body) throw new ConflictException('Этот запрос уже использован для другого сообщения.');
        return false;
      }
      const current = await tx.supportTicket.findUniqueOrThrow({ where: { id } });
      if (current.status === 'CLOSED') throw new ConflictException('Обращение закрыто. Откройте его снова, чтобы продолжить переписку.');
      const message = await tx.supportMessage.create({ data: { ticketId: id, authorKey, fromSupport: actor.admin,
        body: dto.body, requestId: dto.requestId, createdAt: new Date(), emailStatus: actor.admin ? 'PENDING' : 'SKIPPED' } });
      await tx.supportTicket.update({ where: { id }, data: { status: actor.admin ? 'WAITING_USER' : 'OPEN',
        lastMessageId: message.id, userUnread: actor.admin, adminUnread: !actor.admin } });
      return true;
    });
    if (changed) await this.events.publish(id, ticket.userId);
    return this.detail(actor, id);
  }
  async status(actor: SupportActor, id: string, dto: SupportStatusDto) {
    const ticket = await this.ticket(actor, id);
    if (!actor.admin && dto.status === 'WAITING_USER') throw new BadRequestException('Выберите открытое или закрытое обращение.');
    await this.limit(actor, 'status', 30);
    await this.prisma.supportTicket.update({ where: { id }, data: { status: dto.status } });
    await this.events.publish(id, ticket.userId);
    return this.detail(actor, id);
  }
  async read(actor: SupportActor, id: string, messageId: string) {
    await this.ticket(actor, id);
    // Reading an older page must not hide a reply that arrived in the meantime.
    if (actor.admin) await this.prisma.$executeRaw`UPDATE support_tickets SET admin_unread = false WHERE id = ${id} AND last_message_id = ${messageId}`;
    else await this.prisma.$executeRaw`UPDATE support_tickets SET user_unread = false WHERE id = ${id} AND user_id = ${actor.id} AND last_message_id = ${messageId}`;
    return { ok: true };
  }
  async retryEmail(actor: SupportActor, id: string, messageId: string) {
    const ticket = await this.ticket(actor, id);
    if (!actor.admin) throw new NotFoundException();
    await this.limit(actor, 'email', 10);
    const item = await this.prisma.supportMessage.findFirst({ where: { id: messageId, ticketId: id, fromSupport: true }, select: { id: true } });
    if (!item) throw new NotFoundException('Ответ не найден.');
    await this.prisma.supportMessage.updateMany({ where: { id: messageId, ticketId: id, emailStatus: 'FAILED' }, data: { emailStatus: 'PENDING' } });
    await this.events.publish(id, ticket.userId);
    return { ok: true };
  }
}
