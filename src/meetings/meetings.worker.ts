import {
  Injectable,
  HttpException,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { PrismaService } from '../../prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { GigachatService } from '../gigachat/gigachat.service.js';
import { CallsClient, type CallRecording } from './calls.client.js';
import type { MeetingAnalysis } from './meeting-analysis.js';
import { UsageService } from '../usage/usage.service.js';
import type { UsageAmount } from '../usage/usage.policy.js';

interface RecordingInfo { sizeBytes: number; audioSeconds: number; provider: string }

@Injectable()
export class MeetingsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MeetingsWorker.name);
  private queue?: Queue;
  private worker?: Worker;
  private backgroundQueue?: Queue;
  private backgroundWorker?: Worker;
  private producer?: Redis;
  private consumer?: Redis;
  private closing = false;
  constructor(
    private readonly prisma: PrismaService,
    private readonly calls: CallsClient,
    private readonly ai: GigachatService,
    private readonly config: ConfigService,
    private readonly usage: UsageService,
  ) {}
  async onModuleInit() {
    const url = this.config.getOrThrow<string>('REDIS_URL');
    this.producer = new Redis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    this.consumer = new Redis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
    });
    for (const r of [this.producer, this.consumer])
      r.on('error', () => this.logger.warn('Meetings Redis unavailable'));
    this.queue = new Queue('meetings-processing', {
      connection: this.producer,
    });
    this.queue.on('error', () =>
      this.logger.warn('Meetings queue unavailable'),
    );
    this.worker = new Worker('meetings-processing', (job) =>
      job.name === 'capture' ? this.recording(job.data.id as string, true) : this.run(), {
      connection: this.consumer,
      concurrency: 1,
    });
    this.worker.on('error', () =>
      this.logger.warn('Meetings worker unavailable'),
    );
    this.worker.on('failed', () =>
      this.logger.warn('Meeting processing failed; persisted work retained'),
    );
    // Recognition can take minutes. It must not hold up stop/start or access revocation.
    this.backgroundQueue = new Queue('meetings-background', {
      connection: this.producer,
    });
    this.backgroundQueue.on('error', () =>
      this.logger.warn('Meetings background queue unavailable'),
    );
    this.backgroundWorker = new Worker(
      'meetings-background',
      (job) =>
        job.name === 'inspect' ? this.inspect(job.data.id as string) : job.name === 'recording'
          ? this.recording(job.data.id as string)
          : this.analyze(job.data.id as string),
      { connection: this.consumer, concurrency: 2 },
    );
    this.backgroundWorker.on('error', () =>
      this.logger.warn('Meetings background worker unavailable'),
    );
    this.backgroundWorker.on('failed', () =>
      this.logger.warn(
        'Meeting background work will retry from persisted state',
      ),
    );
    const schedule = () =>
      this.queue!.upsertJobScheduler(
        'scan',
        { every: 15000 },
        {
          name: 'scan',
          data: {},
          opts: { removeOnComplete: true, removeOnFail: 20 },
        },
      );
    this.producer.on('ready', () => {
      if (!this.closing)
        void schedule().catch(() =>
          this.logger.warn('Meetings schedule will recover on reconnect'),
        );
    });
    await this.queue.waitUntilReady();
    await this.worker.waitUntilReady();
    await schedule();
  }

  async run() {
    const now = new Date();
    // These DB leases also protect scans running in several API instances.
    if (this.calls.configured) {
      await this.prisma.meetingRecording.updateMany({ where: { status: { in: ['starting', 'recording'] }, stopAfterAt: { lte: now } },
        data: { status: 'stopping', stopRequestedAt: now, nextAttemptAt: now } });
      const unmeasured = await this.prisma.meetingRecording.findMany({ where: { fileKey: { not: null }, sizeBytes: null,
        status: { in: ['ready', 'failed'] }, meeting: { workspace: { deletedAt: null } } }, select: { id: true }, take: 10 });
      for (const row of unmeasured) await this.backgroundQueue?.add('inspect', { id: row.id },
        { jobId: 'inspect-' + row.id, removeOnComplete: true, removeOnFail: true });
      await this.revokeRemovedParticipants();
      const recordings = await this.prisma.meetingRecording.findMany({
        where: {
          status: { in: ['starting', 'recording', 'stopping'] },
          nextAttemptAt: { lte: now },
          OR: [{ processingUntil: null }, { processingUntil: { lt: now } }],
        },
        take: 20,
        orderBy: { nextAttemptAt: 'asc' },
      });
      for (const row of recordings) await this.recording(row.id);
      const recognizing = await this.prisma.meetingRecording.findMany({
        where: {
          status: 'transcribing',
          nextAttemptAt: { lte: now },
          meeting: { workspace: { deletedAt: null } },
          OR: [{ processingUntil: null }, { processingUntil: { lt: now } }],
        },
        take: 20,
        orderBy: { nextAttemptAt: 'asc' },
      });
      for (const row of recognizing)
        await this.backgroundQueue?.add(
          'recording',
          { id: row.id },
          {
            jobId: 'recording-' + row.id,
            removeOnComplete: true,
            removeOnFail: true,
          },
        );
      const ended = await this.prisma.meeting.findMany({
        where: {
          status: { in: ['completed', 'cancelled'] },
          roomClosed: false,
        },
        take: 20,
      });
      for (const m of ended)
        try {
          await this.calls.request(m.roomName, '', 'DELETE');
          await this.prisma.meeting.updateMany({
            where: { id: m.id },
            data: { roomClosed: true },
          });
        } catch {
          this.logger.warn('Meeting room cleanup will retry');
        }
    }
    let completedCursor: string | undefined;
    while (!this.closing) {
      const completed = await this.prisma.meeting.findMany({
        where: {
          ...(completedCursor ? { id: { gt: completedCursor } } : {}),
          status: 'completed',
          workspace: { deletedAt: null },
          transcriptSource: 'recording',
          publishedAt: null,
          recordings: {
            some: { status: 'ready' },
            every: { status: { in: ['ready', 'failed'] } },
          },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 200,
      });
      for (const m of completed) await this.queueTranscript(m.id);
      if (completed.length < 200) break;
      completedCursor = completed.at(-1)!.id;
    }
    const pending = await this.prisma.meeting.findMany({
      where: {
        analysisStatus: { in: ['queued', 'processing'] },
        OR: [{ processingUntil: null }, { processingUntil: { lt: now } }],
        publishedAt: null,
        workspace: { deletedAt: null },
      },
      take: 5,
      orderBy: { updatedAt: 'asc' },
    });
    for (const m of pending)
      await this.backgroundQueue?.add(
        'analysis',
        { id: m.id },
        {
          jobId: 'analysis-' + m.id,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
  }

  async enqueueCapture(id: string, delay = 0) {
    // The database scan also picks up captures if Redis is temporarily offline.
    await this.queue?.add('capture', { id }, {
      delay, removeOnComplete: true, removeOnFail: true,
    }).catch(() => this.logger.warn('Meeting scan will pick up pending capture'));
  }

  private async failEmptyRecording(id: string, workspaceId: string, error: string) {
    await this.prisma.$transaction(async tx => {
      await this.usage.lockStorage(tx, workspaceId);
      const updated = await tx.meetingRecording.updateMany({
        where: { id, fileKey: null, status: { in: ['starting', 'recording', 'stopping'] } },
        data: { status: 'failed', error },
      });
      if (updated.count) await this.usage.releaseStorage(tx, 'recording:' + id);
    });
  }

  async recording(id: string, captureOnly = false) {
    const lease = new Date(Date.now() + 20 * 60_000);
    const claimed = await this.prisma.meetingRecording.updateMany({
      where: {
        status: { in: ['starting', 'recording', 'stopping', 'transcribing'] },
        id,
        ...(captureOnly ? { status: { in: ['starting', 'stopping'] }, nextAttemptAt: { lte: new Date() } } : {}),
        OR: [
          { processingUntil: null },
          { processingUntil: { lt: new Date() } },
        ],
      },
      data: { processingUntil: lease },
    });
    if (!claimed.count) return;
    const row = await this.prisma.meetingRecording.findUniqueOrThrow({
      where: { id },
      include: {
        meeting: { include: { workspace: { select: { deletedAt: true } } } },
      },
    });
    let providerFailed = false;
    let speechUsageId: string | undefined;
    let speechAmount: UsageAmount | undefined;
    let dispatched = false;
    let retryDelay = 0;
    try {
      const room = row.meeting.roomName;
      if (row.meeting.workspace?.deletedAt && row.status === 'transcribing')
        return;
      const recordings = row.fileKey
        ? []
        : await this.calls.request<CallRecording[]>(room, '/recordings');
      // Recover a lost start response by segment ID. Never start a second capture
      // when the first one has already been accepted.
      let egress = recordings.find(entry => row.egressId
        ? entry.id === row.egressId
        : entry.recordingId === id);
      const startupExpired = row.status === 'starting' &&
        Date.now() - row.createdAt.getTime() >= 60_000;
      const failEmpty = (message: string) =>
        this.failEmptyRecording(id, row.meeting.workspaceId, message);
      if (!egress && !row.egressId && !row.fileKey) {
        if (row.status === 'stopping' || row.meeting.status !== 'live')
          return await failEmpty('Запись остановлена до начала.');
        if (row.status === 'starting') {
          if (startupExpired)
            return await failEmpty('Не удалось начать запись за минуту. Попробуйте ещё раз.');
          const people = await this.calls.request<{ tracks: unknown[] }[]>(room, '/participants');
          // A muted track can already be subscribed to by the room recorder.
          if (!people.some(p => p.tracks.length > 0))
            return await failEmpty('Нет звука и видео. Включите микрофон, камеру или демонстрацию экрана и начните запись снова.');
          const current = await this.prisma.meetingRecording.findUniqueOrThrow({ where: { id }, select: { status: true } });
          if (current.status !== 'starting') return;
          egress = await this.calls.request<CallRecording>(
            room, '/recordings', 'POST', { recordingId: id },
          );
        }
      }
      if (egress && !row.egressId) {
        row.egressId = egress.id;
        await this.prisma.meetingRecording.update({
          where: { id },
          data: { egressId: egress.id },
        });
      }
      if (row.status === 'starting' && (row.meeting.status !== 'live' ||
        (startupExpired && egress?.status === 0))) {
        row.status = 'stopping';
        row.stopRequestedAt = new Date();
        await this.prisma.meetingRecording.updateMany({
          where: { id, status: 'starting' },
          data: { status: 'stopping', stopRequestedAt: row.stopRequestedAt },
        });
      }
      if (row.status === 'stopping' && row.egressId &&
          (!egress || egress.status === 0 || egress.status === 1)) {
        const stopped = await this.calls.request<CallRecording[]>(
          room, '/recordings/stop', 'POST', { egressId: row.egressId },
        );
        egress = stopped.find(entry => entry.id === row.egressId);
      }
      if (!egress && !row.fileKey) throw new Error('Recording was not found');
      if (egress && [4, 5].includes(egress.status)) {
        // An aborted job can report a target filename with zero bytes.
        if (egress.files?.some(file => Number(file.size) > 0))
          throw new Error('Recording failed with partial output');
        return await failEmpty(egress.status === 5
          ? 'Запись не началась. Проверьте микрофон, камеру или демонстрацию экрана и повторите попытку.'
          : 'Не удалось сохранить запись. Попробуйте записать новый фрагмент.');
      }
      if (egress?.status === 1 && row.status === 'starting') {
        await this.prisma.meetingRecording.updateMany({
          where: { id, status: 'starting' },
          data: { status: 'recording' },
        });
      }
      const key =
        row.fileKey ||
        (egress && [3, 6].includes(egress.status) ? egress.files?.[0]?.filename : undefined);
      if (egress && [3, 6].includes(egress.status) && !key)
        return await failEmpty('Запись завершилась без файла. Начните новый фрагмент.');
      if (egress?.status === 2 && row.status !== 'stopping') {
        await this.prisma.meetingRecording.updateMany({
          where: { id, status: { in: ['starting', 'recording'] } },
          data: { status: 'stopping', stopRequestedAt: new Date() },
        });
        return;
      }
      if (
        row.status === 'stopping' &&
        !key &&
        row.stopRequestedAt &&
        Date.now() - row.stopRequestedAt.getTime() > 5 * 60_000
      ) {
        await this.prisma.meetingRecording.update({
          where: { id },
          data: {
            status: 'failed',
            error:
              'Сохранение записи затянулось. Повторите обработку; новый фрагмент можно начать после завершения предыдущего.',
          },
        });
        return;
      }
      if (key) {
        let info: RecordingInfo | undefined;
        if (row.sizeBytes === null || row.durationSeconds === null || !row.speechTaskId) {
          info = await this.calls.request<RecordingInfo>(room, '/recordings/info', 'POST', { key });
          await this.saveRecordingInfo(row.id, row.meeting.workspaceId, key, info);
        }
        await this.prisma.meetingRecording.update({
          where: { id },
          data: { fileKey: key, status: 'transcribing', error: null, attempts: 0 },
        });
        if (row.status !== 'transcribing' || row.meeting.workspace?.deletedAt)
          return;
        if ((info?.sizeBytes ?? Number(row.sizeBytes)) > 2_000_000_000)
          throw new Error('Recording exceeds recognition download limit');
        if (!row.speechTaskId) {
          // A worker can stop after sending the audio but before saving the task ID.
          if (row.speechUsageId && await this.prisma.usageEntry.findFirst({
            where: { id: row.speechUsageId, status: { not: 'RELEASED' } }, select: { id: true },
          })) {
            dispatched = true;
            throw new Error('Unconfirmed recognition request');
          }
          const provider = row.uploadId ? 'salute' : info!.provider;
          const amount = this.usage.speechAmount(info!.audioSeconds, provider);
          speechAmount = amount;
          speechUsageId = await this.prisma.$transaction(async tx => {
            const reservation = await this.usage.reserve({ workspaceId: row.meeting.workspaceId,
              departmentId: row.meeting.departmentId, actorId: row.meeting.organizerId, source: 'speech' }, amount, provider, tx);
            await tx.meetingRecording.update({
              where: { id, processingUntil: lease, speechTaskId: null },
              data: { speechUsageId: reservation.id },
            });
            return reservation.id;
          });
          // Salute uploads first. Only the subsequent start can trigger a charge.
          dispatched = provider !== 'salute' || Boolean(row.uploadId);
        }
        const result = await this.calls.request<{
          uploadId?: string;
          taskId?: string;
          text?: string;
          failed?: boolean;
        }>(room, '/recordings/transcribe', 'POST', {
          key,
          uploadId: row.uploadId,
          taskId: row.speechTaskId,
          ...(speechAmount ? { maxAudioSeconds: speechAmount.audioSeconds, expectedProvider: row.uploadId ? 'salute' : info!.provider } : {}),
        });
        providerFailed = Boolean(result.failed || result.text === '');
        if (providerFailed)
          throw new Error('Сервис распознавания не вернул текст записи.');
        const accepted = Boolean(result.taskId || result.text);
        if (!row.speechTaskId && !accepted && !result.uploadId)
          throw new Error('Missing recognition task ID');
        await this.prisma.$transaction(async tx => {
          if (speechUsageId)
            await this.usage.settle(speechUsageId, accepted ? speechAmount! : null, accepted ? 'CONFIRMED' : 'RELEASED', tx);
          await tx.meetingRecording.update({
            where: { id, processingUntil: lease },
            data: {
              uploadId: result.uploadId || row.uploadId,
              speechTaskId: result.taskId || row.speechTaskId,
              ...(speechUsageId && !accepted ? { speechUsageId: null } : {}),
              ...(result.text !== undefined
                ? { transcript: result.text, status: 'ready' }
                : {}),
              error: null,
              attempts: 0,
            },
          });
        });
        speechUsageId = undefined;
        dispatched = false;
        if (result.text !== undefined)
          await this.queueTranscript(row.meetingId);
      }
      if (egress && !key && (row.attempts || row.error)) {
        await this.prisma.meetingRecording.updateMany({
          where: { id, status: { in: ['starting', 'recording', 'stopping'] } },
          data: { attempts: 0, error: null },
        });
      }
    } catch (error) {
      if (speechUsageId) await this.usage.settle(speechUsageId, null, dispatched && !providerFailed ? 'UNKNOWN' : 'RELEASED');
      const body = error instanceof HttpException ? error.getResponse() : null;
      const quota = body && typeof body === 'object' && 'code' in body && ['USAGE_LIMIT_REACHED', 'SUBSCRIPTION_EXPIRED'].includes(String(body.code));
      const attempts = row.attempts + 1;
      retryDelay = row.status === 'transcribing'
        ? Math.min(15 * 60_000, 30_000 * 2 ** row.attempts)
        : Math.min(30_000, 2_000 * 2 ** row.attempts);
      await this.prisma.meetingRecording.updateMany({
        where: { id, processingUntil: lease, status: { not: 'ready' } },
        data: {
          attempts,
          ...(quota || attempts >= 6 || dispatched || providerFailed ? { status: 'failed' } : {}),
          ...(providerFailed ? { speechTaskId: null } : {}),
          ...(speechUsageId && !dispatched ? { speechUsageId: null } : {}),
          error: quota && 'message' in body ? String(body.message) :
            providerFailed ? 'Запись сохранена. Не удалось распознать речь.' :
            dispatched ? 'Запись сохранена. Запуск расшифровки не подтверждён. Повторите обработку вручную.' :
            'Не удалось обработать запись. Проверьте настройки LiveKit, хранилища и сервиса распознавания.',
        },
      });
    } finally {
      const delay = retryDelay || (row.status === 'transcribing' ? 30_000 : 2_000);
      const [current] = await this.prisma.meetingRecording.updateManyAndReturn({
        where: { id, processingUntil: lease },
        data: {
          processingUntil: null,
          nextAttemptAt: new Date(Date.now() + delay),
        },
        select: { status: true },
      });
      // A stop may have arrived while a start request was in flight.
      if (current && ['starting', 'stopping'].includes(current.status))
        await this.enqueueCapture(id, delay);
    }
  }

  private async saveRecordingInfo(id: string, workspaceId: string, key: string, info: RecordingInfo) {
    if (!Number.isSafeInteger(info.sizeBytes) || info.sizeBytes <= 0 || !Number.isSafeInteger(info.audioSeconds) || info.audioSeconds <= 0)
      throw new Error('Invalid recording metadata');
    await this.prisma.$transaction(async tx => {
      await this.usage.lockStorage(tx, workspaceId);
      await tx.meetingRecording.update({ where: { id }, data: { fileKey: key, sizeBytes: BigInt(info.sizeBytes), durationSeconds: info.audioSeconds } });
      await this.usage.releaseStorage(tx, 'recording:' + id);
    });
  }

  async inspect(id: string) {
    const row = await this.prisma.meetingRecording.findUnique({ where: { id }, include: { meeting: true } });
    if (!row?.fileKey || row.sizeBytes !== null) return;
    const info = await this.calls.request<RecordingInfo>(row.meeting.roomName, '/recordings/info', 'POST', { key: row.fileKey });
    await this.saveRecordingInfo(id, row.meeting.workspaceId, row.fileKey, info);
  }

  async revokeRemovedParticipants() {
    let cursor: string | undefined;
    while (!this.closing) {
      const meetings = await this.prisma.meeting.findMany({
        where: {
          status: 'live',
          roomClosed: false,
          ...(cursor ? { id: { gt: cursor } } : {}),
          OR: [
            { participants: { some: { removed: true } } },
            { guests: { some: { removed: true } } },
          ],
        },
        select: {
          id: true,
          roomName: true,
          participants: { where: { removed: true }, select: { userId: true } },
          guests: { where: { removed: true }, select: { id: true } },
        },
        take: 50,
        orderBy: { id: 'asc' },
      });
      for (const meeting of meetings) {
        try {
          const connected = await this.calls.request<{ identity: string }[]>(
            meeting.roomName,
            '/participants',
          );
          const revoked = new Set([
            ...meeting.participants.map((p) => p.userId),
            ...meeting.guests.map((p) => p.id),
          ]);
          for (const person of connected)
            if (revoked.has(person.identity))
              await this.calls.request(
                meeting.roomName,
                '/participant',
                'POST',
                {
                  identity: person.identity,
                  action: 'remove',
                  screenShare: false,
                },
              );
        } catch {
          this.logger.warn('Meeting participant removal will retry');
        }
      }
      if (meetings.length < 50) break;
      cursor = meetings.at(-1)!.id;
    }
  }

  private async queueTranscript(id: string) {
    const scope = await this.prisma.meeting.findUnique({
      where: { id },
      select: { workspaceId: true, workspace: { select: { deletedAt: true } } },
    });
    if (!scope || scope.workspace?.deletedAt) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'team:' + scope.workspaceId,
      );
      const m = await tx.meeting.findUniqueOrThrow({
        where: { id },
        include: {
          recordings: { orderBy: { createdAt: 'asc' } },
          workspace: { select: { deletedAt: true } },
        },
      });
      if (
        m.workspace?.deletedAt ||
        m.publishedAt ||
        m.transcriptSource === 'manual' ||
        m.status !== 'completed' ||
        m.recordings.some((r) => !['ready', 'failed'].includes(r.status))
      )
        return;
      const text = m.recordings
        .filter((r) => r.transcript)
        .map((r) => r.transcript)
        .join('\n\n');
      if (!text || m.transcript === text) return;
      if (text.length > 250000) {
        await tx.meeting.update({
          where: { id },
          data: {
            analysisStatus: 'failed',
            analysisError:
              'Общий объём расшифровки превышает 250 000 символов. Сократите и загрузите её вручную.',
          },
        });
        return;
      }
      await tx.meeting.update({
        where: { id },
        data: {
          transcript: text,
          analysisStatus: 'queued',
          analysisRevision: { increment: 1 },
          analysisError: null,
        },
      });
    });
  }

  async analyze(id: string) {
    const now = new Date(),
      lease = new Date(Date.now() + 30 * 60_000);
    const claim = await this.prisma.meeting.updateMany({
      where: {
        id,
        workspace: { deletedAt: null },
        publishedAt: null,
        analysisStatus: { in: ['queued', 'processing'] },
        OR: [{ processingUntil: null }, { processingUntil: { lt: now } }],
      },
      data: { analysisStatus: 'processing', processingUntil: lease },
    });
    if (!claim.count) return;
    const m = await this.prisma.meeting.findUniqueOrThrow({
      where: { id },
      include: {
        department: true,
        workspace: { select: { ownerId: true, deletedAt: true } },
      },
    });
    const where = {
      id,
      workspace: { deletedAt: null },
      analysisRevision: m.analysisRevision,
      publishedAt: null,
      processingUntil: lease,
    };
    try {
      if (m.workspace.deletedAt) return;
      const active = await this.prisma.subscription.count({
        where: { userId: m.workspace.ownerId, activeUntil: { gt: new Date() } },
      });
      if (!active) {
        await this.prisma.meeting.updateMany({
          where,
          data: {
            analysisStatus: 'queued',
            processingUntil: new Date(Date.now() + 3600000),
          },
        });
        return;
      }
      const analyzePart = async (context: unknown) => {
        const nextLease = new Date(Date.now() + 30 * 60_000);
        const renewed = await this.prisma.meeting.updateMany({
          where,
          data: { processingUntil: nextLease },
        });
        if (!renewed.count) throw new Error('Analysis was replaced');
        where.processingUntil = nextLease;
        return this.ai.analyzeMeeting(context, { workspaceId: m.workspaceId, departmentId: m.departmentId, actorId: m.organizerId, source: 'protocol' });
      };
      const employees = await this.prisma.user.findMany({
        where: {
          OR: [
            { id: m.workspace.ownerId },
            { departments: { some: { departmentId: m.departmentId } } },
          ],
        },
        select: { id: true, name: true },
      });
      const context = {
        meeting: {
          title: m.title,
          date: m.startedAt || m.startsAt,
          timeZone: 'Europe/Moscow',
          objective: m.objective,
          agenda: m.agenda,
          department: m.department.name,
          organizerId: m.organizerId,
        },
        employees,
      };
      const parts: MeetingAnalysis[] = [];
      for (let start = 0; start < m.transcript.length; start += 20000)
        parts.push(
          await analyzePart({
            ...context,
            transcript: m.transcript.slice(start, start + 20000),
            part: parts.length + 1,
          }),
        );
      if (!parts.length) throw new Error('Empty transcript');
      let result = parts[0];
      for (let i = 1; i < parts.length; i++)
        result = await analyzePart({
          ...context,
          combineChronologicalParts: [result, parts[i]],
        });
      const validIds = new Set(employees.map((p) => p.id));
      result.tasks = result.tasks.map((t) => ({
        ...t,
        assigneeIds: t.assigneeIds.filter((id) => validIds.has(id)),
      }));
      await this.prisma.meeting.updateMany({
        where,
        data: {
          analysis: result as unknown as Prisma.InputJsonValue,
          analysisStatus: 'draft',
          analysisError: null,
          processingUntil: null,
        },
      });
    } catch {
      await this.prisma.meeting.updateMany({
        where,
        data: {
          analysisStatus: 'failed',
          analysisError:
            'Не удалось составить протокол. Расшифровка сохранена; повторите обработку.',
          processingUntil: null,
        },
      });
    }
  }

  async onModuleDestroy() {
    this.closing = true;
    await this.worker?.close();
    await this.backgroundWorker?.close();
    await this.backgroundQueue?.close();
    await this.queue?.close();
    this.producer?.disconnect();
    this.consumer?.disconnect();
  }
}
