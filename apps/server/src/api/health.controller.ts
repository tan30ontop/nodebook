import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { HealthResponse } from '@bok/contracts';
import { prisma } from '../domain/db/prisma';
import { probe } from '../domain/rag/embed';
import { lexicalSize } from '../domain/rag/retrieve';

/**
 * 容器/编排器探活端点。
 *
 * 只查库能不能连——「服务活着」与「模型可用」是两件事，
 * 拿模型做 15s 一次的探针会持续占 CPU。
 *
 * 免登录：compose 的 healthcheck 带不了 cookie，若被拦则恒 401、容器永远 unhealthy。
 * 对外信息只有计数与能力状态，不含业务内容。
 */
@Controller('api/health')
export class HealthController {
  @Get()
  async health(@Res({ passthrough: true }) res: Response): Promise<HealthResponse> {
    const startedAt = Date.now();
    try {
      const [books, documents, chunks] = await Promise.all([
        prisma.book.count(),
        prisma.document.count(),
        prisma.chunk.count(),
      ]);
      const emb = probe();
      return {
        status: 'ok',
        db: { reachable: true, books, documents, chunks },
        uptimeSec: Math.round(process.uptime()),
        ms: Date.now() - startedAt,
        embeddingReady: emb.available,
      };
    } catch (err) {
      res.status(503);
      return {
        status: 'degraded',
        db: { reachable: false },
        uptimeSec: Math.round(process.uptime()),
        ms: Date.now() - startedAt,
        embeddingReady: false,
      };
    }
  }
}

/** 诊断：检索能力与索引规模 */
@Controller('api/health/capabilities')
export class CapabilitiesController {
  @Get()
  capabilities() {
    const emb = probe();
    return {
      embedding: emb.available
        ? { available: true, dim: emb.dim }
        : { available: false, reason: emb.reason },
      lexical: { available: true, indexedChunks: lexicalSize() },
      /** 断网部署时可据此判断该走哪条通道 */
      recommendedMode: emb.available ? 'hybrid' : 'lexical',
    };
  }
}
