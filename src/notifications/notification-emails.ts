import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { PrismaService } from '../../prisma/prisma.service.js';
import { MailService } from '../mail/mail.service.js';
import { SUPPORT_CHANNEL } from '../support/support.events.js';

type EmailJob = { id?: string; support?: boolean };
const ATTEMPTS = 6;

@Injectable()
export class NotificationEmails implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationEmails.name);
  private queue?: Queue<EmailJob>;
  private worker?: Worker<EmailJob>;
  private producer?: Redis;
  private consumer?: Redis;
  private closing = false;

  constructor(private readonly prisma: PrismaService, private readonly mail: MailService,
    private readonly config: ConfigService) {}

  async onModuleInit() {
    // Keep the persisted outbox pending until SMTP is configured.
    if (!this.mail.configured) return;
    const url = this.config.getOrThrow<string>('REDIS_URL');
    this.producer = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    this.consumer = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: null });
    this.producer.on('error', () => this.logger.warn('Notification queue connection unavailable'));
    this.consumer.on('error', () => this.logger.warn('Notification worker connection unavailable'));
    this.producer.on('ready', () => {
      if (!this.closing) void this.schedule().catch(() => this.logger.warn('Notification recovery could not start'));
    });
    this.queue = new Queue<EmailJob>('notification-emails', { connection: this.producer,
      defaultJobOptions: { attempts: ATTEMPTS, backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: true, removeOnFail: 100 } });
    this.queue.on('error', () => this.logger.warn('Notification queue error'));
    this.worker = new Worker<EmailJob>('notification-emails', async job => {
      if (job.name === 'dispatch') { await this.dispatch(); return this.dispatchSupport(); }
      if (!job.data.id) return;
      try { if (job.data.support) await this.deliverSupport(job.data.id); else await this.deliver(job.data.id); }
      catch {
        if (job.attemptsMade + 1 >= (job.opts.attempts ?? ATTEMPTS)) {
          const change = { where: { id: job.data.id, emailStatus: 'PENDING' as const }, data: { emailStatus: 'FAILED' as const } };
          if (job.data.support) {
            await this.prisma.supportMessage.updateMany(change);
            await this.supportEmailChanged(job.data.id);
          }
          else await this.prisma.notification.updateMany(change);
        }
        // Do not put SMTP errors containing addresses or credentials in Redis/logs.
        throw new Error('Notification email delivery failed');
      }
    }, { connection: this.consumer, concurrency: 3 });
    this.worker.on('error', () => this.logger.warn('Notification worker error'));
    this.worker.on('failed', job => this.logger.warn(`Notification email job failed: ${job?.id ?? 'unknown'}`));
    await this.queue.waitUntilReady();
    await this.worker.waitUntilReady();
    await this.schedule();
  }

  private async schedule() {
    await this.queue?.upsertJobScheduler('dispatch', { every: 15_000 }, { name: 'dispatch', data: {} });
  }

  // The notification itself is the outbox, committed atomically with the task/role.
  private async dispatch() {
    let cursor: string | undefined;
    while (!this.closing) {
      const pending = await this.prisma.notification.findMany({ where: { emailStatus: 'PENDING',
        ...(cursor ? { id: { gt: cursor } } : {}) }, orderBy: { id: 'asc' }, take: 200, select: { id: true } });
      if (!pending.length) return;
      await this.queue!.addBulk(pending.map(({ id }) => ({ name: 'send', data: { id }, opts: { jobId: id } })));
      if (pending.length < 200) return;
      cursor = pending[pending.length - 1].id;
    }
  }

  async deliver(id: string) {
    const item = await this.prisma.notification.findUnique({ where: { id }, include: {
      recipient: { select: { email: true } }, workspace: { select: { company: true, ownerId: true, deletedAt: true,
        members: { select: { userId: true } } } },
      task: { select: { assignees: { select: { userId: true } } } },
    } });
    if (!item || item.emailStatus !== 'PENDING') return;
    const member = item.workspace.ownerId === item.recipientId || item.workspace.members.some(m => m.userId === item.recipientId);
    const meetingMember = !item.meetingId || item.workspace.ownerId === item.recipientId || Boolean(item.departmentId && await this.prisma.departmentMember.count({ where: { departmentId: item.departmentId, userId: item.recipientId } }));
    const relevant = item.kind === 'AI_BUDGET'
      ? item.workspace.ownerId === item.recipientId || await this.prisma.departmentMember.count({ where: { userId: item.recipientId, role: 'ADMIN', department: { workspaceId: item.workspaceId } } })
      : item.meetingId ? meetingMember && await this.prisma.meeting.count({ where: { id: item.meetingId, workspaceId: item.workspaceId,
      participants: { some: { userId: item.recipientId, removed: false } } } })
      : item.kind === 'TASK_ASSIGNED' ? item.task?.assignees.some(a => a.userId === item.recipientId)
      : item.departmentId && await this.prisma.departmentMember.findUnique({
        where: { departmentId_userId: { departmentId: item.departmentId, userId: item.recipientId } }, select: { userId: true },
      });
    if (item.workspace.deletedAt || !member || !relevant) {
      await this.prisma.notification.updateMany({ where: { id, emailStatus: 'PENDING' }, data: { emailStatus: 'SKIPPED' } });
      return;
    }
    await this.mail.sendNotification(item.recipient.email, item.id, item.kind, item.workspace.company || 'Ваша компания', item.message);
    await this.prisma.notification.updateMany({ where: { id, emailStatus: 'PENDING' }, data: { emailStatus: 'SENT', emailSentAt: new Date() } });
  }

  private async dispatchSupport() {
    let cursor: string | undefined;
    while (!this.closing) {
      const rows = await this.prisma.supportMessage.findMany({ where: { emailStatus: 'PENDING',
        ...(cursor ? { id: { gt: cursor } } : {}) }, orderBy: { id: 'asc' }, take: 200, select: { id: true } });
      for (const { id } of rows) {
        const jobId = `support-${id}`;
        const previous = await this.queue!.getJob(jobId);
        if (previous && await previous.getState() === 'failed') await previous.remove();
        await this.queue!.add('support', { id, support: true }, { jobId });
      }
      if (rows.length < 200) return;
      cursor = rows[rows.length - 1].id;
    }
  }

  async deliverSupport(id: string) {
    const item = await this.prisma.supportMessage.findUnique({ where: { id }, include: { ticket: { include: { user: { select: { email: true } } } } } });
    if (!item || !item.fromSupport || item.emailStatus !== 'PENDING') return;
    await this.mail.sendSupportReply(item.ticket.user.email, item.id, item.ticketId, item.ticket.number, item.ticket.subject, item.body);
    await this.prisma.supportMessage.updateMany({ where: { id, emailStatus: 'PENDING' }, data: { emailStatus: 'SENT', emailSentAt: new Date() } });
    await this.supportEmailChanged(id);
  }

  private async supportEmailChanged(id: string) {
    try {
      const item = await this.prisma.supportMessage.findUnique({ where: { id }, select: { ticketId: true, ticket: { select: { userId: true } } } });
      if (item) await this.producer?.publish(SUPPORT_CHANNEL, JSON.stringify({ source: 'email', ticketId: item.ticketId, userId: item.ticket.userId }));
    } catch { this.logger.warn('Support email status will refresh on reconnect'); }
  }

  async onModuleDestroy() {
    this.closing = true;
    await this.worker?.close();
    await this.queue?.close();
    this.producer?.disconnect();
    this.consumer?.disconnect();
  }
}
