import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { PartnerModule } from '../partners/partner.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SupportController, SupportAdminController } from './support.controller.js';
import { SupportService } from './support.service.js';
import { SupportGateway } from './support.gateway.js';

@Module({ imports: [PrismaModule, AuthModule, RedisModule, PartnerModule, NotificationsModule],
  controllers: [SupportController, SupportAdminController], providers: [SupportService, SupportGateway] })
export class SupportModule {}
