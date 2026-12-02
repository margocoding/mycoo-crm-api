import { Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { PartnerAdminGuard, type PartnerAdminRequest } from '../partners/partner-admin.guard.js';
import { SupportService } from './support.service.js';
import { CreateSupportTicketDto, SupportListDto, SupportMessageDto, SupportMessagesDto, SupportReadDto, SupportStatusDto } from './support.dto.js';
type UserRequest = { user: { sub: string } };

@Controller('support/tickets') @UseGuards(JwtAuthGuard)
export class SupportController {
  constructor(private readonly support: SupportService) {}
  @Get() @Header('Cache-Control', 'no-store')
  list(@Req() req: UserRequest, @Query() query: SupportListDto) { return this.support.list({ id: req.user.sub, admin: false }, query); }
  @Post()
  create(@Req() req: UserRequest, @Body() dto: CreateSupportTicketDto) { return this.support.create({ id: req.user.sub, admin: false }, dto); }
  @Get(':id') @Header('Cache-Control', 'no-store')
  detail(@Req() req: UserRequest, @Param('id') id: string, @Query() query: SupportMessagesDto) { return this.support.detail({ id: req.user.sub, admin: false }, id, query.before); }
  @Post(':id/messages')
  reply(@Req() req: UserRequest, @Param('id') id: string, @Body() dto: SupportMessageDto) { return this.support.reply({ id: req.user.sub, admin: false }, id, dto); }
  @Post(':id/status')
  status(@Req() req: UserRequest, @Param('id') id: string, @Body() dto: SupportStatusDto) { return this.support.status({ id: req.user.sub, admin: false }, id, dto); }
  @Post(':id/read')
  read(@Req() req: UserRequest, @Param('id') id: string, @Body() dto: SupportReadDto) { return this.support.read({ id: req.user.sub, admin: false }, id, dto.messageId); }
}

@Controller('support/admin/tickets') @UseGuards(PartnerAdminGuard)
export class SupportAdminController {
  constructor(private readonly support: SupportService) {}
  @Get() @Header('Cache-Control', 'no-store')
  list(@Req() req: PartnerAdminRequest, @Query() query: SupportListDto) { return this.support.list({ id: req.partnerAdmin.id, admin: true }, query); }
  @Get(':id') @Header('Cache-Control', 'no-store')
  detail(@Req() req: PartnerAdminRequest, @Param('id') id: string, @Query() query: SupportMessagesDto) { return this.support.detail({ id: req.partnerAdmin.id, admin: true }, id, query.before); }
  @Post(':id/messages')
  reply(@Req() req: PartnerAdminRequest, @Param('id') id: string, @Body() dto: SupportMessageDto) { return this.support.reply({ id: req.partnerAdmin.id, admin: true }, id, dto); }
  @Post(':id/status')
  status(@Req() req: PartnerAdminRequest, @Param('id') id: string, @Body() dto: SupportStatusDto) { return this.support.status({ id: req.partnerAdmin.id, admin: true }, id, dto); }
  @Post(':id/read')
  read(@Req() req: PartnerAdminRequest, @Param('id') id: string, @Body() dto: SupportReadDto) { return this.support.read({ id: req.partnerAdmin.id, admin: true }, id, dto.messageId); }
  @Post(':id/messages/:messageId/retry-email')
  retryEmail(@Req() req: PartnerAdminRequest, @Param('id') id: string, @Param('messageId') messageId: string) { return this.support.retryEmail({ id: req.partnerAdmin.id, admin: true }, id, messageId); }
}
