// PostgreSQL, Redis, HTTP, WebSocket and SMTP integration. Only local test services.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { io } from 'socket.io-client';

const database = new URL(process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:5548/mycoo_support_test_20261202');
const redis = new URL(process.env.REDIS_URL || 'redis://127.0.0.1:6390/14');
assert(['127.0.0.1', 'localhost'].includes(database.hostname) && /test/.test(database.pathname), 'Local test database required');
assert(['127.0.0.1', 'localhost'].includes(redis.hostname) && Number(redis.pathname.slice(1)) > 0, 'Dedicated local Redis database required');
const tag = randomBytes(8).toString('hex'), inbox = [], smtpSockets = new Set();
let rejectMail = false;
const smtp = createServer(socket => {
  smtpSockets.add(socket); socket.on('close', () => smtpSockets.delete(socket)); socket.on('error', () => {});
  socket.setEncoding('utf8'); socket.write('220 local.test ESMTP\r\n');
  let buffer = '', inData = false, lines = [], recipient = '';
  socket.on('data', chunk => {
    buffer += chunk;
    while (buffer.includes('\r\n')) {
      const end = buffer.indexOf('\r\n'), line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      if (inData) {
        if (line !== '.') { lines.push(line); continue; }
        inData = false;
        if (rejectMail) socket.write('451 Temporary test failure\r\n');
        else { inbox.push({ recipient, raw: lines.join('\r\n') }); socket.write('250 Accepted\r\n'); }
      } else if (/^(EHLO|HELO)/.test(line)) socket.write('250 local.test\r\n');
      else if (line.startsWith('RCPT TO:')) { recipient = line; socket.write('250 OK\r\n'); }
      else if (line === 'DATA') { inData = true; lines = []; socket.write('354 Send data\r\n'); }
      else if (line === 'QUIT') socket.end('221 Bye\r\n');
      else socket.write('250 OK\r\n');
    }
  });
});
smtp.listen(0, '127.0.0.1'); await once(smtp, 'listening');
Object.assign(process.env, { DATABASE_URL: database.href, REDIS_URL: redis.href, JWT_SECRET: randomBytes(32).toString('hex'),
  NODE_ENV: 'development', BCRYPT_SALT_ROUNDS: '4', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port),
  SMTP_SECURE: 'false', SMTP_USER: '', SMTP_PASS: '', MAIL_FROM: 'support@example.test', APP_URL: 'http://127.0.0.1:4198',
  GIGACHAT_CREDENTIALS: '', CALLS_SERVICE_URL: '', PARTNER_PAYMENT_API_KEY: '',
});
const [{ SupportModule }, { PrismaService }, { NotificationEmails }] = await Promise.all([
  import('../dist/src/support/support.module.js'), import('../dist/prisma/prisma.service.js'), import('../dist/src/notifications/notification-emails.js'),
]);
class TestModule {}
Module({ imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), SupportModule] })(TestModule);
const apps = [], sockets = [], users = [], admins = [];
async function application() {
  const app = await NestFactory.create(TestModule, { logger: ['error'], abortOnError: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1'); apps.push(app); return app;
}
const app = await application(), base = await app.getUrl(), prisma = app.get(PrismaService), jwt = app.get(JwtService);
const mail = app.get(NotificationEmails);
let passed = 0;
async function check(name, run) { await run(); console.log('PASS ' + name); passed++; }
async function until(predicate, message, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await predicate()) return; await delay(40); }
  throw new Error(message);
}
async function call(path, { token, body, method = body === undefined ? 'GET' : 'POST', status = body === undefined ? 200 : 201 } = {}) {
  const result = await fetch(base + '/api/support' + path, { method, headers: {
    ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await result.json(); assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(data)}`); return data;
}
async function user(name) {
  const record = await prisma.user.create({ data: { name, email: `${name}.${tag}@example.test`, passwordHash: randomBytes(32).toString('hex'), trialStartedAt: new Date('2020-01-01') } });
  users.push(record.id); return { ...record, token: await jwt.signAsync({ sub: record.id, email: record.email }, { expiresIn: '1h' }) };
}
async function connect(token, scope = 'user', address = base, allowed = true) {
  const socket = io(address, { path: '/api/support/socket.io', transports: ['websocket'], auth: { token, scope }, reconnection: false, autoConnect: false });
  sockets.push(socket);
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket handshake timeout')), 5000);
    socket.once(allowed ? 'connect' : 'connect_error', () => { clearTimeout(timer); resolve(socket); });
    socket.once(allowed ? 'connect_error' : 'connect', () => { clearTimeout(timer); reject(new Error('Unexpected WebSocket authorization result')); });
  });
  socket.connect(); return result;
}
try {
  const owner = await user('owner'), outsider = await user('outsider');
  const admin = await prisma.partnerAdmin.create({ data: { login: `support-${tag}`, passwordHash: randomBytes(32).toString('hex') } }); admins.push(admin.id);
  const adminToken = randomBytes(32).toString('hex'), tokenHash = createHash('sha256').update(adminToken).digest('hex');
  await prisma.partnerAdminSession.create({ data: { adminId: admin.id, tokenHash, expiresAt: new Date(Date.now() + 3600000) } });
  const ownerSocket = await connect(owner.token), outsiderSocket = await connect(outsider.token), adminSocket = await connect(adminToken, 'admin');
  const events = { owner: [], outsider: [], admin: [] };
  ownerSocket.on('support:changed', data => events.owner.push(data)); outsiderSocket.on('support:changed', data => events.outsider.push(data)); adminSocket.on('support:changed', data => events.admin.push(data));
  await check('HTTP and WebSocket reject missing, expired and wrong-scope credentials', async () => {
    await call('/tickets', { status: 401 });
    await call('/admin/tickets', { token: owner.token, status: 401 });
    await connect('', 'user', base, false); await connect(owner.token, 'admin', base, false);
    await connect(await jwt.signAsync({ sub: owner.id }, { expiresIn: -1 }), 'user', base, false);
  });
  let ticket;
  const draft = { subject: 'Помощь со встречей', category: 'MEETINGS', body: 'Не получается войти в звонок', requestId: randomUUID() };
  await check('expired trial without a workspace can create a ticket; retries create only one', async () => {
    const results = await Promise.all([call('/tickets', { token: owner.token, body: draft }), call('/tickets', { token: owner.token, body: draft })]);
    ticket = results[0]; assert.equal(results[1].ticket.id, ticket.ticket.id); assert.equal(ticket.messages.length, 1);
    await call('/tickets', { token: owner.token, body: { ...draft, body: 'Different' }, status: 409 });
    await until(() => events.admin.some(e => e.ticketId === ticket.ticket.id), 'Admin did not receive new ticket');
    assert(!events.outsider.some(e => e.ticketId === ticket.ticket.id));
  });
  const userPath = `/tickets/${ticket.ticket.id}`, adminPath = `/admin/tickets/${ticket.ticket.id}`;
  await check('private ticket and every mutation reject another user; input is validated', async () => {
    assert.equal((await call('/tickets', { token: outsider.token })).total, 0);
    await call(userPath, { token: outsider.token, status: 404 });
    for (const [suffix, body] of [['messages', { body: 'hello', requestId: randomUUID() }], ['status', { status: 'CLOSED' }], ['read', { messageId: ticket.messages[0].id }]])
      await call(userPath + '/' + suffix, { token: outsider.token, body, status: 404 });
    await call(userPath + '/messages', { token: owner.token, body: { body: ' ', requestId: randomUUID() }, status: 400 });
    await call('/tickets', { token: owner.token, body: { ...draft, requestId: randomUUID(), userId: outsider.id }, status: 400 });
    await call('/tickets?page=0', { token: owner.token, status: 400 });
    await call(userPath + '/status', { token: owner.token, body: { status: 'WAITING_USER' }, status: 400 });
  });
  let answer;
  await check('admin reply persists once, marks unread and updates only its owner through WebSocket', async () => {
    const previousEvents = events.owner.length;
    const input = { body: 'Откройте встречу в браузере. <script>alert(1)</script>', requestId: randomUUID() };
    const results = await Promise.all([call(adminPath + '/messages', { token: adminToken, body: input }), call(adminPath + '/messages', { token: adminToken, body: input })]);
    assert.equal(results[0].messages.length, 2); assert.equal(results[1].messages.length, 2);
    answer = results[0].messages.at(-1); assert.equal(answer.emailStatus, 'PENDING'); assert.equal(results[0].ticket.status, 'WAITING_USER');
    await until(() => events.owner.slice(previousEvents).some(e => e.ticketId === ticket.ticket.id), 'Owner did not receive reply');
    assert(!events.outsider.some(e => e.ticketId === ticket.ticket.id));
    const visible = await call(userPath, { token: owner.token }); assert.equal(visible.ticket.userUnread, true); assert(!('emailStatus' in visible.messages.at(-1)));
  });
  await check('real SMTP delivery uses the saved reply, escapes HTML and does not resend a delivered message', async () => {
    await mail.dispatchSupport();
    await until(async () => (await prisma.supportMessage.findUnique({ where: { id: answer.id } })).emailStatus === 'SENT', 'Email was not delivered');
    assert.equal(inbox.length, 1); assert(inbox[0].recipient.includes(owner.email));
    const decoded = inbox[0].raw.replace(/=\r\n/g, '').replace(/=([A-F0-9]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    assert(decoded.includes('&lt;script&gt;')); assert(decoded.includes('/support/' + ticket.ticket.id));
    assert(decoded.includes(`Message-ID: <support.${answer.id}@mycoo.io>`));
    await mail.deliverSupport(answer.id); assert.equal(inbox.length, 1);
  });
  await check('reading an old message cannot clear a newer unread reply or reorder the ticket', async () => {
    const before = await prisma.supportTicket.findUnique({ where: { id: ticket.ticket.id } });
    await call(userPath + '/read', { token: owner.token, body: { messageId: ticket.messages[0].id } });
    assert.equal((await call(userPath, { token: owner.token })).ticket.userUnread, true);
    await call(userPath + '/read', { token: owner.token, body: { messageId: answer.id } });
    const after = await prisma.supportTicket.findUnique({ where: { id: ticket.ticket.id } });
    assert.equal(after.userUnread, false); assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
  });
  await check('closed tickets reject new messages and can be reopened', async () => {
    await call(userPath + '/status', { token: owner.token, body: { status: 'CLOSED' } });
    await call(adminPath + '/messages', { token: adminToken, body: { body: 'new', requestId: randomUUID() }, status: 409 });
    await call(userPath + '/status', { token: owner.token, body: { status: 'OPEN' } });
    const result = await call(userPath + '/messages', { token: owner.token, body: { body: 'Спасибо, ещё один вопрос', requestId: randomUUID() } });
    assert.equal(result.ticket.adminUnread, true); assert.equal(result.messages.at(-1).emailStatus, undefined);
  });
  await check('failed SMTP remains visible, and administrator can retry without duplicating a reply', async () => {
    rejectMail = true;
    const result = await call(adminPath + '/messages', { token: adminToken, body: { body: 'Проверили настройки', requestId: randomUUID() } });
    const id = result.messages.at(-1).id;
    await mail.queue.add('support', { id, support: true }, { jobId: `support-${id}`, attempts: 1 });
    await until(async () => (await prisma.supportMessage.findUnique({ where: { id } })).emailStatus === 'FAILED', 'SMTP failure was not recorded');
    rejectMail = false;
    await call(adminPath + `/messages/${id}/retry-email`, { token: adminToken, body: {} });
    await mail.dispatchSupport();
    await until(async () => (await prisma.supportMessage.findUnique({ where: { id } })).emailStatus === 'SENT', 'Retried email not delivered');
    assert.equal(inbox.length, 2); assert.equal(await prisma.supportMessage.count({ where: { id } }), 1);
  });
  await check('message pagination is stable and rejects a cursor from another ticket', async () => {
    const other = await call('/tickets', { token: outsider.token, body: { ...draft, requestId: randomUUID() } });
    await call(userPath + '?before=' + other.messages[0].id, { token: owner.token, status: 400 });
    await prisma.supportMessage.createMany({ data: Array.from({ length: 55 }, (_, i) => ({ id: randomUUID(), ticketId: ticket.ticket.id, authorKey: 'user:' + owner.id,
      fromSupport: false, body: 'Архив ' + i, requestId: randomUUID(), createdAt: new Date(Date.now() - 600000 + i * 1000) })) });
    const first = await call(userPath, { token: owner.token }); assert.equal(first.messages.length, 50); assert(first.before);
    const second = await call(userPath + '?before=' + first.before, { token: owner.token });
    assert.equal(new Set([...first.messages, ...second.messages].map(m => m.id)).size, await prisma.supportMessage.count({ where: { ticketId: ticket.ticket.id } }));
  });
  await check('separate API instances receive updates through Redis and reconnect with persisted history', async () => {
    const second = await application(), secondSocket = await connect(owner.token, 'user', await second.getUrl());
    let updated = false; secondSocket.on('support:changed', event => { if (event.ticketId === ticket.ticket.id) updated = true; });
    await call(userPath + '/status', { token: owner.token, body: { status: 'CLOSED' } });
    await until(() => updated, 'Cross-instance event not delivered');
    ownerSocket.disconnect(); await call(userPath + '/status', { token: owner.token, body: { status: 'OPEN' } });
    const ready = once(ownerSocket, 'support:ready'); ownerSocket.connect(); await ready;
    assert.equal((await call(userPath, { token: owner.token })).ticket.status, 'OPEN');
    secondSocket.disconnect(); await second.close(); apps.splice(apps.indexOf(second), 1);
  });
  await check('revoked administrator sessions stop receiving events', async () => {
    await prisma.partnerAdminSession.delete({ where: { tokenHash } });
    const disconnected = once(adminSocket, 'disconnect');
    await call(userPath + '/status', { token: owner.token, body: { status: 'CLOSED' } }); await disconnected;
    await call('/admin/tickets', { token: adminToken, status: 401 });
  });
  console.log(`Support integration: ${passed} checks passed`);
} finally {
  for (const socket of sockets) socket.disconnect();
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.partnerAdmin.deleteMany({ where: { id: { in: admins } } });
  for (const application of apps.reverse()) await application.close();
  for (const socket of smtpSockets) socket.destroy();
  await new Promise(resolve => smtp.close(resolve));
}
