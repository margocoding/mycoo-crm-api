import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service.js';
import { PartnerAdminAuthService } from '../partners/partner-admin-auth.service.js';
import { SUPPORT_CHANNEL } from './support.events.js';

type Identity = { id: string; admin: boolean; expiresAt: number };

@Injectable()
@WebSocketGateway({ path: '/api/support/socket.io', transports: ['websocket'], maxHttpBufferSize: 16384, cors: { origin: true } })
export class SupportGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  @WebSocketServer() server!: Server;
  private readonly logger = new Logger(SupportGateway.name);
  private readonly instance = randomUUID();
  private publisher?: Redis;
  private subscriber?: Redis;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly jwt: JwtService, private readonly admins: PartnerAdminAuthService,
    private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  private async authenticate(socket: Socket): Promise<Identity> {
    const { token, scope } = socket.handshake.auth;
    if (typeof token !== 'string' || token.length > 4096) throw new Error('Invalid session');
    if (scope === 'admin') {
      const admin = await this.admins.authenticate(`Bearer ${token}`);
      const session = await this.prisma.partnerAdminSession.findUniqueOrThrow({ where: { tokenHash: admin.tokenHash } });
      return { id: admin.id, admin: true, expiresAt: session.expiresAt.getTime() };
    }
    if (scope !== 'user') throw new Error('Invalid scope');
    const payload = await this.jwt.verifyAsync<{ sub: string; exp: number }>(token);
    if (!payload.sub || !Number.isFinite(payload.exp) || !await this.prisma.user.findUnique({ where: { id: payload.sub }, select: { id: true } })) throw new Error('Invalid user');
    return { id: payload.sub, admin: false, expiresAt: payload.exp * 1000 };
  }
  afterInit(server: Server) {
    server.use((socket, next) => {
      void this.authenticate(socket).then(identity => { socket.data.identity = identity; next(); })
        .catch(() => next(new Error('Войдите в аккаунт, чтобы получать ответы поддержки.')));
    });
  }
  handleConnection(socket: Socket) {
    const identity = socket.data.identity as Identity;
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, Math.min(2147483647, identity.expiresAt - Date.now())));
    timer.unref(); this.timers.set(socket.id, timer);
    socket.emit('support:ready');
  }
  handleDisconnect(socket: Socket) { clearTimeout(this.timers.get(socket.id)); this.timers.delete(socket.id); }

  async onModuleInit() {
    const options = { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false };
    this.publisher = new Redis(this.config.getOrThrow<string>('REDIS_URL'), options);
    this.subscriber = new Redis(this.config.getOrThrow<string>('REDIS_URL'), options);
    for (const client of [this.publisher, this.subscriber]) client.on('error', () => this.logger.warn('Support live updates temporarily unavailable'));
    this.subscriber.on('ready', () => {
      void this.subscriber!.subscribe(SUPPORT_CHANNEL).then(() => this.broadcast()).catch(() => this.logger.warn('Support subscription will retry'));
    });
    this.subscriber.on('message', (_channel, raw) => {
      try {
        const event = JSON.parse(raw);
        if (event.source !== this.instance && typeof event.ticketId === 'string' && typeof event.userId === 'string') void this.broadcast(event.ticketId, event.userId);
      } catch { /* Invalid events contain no useful refresh information. */ }
    });
    await Promise.allSettled([this.publisher.connect(), this.subscriber.connect()]);
  }
  private async broadcast(ticketId?: string, userId?: string) {
    if (!this.server?.sockets) return;
    await Promise.allSettled([...this.server.sockets.sockets.values()].map(async socket => {
      const identity = socket.data.identity as Identity | undefined;
      if (!identity || (userId && !identity.admin && identity.id !== userId)) return;
      try {
        // Check revoked administrator sessions before every event, not just at connection time.
        await this.authenticate(socket);
        socket.emit('support:changed', ticketId ? { ticketId } : {});
      } catch { socket.disconnect(true); }
    }));
  }
  async publish(ticketId: string, userId: string) {
    await this.broadcast(ticketId, userId);
    try { await this.publisher?.publish(SUPPORT_CHANNEL, JSON.stringify({ source: this.instance, ticketId, userId })); }
    catch { this.logger.warn('Support event saved; other clients will refresh on reconnect'); }
  }
  async onModuleDestroy() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.publisher?.disconnect(); this.subscriber?.disconnect();
  }
}
