import { Controller, Post, Body, BadRequestException, UseGuards, Res, Logger } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import { SearchService } from './search.service.js';
import { SearchSemanticDto } from './dto/search-semantic.dto.js';

const AskSchema = z.object({ question: z.string().trim().min(3).max(500) });

@Controller('api/memoires')
export class SearchController {
  private readonly logger = new Logger(SearchController.name);

  constructor(private readonly searchService: SearchService) {}

  private parseQuestion(body: unknown): string {
    const parsed = AskSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Question invalide');
    }
    return parsed.data.question;
  }

  @Post('search-semantic')
  async searchSemantic(@Body() body: SearchSemanticDto) {
    return this.searchService.searchSemantic(body.query);
  }

  /** Réponse complète en un bloc (tests, repli). */
  @Post('ask')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } }) // 10 questions / minute / IP
  async ask(@Body() body: unknown) {
    return this.searchService.ask(this.parseQuestion(body));
  }

  /**
   * Réponse en flux (Server-Sent Events) : événements `sources`, puis `token` (×N), puis `done`.
   * En cas d'échec en cours de route : événement `error`.
   */
  @Post('ask/stream')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async askStream(@Body() body: unknown, @Res() res: Response) {
    // Validation AVANT d'ouvrir le flux : une erreur 400 reste une vraie réponse HTTP
    const question = this.parseQuestion(body);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // évite la mise en tampon derrière nginx
    res.flushHeaders();

    // Si le client ferme l'onglet ou clique sur « Arrêter », on annule l'appel à Gemini
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });

    const send = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      for await (const ev of this.searchService.askStream(question, abort.signal)) {
        if (ev.type === 'sources') send('sources', ev.sources);
        else if (ev.type === 'token') send('token', { text: ev.text });
        else send('done', {});
      }
    } catch (e: any) {
      if (!abort.signal.aborted) {
        this.logger.warn(`Streaming failed: ${e?.message}`);
        send('error', { message: 'La rédaction de la réponse a échoué.' });
      }
    } finally {
      res.end();
    }
  }
}