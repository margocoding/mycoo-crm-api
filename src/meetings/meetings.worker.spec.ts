import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { usageFixture } from '../../test/usage.fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { MeetingsWorker } from './meetings.worker.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import type { CallsClient } from './calls.client.js';
import type { GigachatService } from '../gigachat/gigachat.service.js';
import type { ConfigService } from '@nestjs/config';

function fixture(status = 'completed') {
  const meeting: any = {
    id: 'm1',
    workspaceId: 'company',
    departmentId: 'department',
    organizerId: 'owner',
    roomName: 'meeting_one',
    status,
    transcript: '',
    transcriptSource: 'recording',
    publishedAt: null,
    analysisStatus: 'none',
  };
  const recording: any = {
    id: 'r1',
    meetingId: 'm1',
    status: 'transcribing',
    createdAt: new Date(),
    fileKey: 'meetings/meeting_one/recording.mp4',
    processingUntil: null,
    attempts: 0,
    uploadId: null,
    speechTaskId: null,
    transcript: null,
    sizeBytes: 1000n,
    durationSeconds: 60,
  };
  const db: any = {
    usageEntry: { findFirst: vi.fn() },
    meetingRecording: {
      updateMany: vi.fn(async ({ where, data }) => {
        if (typeof where.status === 'string' && where.status !== recording.status)
          return { count: 0 };
        if (where.status?.in && !where.status.in.includes(recording.status))
          return { count: 0 };
        if (
          where.OR &&
          recording.processingUntil &&
          recording.processingUntil > new Date()
        )
          return { count: 0 };
        Object.assign(recording, data);
        return { count: 1 };
      }),
      updateManyAndReturn: vi.fn(async ({ where, data }) => {
        if (where.processingUntil !== recording.processingUntil) return [];
        Object.assign(recording, data);
        return [{ status: recording.status }];
      }),
      update: vi.fn(async ({ data }) => {
        Object.assign(recording, data);
        return recording;
      }),
      findUniqueOrThrow: vi.fn(async () => ({
        ...recording,
        meeting: { ...meeting },
      })),
    },
    $executeRawUnsafe: vi.fn(),
    meeting: {
      findUnique: vi.fn(async () => ({ workspaceId: 'company' })),
      findUniqueOrThrow: vi.fn(async () => ({
        ...meeting,
        recordings: [{ ...recording }],
      })),
      findMany: vi.fn(async ({ where }) =>
        where.status === 'completed' ? [{ id: 'm1' }] : [],
      ),
      update: vi.fn(async ({ data }) => {
        Object.assign(meeting, data);
        return meeting;
      }),
    },
  };
  db.$transaction = async (fn: any) => fn(db);
  const calls = { configured: false, request: vi.fn() };
  const usage = usageFixture();
  const make = () =>
    new MeetingsWorker(
      db as PrismaService,
      calls as unknown as CallsClient,
      {} as GigachatService,
      {} as ConfigService,
      usage,
    );
  return { meeting, recording, db, calls, usage, make };
}
describe('Meeting processing recovery', () => {
  function startup() {
    const f = fixture('live');
    Object.assign(f.recording, { status: 'starting', fileKey: null, egressId: null });
    const worker = f.make();
    const wake = vi.spyOn(worker, 'enqueueCapture').mockResolvedValue(undefined);
    return { ...f, worker, wake };
  }

  it('does not launch Egress or keep reserved space in a room with no published tracks', async () => {
    const f = startup();
    f.calls.request.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { tracks: [] }, { tracks: [] },
    ]);
    await f.worker.recording('r1', true);
    expect(f.calls.request.mock.calls.map(c => c[1])).toEqual(['/recordings', '/participants']);
    expect(f.recording.status).toBe('failed');
    expect(f.recording.error).toContain('микрофон');
    expect(f.usage.releaseStorage).toHaveBeenCalledWith(f.db, 'recording:r1');
    expect(f.wake).not.toHaveBeenCalled();
  });

  it.each([true, false])('starts on another participant’s track (muted=%s) and polls the same capture until active', async (muted) => {
    const f = startup();
    f.calls.request.mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tracks: [] }, { tracks: [{ muted }] }])
      .mockResolvedValueOnce({ id: 'EG_one', status: 0 })
      .mockResolvedValueOnce([{ id: 'EG_one', status: 1 }]);
    await f.worker.recording('r1', true);
    expect(f.recording).toMatchObject({ status: 'starting', egressId: 'EG_one' });
    expect(f.wake).toHaveBeenCalledWith('r1', 2000);
    await f.worker.recording('r1', true);
    expect(f.recording.status).toBe('recording');
    expect(f.calls.request.mock.calls.filter(c => c[2] === 'POST')).toHaveLength(1);
    expect(f.usage.releaseStorage).not.toHaveBeenCalled();
  });

  it('recovers the exact segment after a lost response and clears the transient error', async () => {
    const f = startup();
    Object.assign(f.recording, { error: 'Timeout', attempts: 2 });
    f.calls.request.mockResolvedValue([
      { id: 'EG_old', recordingId: 'previous', status: 3 },
      { id: 'EG_one', recordingId: 'r1', status: 1 },
    ]);
    await f.worker.recording('r1');
    expect(f.calls.request).toHaveBeenCalledTimes(1);
    expect(f.recording).toMatchObject({ status: 'recording', attempts: 0, error: null, egressId: 'EG_one' });
  });

  it('keeps a stop requested while the start response was in flight', async () => {
    const f = startup();
    f.calls.request.mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ tracks: [{ muted: false }] }])
      .mockImplementationOnce(async () => {
        f.recording.status = 'stopping';
        return { id: 'EG_one', status: 1 };
      });
    await f.worker.recording('r1');
    expect(f.recording).toMatchObject({ status: 'stopping', egressId: 'EG_one' });
    expect(f.wake).toHaveBeenCalledWith('r1', 2000);
  });

  it('bounds startup and releases a confirmed abort even with a placeholder filename', async () => {
    const f = startup();
    Object.assign(f.recording, { createdAt: new Date(Date.now() - 61_000), egressId: 'EG_one' });
    f.calls.request.mockResolvedValueOnce([{ id: 'EG_one', status: 0 }])
      .mockResolvedValueOnce([{ id: 'EG_one', status: 5, files: [{ filename: 'target.mp4', size: '0' }] }]);
    await f.worker.recording('r1');
    expect(f.calls.request).toHaveBeenCalledWith('meeting_one', '/recordings/stop', 'POST', { egressId: 'EG_one' });
    expect(f.recording.status).toBe('failed');
    expect(f.usage.releaseStorage).toHaveBeenCalledOnce();
    expect(f.wake).not.toHaveBeenCalled();
  });

  it('does not waste retries on a confirmed abort or wake a finished segment', async () => {
    const f = startup();
    Object.assign(f.recording, { status: 'stopping', egressId: 'EG_one' });
    f.calls.request.mockResolvedValue([{ id: 'EG_one', status: 5, files: [] }]);
    await f.worker.recording('r1', true);
    await f.worker.recording('r1', true);
    expect(f.calls.request).toHaveBeenCalledOnce();
    expect(f.recording.status).toBe('failed');
    expect(f.usage.releaseStorage).toHaveBeenCalledOnce();
    expect(f.wake).not.toHaveBeenCalled();
  });

  it('keeps the reservation when a known job temporarily disappears', async () => {
    const f = startup();
    f.recording.egressId = 'EG_one';
    f.calls.request.mockResolvedValue([]);
    await f.worker.recording('r1');
    expect(f.calls.request).toHaveBeenCalledOnce();
    expect(f.usage.releaseStorage).not.toHaveBeenCalled();
    expect(f.wake).toHaveBeenCalledWith('r1', 2000);
  });

  it('does not contact recognition when the shared AI budget is exhausted', async () => {
    const f = fixture();
    f.calls.request.mockResolvedValue({ sizeBytes: 1000, audioSeconds: 60, provider: 'yandex' });
    vi.mocked(f.usage.reserve).mockRejectedValue(new HttpException({ code: 'USAGE_LIMIT_REACHED', message: 'Лимит бюджета.' }, 403));
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.error).toBe('Лимит бюджета.');
    expect(f.calls.request.mock.calls.map(c => c[1])).toEqual(['/recordings/info']);
  });
  it('does not reserve recognition funds for a legacy file beyond the download ceiling', async () => {
    const f = fixture();
    f.calls.request.mockResolvedValue({ sizeBytes: 2_100_000_000, audioSeconds: 60, provider: 'yandex' });
    await f.make().recording('r1');
    expect(f.usage.reserve).not.toHaveBeenCalled();
    expect(f.calls.request.mock.calls.map(c => c[1])).toEqual(['/recordings/info']);
    expect(f.recording.sizeBytes).toBe(2_100_000_000n);
  });
  it('saves a stopped fragment before recognition so the scan can start the next one', async () => {
    const f = fixture('live');
    Object.assign(f.recording, {
      status: 'stopping',
      fileKey: null,
      egressId: 'EG_one',
      stopRequestedAt: new Date(),
    });
    const completed = [
      {
        id: 'EG_one',
        status: 3,
        files: [{ filename: 'meetings/meeting_one/segment_r1.mp4' }],
      },
    ];
    f.calls.request.mockImplementation(async (_room, path) => path === '/recordings/info'
      ? { sizeBytes: 1000, audioSeconds: 60, provider: 'salute' }
      : path === '/recordings' ? [{ id: 'EG_one', status: 1 }] : completed);
    await f.make().recording('r1');
    expect(f.recording.status).toBe('transcribing');
    expect(f.calls.request).toHaveBeenCalledWith(
      'meeting_one',
      '/recordings/stop',
      'POST',
      { egressId: 'EG_one' },
    );
    expect(
      f.calls.request.mock.calls.some(
        (call) => call[1] === '/recordings/transcribe',
      ),
    ).toBe(false);
  });
  it('does not attach a stopped-before-start fragment to another recording', async () => {
    const f = fixture('live');
    Object.assign(f.recording, {
      status: 'stopping',
      fileKey: null,
      egressId: null,
      stopRequestedAt: new Date(),
    });
    f.calls.request.mockResolvedValue([
      { id: 'EG_other', status: 3, files: [{ filename: 'other.mp4' }] },
    ]);
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.fileKey).toBeNull();
    expect(f.calls.request).toHaveBeenCalledTimes(1);
  });
  it('bounds a stuck stopping state and keeps its Egress ID for recovery', async () => {
    const f = fixture('live');
    Object.assign(f.recording, {
      status: 'stopping',
      fileKey: null,
      egressId: 'EG_one',
      stopRequestedAt: new Date(Date.now() - 6 * 60_000),
    });
    f.calls.request.mockResolvedValue([{ id: 'EG_one', status: 2, files: [] }]);
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.egressId).toBe('EG_one');
    expect(f.recording.error).toContain('Сохранение записи затянулось');
  });
  it('does not claim capture forever when completed Egress has no file', async () => {
    const f = fixture('live');
    Object.assign(f.recording, {
      status: 'recording',
      fileKey: null,
      egressId: 'EG_one',
      attempts: 5,
    });
    f.calls.request.mockResolvedValue([{ id: 'EG_one', status: 3, files: [] }]);
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.fileKey).toBeNull();
  });
  it('disconnects removed members that are actually in the room, retaining everyone else', async () => {
    const f = fixture('live');
    f.db.meeting.findMany.mockResolvedValue([
      {
        id: 'm1',
        roomName: 'meeting_one',
        participants: [{ userId: 'removed' }],
        guests: [],
      },
    ]);
    f.calls.request.mockResolvedValue([
      { identity: 'removed' },
      { identity: 'active' },
    ]);
    await f.make().revokeRemovedParticipants();
    expect(f.calls.request).toHaveBeenCalledWith(
      'meeting_one',
      '/participant',
      'POST',
      { identity: 'removed', action: 'remove', screenShare: false },
    );
    expect(f.calls.request).toHaveBeenCalledTimes(2);
  });
  it('resumes upload, task and result across worker instances without needing Egress again', async () => {
    const f = fixture();
    const responses = [{ uploadId: 'uploaded' }, { taskId: 'recognition' }, { taskId: 'recognition', text: 'Обсудили план.' }];
    f.calls.request.mockImplementation(async (_room, path) => path === '/recordings/info'
      ? { sizeBytes: 1000, audioSeconds: 60, provider: 'salute' } : responses.shift());
    await f.make().recording('r1');
    expect(f.recording.uploadId).toBe('uploaded');
    await f.make().recording('r1');
    expect(f.recording.speechTaskId).toBe('recognition');
    await f.make().recording('r1');
    expect(f.recording.status).toBe('ready');
    expect(f.meeting.analysisStatus).toBe('queued');
    expect(
      f.calls.request.mock.calls.every(
        (c: any[]) => ['/recordings/info', '/recordings/transcribe'].includes(c[1]),
      ),
    ).toBe(true);
    expect(f.calls.request.mock.calls.filter(c => c[1] === '/recordings/transcribe')[2][3]).toMatchObject({
      uploadId: 'uploaded',
      taskId: 'recognition',
    });
  });
  it('queues a transcript when a meeting ends after the recording has already finished', async () => {
    const f = fixture('live');
    f.calls.request.mockImplementation(async (_room, path) => path === '/recordings/info'
      ? { sizeBytes: 1000, audioSeconds: 60, provider: 'salute' } : { taskId: 'recognized', text: 'Итог' });
    await f.make().recording('r1');
    expect(f.meeting.analysisStatus).toBe('none');
    f.meeting.status = 'completed';
    await f.make().run();
    expect(f.meeting.analysisStatus).toBe('queued');
    expect(f.meeting.transcript).toBe('Итог');
  });
  it('does not overwrite a manually corrected transcript', async () => {
    const f = fixture();
    f.meeting.transcriptSource = 'manual';
    f.meeting.transcript = 'Правка руководителя';
    f.calls.request.mockImplementation(async (_room, path) => path === '/recordings/info'
      ? { sizeBytes: 1000, audioSeconds: 60, provider: 'salute' } : { taskId: 'recognized', text: 'Автоматическая версия' });
    await f.make().recording('r1');
    expect(f.meeting.transcript).toBe('Правка руководителя');
  });
  it('retains provider task IDs after errors and stops after the bounded retry budget', async () => {
    const f = fixture();
    f.recording.attempts = 5;
    f.recording.speechTaskId = 'existing-task';
    f.calls.request.mockRejectedValue(new Error('provider failed'));
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.speechTaskId).toBe('existing-task');
    expect(f.recording.processingUntil).toBeNull();
  });
  it('does not submit recognition while another process holds the recording lease', async () => {
    const f = fixture();
    f.recording.processingUntil = new Date(Date.now() + 60000);
    await f.make().recording('r1');
    expect(f.calls.request).not.toHaveBeenCalled();
  });
  it('does not resubmit a timed-out start on a later queue delivery', async () => {
    const f = fixture();
    f.calls.request.mockImplementation(async (_room, path) => {
      if (path === '/recordings/info')
        return { sizeBytes: 1929611316, audioSeconds: 4918, provider: 'yandex' };
      throw new Error('504');
    });
    await f.make().recording('r1');
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.error).toContain('Запись сохранена');
    expect(f.usage.reserve).toHaveBeenCalledTimes(1);
    expect(f.usage.settle).toHaveBeenCalledWith('usage-reservation', null, 'UNKNOWN');
    expect(f.calls.request.mock.calls.map(c => c[1])).toEqual(['/recordings/info', '/recordings/transcribe']);
  });
  it('stops instead of creating a second reservation after a worker crash', async () => {
    const f = fixture();
    f.recording.speechUsageId = 'previous';
    f.db.usageEntry.findFirst.mockResolvedValue({ id: 'previous' });
    f.calls.request.mockResolvedValue({ sizeBytes: 1000, audioSeconds: 60, provider: 'yandex' });
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.usage.reserve).not.toHaveBeenCalled();
    expect(f.calls.request).toHaveBeenCalledTimes(1);
  });
  it('keeps polling the accepted task across transient errors without another charge', async () => {
    const f = fixture();
    f.calls.request.mockResolvedValueOnce({ sizeBytes: 1000, audioSeconds: 60, provider: 'yandex' })
      .mockResolvedValueOnce({ taskId: 'ongoing' }).mockRejectedValueOnce(new Error('504'))
      .mockResolvedValueOnce({ taskId: 'ongoing', text: 'Текст' });
    for (let i = 0; i < 3; i++) await f.make().recording('r1');
    expect(f.recording.status).toBe('ready');
    expect(f.calls.request.mock.calls[3][3].taskId).toBe('ongoing');
    expect(f.usage.reserve).toHaveBeenCalledTimes(1);
    expect(f.usage.settle).toHaveBeenCalledTimes(1);
  });
  it('allows a new manual submission after a terminal provider failure', async () => {
    const f = fixture();
    f.recording.speechTaskId = 'failed-task';
    f.calls.request.mockResolvedValue({ failed: true });
    await f.make().recording('r1');
    expect(f.recording.status).toBe('failed');
    expect(f.recording.speechTaskId).toBeNull();
    expect(f.usage.reserve).not.toHaveBeenCalled();
  });
});
