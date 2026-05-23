import path from "path";
import type { Pool } from "pg";

import { errorcatching } from "@/base/error";
import { Eventable } from "@/base/event";
import { createDecorator } from "@/base/injection/injection";
import { getPublicationString } from "@/base/string";
import { ProcessingKey, processing } from "@/common/utils/processing";
import { Entity } from "@/models/entity";
import { OID } from "@/models/id";
import { getModelProviderPreset } from "@/common/model-provider-registry";
import { DatabaseCore, IDatabaseCore } from "@/service/services/database/core";
import { ILogService, LogService } from "@/common/services/log-service";
import {
  IPaperEntityRepository,
  PaperEntityRepository,
} from "../repositories/db-repository/paper-entity-repository";
import { CacheService, ICacheService } from "./cache-service";

export const ISemanticSearchService = createDecorator("semanticSearchService");

interface ISemanticSearchRow {
  id: string;
  title: string | null;
  abstract: string | null;
  document_text: string | null;
  authors: string[] | null;
  categories: string[] | null;
  year: string | null;
  publication: string | null;
  distance: number;
}

export type SemanticChunkSection =
  | "metadata"
  | "abstract"
  | "introduction"
  | "related_work"
  | "method"
  | "experiment"
  | "result"
  | "discussion"
  | "conclusion"
  | "unknown";

interface ISemanticChunkSearchRow extends ISemanticSearchRow {
  chunk_id: number | null;
  chunk_text: string | null;
  section_type: SemanticChunkSection | null;
  section_heading: string | null;
  page_start: number | null;
  page_end: number | null;
  locator_text: string | null;
}

export interface ISemanticSearchResult {
  paper: Entity;
  contextText: string;
  distance: number;
  sectionType?: SemanticChunkSection;
  sectionHeading?: string;
  pageStart?: number;
  pageEnd?: number;
  locatorText?: string;
}

export interface ISemanticAskResult extends ISemanticSearchResult {}

export interface IPaperIndexedContext {
  id: string;
  title: string | null;
  abstract: string | null;
  documentText: string;
}

export interface ISemanticTextRankInput {
  id: string;
  text: string;
}

export interface ISemanticTextRankResult {
  id: string;
  score: number;
}

export interface ISemanticMultiQueryTextRankResult {
  id: string;
  scores: Record<string, number>;
}

interface IPgLikeResult<T> {
  rows: T[];
}

interface IPgLikeClient {
  query<T = any>(sql: string, params?: any[]): Promise<IPgLikeResult<T>>;
}

interface ISemanticDocumentChunk {
  chunkIndex: number;
  text: string;
  sectionType: SemanticChunkSection;
  sectionHeading: string;
  pageStart?: number;
  pageEnd?: number;
  locatorText: string;
}

interface ISemanticEmbeddedDocument {
  documentEmbedding: number[];
  chunks: Array<ISemanticDocumentChunk & { embedding: number[] }>;
}

export class SemanticSearchService extends Eventable<{}> {
  private _pool?: Pool;
  private _poolConnectionString = "";
  private _pglite?: any;
  private _pglitePath = "";

  constructor(
    @IDatabaseCore private readonly _databaseCore: DatabaseCore,
    @IPaperEntityRepository
    private readonly _paperEntityRepository: PaperEntityRepository,
    @ICacheService private readonly _cacheService: CacheService,
    @ILogService private readonly _logService: LogService
  ) {
    super("semanticSearchService", {});
  }

  @processing(ProcessingKey.General)
  @errorcatching("Failed to run semantic search.", true, "SemanticSearch", [])
  async search(query: string, topK = 20): Promise<Entity[]> {
    return (await this.searchWithContext(query, topK)).map(
      (result) => result.paper
    );
  }

  @processing(ProcessingKey.General)
  @errorcatching("Failed to run semantic search.", true, "SemanticSearch", [])
  async searchWithContext(
    query: string,
    topK = 20
  ): Promise<ISemanticSearchResult[]> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    if (!(await this._isEnabled())) {
      this._logService.warn(
        "Semantic search is not configured.",
        "Configure a Qwen embedding API key.",
        true,
        "SemanticSearch"
      );
      return [];
    }

