import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TaskStorageService } from './task-storage.js';

const identifier = z.string().min(1).max(160);
const days = z.number().int().min(1).max(3650);
export function registerTaskStorageRoutes(app: FastifyInstance, storage: TaskStorageService) {
  app.get('/api/task-storage', async (req) => {
    const { cursor, limit } = z.object({
      cursor: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      limit: z.coerce.number().int().min(1).max(50).default(25),
    }).strict().parse(req.query);
    return storage.list(cursor, limit);
  });
  app.put('/api/task-storage/settings', async (req) =>
    storage.updateSettings(z.object({
      autoCompress: z.boolean(), compressAfterDays: days,
      autoDelete: z.boolean(), deleteAfterDays: days,
    }).strict().parse(req.body)),
  );
  app.put('/api/tasks/:id/reasoning-protection', async (req) => {
    const { id } = z.object({ id: identifier }).parse(req.params);
    const { protected: keep } = z.object({ protected: z.boolean() }).strict().parse(req.body);
    return storage.protect(id, keep);
  });
  app.post('/api/task-storage/cleanup', async (req) => {
    const { ids, action } = z.object({
      ids: z.array(identifier).min(1).max(20),
      action: z.enum(['compress', 'delete']),
    }).strict().parse(req.body);
    return storage.apply(ids, action);
  });
}
