import { Injectable, Logger, InternalServerErrorException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { GoogleAiService, type RagSource } from './google-ai.service.js';

export interface SemanticRow {
  id: string;
  titre: string;
  resume: string;
  anneeSoutenance: number;
  auteurNom: string;
  auteurPrenom: string;
  typeDiplome: string;
  similarity: number;
}

export interface AskSourceDto {
  id: string;
  titre: string;
  pertinence: number; // similarité cosinus × 100
  extrait: string;
}

/** Événements produits par askStream, sérialisés en SSE par le controller. */
export type AskEvent =
  | { type: 'sources'; sources: AskSourceDto[] }
  | { type: 'token'; text: string }
  | { type: 'done' };

export const NO_RESULT_MESSAGE =
  "Je n'ai trouvé aucun mémoire pertinent dans le catalogue pour répondre à cette question.";

@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);

  constructor(
    private prisma: PrismaService,
    private aiService: GoogleAiService,
  ) {}

  /** Résultats bruts triés par similarité, sans seuil ni filtrage. */
  async retrieve(queryText: string, limit = 30): Promise<SemanticRow[]> {
    const embedding = await this.aiService.generateEmbedding(queryText, 'RETRIEVAL_QUERY');
    if (!embedding.length) {
      throw new InternalServerErrorException("L'embedding n'a pas pu être généré.");
    }
    const embeddingString = `[${embedding.join(',')}]`;

    return this.prisma.$queryRawUnsafe<SemanticRow[]>(
      `
      SELECT m.id, m.titre, m.resume, m."annee_soutenance" as "anneeSoutenance",
             m."auteur_nom" as "auteurNom", m."auteur_prenom" as "auteurPrenom",
             m."type_diplome" as "typeDiplome",
             1 - (m.embedding <=> $1::vector) as similarity
      FROM memoires m
      WHERE m.statut = 'VALIDE' AND m.embedding IS NOT NULL
      ORDER BY m.embedding <=> $1::vector
      LIMIT $2;
    `,
      embeddingString,
      limit,
    );
  }

  /** Règle de pertinence unique : recherche et assistant ne peuvent plus se contredire. */
  private selectRelevant(rows: SemanticRow[], limit: number): SemanticRow[] {
    const floor = Number(process.env.SEMANTIC_MIN_SIMILARITY ?? 0.66);
    const maxGap = Number(process.env.SEMANTIC_MAX_GAP ?? 0.07);
    const best = rows[0]?.similarity ?? 0;
    this.logger.debug(`meilleur score=${best.toFixed(3)} seuil=${floor} écart=${maxGap}`);

    if (best < floor) return [];
    return rows.filter((r) => r.similarity >= best - maxGap).slice(0, limit);
  }

  async searchSemantic(queryText: string) {
    if (!queryText) return [];
    try {
      const rows = await this.retrieve(queryText);
      return this.selectRelevant(rows, 10);
    } catch (error: any) {
      this.logger.error(`Semantic search failed: ${error?.message}`, error?.stack);
      throw new InternalServerErrorException(error?.message || 'Semantic search failed');
    }
  }

  /** Étape « R » du RAG : retrouve les mémoires pertinentes et prépare les sources affichables. */
  private async prepareAsk(question: string) {
    let candidates: SemanticRow[];
    try {
      candidates = await this.retrieve(question);
    } catch (error: any) {
      this.logger.error(`Retrieval failed: ${error?.message}`, error?.stack);
      throw new InternalServerErrorException(error?.message || 'Retrieval failed');
    }

    const rows = this.selectRelevant(candidates, 5);
    const sources: AskSourceDto[] = rows.map((r) => ({
      id: r.id,
      titre: r.titre,
      pertinence: Math.round(r.similarity * 100),
      extrait: r.resume.slice(0, 200),
    }));
    return { rows, sources };
  }

  private toRagSources(rows: SemanticRow[]): RagSource[] {
    return rows.map((r) => ({
      titre: r.titre,
      resume: r.resume,
      auteur: `${r.auteurPrenom} ${r.auteurNom}`,
      annee: r.anneeSoutenance,
    }));
  }

  /** Version non streamée : conservée pour les tests (curl, Postman) et comme repli. */
  async ask(question: string) {
    const { rows, sources } = await this.prepareAsk(question);

    if (rows.length === 0) {
      return { answer: NO_RESULT_MESSAGE, sources: [] };
    }

    let answer: string | null = null;
    try {
      answer = await this.aiService.answerFromSources(question, this.toRagSources(rows));
    } catch (e: any) {
      this.logger.warn(`RAG generation failed: ${e?.message}`); // on renvoie au moins les sources
    }
    return { answer: answer || null, sources };
  }

  /**
   * Version streamée : émet d'abord les sources, puis le texte morceau par morceau.
   * Les erreurs de génération sont propagées : le controller les transforme en événement « error ».
   */
  async *askStream(question: string, signal?: AbortSignal): AsyncGenerator<AskEvent> {
    const { rows, sources } = await this.prepareAsk(question);
    yield { type: 'sources', sources };

    if (rows.length === 0) {
      yield { type: 'token', text: NO_RESULT_MESSAGE }; // garde-fou : aucun appel au LLM
      yield { type: 'done' };
      return;
    }

    for await (const text of this.aiService.streamAnswerFromSources(question, this.toRagSources(rows), signal)) {
      yield { type: 'token', text };
    }
    yield { type: 'done' };
  }
}