    const embedding = await this._embed(trimmedQuery);
    const rows = await this._searchHybridAskRows(trimmedQuery, embedding, topK);
    return this._rowsToSearchResults(rows, trimmedQuery);
  }

  @processing(ProcessingKey.General)
  @errorcatching("Failed to retrieve RAG context.", true, "SemanticSearch", [])
  async searchForAsk(query: string, topK = 8): Promise<ISemanticAskResult[]> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery || !(await this._isEnabled())) {
      return [];
    }

    const embedding = await this._embed(trimmedQuery);
    const rows = await this._searchHybridAskRows(trimmedQuery, embedding, topK);
    return this._rowsToSearchResults(rows, trimmedQuery);
  }

  private async _rowsToSearchResults(
    rows: ISemanticChunkSearchRow[],
    query = ""
  ): Promise<ISemanticSearchResult[]> {
    const papers = await this._rowsToEntities(rows);
    const byId = new Map(papers.map((paper) => [`${paper._id}`, paper]));

    const results = await Promise.all(
      rows.map(async (row) => {
        const paper = byId.get(row.id);
        if (!paper) {
          return null;
        }

        const refined = await this._refineSearchLocation(paper, row, query);
        const result: ISemanticSearchResult = {
          paper,
          contextText:
            refined.contextText || row.chunk_text || row.document_text || "",
          distance: row.distance,
        };
        if (row.section_type) {
          result.sectionType = row.section_type;
        }
        if (row.section_heading) {
          result.sectionHeading = row.section_heading;
        }
        if (refined.pageStart || row.page_start) {
          result.pageStart = refined.pageStart || row.page_start || undefined;
        }
        if (refined.pageEnd || row.page_end) {
          result.pageEnd = refined.pageEnd || row.page_end || undefined;
        }
        if (refined.locatorText || row.locator_text) {
          result.locatorText = refined.locatorText || row.locator_text || undefined;
        }
        (paper as any).semanticSearch = {
          contextText: result.contextText,
          distance: result.distance,
          sectionType: result.sectionType,
          sectionHeading: result.sectionHeading,
          pageStart: result.pageStart,
          pageEnd: result.pageEnd,
          locatorText: result.locatorText,
        };
        return result;
      })
    );

    return results.filter((item): item is ISemanticSearchResult => item !== null);
  }

  @processing(ProcessingKey.General)
  @errorcatching("Failed to rank texts by semantic relevance.", true, "SemanticSearch", [])
  async rankTextsByQuery(
    query: string,
    items: ISemanticTextRankInput[]
  ): Promise<ISemanticTextRankResult[]> {
    const trimmedQuery = `${query || ""}`.trim();
    const candidates = (items || []).filter(
      (item) => `${item.id || ""}`.trim() && `${item.text || ""}`.trim()
    );

    if (!trimmedQuery || candidates.length === 0 || !(await this._isEnabled())) {
      return [];
    }

    const embeddings = await this._embedBatch([
      trimmedQuery,
      ...candidates.map((item) => item.text),
    ]);
    const queryEmbedding = embeddings[0];

    return candidates
      .map((item, index) => ({
        id: item.id,
        score: this._cosineSimilarity(queryEmbedding, embeddings[index + 1]),
      }))
      .sort((a, b) => b.score - a.score);
  }

  @processing(ProcessingKey.General)
  @errorcatching("Failed to rank texts by semantic relevance.", true, "SemanticSearch", [])
  async rankTextsByQueries(
    queries: Record<string, string>,
    items: ISemanticTextRankInput[]
  ): Promise<ISemanticMultiQueryTextRankResult[]> {
    const queryEntries = Object.entries(queries || {})
      .map(([key, value]) => [key, `${value || ""}`.trim()] as [string, string])
      .filter(([key, value]) => key && value);
    const candidates = (items || []).filter(
      (item) => `${item.id || ""}`.trim() && `${item.text || ""}`.trim()
    );

    if (
      queryEntries.length === 0 ||
      candidates.length === 0 ||
      !(await this._isEnabled())
    ) {
      return [];
    }

    const embeddings = await this._embedBatch([
      ...queryEntries.map(([, value]) => value),
      ...candidates.map((item) => item.text),
    ]);
    const queryEmbeddings = embeddings.slice(0, queryEntries.length);
    const itemEmbeddings = embeddings.slice(queryEntries.length);

    return candidates.map((item, itemIndex) => {
      const scores: Record<string, number> = {};
      queryEntries.forEach(([key], queryIndex) => {
        scores[key] = this._cosineSimilarity(
          queryEmbeddings[queryIndex],
          itemEmbeddings[itemIndex]
        );
      });
      return { id: item.id, scores };
    });
  }

  @processing(ProcessingKey.General)
  @errorcatching("Failed to retrieve paper indexed contexts.", true, "SemanticSearch", [])
  async getPaperIndexedContexts(ids: string[]): Promise<IPaperIndexedContext[]> {
    const normalizedIds = Array.from(
      new Set(
        (ids || [])
          .map((id) => `${id || ""}`.trim())
          .filter(Boolean)
      )
    );
    if (normalizedIds.length === 0) {
      return [];
    }

    const rows = await this._queryPaperRowsByIds(normalizedIds);
    return rows.map((row) => ({
      id: `${row.id}`,
      title: row.title || null,
      abstract: row.abstract || null,
      documentText: row.document_text || "",
    }));
  }

  @processing(ProcessingKey.General)
  @errorcatching(
    "Failed to rebuild semantic search index.",
    true,
    "SemanticSearch",
    { indexed: 0 }
  )
  async rebuildIndex(
    batchSize = 10
  ): Promise<{ indexed: number; total: number; error?: string }> {
    try {
      await this._ensureConfigured();
      if (await this._hasPostgresURL()) {
        await this._ensureSchema();
      } else {
        await this._ensurePGliteSchema();
      }

      const realm = await this._databaseCore.realm();
      let paperEntities = Array.from(
        this._paperEntityRepository.load(realm, "", "addTime", "desc")
      ).map((entity) => new Entity(entity));

      if (paperEntities.length === 0) {
        paperEntities = Array.from(realm.objects<Entity>("Entity"))
          .map((entity) => new Entity(entity))
          .filter((entity) => entity.title || entity.abstract);
      }

      let indexed = 0;
      for (let i = 0; i < paperEntities.length; i += batchSize) {
        indexed += await this._indexEntities(
          paperEntities.slice(i, i + batchSize)
        );
        this._logService.progress(
          "Rebuilding semantic index...",
          paperEntities.length === 0
            ? 100
            : (indexed / paperEntities.length) * 100,
          true,
          "SemanticSearch"
        );
      }

      this._logService.info(
        "Semantic index rebuilt.",
        `${indexed} / ${paperEntities.length} paper(s) indexed.`,
        true,
        "SemanticSearch"
      );

      return { indexed, total: paperEntities.length };
    } catch (error) {
      const message = `${(error as Error).message}`;
      this._logService.error(
        "Failed to rebuild semantic search index.",
        message,
        true,
        "SemanticSearch"
      );

      return { indexed: 0, total: 0, error: message };
    }
  }

  async indexEntities(paperEntities: Entity[]): Promise<{ indexed: number }> {
    if (!(await this._isEnabled())) {
      return { indexed: 0 };
    }

    await this._ensureConfigured();
    if (await this._hasPostgresURL()) {
      await this._ensureSchema();
    } else {
      await this._ensurePGliteSchema();
    }

    return {
      indexed: await this._indexEntities(paperEntities.map((p) => new Entity(p))),
    };
  }

  @processing(ProcessingKey.General)
  @errorcatching(
    "Failed to test semantic search settings.",
    true,
    "SemanticSearch",
    false
  )
  async testSettings() {
    await this._ensureConfigured();
    if (await this._hasPostgresURL()) {
      await this._ensureSchema();
    } else {
      await this._ensurePGliteSchema();
    }
    await this._embed("papermind semantic search configuration test");
    await PLMainAPI.preferenceService.set({ semanticSearchEnabled: true });
    return true;
  }

  private async _embed(query: string) {
    const embeddings = await this._embedBatch([query]);
    return embeddings[0];
  }

  private async _embedBatch(inputs: string[]) {
    if (inputs.length > 10) {
      const embeddings: number[][] = [];
      for (let i = 0; i < inputs.length; i += 10) {
        embeddings.push(...(await this._embedBatch(inputs.slice(i, i + 10))));
      }
      return embeddings;
    }

    inputs = inputs.map((input) => this._normalizeEmbeddingInput(input));

    const provider = await this._getProviderPreset("embedding");
    const apiKey = await this._resolveProviderAPIKey(provider.id, "embedding");

    if (!apiKey) {
      throw new Error(
        "Missing Qwen embedding API key. Save it as password key 'qwenEmbedding' or set DASHSCOPE_API_KEY."
      );
    }

    const baseURL = `${await PLMainAPI.preferenceService.get(
      "qwenEmbeddingBaseURL"
    )}`.replace(/\/+$/, "");
    const model = `${await PLMainAPI.preferenceService.get(
      "qwenEmbeddingModel"
    )}`;
    const dimensions = Number(
      await PLMainAPI.preferenceService.get("qwenEmbeddingDimensions")
    );

    const resolvedBaseURL = (baseURL || provider.baseURL).replace(/\/+$/, "");
    const resolvedModel = model || provider.defaultEmbeddingModel;
    const response = await fetch(`${resolvedBaseURL}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: resolvedModel,
        input: inputs.length === 1 ? inputs[0] : inputs,
        dimensions,
        encoding_format: "float",
      }),
    });

    if (!response.ok) {
      throw new Error(
        `Qwen embedding API failed: ${response.status} ${await response.text()}`
      );
    }

    const body = await response.json();
    const embeddings = body?.data?.map((item: { embedding: number[] }) => item.embedding);
    if (!Array.isArray(embeddings) || embeddings.length !== inputs.length) {
      throw new Error("Qwen embedding API returned no embedding vector.");
    }

    return embeddings.map((embedding: number[]) =>
      embedding.map((value) => Number(value))
    );
  }

  private async _isEnabled() {
    if (await PLMainAPI.preferenceService.get("semanticSearchEnabled")) {
      return true;
    }

    const provider = await this._getProviderPreset("embedding");
    const apiKey = await this._resolveProviderAPIKey(provider.id, "embedding");

    return Boolean(apiKey);
  }

  private async _hasPostgresURL() {
    const connectionString =
      `${await PLMainAPI.preferenceService.get("semanticSearchPostgresURL")}` ||
      process.env.PAPERMIND_SEMANTIC_PG_URL ||
      "";

    return Boolean(connectionString.trim());
  }

  private async _searchPGliteVector(
    query: string,
    embedding: number[],
    topK: number
  ): Promise<ISemanticSearchRow[]> {
    const db = (await this._getPGlite()) as IPgLikeClient;
    await this._ensurePGliteSchema();

    const vectorText = `[${embedding.join(",")}]`;
    const dimensions = Number(
      await PLMainAPI.preferenceService.get("qwenEmbeddingDimensions")
    );
    const model = `${await PLMainAPI.preferenceService.get(
      "qwenEmbeddingModel"
    )}`;

    const result = await db.query<ISemanticSearchRow>(
      `
      WITH ranked AS (
        SELECT
          p.id::text AS id,
          p.title,
          p.abstract,
          p.document_text,
          COALESCE(p.year::text, '') AS year,
          COALESCE(p.publication, p.journal, p.booktitle, '') AS publication,
          array_remove(array_agg(DISTINCT a.name), NULL) AS authors,
          array_remove(array_agg(DISTINCT c.name), NULL) AS categories,
          p.embedding <=> $1::vector AS distance
        FROM papers p
        LEFT JOIN paper_authors pa ON pa.paper_id = p.id
        LEFT JOIN authors a ON a.id = pa.author_id
        LEFT JOIN paper_categories pc ON pc.paper_id = p.id
        LEFT JOIN categories c ON c.id = pc.category_id
        WHERE p.embedding IS NOT NULL
        GROUP BY p.id
        ORDER BY p.embedding <=> $1::vector
        LIMIT $2
      )
      SELECT * FROM ranked
      ORDER BY ranked.distance ASC
      `,
      [vectorText, topK]
    );

    await db.query(
      `
      INSERT INTO search_history (
        query,
        top_k,
        embedding_model,
        embedding_dimensions,
        result_count,
        created_at
      )
      VALUES ($1, $2, $3, $4, $5, now())
      `,
      [query, topK, model, dimensions, result.rows.length]
    );

    return result.rows;
  }

  private async _rowsToEntities(rows: ISemanticSearchRow[]) {
    const realmIds = rows
      .map((row) => row.id)
      .filter((id) => /^[a-fA-F0-9]{24}$/.test(id));

    if (realmIds.length > 0) {
      const realm = await this._databaseCore.realm();
      const realmObjects = Array.from(
        this._paperEntityRepository.loadByIds(realm, realmIds as unknown as OID[])
      );
      const byId = new Map(realmObjects.map((entity) => [`${entity._id}`, entity]));
      const ordered = realmIds
        .map((id) => byId.get(`${id}`))
        .filter((entity) => entity !== undefined)
        .map((entity) => new Entity(entity as Entity));

      if (ordered.length > 0) {
        return ordered;
      }
    }

    return rows.map(
      (row) =>
        new Entity({
          _id: /^[a-fA-F0-9]{24}$/.test(row.id) ? (row.id as OID) : undefined,
          title: row.title || "",
          abstract: row.abstract || undefined,
          authors: (row.authors || []).join(", "),
          year: row.year || "",
          journal: row.publication || undefined,
          tags: (row.categories || []).map((name) => ({ name })),
        })
    );
  }

  private async _searchPgVector(query: string, embedding: number[], topK: number) {
    const pool = await this._getPool();
    await this._ensureSchema();

    const vectorText = `[${embedding.join(",")}]`;
    const dimensions = Number(
      await PLMainAPI.preferenceService.get("qwenEmbeddingDimensions")
    );
    const model = `${await PLMainAPI.preferenceService.get(
      "qwenEmbeddingModel"
    )}`;

    const result = await pool.query<ISemanticSearchRow>(
      `
      WITH ranked AS (
        SELECT
          p.id::text AS id,
          p.title,
          p.abstract,
          p.document_text,
          COALESCE(p.year::text, '') AS year,
          COALESCE(p.publication, p.journal, p.booktitle, '') AS publication,
          array_remove(array_agg(DISTINCT a.name), NULL) AS authors,
          array_remove(array_agg(DISTINCT c.name), NULL) AS categories,
          p.embedding <=> $1::vector AS distance
        FROM papers p
        LEFT JOIN paper_authors pa ON pa.paper_id = p.id
        LEFT JOIN authors a ON a.id = pa.author_id
        LEFT JOIN paper_categories pc ON pc.paper_id = p.id
        LEFT JOIN categories c ON c.id = pc.category_id
        WHERE p.embedding IS NOT NULL
        GROUP BY p.id
        ORDER BY p.embedding <=> $1::vector
        LIMIT $2
      ),
      history AS (
        INSERT INTO search_history (
          query,
          top_k,
          embedding_model,
          embedding_dimensions,
          result_count,
          created_at
        )
        SELECT $3, $2, $4, $5, COUNT(*), now()
        FROM ranked
        RETURNING id
      )
      SELECT ranked.*
      FROM ranked, history
      ORDER BY ranked.distance ASC
      `,
      [vectorText, topK, query, model, dimensions]
    );

    return result.rows;
  }

  private async _searchHybridAskRows(
    query: string,
    embedding: number[],
    topK: number
  ): Promise<ISemanticChunkSearchRow[]> {
    const usePostgres = await this._hasPostgresURL();
    const chunkRows = usePostgres
      ? await this._searchPgVectorChunks(embedding, Math.max(topK * 4, 24))
      : await this._searchPGliteVectorChunks(embedding, Math.max(topK * 4, 24));

    const mergedRows: ISemanticChunkSearchRow[] = [];
    const seenPaperIds = new Set<string>();
    for (const row of chunkRows) {
      if (seenPaperIds.has(row.id)) {
        continue;
      }
      seenPaperIds.add(row.id);
      mergedRows.push(row);
      if (mergedRows.length >= topK) {
        break;
      }
    }

    if (mergedRows.length >= topK) {
      return mergedRows;
    }

    const paperRows = usePostgres
      ? await this._searchPgVector(query, embedding, topK)
      : await this._searchPGliteVector(query, embedding, topK);
    for (const row of paperRows) {
      if (seenPaperIds.has(row.id)) {
        continue;
      }
      seenPaperIds.add(row.id);
      mergedRows.push({
        ...row,
        chunk_id: null,
        chunk_text: null,
        section_type: null,
        section_heading: null,
        page_start: null,
        page_end: null,
        locator_text: null,
      });
      if (mergedRows.length >= topK) {
        break;
      }
    }

    return mergedRows;
  }

  private async _searchPGliteVectorChunks(
    embedding: number[],
    topK: number
  ): Promise<ISemanticChunkSearchRow[]> {
    const db = (await this._getPGlite()) as IPgLikeClient;
    await this._ensurePGliteSchema();
    return this._searchVectorChunksOnClient(db, embedding, topK);
  }

  private async _searchPgVectorChunks(
    embedding: number[],
    topK: number
  ): Promise<ISemanticChunkSearchRow[]> {
    const pool = await this._getPool();
    await this._ensureSchema();
    return this._searchVectorChunksOnClient(pool, embedding, topK);
  }

  private async _searchVectorChunksOnClient(
    client: IPgLikeClient,
    embedding: number[],
    topK: number
  ): Promise<ISemanticChunkSearchRow[]> {
    const vectorText = `[${embedding.join(",")}]`;
    const result = await client.query<ISemanticChunkSearchRow>(
      `
      SELECT
        p.id::text AS id,
        p.title,
        p.abstract,
        p.document_text,
        COALESCE(p.year::text, '') AS year,
        COALESCE(p.publication, p.journal, p.booktitle, '') AS publication,
        array_remove(array_agg(DISTINCT a.name), NULL) AS authors,
        array_remove(array_agg(DISTINCT c.name), NULL) AS categories,
        pc.id AS chunk_id,
        pc.text AS chunk_text,
        pc.section_type AS section_type,
        pc.section_heading AS section_heading,
        pc.page_start AS page_start,
        pc.page_end AS page_end,
        pc.locator_text AS locator_text,
        pc.embedding <=> $1::vector AS distance
      FROM paper_chunks pc
      JOIN papers p ON p.id = pc.paper_id
      LEFT JOIN paper_authors pa ON pa.paper_id = p.id
      LEFT JOIN authors a ON a.id = pa.author_id
      LEFT JOIN paper_categories cat_link ON cat_link.paper_id = p.id
      LEFT JOIN categories c ON c.id = cat_link.category_id
      WHERE pc.embedding IS NOT NULL
      GROUP BY
        p.id,
        p.title,
        p.abstract,
        p.document_text,
        p.year,
        p.publication,
        p.journal,
        p.booktitle,
        pc.id,
        pc.text,
        pc.section_type,
        pc.section_heading,
        pc.page_start,
        pc.page_end,
        pc.locator_text,
        pc.embedding
      ORDER BY pc.embedding <=> $1::vector
      LIMIT $2
      `,
      [vectorText, topK]
    );

    return result.rows;
  }

  private async _queryPaperRowsByIds(ids: string[]): Promise<ISemanticSearchRow[]> {
    if (ids.length === 0) {
      return [];
    }

    const placeholders = ids.map((_, index) => `$${index + 1}`).join(", ");
    const sql = `
      SELECT
        p.id::text AS id,
        p.title,
        p.abstract,
        p.document_text,
        COALESCE(p.year::text, '') AS year,
        COALESCE(p.publication, p.journal, p.booktitle, '') AS publication,
        array_remove(array_agg(DISTINCT a.name), NULL) AS authors,
        array_remove(array_agg(DISTINCT c.name), NULL) AS categories,
        0::float AS distance
      FROM papers p
      LEFT JOIN paper_authors pa ON pa.paper_id = p.id
      LEFT JOIN authors a ON a.id = pa.author_id
      LEFT JOIN paper_categories pc ON pc.paper_id = p.id
      LEFT JOIN categories c ON c.id = pc.category_id
      WHERE p.id IN (${placeholders})
      GROUP BY p.id
    `;

    if (await this._hasPostgresURL()) {
      const pool = await this._getPool();
      const result = await pool.query<ISemanticSearchRow>(sql, ids);
      return result.rows;
    }

    const db = (await this._getPGlite()) as IPgLikeClient;
    await this._ensurePGliteSchema();
    const result = await db.query<ISemanticSearchRow>(sql, ids);
    return result.rows;
  }

  private async _getPool() {
    const connectionString =
      `${await PLMainAPI.preferenceService.get("semanticSearchPostgresURL")}` ||
      process.env.PAPERMIND_SEMANTIC_PG_URL ||
      "";

    if (!connectionString) {
      throw new Error(
        "Missing PostgreSQL connection string. Set semanticSearchPostgresURL or PAPERMIND_SEMANTIC_PG_URL."
      );
    }

    if (!this._pool || this._poolConnectionString !== connectionString) {
      await this._pool?.end();
      const { Pool } = await import("pg");
      this._pool = new Pool({ connectionString });
      this._poolConnectionString = connectionString;
    }

    return this._pool;
  }

  private async _ensureConfigured() {
    const provider = await this._getProviderPreset("embedding");
    const apiKey = await this._resolveProviderAPIKey(provider.id, "embedding");

    if (!apiKey) {
      throw new Error("Model provider API key is missing.");
    }
  }

  private async _getProviderPreset(scope: "embedding") {
    const providerID = `${await PLMainAPI.preferenceService.get(
      "embeddingModelProvider"
    )}`.trim();
    return getModelProviderPreset(providerID);
  }

  private async _resolveProviderAPIKey(
    providerID: string,
    scope: "embedding"
  ) {
    const scopedKey = await PLMainAPI.preferenceService.getPassword(
      `modelProviderApiKey:${scope}:${providerID}`
    );
    const providerKey = await PLMainAPI.preferenceService.getPassword(
      `modelProviderApiKey:${providerID}`
    );
    return (
      providerKey ||
      scopedKey ||
      (await PLMainAPI.preferenceService.getPassword("qwenEmbedding")) ||
      process.env.OPENAI_API_KEY ||
      process.env.DASHSCOPE_API_KEY ||
      process.env.QWEN_API_KEY ||
      process.env.DEEPSEEK_API_KEY ||
      ""
    );
  }

  private async _ensureSchema() {
    const pool = await this._getPool();
    await this._ensureSchemaOnClient(pool);
  }

  private async _ensurePGliteSchema() {
    const db = (await this._getPGlite()) as IPgLikeClient;
    await this._ensureSchemaOnClient(db);
  }

  private async _ensureSchemaOnClient(client: IPgLikeClient) {
    const dimensions = Number(
      await PLMainAPI.preferenceService.get("qwenEmbeddingDimensions")
    );
    if (!Number.isInteger(dimensions) || dimensions <= 0 || dimensions > 4096) {
      throw new Error(`Invalid embedding dimensions: ${dimensions}`);
    }

    await client.query("CREATE EXTENSION IF NOT EXISTS vector");
    await client.query(`
      CREATE TABLE IF NOT EXISTS papers (
        id text PRIMARY KEY,
        title text NOT NULL,
        abstract text,
        document_text text,
        year text,
        publication text,
        journal text,
        booktitle text,
        embedding vector(${dimensions}),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      ALTER TABLE papers
      ADD COLUMN IF NOT EXISTS document_text text
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS authors (
        id bigserial PRIMARY KEY,
        name text NOT NULL UNIQUE
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS categories (
        id bigserial PRIMARY KEY,
        name text NOT NULL UNIQUE
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS paper_authors (
        paper_id text NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        author_id bigint NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
        PRIMARY KEY (paper_id, author_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS paper_categories (
        paper_id text NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        category_id bigint NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
        PRIMARY KEY (paper_id, category_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS paper_chunks (
        id bigserial PRIMARY KEY,
        paper_id text NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
        chunk_index integer NOT NULL,
        section_type text NOT NULL,
        section_heading text,
        page_start integer,
        page_end integer,
        text text NOT NULL,
        locator_text text,
        embedding vector(${dimensions}),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (paper_id, chunk_index)
      )
    `);
    await client.query(`
      ALTER TABLE paper_chunks
      ADD COLUMN IF NOT EXISTS locator_text text
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS search_history (
        id bigserial PRIMARY KEY,
        query text NOT NULL,
        top_k integer NOT NULL,
        embedding_model text NOT NULL,
        embedding_dimensions integer NOT NULL,
        result_count integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query(
      "CREATE INDEX IF NOT EXISTS papers_embedding_hnsw_idx ON papers USING hnsw (embedding vector_cosine_ops)"
    );
    await client.query(
      "CREATE INDEX IF NOT EXISTS paper_chunks_embedding_hnsw_idx ON paper_chunks USING hnsw (embedding vector_cosine_ops)"
    );
    await client.query(
      "CREATE INDEX IF NOT EXISTS paper_chunks_paper_section_idx ON paper_chunks (paper_id, section_type)"
    );
  }

  private async _indexEntities(entities: Entity[]) {
    if (entities.length === 0) {
      return 0;
    }

    const documents = await Promise.all(
      entities.map((entity) => this._documentText(entity))
    );
    const embeddedDocuments = await Promise.all(
      documents.map((document) => this._embedDocumentForIndex(document))
    );

    if (await this._hasPostgresURL()) {
      const pool = await this._getPool();
      return this._upsertEmbeddingsToClient(
        pool,
        entities,
        documents,
        embeddedDocuments
      );
    }

    const db = (await this._getPGlite()) as IPgLikeClient;
    return this._upsertEmbeddingsToClient(db, entities, documents, embeddedDocuments);
  }

  private async _upsertEmbeddingsToClient(
    client: IPgLikeClient,
    entities: Entity[],
    documents: string[],
    embeddedDocuments: ISemanticEmbeddedDocument[]
  ) {
    let indexed = 0;

    for (let i = 0; i < entities.length; i += 1) {
      const entity = entities[i];
      const embeddedDocument = embeddedDocuments[i];
      const publication = getPublicationString(entity);

      await client.query(
        `
        INSERT INTO papers (
          id,
          title,
          abstract,
          document_text,
          year,
          publication,
          journal,
          booktitle,
          embedding,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::vector, now())
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          abstract = EXCLUDED.abstract,
          document_text = EXCLUDED.document_text,
          year = EXCLUDED.year,
          publication = EXCLUDED.publication,
          journal = EXCLUDED.journal,
          booktitle = EXCLUDED.booktitle,
          embedding = EXCLUDED.embedding,
          updated_at = now()
        `,
        [
          `${entity._id}`,
          entity.title,
          entity.abstract || null,
          documents[i] || null,
          entity.year || null,
          publication || null,
          entity.journal || null,
          entity.booktitle || null,
          `[${embeddedDocument.documentEmbedding.join(",")}]`,
        ]
      );

      await client.query("DELETE FROM paper_authors WHERE paper_id = $1", [
        `${entity._id}`,
      ]);
      await client.query("DELETE FROM paper_categories WHERE paper_id = $1", [
        `${entity._id}`,
      ]);

      for (const author of this._splitAuthors(entity.authors)) {
        const authorResult = await client.query<{ id: number }>(
          `
          INSERT INTO authors (name)
          VALUES ($1)
          ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
          RETURNING id
          `,
          [author]
        );
        await client.query(
          `
          INSERT INTO paper_authors (paper_id, author_id)
          VALUES ($1, $2)
          ON CONFLICT DO NOTHING
          `,
          [`${entity._id}`, authorResult.rows[0].id]
        );
      }

      for (const category of this._categories(entity)) {
        const categoryResult = await client.query<{ id: number }>(
          `
          INSERT INTO categories (name)
          VALUES ($1)
          ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
          RETURNING id
          `,
          [category]
        );
        await client.query(
          `
          INSERT INTO paper_categories (paper_id, category_id)
          VALUES ($1, $2)
          ON CONFLICT DO NOTHING
          `,
          [`${entity._id}`, categoryResult.rows[0].id]
        );
      }

      await client.query("DELETE FROM paper_chunks WHERE paper_id = $1", [
        `${entity._id}`,
      ]);
      for (const chunk of embeddedDocument.chunks) {
        await client.query(
          `
          INSERT INTO paper_chunks (
            paper_id,
            chunk_index,
            section_type,
            section_heading,
            page_start,
            page_end,
            text,
            locator_text,
            embedding,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::vector, now())
          ON CONFLICT (paper_id, chunk_index) DO UPDATE SET
            section_type = EXCLUDED.section_type,
            section_heading = EXCLUDED.section_heading,
            page_start = EXCLUDED.page_start,
            page_end = EXCLUDED.page_end,
            text = EXCLUDED.text,
            locator_text = EXCLUDED.locator_text,
            embedding = EXCLUDED.embedding,
            updated_at = now()
          `,
          [
            `${entity._id}`,
            chunk.chunkIndex,
            chunk.sectionType,
            chunk.sectionHeading || null,
            chunk.pageStart || null,
            chunk.pageEnd || null,
            chunk.text,
            chunk.locatorText || null,
            `[${chunk.embedding.join(",")}]`,
          ]
        );
      }

      indexed += 1;
    }

    return indexed;
  }

  private async _documentText(entity: Entity) {
    const fulltext = await this._cacheService.loadFullText(entity);
    const metadata = [
      entity.title,
      entity.authors,
      entity.year,
      getPublicationString(entity),
      entity.abstract,
      entity.note,
      this._categories(entity).join(", "),
    ]
      .filter(Boolean)
      .join("\n");

    // Keep full text for indexing context. Embedding is computed via semantic
    // chunks to avoid short-context truncation and preserve PDF page anchors.
    return this._normalizeDocumentText(
      [metadata, fulltext || ""].filter(Boolean).join("\n\n")
    );
  }

  private _normalizeEmbeddingInput(input: string) {
    const normalized = `${input || ""}`
      .replace(/\s+/g, " ")
      .trim();

    if (!normalized) {
      return "Untitled paper";
    }

    return normalized.slice(0, 8000);
  }

  private _normalizeDocumentText(input: string) {
    const normalized = `${input || ""}`
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim())
      .join("\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim();

    if (!normalized) {
      return "Untitled paper";
    }

    // Keep a high but bounded limit for DB/storage stability.
    return normalized.slice(0, 200000);
  }

  private async _embedDocumentForIndex(
    document: string
  ): Promise<ISemanticEmbeddedDocument> {
    const chunks = this._splitDocumentIntoSemanticChunks(document);
    const vectors = await this._embedBatch(chunks.map((chunk) => chunk.text));
    return {
      documentEmbedding: this._meanPoolEmbeddings(vectors),
      chunks: chunks.map((chunk, index) => ({
        ...chunk,
        embedding: vectors[index],
      })),
    };
  }

  private _splitDocumentIntoSemanticChunks(document: string): ISemanticDocumentChunk[] {
    const normalized = `${document || ""}`.replace(/\r\n?/g, "\n").trim();
    if (!normalized) {
      return [
        {
          chunkIndex: 0,
          text: "Untitled paper",
          sectionType: "unknown",
          sectionHeading: "",
          locatorText: "Untitled paper",
        },
      ];
    }

    const chunks: ISemanticDocumentChunk[] = [];
    const pageBlocks = this._documentPageBlocks(normalized);
    const firstPageMarker = normalized.search(/^\[Page\s+\d+\]\s*$/im);
    const metadataText =
      firstPageMarker > 0 ? normalized.slice(0, firstPageMarker).trim() : "";

    if (metadataText) {
      chunks.push(
        ...this._semanticSegmentToChunks({
          text: metadataText,
          sectionType: "metadata",
          sectionHeading: "Metadata",
          chunkIndexStart: chunks.length,
        })
      );
    }

    let sectionType: SemanticChunkSection = "unknown";
    let sectionHeading = "";
    let segmentLines: string[] = [];
    let segmentPageStart: number | undefined;
    let segmentPageEnd: number | undefined;

    const flushSegment = () => {
      const text = segmentLines.join("\n").trim();
      if (!text) {
        segmentLines = [];
        segmentPageStart = undefined;
        segmentPageEnd = undefined;
        return;
      }

      chunks.push(
        ...this._semanticSegmentToChunks({
          text,
          sectionType,
          sectionHeading,
          pageStart: segmentPageStart,
          pageEnd: segmentPageEnd,
          chunkIndexStart: chunks.length,
        })
      );
      segmentLines = [];
      segmentPageStart = undefined;
      segmentPageEnd = undefined;
    };

    for (const pageBlock of pageBlocks) {
      const lines = pageBlock.content
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

      for (const line of lines) {
        const headingType = this._sectionTypeFromHeading(line);
        if (headingType) {
          flushSegment();
          sectionType = headingType;
          sectionHeading = this._cleanSectionHeading(line);
          continue;
        }

        if (segmentPageStart === undefined) {
          segmentPageStart = pageBlock.page;
        }
        segmentPageEnd = pageBlock.page;
        segmentLines.push(line);
      }
    }

    flushSegment();

    if (chunks.length === 0) {
      chunks.push(
        ...this._semanticSegmentToChunks({
          text: normalized,
          sectionType: "unknown",
          sectionHeading: "",
          chunkIndexStart: 0,
        })
      );
    }

    return chunks.slice(0, 96).map((chunk, index) => ({
      ...chunk,
      chunkIndex: index,
    }));
  }

  private _documentPageBlocks(text: string): Array<{ page: number; content: string }> {
    const matches = [...`${text || ""}`.matchAll(/^\[Page\s+(\d+)\]\s*$/gim)];
    if (matches.length === 0) {
      return [{ page: 1, content: text }];
    }

    return matches.map((match, index) => {
      const start = (match.index || 0) + match[0].length;
      const end =
        index + 1 < matches.length ? matches[index + 1].index || text.length : text.length;
      return {
        page: Number(match[1]),
        content: text.slice(start, end).trim(),
      };
    });
  }

  private async _refineSearchLocation(
    paper: Entity,
    row: ISemanticChunkSearchRow,
    query: string
  ): Promise<{
    pageStart?: number;
    pageEnd?: number;
    contextText?: string;
    locatorText?: string;
  }> {
    try {
      const fulltext =
        (await this._cacheService.loadFullText(paper, true)) ||
        row.document_text ||
        "";
      const pageBlocks = this._documentPageBlocks(fulltext);
      if (pageBlocks.length === 0) {
        return {};
      }

      const terms = this._searchTerms(query);
      const sourceFragments = this._searchFragments(
        [row.locator_text, row.chunk_text].filter(Boolean).join("\n")
      );
      let best:
        | {
            page: number;
            content: string;
            score: number;
          }
        | undefined;

      for (const pageBlock of pageBlocks) {
        const normalizedPage = this._normalizeSearchText(pageBlock.content);
        const compactPage = this._compactForSearch(pageBlock.content);
        let score = 0;

        if (row.page_start && pageBlock.page === row.page_start) {
          score += 18;
        }
        if (
          row.page_start &&
          row.page_end &&
          pageBlock.page >= row.page_start &&
          pageBlock.page <= row.page_end
        ) {
          score += 8;
        }

        for (const term of terms) {
          if (normalizedPage.includes(term)) {
            score += 4;
          }
        }
        for (const fragment of sourceFragments) {
          const compactFragment = this._compactForSearch(fragment);
          if (compactFragment.length >= 24 && compactPage.includes(compactFragment)) {
            score += 36;
          } else if (
            compactFragment.length >= 48 &&
            compactPage.includes(compactFragment.slice(0, 48))
          ) {
            score += 16;
          }
        }

        if (!best || score > best.score) {
          best = { page: pageBlock.page, content: pageBlock.content, score };
        }
      }

      if (!best || best.score <= 0) {
        return {};
      }

      const locatorText = this._bestLocatorText(
        best.content,
        terms,
        sourceFragments
      );
      return {
        pageStart: best.page,
        pageEnd: best.page,
        locatorText,
        contextText: this._contextAroundLocator(best.content, locatorText),
      };
    } catch {
      return {};
    }
  }

  private _normalizeSearchText(value: string) {
    return `${value || ""}`
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  private _compactForSearch(value: string) {
    return this._normalizeSearchText(value).replace(/\s+/g, "");
  }

  private _searchTerms(query: string) {
    return Array.from(
      new Set(
        this._normalizeSearchText(query)
          .split(" ")
          .map((term) => term.trim())
          .filter((term) => term.length >= 3)
      )
    ).slice(0, 12);
  }

  private _searchFragments(text: string) {
    const normalized = `${text || ""}`.replace(/[ \t]+/g, " ").trim();
    const candidates = [
      ...normalized.split(/\n+/g),
      ...normalized.split(/(?<=[.!?。！？;；])\s+/g),
    ]
      .map((item) => item.replace(/\s+/g, " ").trim())
      .filter((item) => item.length >= 24);

    return Array.from(new Set(candidates))
      .map((item) => item.slice(0, 220))
      .slice(0, 16);
  }

  private _bestLocatorText(
    pageContent: string,
    terms: string[],
    sourceFragments: string[]
  ) {
    const candidates = this._searchFragments(pageContent);
    if (candidates.length === 0) {
      return `${pageContent || ""}`.replace(/\s+/g, " ").trim().slice(0, 220);
    }

    let best = candidates[0];
    let bestScore = -1;
    for (const candidate of candidates) {
      const normalizedCandidate = this._normalizeSearchText(candidate);
      const compactCandidate = this._compactForSearch(candidate);
      let score = 0;
      for (const term of terms) {
        if (normalizedCandidate.includes(term)) {
          score += 5;
        }
      }
      for (const fragment of sourceFragments) {
        const compactFragment = this._compactForSearch(fragment);
        if (
          compactFragment.length >= 24 &&
          compactFragment.includes(compactCandidate.slice(0, 48))
        ) {
          score += 8;
        }
        if (
          compactFragment.length >= 24 &&
          compactCandidate.includes(compactFragment.slice(0, 48))
        ) {
          score += 12;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    return best.slice(0, 220);
  }

  private _contextAroundLocator(pageContent: string, locatorText: string) {
    const cleanedPage = `${pageContent || ""}`.replace(/\s+/g, " ").trim();
    if (!locatorText) {
      return cleanedPage.slice(0, 720);
    }

    const index = cleanedPage
      .toLowerCase()
      .indexOf(locatorText.replace(/\s+/g, " ").trim().toLowerCase());
    if (index < 0) {
      return cleanedPage.slice(0, 720);
    }

    const start = Math.max(0, index - 240);
    return cleanedPage.slice(start, start + 720);
  }

  private _semanticSegmentToChunks(args: {
    text: string;
    sectionType: SemanticChunkSection;
    sectionHeading: string;
    pageStart?: number;
    pageEnd?: number;
    chunkIndexStart: number;
  }): ISemanticDocumentChunk[] {
    const normalized = args.text.replace(/[ \t]+/g, " ").trim();
    if (!normalized) {
      return [];
    }

    const maxChunkChars = 6000;
    const overlapChars = 600;
    const chunks: ISemanticDocumentChunk[] = [];
    let start = 0;
    while (start < normalized.length) {
      let end = Math.min(start + maxChunkChars, normalized.length);
      if (end < normalized.length) {
        const newlineBoundary = normalized.lastIndexOf("\n", end);
        const sentenceBoundary = Math.max(
          normalized.lastIndexOf(". ", end),
          normalized.lastIndexOf("。", end),
          normalized.lastIndexOf("; ", end)
        );
        const boundary = Math.max(newlineBoundary, sentenceBoundary);
        if (boundary > start + 1000) {
          end = boundary + 1;
        }
      }
      const text = normalized.slice(start, end).trim();
      if (text) {
        chunks.push({
          chunkIndex: args.chunkIndexStart + chunks.length,
          text,
          sectionType: args.sectionType,
          sectionHeading: args.sectionHeading,
          pageStart: args.pageStart,
          pageEnd: args.pageEnd,
          locatorText: this._locatorText(text),
        });
      }
      if (end >= normalized.length) {
        break;
      }
      start = Math.max(0, end - overlapChars);
    }

    return chunks;
  }

  private _sectionTypeFromHeading(line: string): SemanticChunkSection | null {
    const heading = this._cleanSectionHeading(line);
    if (!heading || heading.length > 90) {
      return null;
    }

    const wordCount = heading.split(/\s+/).filter(Boolean).length;
    const looksLikeHeading =
      wordCount <= 12 &&
      !/[.!?。！？]$/.test(heading) &&
      /[a-zA-Z]/.test(heading);
    if (!looksLikeHeading) {
      return null;
    }

    const lower = heading.toLowerCase();
    if (/^abstract$/.test(lower)) {
      return "abstract";
    }
    if (/introduction|background|motivation/.test(lower)) {
      return "introduction";
    }
    if (/related work|prior work|literature review/.test(lower)) {
      return "related_work";
    }
    if (
      /method|methodology|approach|proposed|model|architecture|framework|algorithm|system design|implementation/.test(
        lower
      )
    ) {
      return "method";
    }
    if (
      /experiment|experimental|evaluation|setup|dataset|benchmark|baseline|ablation/.test(
        lower
      )
    ) {
      return "experiment";
    }
    if (/result|analysis|finding/.test(lower)) {
      return "result";
    }
    if (/discussion|limitation|future work/.test(lower)) {
      return "discussion";
    }
    if (/conclusion|summary/.test(lower)) {
      return "conclusion";
    }

    const numberedHeading = /^(?:\d+(?:\.\d+)*|[ivxlcdm]+)\s+(.+)$/i.exec(
      heading
    );
    return numberedHeading ? "unknown" : null;
  }

  private _cleanSectionHeading(line: string) {
    return `${line || ""}`
      .replace(/\t+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^section\s+/i, "")
      .trim();
  }

  private _locatorText(text: string) {
    const lines = `${text || ""}`
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter((line) => line.length >= 24);
    return (lines[0] || `${text || ""}`.replace(/\s+/g, " ").trim()).slice(0, 220);
  }

  private _meanPoolEmbeddings(vectors: number[][]): number[] {
    if (vectors.length === 0) {
      return [];
    }
    const dim = vectors[0].length;
    const pooled = new Array<number>(dim).fill(0);
    for (const vector of vectors) {
      for (let i = 0; i < dim; i += 1) {
        pooled[i] += Number(vector[i] || 0);
      }
    }
    for (let i = 0; i < dim; i += 1) {
      pooled[i] /= vectors.length;
    }
    return pooled;
  }

  private _cosineSimilarity(a: number[], b: number[]) {
    let dot = 0;
    let aNorm = 0;
    let bNorm = 0;
    const length = Math.min(a.length, b.length);

    for (let i = 0; i < length; i += 1) {
      const av = Number(a[i] || 0);
      const bv = Number(b[i] || 0);
      dot += av * bv;
      aNorm += av * av;
      bNorm += bv * bv;
    }

    if (aNorm === 0 || bNorm === 0) {
      return 0;
    }

    return dot / (Math.sqrt(aNorm) * Math.sqrt(bNorm));
  }

  private async _getPGlite() {
    const appLibFolder = `${await PLMainAPI.preferenceService.get(
      "appLibFolder"
    )}`;
    const dbPath = path.join(appLibFolder, "semantic-db");

    if (!this._pglite || this._pglitePath !== dbPath) {
      if (this._pglite) {
        await this._pglite.close();
      }
      const [{ PGlite }, { vector }] = await Promise.all([
        import("@electric-sql/pglite"),
        import("@electric-sql/pglite/vector"),
      ]);
      this._pglite = await PGlite.create({
        dataDir: dbPath,
        extensions: { vector },
      });
      this._pglitePath = dbPath;
    }

    return this._pglite;
  }

  private _splitAuthors(authors: string) {
    return authors
      .split(/\s*,\s*|\s+and\s+/i)
      .map((author) => author.trim())
      .filter(Boolean);
  }

  private _categories(entity: Entity) {
    return [...(entity.tags || []), ...(entity.folders || [])]
      .map((category) => category.name?.trim())
      .filter((name): name is string => Boolean(name));
  }
}
